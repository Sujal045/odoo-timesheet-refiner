// Service worker: runs LLM requests for the content script (API keys never
// enter the Odoo page), forwards the keyboard shortcut, and registers the
// content script on extra Odoo hosts added in Settings.
import { getSettings, hostToMatchPattern, refine, LlmError } from './llm.js';

const EXTRA_SCRIPT_ID = 'extra-odoo-hosts';

// One port per refine request; the content script disconnects it to cancel.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'refine') return;
  const controller = new AbortController();
  let open = true;
  port.onDisconnect.addListener(() => {
    open = false;
    controller.abort();
  });
  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'refine') return;
    let reply;
    try {
      const settings = await getSettings();
      const result = await refine(msg, settings, controller.signal);
      reply = { ok: true, ...result };
    } catch (err) {
      const error = err instanceof LlmError ? err.toJSON() : { message: String(err?.message || err), code: 'unknown' };
      reply = { ok: false, error };
    }
    if (open) {
      try {
        port.postMessage(reply);
      } catch {
        // the tab went away
      }
    }
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'open-options') chrome.runtime.openOptionsPage();
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'refine-timesheet') return;
  const target = tab?.id ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (!target?.id) return;
  try {
    await chrome.tabs.sendMessage(target.id, { type: 'trigger-refine' });
  } catch {
    // no content script on this page (not an Odoo host)
  }
});

// ---------------------------------------------------------------------------
// Extra Odoo hosts (Settings → "Other Odoo addresses")

async function syncExtraHosts() {
  const { extraHosts } = await getSettings();
  const patterns = [...new Set(extraHosts.map(hostToMatchPattern).filter(Boolean))];
  const granted = [];
  for (const origin of patterns) {
    if (await chrome.permissions.contains({ origins: [origin] })) granted.push(origin);
  }
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [EXTRA_SCRIPT_ID] });
  } catch {
    // nothing registered yet
  }
  if (granted.length) {
    await chrome.scripting.registerContentScripts([{
      id: EXTRA_SCRIPT_ID,
      matches: granted,
      js: ['src/content.js'],
      runAt: 'document_start',
      persistAcrossSessions: true,
    }]);
  }
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  syncExtraHosts();
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(syncExtraHosts);
chrome.permissions.onAdded.addListener(syncExtraHosts);
chrome.permissions.onRemoved.addListener(syncExtraHosts);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    const before = JSON.stringify(changes.settings.oldValue?.extraHosts || []);
    const after = JSON.stringify(changes.settings.newValue?.extraHosts || []);
    if (before !== after) syncExtraHosts();
  }
});
