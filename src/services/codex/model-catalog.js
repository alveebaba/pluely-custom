'use strict';

const DEFAULT_CODEX_MODEL = 'gpt-6.1-sol';
const GPT_6_1_SOL_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const CODEX_MODEL_CAPABILITIES = Object.freeze({
  [DEFAULT_CODEX_MODEL]: Object.freeze({
    displayName: 'GPT-6.1 Sol',
    description: 'Near-Astra performance for complex coding, computer use, and professional work at a lower cost.',
    supportedReasoningEfforts: GPT_6_1_SOL_EFFORTS,
    defaultReasoningEffort: 'medium',
    inputModalities: Object.freeze(['text', 'image']),
    wireApi: 'responses',
  }),
});

function normalizeModel(value) {
  if (typeof value !== 'string') return null;
  const model = value.trim();
  if (model === '') return '';
  return /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) ? model : null;
}

function normalizeCatalogModel(item) {
  const model = normalizeModel(item && (item.model || item.id));
  if (!model) return null;
  const known = CODEX_MODEL_CAPABILITIES[model] || null;
  const advertisedEfforts = Array.isArray(item.supportedReasoningEfforts)
    ? item.supportedReasoningEfforts.map(value => value?.reasoningEffort)
      .filter(value => /^(none|minimal|low|medium|high|xhigh|max|ultra)$/.test(value))
    : [];
  const efforts = known ? [...known.supportedReasoningEfforts] : advertisedEfforts;
  return {
    model,
    displayName: String(item.displayName || known?.displayName || model).slice(0, 120),
    description: String(item.description || known?.description || '').slice(0, 300),
    hidden: item.hidden === true,
    supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort,
      description: String(item.supportedReasoningEfforts?.find(value => value?.reasoningEffort === reasoningEffort)?.description || '').slice(0, 240) })),
    serviceTiers: Array.isArray(item.serviceTiers) ? item.serviceTiers.filter(tier => ['fast', 'priority'].includes(tier?.id))
      .map(tier => ({ id: tier.id, name: String(tier.name || 'Fast').slice(0, 60), description: String(tier.description || '').slice(0, 240) }))
      : item.additionalSpeedTiers?.includes('fast') ? [{ id: 'priority', name: 'Fast', description: 'Faster processing; increased usage.' }] : [],
    inputModalities: known ? [...known.inputModalities] : Array.isArray(item.inputModalities)
      ? item.inputModalities.filter(value => typeof value === 'string').map(value => value.toLowerCase()) : null,
    defaultReasoningEffort: known?.defaultReasoningEffort || (efforts.includes(item.defaultReasoningEffort)
      ? item.defaultReasoningEffort : null),
    isDefault: item.isDefault === true,
  };
}

function preferDefaultModel(models) {
  const values = Array.isArray(models) ? models : [];
  if (values.some(item => item?.isDefault === true)) return values;
  return values.map(item => item?.model === DEFAULT_CODEX_MODEL
    ? { ...item, isDefault: true }
    : item);
}

function createFallbackModelCatalog() {
  const model = normalizeCatalogModel({ model: DEFAULT_CODEX_MODEL, isDefault: true });
  return {
    available: false,
    configuredModel: null,
    configuredReasoningEffort: null,
    configuredServiceTier: null,
    models: model ? [model] : [],
  };
}

// Read-only discovery over the CLI's stdio app-server. No threads, turns,
// native menus, browser windows, or user config writes are created here.
function readModelCatalog({ executable, executableArgs = [], cwd, env, spawn, timeoutMs = 12000 }) {
  return new Promise((resolve, reject) => {
    let child;
    let buffer = '';
    let bytes = 0;
    let settled = false;
    let closed = false;
    let sequence = 0;
    let timer;
    let configDone = false;
    let modelsDone = false;
    let configuredModel = null;
    let configuredReasoningEffort = null;
    let configuredServiceTier = null;
    const models = new Map();
    const pending = new Map();
    const cursors = new Set();
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const deliver = () => {
        if (error) reject(error);
        else resolve({ available: true, configuredModel, configuredReasoningEffort, configuredServiceTier,
          models: preferDefaultModel([...models.values()]) });
      };
      if (child && !closed) {
        const cleanupTimer = setTimeout(deliver, 1000);
        child.once('close', () => { clearTimeout(cleanupTimer); deliver(); });
        try { child.stdin.end(); } catch (_) { /* process may have exited */ }
        try { child.kill(); } catch (_) { /* process may have exited */ }
      } else deliver();
    };
    const send = (method, params, handler) => {
      if (settled) return;
      const message = { method, params };
      if (handler) {
        message.id = ++sequence;
        pending.set(message.id, handler);
      }
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const maybeFinish = () => { if (configDone && modelsDone) finish(); };
    const readModels = (cursor = null) => send('model/list', {
      limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}),
    }, message => {
      if (message.error || !message.result || !Array.isArray(message.result.data)) {
        finish(new Error('Could not load the available Codex models. You can retry or enter a model ID.'));
        return;
      }
      for (const item of message.result.data) {
        const model = normalizeCatalogModel(item);
        if (model) models.set(model.model, model);
      }
      const next = message.result.nextCursor;
      if (next && !cursors.has(next) && cursors.size < 10) {
        cursors.add(next);
        readModels(next);
      } else {
        modelsDone = true;
        maybeFinish();
      }
    });
    try {
      child = spawn(executable, [...executableArgs, 'app-server'], {
        cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      timer = setTimeout(() => finish(new Error('Loading Codex models timed out. Try Refresh models.')), timeoutMs);
      child.stdin.on('error', () => finish(new Error('Codex model discovery stopped unexpectedly.')));
      child.stderr.on('data', () => { /* Do not forward CLI config or credentials to the renderer. */ });
      child.once('error', () => finish(new Error('Codex could not start model discovery.')));
      child.once('close', () => { closed = true; if (!settled) finish(new Error('Codex model discovery closed before finishing.')); });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 2_000_000) { finish(new Error('Codex model discovery returned too much data.')); return; }
        buffer += chunk.toString('utf8');
        let newline;
        while (!settled && (newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let message;
          try { message = JSON.parse(line); }
          catch (_) { finish(new Error('Codex model discovery returned an invalid response.')); return; }
          if (!message || typeof message !== 'object') {
            finish(new Error('Codex model discovery returned an invalid response.'));
            return;
          }
          const handler = pending.get(message.id);
          if (handler && !message.method) {
            pending.delete(message.id);
            handler(message);
          }
        }
      });
      send('initialize', { clientInfo: { name: 'core_temp_helper_models', version: '1.0.0' } }, message => {
        if (message.error) { finish(new Error('Update Codex to enable model discovery.')); return; }
        send('initialized', {});
        send('config/read', { includeLayers: false, cwd }, reply => {
          const config = reply.result && reply.result.config;
          configuredModel = normalizeModel(config && config.model) || null;
          configuredReasoningEffort = config && typeof config.model_reasoning_effort === 'string'
            ? config.model_reasoning_effort : null;
          configuredServiceTier = ['default', 'fast', 'priority'].includes(config?.service_tier) ? config.service_tier : null;
          configDone = true;
          maybeFinish();
        });
        readModels();
      });
    } catch (_) {
      finish(new Error('Codex could not start model discovery.'));
    }
  });
}

module.exports = {
  CODEX_MODEL_CAPABILITIES,
  DEFAULT_CODEX_MODEL,
  GPT_6_1_SOL_EFFORTS,
  createFallbackModelCatalog,
  normalizeModel,
  normalizeCatalogModel,
  preferDefaultModel,
  readModelCatalog,
};
