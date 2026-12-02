# Odoo Timesheet Refiner

A small Chrome extension that turns rough Odoo timesheet notes into clear, professional descriptions, without copy-pasting into a chat.

Type your rough note in a timesheet **Description** field, then click the ✨ chip just above the field's top-right corner (it appears once the note is 50+ characters) or press **Ctrl+Shift+K**. A suggestion appears under the field. Leading tags such as `[DEV]`, `[FIX]`, `[MIG]` or `[Analysis]` are always kept as you wrote them.


| Action | How |
|---|---|
| Accept (replace your text) | **Enter** or the *Accept* button. **Ctrl+Z** brings your text back. |
| Edit before accepting | Click into the suggestion and type |
| Copy | *Copy* button |
| Another version | *Retry* |
| Dismiss | **Esc**, the × button, or click elsewhere |

It works in:
- the **Timesheets** tab of a task (or helpdesk ticket);
- the Timesheets app list and form views;
- the timer form.

With the "any field" option on, the shortcut also works in any other text field on your Odoo sites.

## Install (load unpacked)

1. Open `chrome://extensions` and switch on **Developer mode** (top right).
2. Click **Load unpacked** and select this folder.
3. The settings page opens. Add at least one free API key:
   - **Gemini:** <https://aistudio.google.com/apikey>
   - **Groq:** <https://console.groq.com/keys>
4. Press **Test** next to the model to check the key. Then click **Save**.
5. Reload any Odoo tab that was already open.

To open settings later, click the extension's toolbar icon. After you edit the code, press the reload icon on the extension's card in `chrome://extensions` and reload your Odoo tabs.

## Settings

- **Provider and model.** Groq (default provider, model `openai/gpt-oss-120b`) or Gemini (default model `gemini-flash-latest`). Free-tier model names change often, so use **Test** to list what your key can use.
- **Fallback.** If the chosen provider is rate-limited or down, the other one is tried once, if it has a key.
- **Writing style.**
  - Maximum length.
  - Free-form style notes.
  - Up to three example pairs (rough → polished). Examples are the most effective way to get your own wording. When you leave them empty, three built-in examples are used.
- **Where it runs.** `*.odoo.com`, `localhost` and `127.0.0.1` are always included. Add other Odoo addresses, such as `mycompany.odoo.sh`, and Chrome asks for access to each.
- **Shortcut.** Change it at `chrome://extensions/shortcuts`.

## Privacy

API keys are stored in `chrome.storage.local` (this browser profile only, not synced). They are only used by the extension's background worker, never by the Odoo page.

What gets sent to the provider:
- your rough note;
- the task title, as context;
- your style notes and examples.

On **free tiers, providers may use prompts to improve their products** (Google says so for unpaid Gemini use). Don't put confidential client information in notes you refine.

## How it works

```
manifest.json        MV3 manifest (content script on Odoo hosts, shortcut, settings page)
src/content.js       finds description fields, ✨ chip, floating panel (Shadow DOM), writes text back
src/background.js    service worker: runs LLM requests, shortcut, extra-host registration
src/llm.js           providers (OpenAI-compatible endpoints), prompt, output cleanup, errors
src/options.*        settings page
```

Two Odoo details the content script handles:
- **Saving the text.** Odoo only keeps a field value after real `input` and `change` events, so accepted text is inserted with `execCommand('insertText')`, then a `change` event is sent. That is also why Ctrl+Z works.
- **Keeping the row in edit mode.** Editable lists leave edit mode on any click outside the row. The content script loads before Odoo's own JavaScript and stops panel clicks from reaching Odoo's handler, so the row stays in edit mode.

## Troubleshooting

- **No ✨ chip.**
  - The chip shows once the field holds at least 50 characters. For shorter notes, use the shortcut.
  - If the field is somewhere the extension doesn't recognise, use the shortcut; with the "any field" option on, it works in any text field.
  - Reload the Odoo tab after installing or updating the extension.
- **"rejected the API key".** Re-copy the key into Settings and press **Test**.
- **"rate limit reached".** Free-tier limit. Wait a bit, or add a key for the other provider and turn on fallback.
- **"doesn't offer the model".** The default model was renamed or retired. Press **Test** and pick one from the list.
