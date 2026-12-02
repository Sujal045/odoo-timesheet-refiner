// LLM layer shared by the service worker and the options page.
// Both providers expose an OpenAI-style /chat/completions endpoint, so one
// small fetch client covers them; adding another compatible provider is one
// more entry in PROVIDERS.

export const PROVIDERS = {
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-3.5-flash-lite',
    keyUrl: 'https://aistudio.google.com/apikey',
    maxTokensParam: 'max_tokens',
    // hide image / audio / embedding models from the model picker
    modelFilter: (id) => /gemini|gemma/.test(id) && !/embed|image|tts|live|transcribe|audio|robotics|computer-use|aqa/.test(id),
  },
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1/',
    defaultModel: 'openai/gpt-oss-120b',
    keyUrl: 'https://console.groq.com/keys',
    maxTokensParam: 'max_completion_tokens',
    modelFilter: (id) => !/whisper|guard|tts|playai|orpheus|distil/.test(id),
  },
};

export const DEFAULT_SETTINGS = {
  provider: 'gemini',
  keys: { gemini: '', groq: '' },
  models: { gemini: '', groq: '' }, // '' means "use the provider default"
  maxChars: 200,
  styleNotes: '',
  examples: [
    { rough: '', polished: '' },
    { rough: '', polished: '' },
    { rough: '', polished: '' },
  ],
  extraHosts: [],
  shortcutAnyField: true,
  fallback: true,
};

const TIMEOUT_MS = 20000;

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return mergeSettings(settings);
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings: mergeSettings(settings) });
}

export function mergeSettings(stored) {
  const s = stored || {};
  const d = DEFAULT_SETTINGS;
  return {
    ...d,
    ...s,
    keys: { ...d.keys, ...(s.keys || {}) },
    models: { ...d.models, ...(s.models || {}) },
    examples: d.examples.map((e, i) => ({ ...e, ...((s.examples || [])[i] || {}) })),
    extraHosts: Array.isArray(s.extraHosts) ? s.extraHosts : [],
  };
}

// "mycompany.odoo.sh" / "https://erp.example.com:8069" -> "https://erp.example.com/*"
export function hostToMatchPattern(host) {
  const raw = String(host || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!/^https?:$/.test(url.protocol)) return null;
    return `${url.protocol}//${url.hostname}/*`; // match patterns ignore ports
  } catch {
    return null;
  }
}

export function modelFor(settings, provider) {
  return (settings.models[provider] || '').trim() || PROVIDERS[provider].defaultModel;
}

