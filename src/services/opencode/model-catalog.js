'use strict';

const OPEN_CODE_PROTOCOLS = Object.freeze({
  CHAT_COMPLETIONS: 'chat-completions',
  RESPONSES: 'responses',
  MESSAGES: 'messages',
});

const MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const DEFAULT_OPEN_CODE_MODEL = 'kimi-k2.7-code';

// Offline labels only, not an entitlement list. Authenticated account config
// supplies the usable Go models and their protocols before any inference.
const MODEL_DEFINITIONS = Object.freeze([
  ['grok-4.7', 'Grok 4.7', OPEN_CODE_PROTOCOLS.RESPONSES],
  ['grok-4.6', 'Grok 4.6', OPEN_CODE_PROTOCOLS.RESPONSES],
  ['gpt-6-luna', 'GPT 6 Luna', OPEN_CODE_PROTOCOLS.RESPONSES],
  ['gpt-5.6-luna', 'GPT 5.6 Luna', OPEN_CODE_PROTOCOLS.RESPONSES],
  ['claude-haiku-5-5', 'Claude Haiku 5.5', OPEN_CODE_PROTOCOLS.MESSAGES],
  ['glm-5.3-flash', 'GLM-5.3-Flash', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['glm-5.3', 'GLM-5.3', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['glm-5.2', 'GLM-5.2', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['glm-5.1', 'GLM-5.1', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['kimi-k3', 'Kimi K3', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['kimi-k2.7-code', 'Kimi K2.7 Code', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['kimi-k2.6', 'Kimi K2.6', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['longcat-2.0', 'LongCat-2.0', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['longcat-2.5-preview-free', 'LongCat 2.5 Preview Free', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['step-5-preview-free', 'Step 5 Preview Free', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['deepseek-v4-pro', 'DeepSeek V4 Pro', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['deepseek-v4-flash', 'DeepSeek V4 Flash', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['deepseek-v4-flash-vision-exp', 'DeepSeek V4 Flash Vision Exp', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS, true],
  ['mimo-v2.6-flash', 'MiMo-V2.6-Flash', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['mimo-v2.6-pro', 'MiMo-V2.6-Pro', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['mimo-v2.5', 'MiMo-V2.5', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['mimo-v2.5-pro', 'MiMo-V2.5-Pro', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['minimax-m3', 'MiniMax M3', OPEN_CODE_PROTOCOLS.MESSAGES],
  ['minimax-m2.7', 'MiniMax M2.7', OPEN_CODE_PROTOCOLS.MESSAGES],
  ['muse-spark-1.3-contributor', 'Muse Spark 1.3 Contributor', OPEN_CODE_PROTOCOLS.RESPONSES],
  ['muse-spark-1.2-contributor', 'Muse Spark 1.2 Contributor', OPEN_CODE_PROTOCOLS.RESPONSES],
  ['qwen3.8-max', 'Qwen3.8 Max', OPEN_CODE_PROTOCOLS.MESSAGES],
  ['qwen3.8-flash', 'Qwen3.8 Flash', OPEN_CODE_PROTOCOLS.MESSAGES],
  ['qwen3.7-plus', 'Qwen3.7 Plus', OPEN_CODE_PROTOCOLS.MESSAGES],
  ['hy4-preview', 'Hy4 preview', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['hy3', 'Hy3', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
  ['space-bunny', 'Space Bunny', OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS],
]);

const OPENCODE_MODEL_PROTOCOLS = Object.freeze(Object.fromEntries(
  MODEL_DEFINITIONS.map(([model, , protocol]) => [model, protocol])
));

function normalizeOpenCodeModel(value) {
  if (typeof value !== 'string') return null;
  let model = value.trim();
  const providerPrefixed = model.toLowerCase().startsWith('opencode-go/');
  if (providerPrefixed) model = model.slice('opencode-go/'.length);
  if (providerPrefixed && model === '') return null;
  if (model === '') return '';
  return MODEL_PATTERN.test(model) ? model : null;
}

function normalizeProtocol(value) {
  const protocol = String(value || '').trim().toLowerCase();
  if (['chat', 'chat-completions', 'chat_completions', 'openai-compatible'].includes(protocol)) {
    return OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS;
  }
  if (['response', 'responses', 'openai-responses'].includes(protocol)) {
    return OPEN_CODE_PROTOCOLS.RESPONSES;
  }
  if (['message', 'messages', 'anthropic', 'anthropic-messages'].includes(protocol)) {
    return OPEN_CODE_PROTOCOLS.MESSAGES;
  }
  return null;
}

function protocolFromEndpoint(value) {
  const endpoint = String(value || '').toLowerCase();
  if (/\/responses\/?(?:$|[?#])/.test(endpoint)) return OPEN_CODE_PROTOCOLS.RESPONSES;
  if (/\/messages\/?(?:$|[?#])/.test(endpoint)) return OPEN_CODE_PROTOCOLS.MESSAGES;
  if (/\/chat\/completions\/?(?:$|[?#])/.test(endpoint)) return OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS;
  return null;
}

function protocolForModel(model, metadata = null) {
  const normalized = normalizeOpenCodeModel(model);
  if (!normalized) return OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS;
  const advertised = metadata && (
    normalizeProtocol(metadata.protocol || metadata.api || metadata.schema || metadata.apiFamily)
    || protocolFromEndpoint(metadata.endpoint || metadata.url || metadata.baseURL || metadata.baseUrl)
  );
  if (advertised) return advertised;
  if (OPENCODE_MODEL_PROTOCOLS[normalized]) return OPENCODE_MODEL_PROTOCOLS[normalized];
  if (/^(gpt-|grok-|muse-spark-)/.test(normalized)) return OPEN_CODE_PROTOCOLS.RESPONSES;
  if (/^(claude-|qwen|minimax-)/.test(normalized)) return OPEN_CODE_PROTOCOLS.MESSAGES;
  return OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS;
}

function advertisedModalities(item, knownVision = false) {
  const candidates = [
    item && item.capabilities && item.capabilities.input,
    item && item.inputModalities,
    item && item.input_modalities,
    item && item.modalities && item.modalities.input,
    item && item.modalities,
  ];
  const advertised = candidates.find(Array.isArray);
  if (advertised) {
    const values = [...new Set(advertised.map(value => String(value || '').toLowerCase())
      .filter(value => value === 'text' || value === 'image'))];
    return values.includes('text') ? values : ['text', ...values];
  }
  return knownVision ? ['text', 'image'] : ['text'];
}

function normalizeCatalogModel(item) {
  if (!item || typeof item !== 'object') return null;
  const model = normalizeOpenCodeModel(item.model || item.id || item.slug);
  if (!model) return null;
  const fallback = MODEL_DEFINITIONS.find(([id]) => id === model);
  const protocol = protocolForModel(model, item);
  // Do not infer vision support from a new model's name. V2 config advertises
  // accepted media in capabilities.input; legacy offline labels remain explicit.
  const knownVision = fallback ? fallback[3] === true : false;
  const inputModalities = advertisedModalities(item, knownVision);
  return {
    model,
    displayName: String(item.displayName || item.display_name || item.name || (fallback && fallback[1]) || model).slice(0, 120),
    description: String(item.description || `OpenCode Go · ${protocol}`).slice(0, 300),
    hidden: item.hidden === true,
    supportedReasoningEfforts: [],
    serviceTiers: [],
    inputModalities,
    defaultReasoningEffort: null,
    isDefault: item.isDefault === true || model === DEFAULT_OPEN_CODE_MODEL,
    protocol,
  };
}

function fallbackModels() {
  return MODEL_DEFINITIONS.map(([model, displayName, protocol, supportsImages]) => normalizeCatalogModel({
    model,
    displayName,
    protocol,
    inputModalities: supportsImages ? ['text', 'image'] : ['text'],
    isDefault: model === DEFAULT_OPEN_CODE_MODEL,
  }));
}

function mergeCatalogModels(remoteModels) {
  const fallbacks = new Map(fallbackModels().map(item => [item.model, item]));
  const merged = new Map();
  for (const raw of Array.isArray(remoteModels) ? remoteModels : []) {
    const model = normalizeCatalogModel(raw);
    if (model) merged.set(model.model, { ...(fallbacks.get(model.model) || {}), ...model });
  }
  return [...merged.values()];
}

module.exports = {
  DEFAULT_OPEN_CODE_MODEL,
  MODEL_DEFINITIONS,
  OPEN_CODE_PROTOCOLS,
  OPENCODE_MODEL_PROTOCOLS,
  fallbackModels,
  mergeCatalogModels,
  normalizeCatalogModel,
  normalizeOpenCodeModel,
  protocolForModel,
};
