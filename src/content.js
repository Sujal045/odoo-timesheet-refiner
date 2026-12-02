// Content script for Odoo pages.
// - Finds timesheet Description fields (task form "Timesheets" tab, the
//   Timesheets app list/form, the timer form).
// - Shows a small sparkle chip on the focused field; the chip or the keyboard
//   shortcut asks the service worker for a polished version.
// - Shows the suggestion in a floating panel (Shadow DOM, so Odoo's CSS can't
//   touch it) with Accept / Copy / Retry / Dismiss.
//
// Odoo specifics this relies on (checked against Odoo 17-20 sources):
// - Field values only reach the record on real `input` + `change` events
//   (web/static/src/views/fields/input_field_hook.js), so text is inserted with
//   execCommand('insertText') and followed by a `change` event.
// - Editable lists leave edit mode on any click outside the row via a
//   window-level capture listener (ListRenderer.onGlobalClick). This script
//   runs at document_start, so its own window capture listeners fire first and
//   swallow clicks that land on the panel.
(() => {
  if (window.__odooTimesheetRefiner) return;
  window.__odooTimesheetRefiner = true;

  const CHIP_SIZE = 22;
  const MIN_CHARS = 50; // below this there's usually nothing worth polishing
  // Elements that delimit "one record" in Odoo's DOM.
  const RECORD_SEL = '.o_data_row, .o_form_view, .o_timesheet_inline_form, .o_kanban_record, .modal-content';
  const ERROR_SETTINGS_CODES = new Set(['auth', 'no_key', 'model']);

  const settings = { shortcutAnyField: true, maxChars: 200 };
  let ui = null; // shadow DOM handles, created on first use
  let activeField = null; // focused timesheet description field
  let session = null; // the open panel: { field, text, title, key, state, suggestion, meta, error, port }
  let ownInput = false; // true while this script writes into a field
  let watchTimer = null;
  let posFrame = 0;
  let toastTimer = null;
  const cache = new Map(); // `${title}\0${text}` -> last successful reply

  loadSettings();

  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  document.addEventListener('input', onInput, true);
  window.addEventListener('scroll', schedulePosition, { capture: true, passive: true });
  window.addEventListener('resize', schedulePosition, { passive: true });
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'trigger-refine') onShortcut();
    });
  } catch {
    // extension context gone (extension reloaded); nothing to do
  }

  // ---------------------------------------------------------------------------
  // Settings (only the non-secret bits this script needs)

  function loadSettings() {
    const apply = (s) => {
      if (!s) return;
      settings.shortcutAnyField = s.shortcutAnyField !== false;
      settings.maxChars = Number(s.maxChars) || 200;
    };
    try {
      chrome.storage.local.get('settings').then(({ settings: s }) => apply(s)).catch(() => {});
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.settings) apply(changes.settings.newValue);
      });
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------------------
  // Field detection

  function isTextField(el) {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && /^(text|search|)$/i.test(el.getAttribute('type') || '');
  }

  // For the "shortcut works on any text field" option: free-text fields only,
  // not Odoo's date / number / many2one inputs or the search bar.
  function isFreeTextField(el) {
    if (!isTextField(el)) return false;
    if (el.closest('.o_searchview, .o-autocomplete, [role="combobox"]') || el.getAttribute('role') === 'combobox') return false;
    const widget = el.closest('.o_field_widget');
    return !widget || widget.matches('.o_field_char, .o_field_text');
  }

  function isTimesheetDescription(el) {
    if (!isTextField(el)) return false;
    const widget = el.closest('.o_field_widget[name="name"]');
    if (!widget) return false;
    if (widget.closest('[name="timesheet_ids"]')) return true; // task / ticket form, Timesheets tab
    if (widget.closest('.o_timesheet_inline_form')) return true; // timer form (timesheet_grid)
    // Timesheets app list or form: the same record also has a "Time Spent" field.
    const record = widget.closest(RECORD_SEL);
    if (!record) return false;
    return [...record.querySelectorAll('[name="unit_amount"]')].some((f) => f.closest(RECORD_SEL) === record);
  }

  function taskTitle(field) {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const valueOf = (el) => clean(el ? (el.value ?? el.textContent) : '');
    let title = '';
    const form = field.closest('[name="timesheet_ids"]')?.closest('.o_form_view');
    if (form) {
      title = valueOf(form.querySelector(
        '.o_task_name textarea, .o_task_name input, .oe_title [name="name"] textarea, .oe_title [name="name"] input, h1 [name="name"] textarea, h1 [name="name"] input',
      ));
    }
    if (!title) {
      const cell = field.closest(RECORD_SEL)?.querySelector('[name="task_id"]');
      title = valueOf(cell?.querySelector('input') || cell);
    }
    if (!title && form) title = valueOf(document.querySelector('.o_last_breadcrumb_item'));
    return title.slice(0, 150);
  }

  // ---------------------------------------------------------------------------
  // Event handlers

  const pathOf = (ev) => ev.composedPath();
  const inUi = (ev) => !!ui && pathOf(ev).includes(ui.host);
  const swallow = (ev) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  function onPointerDown(ev) {
    if (inUi(ev)) {
      ev.stopImmediatePropagation();
      return;
    }
    // A press anywhere else (except in the field itself) closes the panel.
    if (session && !pathOf(ev).includes(session.field)) closePanel(false);
  }

  function onMouseDown(ev) {
    if (!inUi(ev)) return;
    ev.stopImmediatePropagation();
    // Keep focus in the Odoo field, except when clicking into the editable suggestion.
    if (!(pathOf(ev)[0] instanceof HTMLTextAreaElement)) ev.preventDefault();
  }

  function onClick(ev) {
    if (!inUi(ev)) return;
    // Odoo's editable list would otherwise treat this as a click outside the
    // row and leave edit mode.
    ev.stopImmediatePropagation();
    const target = pathOf(ev).find((n) => n instanceof Element && n.dataset && n.dataset.action);
    if (target) {
      ev.preventDefault();
      runAction(target.dataset.action);
    }
  }

  function onKeyDown(ev) {
    if (!session) return;
    const fromUi = inUi(ev);
    const fromField = !fromUi && pathOf(ev)[0] === session.field;
    if (ev.key === 'Escape') {
      // The panel is the topmost layer, so Escape closes it first, wherever
      // focus is. Swallow it: in an editable list Escape would also leave or
      // discard the row.
      swallow(ev);
      closePanel(fromUi || fromField);
      return;
    }
    if (!fromUi && !fromField) return;
    if (ev.key === 'Enter' && !ev.isComposing && !ev.altKey && !ev.shiftKey && session.state === 'ready') {
      swallow(ev);
      accept();
      return;
    }
    if (fromUi) {
      if (ev.key === 'Enter') ev.preventDefault(); // the description is a single line
      ev.stopImmediatePropagation(); // keep typing in the panel away from Odoo's hotkeys
    }
  }

  function onFocusIn(ev) {
    if (inUi(ev)) return;
    const el = pathOf(ev)[0];
    if (session && el !== session.field) closePanel(false);
    if (isTimesheetDescription(el)) {
      activeField = el;
      updateChip();
    } else {
      activeField = null;
      hideChip();
    }
  }

  function onFocusOut(ev) {
    if (inUi(ev) || pathOf(ev)[0] !== activeField) return;
    if (ui && ev.relatedTarget === ui.host) return; // moving into the panel
    hideChip(); // focusin shows it again when the field gets focus back
  }

  function onInput(ev) {
    if (ownInput) return;
    const el = pathOf(ev)[0];
    if (session && el === session.field) closePanel(false); // text changed: suggestion is stale
    if (el === activeField) updateChip();
  }

  function onShortcut() {
    let el = document.activeElement;
    if (ui && el === ui.host) {
      if (session?.state === 'ready') accept();
      return;
    }
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (isTimesheetDescription(el) || (settings.shortcutAnyField && isFreeTextField(el))) {
      activeField = el;
      startRefine(el);
    } else {
      toast('Click into a timesheet description first.');
    }
  }

  function runAction(action) {
    switch (action) {
      case 'refine':
        if (activeField) startRefine(activeField);
        break;
      case 'accept':
        accept();
        break;
      case 'copy': {
        const text = singleLine(ui.sugg.value);
        closePanel(true);
        copyText(text).then((ok) => toast(ok ? 'Copied.' : 'Could not copy to the clipboard.'));
        break;
      }
      case 'retry':
        if (session) startRefine(session.field, { retry: session.state === 'ready' });
        break;
      case 'cancel':
      case 'dismiss':
        closePanel(true);
        break;
      case 'settings':
        try {
          chrome.runtime.sendMessage({ type: 'open-options' });
        } catch {
          toast('The extension was updated. Reload this page first.');
        }
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Refine flow

  function startRefine(field, { retry = false } = {}) {
    const text = field.value.trim();
    if (!text) {
      toast('Type a rough description first.');
      return;
    }
    const previous = retry && session?.field === field ? session.suggestion : undefined;
    const title = taskTitle(field);
    const key = `${title}\u0000${text}`;
    closePanel(false);
    hideChip();
    session = { field, text, title, key, state: 'loading', suggestion: '', meta: null, error: null, port: null };
    const hit = !retry && cache.get(key);
    if (hit) {
      Object.assign(session, { state: 'ready', suggestion: hit.text, meta: hit });
      render();
      return;
    }
    render();
    request(session, previous);
  }

  function request(s, previous) {
    let port;
    try {
      port = chrome.runtime.connect({ name: 'refine' });
    } catch {
      fail(s, { message: 'The extension was updated. Reload this page (F5) and try again.', code: 'reload' });
      return;
    }
    s.port = port;
    port.onMessage.addListener((msg) => {
      if (session !== s) return;
      s.port = null;
      try {
        port.disconnect();
      } catch {
        // already closed
      }
      if (msg?.ok) {
        Object.assign(s, { state: 'ready', suggestion: msg.text, meta: msg });
        cache.set(s.key, msg);
        if (cache.size > 50) cache.delete(cache.keys().next().value);
      } else {
        Object.assign(s, { state: 'error', error: msg?.error || { message: 'Unknown error.' } });
      }
      render();
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (session === s && s.port === port) {
        fail(s, { message: 'Lost contact with the extension. Reload this page and try again.', code: 'reload' });
      }
    });
    port.postMessage({ type: 'refine', text: s.text, taskTitle: s.title, previous });
  }

  function fail(s, error) {
    Object.assign(s, { state: 'error', error, port: null });
    render();
  }

  function accept() {
    const s = session;
    if (!s || s.state !== 'ready') return;
    const text = singleLine(ui.sugg.value);
    if (!text) return;
    closePanel(false);
    if (!s.field.isConnected) {
      copyText(text).then((ok) => toast(ok
        ? 'The field was closed, so the suggestion was copied instead. Paste it with Ctrl+V.'
        : 'The field was closed and copying failed.'));
      return;
    }
    writeField(s.field, text);
    toast('Replaced. Press Ctrl+Z to get your text back.');
  }

  function writeField(field, text) {
    ownInput = true;
    try {
      field.focus();
      field.select();
      // insertText fires a real `input` event and keeps the browser's undo stack.
      const ok = document.execCommand('insertText', false, text);
      if (!ok || field.value !== text) {
        const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // Odoo commits the value to the record on `change`.
      field.dispatchEvent(new Event('change', { bubbles: true }));
    } finally {
      ownInput = false;
    }
    updateChip();
  }

  function closePanel(refocus) {
    const s = session;
    if (!s) return;
    session = null;
    if (s.port) {
      try {
        s.port.disconnect();
      } catch {
        // already closed
      }
    }
    if (ui) ui.panel.hidden = true;
    if (refocus && s.field.isConnected) s.field.focus();
    updateChip();
  }

  // ---------------------------------------------------------------------------
  // UI

  const SPARKLE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.5l2.4 8.1 8.1 2.4-8.1 2.4-2.4 8.1-2.4-8.1L1.5 12l8.1-2.4z"/></svg>';

  const CSS = `
    :host {
      --bg: #ffffff; --fg: #1f2328; --muted: #6b7280; --border: #d8dadd;
      --soft: #f6f3f5; --accent: #714b67; --accent-fg: #ffffff; --danger: #b42318;
      --shadow: 0 10px 30px rgba(0, 0, 0, .18), 0 2px 6px rgba(0, 0, 0, .08);
    }
    :host([data-theme="dark"]) {
      --bg: #262a36; --fg: #e6e7eb; --muted: #9aa0aa; --border: #3b4050;
      --soft: #2f3443; --accent: #a8789c; --danger: #ff8a80;
      --shadow: 0 10px 30px rgba(0, 0, 0, .55);
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .chip, .panel, .toast { font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, Ubuntu, sans-serif; color: var(--fg); }
    svg { width: 14px; height: 14px; fill: currentColor; flex: none; }
    .chip {
      position: fixed; left: 0; top: 0; width: ${CHIP_SIZE}px; height: ${CHIP_SIZE}px; padding: 0;
      display: flex; align-items: center; justify-content: center;
      border: 0; border-radius: 6px; background: var(--accent); color: #fff; cursor: pointer;
      opacity: .82; box-shadow: 0 1px 3px rgba(0, 0, 0, .25); transition: opacity .12s;
    }
    .chip:hover { opacity: 1; }
    .panel {
      position: fixed; left: 0; top: 0; display: flex; flex-direction: column; gap: 8px;
      padding: 10px 12px; background: var(--bg); border: 1px solid var(--border);
      border-radius: 10px; box-shadow: var(--shadow);
    }
    .hd { display: flex; align-items: center; gap: 6px; }
    .hd svg { color: var(--accent); }
    .title { font-weight: 600; }
    .meta { margin-left: auto; color: var(--muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 60%; }
    .x { border: 0; background: none; color: var(--muted); font-size: 18px; line-height: 1; cursor: pointer; padding: 0 2px; }
    .x:hover { color: var(--fg); }
    .loading { display: flex; align-items: center; gap: 8px; color: var(--muted); padding: 4px 0; }
    .spinner { width: 14px; height: 14px; border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .sugg {
      width: 100%; min-height: 34px; resize: none; overflow: hidden; padding: 6px 8px;
      font: inherit; color: var(--fg); background: var(--soft);
      border: 1px solid var(--border); border-radius: 6px;
    }
    .sugg:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
    .err { color: var(--danger); }
    .orig { color: var(--muted); font-size: 12px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .orig b { font-weight: 600; }
    .ft { display: flex; align-items: center; gap: 6px; }
    .count { margin-right: auto; color: var(--muted); font-size: 11px; }
    .count.over { color: var(--danger); }
    .btn {
      font: inherit; font-size: 12px; padding: 4px 10px; cursor: pointer;
      color: var(--fg); background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
    }
    .btn:hover { background: var(--soft); }
    .btn.primary { color: var(--accent-fg); background: var(--accent); border-color: var(--accent); }
    .btn.primary:hover { filter: brightness(1.08); }
    .panel:not([data-state="loading"]) .loading,
    .panel:not([data-state="loading"]) [data-action="cancel"],
    .panel[data-state="loading"] [data-action="retry"],
    .panel:not([data-state="ready"]) .sugg,
    .panel:not([data-state="ready"]) .count,
    .panel:not([data-state="ready"]) [data-action="copy"],
    .panel:not([data-state="ready"]) [data-action="accept"],
    .panel:not([data-state="error"]) .err,
    .panel:not([data-state="error"]) [data-action="settings"] { display: none; }
    .toast {
      position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
      max-width: min(520px, calc(100vw - 32px)); padding: 8px 14px; border-radius: 8px;
      background: #1f2328; color: #fff; font-size: 12.5px; box-shadow: var(--shadow);
    }
  `;

  const HTML = `
    <button class="chip" data-action="refine" title="Polish this description (keyboard: Ctrl+Shift+K)" aria-label="Polish this description" hidden>${SPARKLE}</button>
    <div class="panel" role="dialog" aria-label="Suggested timesheet description" hidden>
      <div class="hd">${SPARKLE}<span class="title">Suggestion</span><span class="meta"></span>
        <button class="x" data-action="dismiss" title="Dismiss (Esc)" aria-label="Dismiss">×</button></div>
      <div class="loading"><span class="spinner"></span>Polishing your description…</div>
      <textarea class="sugg" rows="1" spellcheck="true" aria-label="Suggested description (you can edit it)"></textarea>
      <div class="err" role="alert"></div>
      <div class="orig"><b>Yours:</b> <span class="orig-text"></span></div>
      <div class="ft">
        <span class="count"></span>
        <button class="btn" data-action="cancel">Cancel</button>
        <button class="btn" data-action="settings">Settings</button>
        <button class="btn" data-action="retry" title="Get another version">Retry</button>
        <button class="btn" data-action="copy">Copy</button>
        <button class="btn primary" data-action="accept" title="Replace your text (Enter)">Accept ⏎</button>
      </div>
    </div>
    <div class="toast" role="status" hidden></div>
  `;

  function ensureUi() {
    if (ui) return ui;
    const host = document.createElement('odoo-timesheet-refiner');
    host.setAttribute('data-list-ignore-click', ''); // Odoo 20+ opt-out, belt and braces
    host.style.cssText = 'all: initial; position: fixed; left: 0; top: 0; width: 0; height: 0; z-index: 2147483000;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>${HTML}`;
    (document.body || document.documentElement).appendChild(host);
    ui = {
      host,
      root,
      chip: root.querySelector('.chip'),
      panel: root.querySelector('.panel'),
      meta: root.querySelector('.meta'),
      sugg: root.querySelector('.sugg'),
      err: root.querySelector('.err'),
      orig: root.querySelector('.orig-text'),
      count: root.querySelector('.count'),
      toast: root.querySelector('.toast'),
    };
    ui.sugg.addEventListener('input', () => {
      autoGrow();
      updateCount();
    });
    return ui;
  }

  function render() {
    const s = session;
    if (!s) return;
    const u = ensureUi();
    applyTheme();
    u.panel.dataset.state = s.state;
    u.orig.textContent = s.text;
    u.meta.textContent = s.state === 'ready' && s.meta ? `${s.meta.providerLabel} · ${s.meta.model}` : '';
    if (s.state === 'ready') {
      u.sugg.value = s.suggestion;
      updateCount();
    }
    if (s.state === 'error') u.err.textContent = s.error.message;
    u.panel.querySelector('[data-action="settings"]').hidden = s.state === 'error' && !ERROR_SETTINGS_CODES.has(s.error.code);
    u.panel.hidden = false;
    if (s.state === 'ready') autoGrow();
    positionPanel();
    startWatch();
  }

  function autoGrow() {
    const ta = ui.sugg;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
    positionPanel();
  }

  function updateCount() {
    const len = singleLine(ui.sugg.value).length;
    ui.count.textContent = `${len}/${settings.maxChars}`;
    ui.count.classList.toggle('over', len > settings.maxChars);
  }

  function updateChip() {
    const show = activeField && activeField.isConnected && !session && activeField.value.trim().length >= MIN_CHARS;
    if (!show) return hideChip();
    ensureUi();
    applyTheme();
    ui.chip.hidden = false;
    positionChip();
    startWatch();
  }

  function hideChip() {
    if (ui) ui.chip.hidden = true;
  }

  function positionChip() {
    if (!ui || ui.chip.hidden || !activeField) return;
    const r = activeField.getBoundingClientRect();
    if (!r.width || !r.height) return hideChip();
    // Sit just outside the field, above its top-right corner, so the chip
    // never covers what you're typing. Flip below when there's no room above.
    let top = r.top - CHIP_SIZE - 3;
    if (top < 4) top = r.bottom + 3;
    ui.chip.style.left = `${Math.round(Math.min(r.right - CHIP_SIZE, window.innerWidth - CHIP_SIZE - 4))}px`;
    ui.chip.style.top = `${Math.round(top)}px`;
  }

  function positionPanel() {
    if (!ui || ui.panel.hidden || !session || !session.field.isConnected) return;
    const r = session.field.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, 380), 560, vw - 16);
    ui.panel.style.width = `${width}px`;
    const h = ui.panel.offsetHeight;
    const left = Math.min(Math.max(8, r.left), vw - width - 8);
    let top = r.bottom + 6;
    if (top + h > vh - 8 && r.top - h - 6 >= 8) top = r.top - h - 6;
    top = Math.max(8, Math.min(top, vh - h - 8));
    ui.panel.style.left = `${Math.round(left)}px`;
    ui.panel.style.top = `${Math.round(top)}px`;
  }

  function schedulePosition() {
    if (!ui || posFrame) return;
    posFrame = requestAnimationFrame(() => {
      posFrame = 0;
      positionChip();
      positionPanel();
    });
  }

  // While anything is visible, follow layout shifts and notice fields that
  // Odoo removed (row saved, dialog closed).
  function startWatch() {
    if (watchTimer) return;
    watchTimer = setInterval(() => {
      if (activeField && !activeField.isConnected) {
        activeField = null;
        hideChip();
      }
      schedulePosition();
      if (!ui || (ui.chip.hidden && ui.panel.hidden)) {
        clearInterval(watchTimer);
        watchTimer = null;
      }
    }, 400);
  }

  function applyTheme() {
    const bg = getComputedStyle(document.body || document.documentElement).backgroundColor;
    const parts = (bg.match(/[\d.]+/g) || []).map(Number);
    const visible = parts.length >= 3 && (parts.length < 4 || parts[3] > 0);
    const dark = visible && 0.299 * parts[0] + 0.587 * parts[1] + 0.114 * parts[2] < 128;
    ui.host.dataset.theme = dark ? 'dark' : 'light';
  }

  function toast(message) {
    ensureUi();
    ui.toast.textContent = message;
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toast.hidden = true;
    }, 2800);
  }

  // ---------------------------------------------------------------------------
  // Helpers

  function singleLine(s) {
    return String(s || '').replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position: fixed; opacity: 0; pointer-events: none;';
      ensureUi().root.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }
})();