export class LlmError extends Error {
  constructor(message, { code = 'unknown', status, retryAfter } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
  toJSON() {
    return { message: this.message, code: this.code, status: this.status, retryAfter: this.retryAfter };
  }
}

// ---------------------------------------------------------------------------
// Prompt

export function buildMessages({ text, taskTitle, previous, settings }) {
  const maxChars = Number(settings.maxChars) || DEFAULT_SETTINGS.maxChars;
  const system = [
    'You polish timesheet descriptions for a software developer.',
    'Rewrite the rough note into a clear, professional, concise timesheet description.',
    '',
    'Rules:',
    '- Keep every fact and technical token exactly as written: task, ticket and PR numbers, module, model, field and function names, versions, URLs, people and customer names.',
    '- Never add work, results or details that are not in the note. If the note is vague, stay vague.',
    '- Start with an action verb in the past tense (for example "Fixed", "Implemented", "Investigated", "Reviewed", "Discussed").',
    '- Fix spelling and grammar and remove filler words.',
    '- Write in the same language as the note.',
    '- If the note lists several activities, keep them all and join them on one line separated by "; ".',
    '- The task title, when given, is context only: do not repeat it unless the note refers to it.',
    `- Output a single line of plain text of at most ${maxChars} characters: no line breaks, no markdown, no bullet points, no surrounding quotes, no preamble or explanation.`,
  ];
  const notes = (settings.styleNotes || '').trim();
  if (notes) system.push('', 'Additional style preferences from the user (follow them unless they conflict with the rules above):', notes);

  const messages = [{ role: 'system', content: system.join('\n') }];
  for (const ex of settings.examples || []) {
    if (ex.rough?.trim() && ex.polished?.trim()) {
      messages.push({ role: 'user', content: formatNote(ex.rough.trim()) });
      messages.push({ role: 'assistant', content: ex.polished.trim() });
    }
  }
  let content = formatNote(text, taskTitle);
  if (previous) content += `\n\nYour previous suggestion was: ${previous}\nWrite a different variant that still follows all the rules.`;
  messages.push({ role: 'user', content });
  return messages;
}

function formatNote(note, taskTitle) {
  return (taskTitle ? `Task title: ${taskTitle}\n` : '') + `Rough note: ${note}`;
}

export function cleanOutput(raw) {
  let t = String(raw || '');
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, ''); // models that inline their reasoning
  t = t.replace(/^\s*(?:here(?:'s| is)[^:\n]*|(?:polished|refined|rewritten|improved)(?: [a-z]+)?):\s*/i, '');
  t = t.replace(/[\r\n]+/g, ' ');
  t = t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1');
  t = t.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
  t = t.replace(/\s{2,}/g, ' ').trim();
  const quoted = t.match(/^(["'“‘«])([\s\S]+)(["'”’»])$/);
  if (quoted) t = quoted[2].trim();
  return t;
}

// ---------------------------------------------------------------------------
// HTTP client

// Reasoning models spend tokens "thinking" before answering. For a one-line
// rewrite we keep that to the minimum each provider allows.
function reasoningParams(provider, model) {
  const m = model.toLowerCase();
  if (provider === 'groq' && m.includes('gpt-oss')) return { reasoning_effort: 'low', include_reasoning: false };
  if (provider === 'gemini') {
    if (/gemini-2\.5/.test(m)) return { reasoning_effort: 'none' };
    if (/gemini-(\d|flash|pro)/.test(m)) return { reasoning_effort: 'minimal' };
  }
  return {};
}

export async function chatComplete({ provider, apiKey, model, messages, temperature = 0.3, maxTokens = 1024, signal }) {
  const preset = PROVIDERS[provider];
  const extra = reasoningParams(provider, model);
  const body = { model, messages, temperature, [preset.maxTokensParam]: maxTokens, ...extra };

  let res = await post(preset, apiKey, 'chat/completions', body, signal);
  if (res.status === 400 && Object.keys(extra).length) {
    // A model picked by hand may not accept the reasoning knobs: retry once without them.
    const msg = await errorMessage(res.clone());
    if (/reason|thinking|include_reasoning/i.test(msg)) {
      for (const k of Object.keys(extra)) delete body[k];
      res = await post(preset, apiKey, 'chat/completions', body, signal);
    }
  }
  if (!res.ok) throw await toLlmError(res, preset, model);

  const data = await res.json();
  const choice = data.choices?.[0];
  const content = typeof choice?.message?.content === 'string'
    ? choice.message.content
    : (choice?.message?.content || []).map((p) => p.text || '').join('');
  const text = cleanOutput(content);
  if (!text) {
    if (choice?.finish_reason === 'length') {
      throw new LlmError(`${preset.label} (${model}) ran out of tokens before answering. Pick another model in Settings.`, { code: 'empty' });
    }
    throw new LlmError(`${preset.label} returned an empty answer. Try again or pick another model.`, { code: 'empty' });
  }
  return text;
}

export async function listModels({ provider, apiKey, signal }) {
  const preset = PROVIDERS[provider];
  const res = await fetchWithTimeout(preset.baseUrl + 'models', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  }, preset);
  if (!res.ok) throw await toLlmError(res, preset);
  const data = await res.json();
  return (data.data || [])
    .filter((m) => m.active !== false)
    .map((m) => String(m.id).replace(/^models\//, ''))
    .filter(preset.modelFilter)
    .sort();
}

function post(preset, apiKey, path, body, signal) {
  return fetchWithTimeout(preset.baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  }, preset);
}

async function fetchWithTimeout(url, init, preset) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (init.signal?.aborted) throw new LlmError('Cancelled.', { code: 'cancelled' });
    if (timeout.aborted) throw new LlmError(`${preset.label} did not answer within ${TIMEOUT_MS / 1000} s.`, { code: 'timeout' });
    throw new LlmError(`Could not reach ${preset.label}. Check your connection.`, { code: 'network' });
  }
}

async function errorMessage(res) {
  try {
    const raw = await res.text();
    try {
      let data = JSON.parse(raw);
      if (Array.isArray(data)) data = data[0];
      return data?.error?.message || data?.message || raw;
    } catch {
      return raw;
    }
  } catch {
    return '';
  }
}

async function toLlmError(res, preset, model) {
  const msg = (await errorMessage(res)).slice(0, 300);
  const status = res.status;
  if (status === 401 || status === 403 || /api[ _-]?key/i.test(msg)) {
    return new LlmError(`${preset.label} rejected the API key. Check it in Settings.`, { code: 'auth', status });
  }
  if (status === 429) {
    let retryAfter = Number(res.headers.get('retry-after')) || undefined;
    const m = msg.match(/retry (?:in|after) ([\d.]+)\s*s/i) || msg.match(/"retryDelay":\s*"([\d.]+)s"/);
    if (!retryAfter && m) retryAfter = Math.ceil(Number(m[1]));
    const wait = retryAfter ? ` Try again in ${retryAfter} s.` : ' Try again in a moment.';
    return new LlmError(`${preset.label} rate limit reached.${wait}`, { code: 'rate_limit', status, retryAfter });
  }
  if (status === 404 || /model.*(not found|does not exist|decommissioned|not supported)/i.test(msg)) {
    return new LlmError(`${preset.label} doesn't offer the model "${model}". Pick another one in Settings.`, { code: 'model', status });
  }
  if (status >= 500) {
    return new LlmError(`${preset.label} is having trouble (HTTP ${status}). Try again.`, { code: 'server', status });
  }
  return new LlmError(`${preset.label} error (HTTP ${status}): ${msg || res.statusText}`, { code: 'http', status });
}

// ---------------------------------------------------------------------------
// High-level entry point: pick provider(s), build the prompt, call, clean up.

const FALLBACK_CODES = new Set(['rate_limit', 'server', 'timeout', 'network']);

export async function refine({ text, taskTitle, previous }, settings, signal) {
  const providers = [settings.provider, ...Object.keys(PROVIDERS).filter((p) => p !== settings.provider)]
    .filter((p) => (settings.keys[p] || '').trim());
  if (!providers.length) {
    throw new LlmError('No API key yet. Open Settings and add a Gemini or Groq key.', { code: 'no_key' });
  }
  const candidates = settings.fallback ? providers : providers.slice(0, 1);
  const messages = buildMessages({ text, taskTitle, previous, settings });

  let lastError;
  for (const provider of candidates) {
    const model = modelFor(settings, provider);
    try {
      const out = await chatComplete({
        provider,
        apiKey: settings.keys[provider].trim(),
        model,
        messages,
        temperature: previous ? 0.8 : 0.3,
        signal,
      });
      return { text: out, provider, providerLabel: PROVIDERS[provider].label, model };
    } catch (err) {
      lastError = err;
      if (!(err instanceof LlmError) || !FALLBACK_CODES.has(err.code)) break;
    }
  }
  throw lastError;
}
