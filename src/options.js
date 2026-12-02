import {
  PROVIDERS,
  buildMessages,
  chatComplete,
  keepTags,
  getSettings,
  hostToMatchPattern,
  listModels,
  saveSettings,
} from './llm.js';

const $ = (sel) => document.querySelector(sel);
const form = $('#form');
const SAMPLE_NOTE = '[FIX] grid totals wrong when uom is days, was rounding twice. added test + reviewed PR from colleague';
const SAMPLE_TITLE = 'Timesheet grid: wrong totals';
let saved;
let statusTimer;

init();

async function init() {
  const examples = $('#examples');
  for (let i = 0; i < 3; i++) {
    const hint = i === 0;
    examples.insertAdjacentHTML('beforeend', `
      <div class="example">
        <textarea rows="2" data-ex="${i}" data-kind="rough" aria-label="Example ${i + 1}: rough note"
          placeholder="${hint ? 'Rough: fixed tz bug in grid, added test' : 'Rough note'}"></textarea>
        <textarea rows="2" data-ex="${i}" data-kind="polished" aria-label="Example ${i + 1}: polished version"
          placeholder="${hint ? 'Polished: Fixed a timezone bug in the timesheet grid view and added a regression test.' : 'Polished version'}"></textarea>
      </div>`);
  }

  saved = await getSettings();
  fill(saved);

  form.addEventListener('change', (ev) => {
    if (ev.target.name === 'provider') showProvider(ev.target.value);
  });
  form.addEventListener('submit', onSave);
  document.querySelectorAll('[data-toggle]').forEach((btn) => btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.toggle);
    input.type = input.type === 'password' ? 'text' : 'password';
    btn.textContent = input.type === 'password' ? 'Show' : 'Hide';
  }));
  document.querySelectorAll('[data-test]').forEach((btn) => btn.addEventListener('click', () => runTest(btn.dataset.test, btn)));
  $('#edit-shortcut').addEventListener('click', (ev) => {
    ev.preventDefault();
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  const commands = await chrome.commands.getAll();
  const shortcut = commands.find((c) => c.name === 'refine-timesheet')?.shortcut;
  $('#shortcut').textContent = shortcut || 'not set';
}

function fill(s) {
  form.querySelector(`input[name="provider"][value="${s.provider}"]`).checked = true;
  showProvider(s.provider);
  for (const p of Object.keys(PROVIDERS)) {
    $(`#key-${p}`).value = s.keys[p] || '';
    const model = $(`#model-${p}`);
    model.value = s.models[p] || '';
    model.placeholder = `${PROVIDERS[p].defaultModel} (default)`;
  }
  $('#fallback').checked = !!s.fallback;
  $('#max-chars').value = s.maxChars;
  $('#style-notes').value = s.styleNotes;
  s.examples.forEach((ex, i) => {
    form.querySelector(`[data-ex="${i}"][data-kind="rough"]`).value = ex.rough;
    form.querySelector(`[data-ex="${i}"][data-kind="polished"]`).value = ex.polished;
  });
  $('#extra-hosts').value = s.extraHosts.join('\n');
  $('#shortcut-any').checked = !!s.shortcutAnyField;
}

function read() {
  const keys = {};
  const models = {};
  for (const p of Object.keys(PROVIDERS)) {
    keys[p] = $(`#key-${p}`).value.trim();
    models[p] = $(`#model-${p}`).value.trim();
  }
  const maxChars = Math.min(1000, Math.max(60, Number($('#max-chars').value) || 200));
  return {
    provider: form.querySelector('input[name="provider"]:checked')?.value || 'gemini',
    keys,
    models,
    fallback: $('#fallback').checked,
    maxChars,
    styleNotes: $('#style-notes').value.trim(),
    examples: [0, 1, 2].map((i) => ({
      rough: form.querySelector(`[data-ex="${i}"][data-kind="rough"]`).value.trim(),
      polished: form.querySelector(`[data-ex="${i}"][data-kind="polished"]`).value.trim(),
    })),
    extraHosts: $('#extra-hosts').value.split('\n').map((h) => h.trim()).filter(Boolean),
    shortcutAnyField: $('#shortcut-any').checked,
  };
}

function showProvider(provider) {
  document.querySelectorAll('.provider').forEach((el) => {
    el.hidden = el.dataset.provider !== provider;
  });
}

async function onSave(ev) {
  ev.preventDefault();
  const next = read();
  const invalid = next.extraHosts.filter((h) => !hostToMatchPattern(h));
  if (invalid.length) {
    setStatus(`Not a valid address: ${invalid.join(', ')}`, 'error');
    return;
  }
  const patterns = [...new Set(next.extraHosts.map(hostToMatchPattern))];
  // Ask for host access first, while the click still counts as a user gesture.
  let granted = true;
  if (patterns.length) {
    try {
      granted = await chrome.permissions.request({ origins: patterns });
    } catch (err) {
      granted = false;
      console.warn('permission request failed', err);
    }
  }
  const dropped = [...new Set(saved.extraHosts.map(hostToMatchPattern).filter((p) => p && !patterns.includes(p)))];
  if (dropped.length) await chrome.permissions.remove({ origins: dropped }).catch(() => {});

  await saveSettings(next);
  saved = await getSettings();
  setStatus(
    granted ? 'Saved.' : 'Saved, but Chrome access to the extra addresses was not granted.',
    granted ? 'ok' : 'error',
  );
}

async function runTest(provider, btn) {
  const out = form.querySelector(`[data-result="${provider}"]`);
  const show = (text, kind) => {
    out.hidden = false;
    out.className = `result ${kind || ''}`;
    out.textContent = text;
  };
  const apiKey = $(`#key-${provider}`).value.trim();
  if (!apiKey) {
    show('Add an API key first.', 'error');
    return;
  }
  btn.disabled = true;
  show('Testing…');
  try {
    const models = await listModels({ provider, apiKey });
    $(`#models-${provider}`).replaceChildren(...models.map((id) => Object.assign(document.createElement('option'), { value: id })));
    const model = $(`#model-${provider}`).value.trim() || PROVIDERS[provider].defaultModel;
    const started = performance.now();
    const raw = await chatComplete({
      provider,
      apiKey,
      model,
      messages: buildMessages({ text: SAMPLE_NOTE, taskTitle: SAMPLE_TITLE, settings: read() }),
    });
    const text = keepTags(SAMPLE_NOTE, raw);
    const ms = Math.round(performance.now() - started);
    const listed = models.length && !models.includes(model) ? ` Note: "${model}" isn't in the model list for this key.` : '';
    show(`✓ ${model} answered in ${ms} ms (${models.length} models available).${listed}\n“${SAMPLE_NOTE}” →\n“${text}”`, 'ok');
    out.style.whiteSpace = 'pre-line';
  } catch (err) {
    show(err.message || String(err), 'error');
  } finally {
    btn.disabled = false;
  }
}

function setStatus(text, kind) {
  const el = $('#status');
  el.textContent = text;
  el.className = kind || '';
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    el.textContent = '';
  }, 5000);
}
