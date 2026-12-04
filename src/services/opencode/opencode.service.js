'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
// The speech SDK shim replaces global.URL during main-process startup. Keep
// credential-routing validation tied to Node's real WHATWG URL implementation.
const { URL } = require('node:url');

const { PromptBuilder, defaultProfileDir } = require('../codex/prompt-builder');
const { OpenCodeServiceError, asOpenCodeError, boundedMessage } = require('./errors');
const {
  DEFAULT_OPEN_CODE_MODEL,
  OPEN_CODE_PROTOCOLS,
  fallbackModels,
  mergeCatalogModels,
  normalizeOpenCodeModel,
} = require('./model-catalog');
const { SseParser } = require('./sse-parser');

const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1/';
const CONFIG_PATH = '/console/api/v2/config';
const OPENCODE_ORIGIN = 'https://opencode.ai';
const DEFAULT_USER_AGENT = 'core-temp-helper-opencode/1.0.0';
const DEFAULT_PROBE_TIMEOUT_MS = 12_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const MAX_ERROR_BODY_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const VALID_EFFORTS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_SPEEDS = new Set(['', 'standard', 'fast']);

const MIME_TYPES = Object.freeze({
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
});

function envValue(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string') return env[name];
  if (process.platform !== 'win32') return '';
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase());
  return key && typeof env[key] === 'string' ? env[key] : '';
}

function normalizeApiKey(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (key.length > 4096 || (key && /[^\x21-\x7e]/.test(key))) return null;
  return key;
}

function normalizeBaseUrl(value, allowLoopback = false) {
  let url;
  try {
    url = new URL(value || DEFAULT_BASE_URL);
  } catch (_) {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (loopback && allowLoopback) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
    return url;
  }
  if (url.origin !== OPENCODE_ORIGIN) return null;
  if (/^\/zen\/go\/v1\/?$/.test(url.pathname)) return new URL(DEFAULT_BASE_URL);
  if (!/^\/inference\/go\/(openai|anthropic)\/v1\/?$/.test(url.pathname)) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
  return url;
}

function protocolFromPackage(value) {
  if (['aisdk:@ai-sdk/openai-compatible', '@opencode/ai/providers/openai/chat',
    '@opencode/ai/providers/openai-compatible'].includes(value)) return OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS;
  if (['aisdk:@ai-sdk/openai', '@opencode/ai/providers/openai/responses',
    '@opencode/ai/providers/openai-compatible/responses'].includes(value)) return OPEN_CODE_PROTOCOLS.RESPONSES;
  if (['aisdk:@ai-sdk/anthropic', '@opencode/ai/providers/anthropic',
    '@opencode/ai/providers/anthropic-compatible'].includes(value)) return OPEN_CODE_PROTOCOLS.MESSAGES;
  return null;
}

function organizationHeader(provider, model) {
  const find = headers => {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'x-opencode-org-id');
    return key ? headers[key] : undefined;
  };
  const value = find(model?.headers) ?? find(provider?.headers);
  return typeof value === 'string' && /^[\x20-\x7e]{1,200}$/.test(value)
    ? value : null;
}

function normalizeUserAgent(value) {
  if (typeof value !== 'string') return null;
  const userAgent = value.trim();
  return userAgent && userAgent.length <= 200 && /^[\x20-\x7e]+$/.test(userAgent) ? userAgent : null;
}

function stableSessionId(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim();
  if (/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(text)) return text;
  return `cth-${crypto.createHash('sha256').update(text).digest('hex').slice(0, 40)}`;
}

function safeJsonParse(value) {
  try { return JSON.parse(value); } catch (_) { return null; }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(item => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    if (typeof item.text === 'string') return item.text;
    if (typeof item.output_text === 'string') return item.output_text;
    return '';
  }).join('');
}

function extractFinalText(payload, protocol) {
  if (!payload || typeof payload !== 'object') return '';
  if (protocol === OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS) {
    return contentText(payload.choices && payload.choices[0] && (
      payload.choices[0].message && payload.choices[0].message.content
      || payload.choices[0].text
    ));
  }
  if (protocol === OPEN_CODE_PROTOCOLS.MESSAGES) return contentText(payload.content);
  if (typeof payload.output_text === 'string') return payload.output_text;
  const output = Array.isArray(payload.output) ? payload.output : [];
  return output.map(item => contentText(item && item.content)).join('');
}

function extractStreamDelta(payload, protocol) {
  if (!payload || typeof payload !== 'object') return '';
  if (protocol === OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS) {
    const choice = payload.choices && payload.choices[0];
    return contentText(choice && choice.delta && choice.delta.content);
  }
  if (protocol === OPEN_CODE_PROTOCOLS.MESSAGES) {
    if (payload.type === 'content_block_delta') return contentText(payload.delta && payload.delta.text);
    if (payload.type === 'content_block_start') return contentText(payload.content_block && payload.content_block.text);
    return '';
  }
  if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') return payload.delta;
  if (payload.type === 'response.refusal.delta' && typeof payload.delta === 'string') return payload.delta;
  return '';
}

function responseId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.response && typeof payload.response.id === 'string'
    ? payload.response.id
    : payload.message && typeof payload.message.id === 'string'
      ? payload.message.id
    : typeof payload.id === 'string' ? payload.id : null;
}

function responseError(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const error = payload.error || payload.response?.error;
  if (!error) return null;
  return boundedMessage(typeof error === 'string' ? error : error.message || error.type || 'OpenCode returned an error.');
}

function protocolPath(protocol) {
  if (protocol === OPEN_CODE_PROTOCOLS.RESPONSES) return 'responses';
  if (protocol === OPEN_CODE_PROTOCOLS.MESSAGES) return 'messages';
  return 'chat/completions';
}

class OpenCodeService extends EventEmitter {
  constructor(options = {}) {
    super();
    this.env = options.env || process.env;
    const configuredKey = options.apiKey !== undefined
      ? options.apiKey
      : envValue(this.env, 'OPENCODE_GO_API_KEY')
        || envValue(this.env, 'OPENCODE_API_KEY')
        || envValue(this.env, 'OPENCODE_ZEN_API_KEY');
    const apiKey = normalizeApiKey(configuredKey);
    if (apiKey === null) throw new OpenCodeServiceError('INVALID_API_KEY', 'The OpenCode API key is invalid.');
    this.apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(options.baseUrl || envValue(this.env, 'OPENCODE_GO_BASE_URL') || DEFAULT_BASE_URL,
      Boolean(options.baseUrl));
    if (!this.baseUrl) throw new OpenCodeServiceError('INVALID_BASE_URL', 'The OpenCode Go API URL is invalid.');
    // A caller-supplied loopback origin is solely a test seam. Saved environment
    // settings cannot redirect credentials away from the official Go service.
    this._testOrigin = this.baseUrl.origin !== OPENCODE_ORIGIN ? this.baseUrl.origin : null;
    this._configUrl = new URL(CONFIG_PATH, this.baseUrl);
    this.userAgent = normalizeUserAgent(options.userAgent || DEFAULT_USER_AGENT);
    if (!this.userAgent) throw new OpenCodeServiceError('INVALID_USER_AGENT', 'The OpenCode client user agent is invalid.');
    this.requestImpl = typeof options.request === 'function' ? options.request : null;
    this.probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs > 0
      ? options.probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
    this.requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxOutputTokens = Number.isInteger(options.maxOutputTokens) && options.maxOutputTokens > 0
      ? Math.min(options.maxOutputTokens, 65_536) : DEFAULT_MAX_OUTPUT_TOKENS;
    this.maxImageBytes = Number.isInteger(options.maxImageBytes) && options.maxImageBytes > 0
      ? Math.min(options.maxImageBytes, 100 * 1024 * 1024) : MAX_IMAGE_BYTES;
    this.promptBuilder = options.promptBuilder || new PromptBuilder({
      profileDir: options.profileDir || defaultProfileDir(),
      ...(options.promptOptions || {}),
    });
    this.sessionId = stableSessionId(options.sessionId, `cth-${crypto.randomUUID()}`);
    this.model = normalizeOpenCodeModel(options.model ?? envValue(this.env, 'OPENCODE_MODEL') ?? '');
    if (this.model === null) throw new OpenCodeServiceError('INVALID_MODEL', 'Enter a valid OpenCode Go model ID.');
    this.reasoningEffort = '';
    this.speed = '';
    this.followUp = { enabled: false, model: '', reasoningEffort: '', speed: '' };
    this.setRuntimeOptions({
      reasoningEffort: options.reasoningEffort || '',
      speed: options.speed || '',
    });
    if (options.followUp) this.setFollowUp(options.followUp);
    this._preflightResult = null;
    this._preflightPromise = null;
    this._preflightPromiseGeneration = -1;
    this._credentialGeneration = 0;
    this._modelCatalog = null;
    this._modelCatalogPromise = null;
    this._modelCatalogPromiseGeneration = -1;
    this._modelCatalogLoadedAt = 0;
    this._modelRoutes = new Map();
    this._activeRequest = null;
    this._requestSequence = 0;
  }

  updateApiKey(value) {
    const apiKey = normalizeApiKey(value);
    if (apiKey === null) throw new OpenCodeServiceError('INVALID_API_KEY', 'The OpenCode API key is invalid.');
    this.cancelCurrent('The OpenCode API key changed. Try the question again.');
    this.apiKey = apiKey;
    this._credentialGeneration += 1;
    this._preflightResult = null;
    this._preflightPromise = null;
    this._preflightPromiseGeneration = -1;
    this._modelCatalog = null;
    this._modelCatalogPromise = null;
    this._modelCatalogPromiseGeneration = -1;
    this._modelCatalogLoadedAt = 0;
    this._modelRoutes = new Map();
    return Boolean(this.apiKey);
  }

  setModel(value) {
    const model = normalizeOpenCodeModel(value);
    if (model === null) {
      throw new OpenCodeServiceError('INVALID_MODEL', 'Enter a valid OpenCode Go model ID.');
    }
    this.model = model;
    return model;
  }

  getRuntimeOptions({ followUp = false, solveScreen = false } = {}) {
    const selected = followUp && this.followUp.enabled ? this.followUp : null;
    let reasoningEffort = selected ? selected.reasoningEffort : this.reasoningEffort;
    if (solveScreen && VALID_EFFORTS.has(reasoningEffort) && ['', 'none', 'minimal', 'low', 'medium'].includes(reasoningEffort)) {
      reasoningEffort = 'high';
    }
    return {
      model: selected && selected.model ? selected.model : this.model,
      reasoningEffort,
      speed: selected ? selected.speed : this.speed,
      profile: selected ? 'Follow-up' : solveScreen ? 'Main · Solve' : 'Main',
    };
  }

  setFollowUp(value) {
    if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean') {
      throw new OpenCodeServiceError('INVALID_MODEL_OPTIONS', 'Choose valid OpenCode follow-up settings.');
    }
    const model = normalizeOpenCodeModel(value.model || '');
    const effort = String(value.reasoningEffort || '');
    const speed = String(value.speed || '');
    if (model === null || !VALID_EFFORTS.has(effort) || !VALID_SPEEDS.has(speed)) {
      throw new OpenCodeServiceError('INVALID_MODEL_OPTIONS', 'Choose valid OpenCode follow-up settings.');
    }
    this.followUp = { enabled: value.enabled, model, reasoningEffort: effort, speed };
    return { ...this.followUp };
  }

  setRuntimeOptions({ reasoningEffort = this.reasoningEffort, speed = this.speed } = {}) {
    const effort = String(reasoningEffort || '');
    const normalizedSpeed = String(speed || '');
    if (!VALID_EFFORTS.has(effort) || !VALID_SPEEDS.has(normalizedSpeed)) {
      throw new OpenCodeServiceError('INVALID_MODEL_OPTIONS', 'Choose a valid reasoning level and speed mode.');
    }
    // Go does not advertise a cross-model fast tier. Speed is retained for the
    // common UI contract but is deliberately not forwarded to the API.
    this.reasoningEffort = effort;
    this.speed = normalizedSpeed;
    return { reasoningEffort: effort, speed: normalizedSpeed };
  }

  async prepareRequest(options = this.getRuntimeOptions()) {
    await this.ensureReady();
    const selectedModel = normalizeOpenCodeModel(options.model === undefined ? this.model : options.model);
    const effort = String(options.reasoningEffort || '');
    const speed = String(options.speed || '');
    if (selectedModel === null) throw new OpenCodeServiceError('INVALID_MODEL', 'Choose an OpenCode Go model.');
    const model = selectedModel || DEFAULT_OPEN_CODE_MODEL;
    if (!VALID_EFFORTS.has(effort) || !VALID_SPEEDS.has(speed)) {
      throw new OpenCodeServiceError('INVALID_MODEL_OPTIONS', 'Choose valid OpenCode model settings.');
    }
    const route = this._modelRoutes.get(model);
    if (!route) {
      throw new OpenCodeServiceError('OPENCODE_MODEL_UNAVAILABLE',
        'This model is not available through your OpenCode Go account. Refresh models and choose a listed Go model.');
    }
    return {
      model,
      protocol: route.protocol,
      reasoningEffort: effort,
      effectiveEffort: effort || null,
      speed,
      serviceTier: null,
    };
  }

  async getModelCatalog({ force = false } = {}) {
    const generation = this._credentialGeneration;
    if (this._modelCatalogPromise && this._modelCatalogPromiseGeneration === generation) return this._modelCatalogPromise;
    if (!force && this._modelCatalog && Date.now() - this._modelCatalogLoadedAt < 300_000) {
      return { ...this._modelCatalog, selectedModel: this.model };
    }
    if (!this.apiKey) {
      return this._fallbackCatalog(false, 'Add an OpenCode Go API key to load the live model list.');
    }
    if (force) this._preflightResult = null;
    const promise = this._fetchModelCatalog(generation)
      .then(catalog => {
        if (generation !== this._credentialGeneration) return this.getModelCatalog();
        return { ...catalog, selectedModel: this.model };
      })
      .catch(error => {
        if (generation !== this._credentialGeneration) return this.getModelCatalog();
        this._modelCatalog = null;
        this._modelRoutes = new Map();
        this._preflightResult = null;
        return this._fallbackCatalog(false, asOpenCodeError(error).message);
      });
    this._modelCatalogPromise = promise;
    this._modelCatalogPromiseGeneration = generation;
    try { return await promise; }
    finally {
      if (this._modelCatalogPromise === promise) {
        this._modelCatalogPromise = null;
        this._modelCatalogPromiseGeneration = -1;
      }
    }
  }

  async assertImageSupport(model = this.model) {
    const selectedModel = normalizeOpenCodeModel(model);
    if (selectedModel === null) throw new OpenCodeServiceError('INVALID_MODEL', 'Choose an OpenCode Go model.');
    const normalized = selectedModel || DEFAULT_OPEN_CODE_MODEL;
    const catalog = this._modelCatalog || await this.getModelCatalog();
    const entry = catalog.models.find(item => item.model === normalized);
    const supportsImages = Boolean(entry && Array.isArray(entry.inputModalities)
      && entry.inputModalities.includes('image'));
    if (supportsImages === false) {
      throw new OpenCodeServiceError(
        'MODEL_NO_IMAGES',
        `${entry?.displayName || normalized} is not advertised as an image-capable OpenCode Go model. Choose a model labeled "Text + images" for screenshots.`,
        { details: { model: normalized } }
      );
    }
    return { model: normalized, displayName: entry?.displayName || normalized, supportsImages };
  }

  get isBusy() {
    return Boolean(this._activeRequest);
  }

  async checkAvailability() {
    const status = await this.preflight();
    return Boolean(status.ok);
  }

  async preflight(options = {}) {
    if (!options.force && this._preflightResult && this._preflightResult.ok) return this._preflightResult;
    const generation = this._credentialGeneration;
    if (!options.force && this._preflightPromise && this._preflightPromiseGeneration === generation) {
      return this._preflightPromise;
    }
    const promise = this._performPreflight(generation);
    this._preflightPromise = promise;
    this._preflightPromiseGeneration = generation;
    try {
      const result = await promise;
      if (generation !== this._credentialGeneration) return await this.preflight();
      this._preflightResult = result;
      return result;
    } finally {
      if (this._preflightPromise === promise) {
        this._preflightPromise = null;
        this._preflightPromiseGeneration = -1;
      }
    }
  }

  async ensureReady() {
    const status = await this.preflight();
    if (status.ok) return status;
    const code = status.errorCode || 'OPENCODE_UNAVAILABLE';
    throw new OpenCodeServiceError(code, status.setupMessage, {
      retryable: status.retryable === true,
      setupAction: code === 'OPENCODE_NOT_AUTHENTICATED'
        ? 'Add a valid OpenCode Go API key in Settings, then try again.'
        : 'Check your connection and OpenCode Go subscription, then try again.',
    });
  }

  cancelCurrent(reason = 'Cancelled by user.') {
    if (!this._activeRequest) return false;
    this._activeRequest.cancelled = true;
    this._activeRequest.cancelReason = boundedMessage(reason, 'Cancelled by user.');
    if (this._activeRequest.request) {
      try { this._activeRequest.request.destroy(new Error('OpenCode request cancelled.')); } catch (_) { /* already closed */ }
    }
    return true;
  }

  async requestText(options = {}) {
    return this.requestAnswer({ ...options, screenshotPath: null });
  }

  async requestScreenshot(options = {}) {
    if (!options.screenshotPath) {
      throw new OpenCodeServiceError('INVALID_REQUEST', 'A screenshot path is required.');
    }
    return this.requestAnswer(options);
  }

  async requestAnswer(options = {}) {
    const selectedModel = normalizeOpenCodeModel(options.model === undefined ? this.model : options.model);
    if (selectedModel === null) throw new OpenCodeServiceError('INVALID_MODEL', 'Choose a valid OpenCode Go model.');
    const requestedModel = selectedModel || DEFAULT_OPEN_CODE_MODEL;
    if (this._activeRequest) {
      throw new OpenCodeServiceError('OPENCODE_BUSY', 'OpenCode is already answering a question.', {
        retryable: true,
        details: { activeRequestId: this._activeRequest.id },
      });
    }

    const id = ++this._requestSequence;
    const active = { id, request: null, cancelled: false, cancelReason: null, timedOut: false };
    this._activeRequest = active;
    const startedAt = Date.now();
    let abortHandler = null;

    try {
      if (options.signal && options.signal.aborted) {
        throw new OpenCodeServiceError('OPENCODE_CANCELLED', 'OpenCode request was cancelled.', { retryable: true });
      }
      if (options.signal) {
        abortHandler = () => this.cancelCurrent('Cancelled by abort signal.');
        options.signal.addEventListener('abort', abortHandler, { once: true });
      }

      const runtime = await this.prepareRequest({
        model: requestedModel,
        reasoningEffort: options.reasoningEffort ?? this.reasoningEffort,
        speed: options.speed ?? this.speed,
      });
      if (active.cancelled) throw this._cancelledError(active);

      let image = null;
      if (options.screenshotPath) {
        await this.assertImageSupport(requestedModel);
        image = await this._readImage(options.screenshotPath);
      }

      const prompt = await this.promptBuilder.build({
        context: options.context,
        question: options.question,
        transcript: options.transcript,
        conversationContext: options.conversationContext,
        screenContext: options.screenContext,
        intent: options.intent,
        questionSource: options.questionSource,
        screenshotPath: image && image.path,
        hasImage: Boolean(image),
        programmingLanguage: options.programmingLanguage,
      });
      if (active.cancelled) throw this._cancelledError(active);

      const body = this._buildRequestBody(runtime, prompt, image);
      const route = this._modelRoutes.get(requestedModel);
      if (!route) throw new OpenCodeServiceError('OPENCODE_MODEL_UNAVAILABLE', 'Refresh models and choose an available Go model.');
      body.model = route.modelID;
      const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs : this.requestTimeoutMs;
      const diagnostic = event => this.emit('diagnostic', {
        ...event,
        requestId: id,
        jobId: options.jobId,
        sessionId: options.sessionId,
      });
      diagnostic({
        type: 'request',
        provider: 'opencode-go',
        model: requestedModel,
        protocol: runtime.protocol,
        reasoningEffort: runtime.effectiveEffort,
        intent: options.intent,
        questionSource: options.questionSource,
        prompt,
        imageAttached: Boolean(image),
        timeoutMs,
      });

      const result = await this._request({
        method: 'POST',
        endpoint: protocolPath(runtime.protocol),
        baseUrl: route.baseUrl,
        organizationId: route.organizationId,
        body,
        timeoutMs,
        sessionId: stableSessionId(options.sessionId, this.sessionId),
        protocol: runtime.protocol,
        onText: options.onText,
        active,
      });
      if (active.cancelled) throw this._cancelledError(active);

      const response = {
        sources: options.context?.sources || [],
        contextLabel: options.context?.label || '',
        contextNotices: options.context?.notices || [],
        requestId: id,
        model: requestedModel,
        reasoningEffort: runtime.effectiveEffort,
        speed: runtime.speed,
        text: result.text,
        threadId: result.id,
        imageAttached: Boolean(image),
        durationMs: Date.now() - startedAt,
      };
      if (typeof options.onComplete === 'function') options.onComplete(response);
      this.emit('complete', response);
      diagnostic({ type: 'completed', ...response });
      return response;
    } catch (error) {
      let opencodeError;
      if (active.cancelled) opencodeError = this._cancelledError(active);
      else if (active.timedOut) {
        opencodeError = new OpenCodeServiceError('OPENCODE_TIMEOUT', 'The OpenCode request timed out.', { retryable: true });
      } else opencodeError = asOpenCodeError(error);
      const payload = opencodeError.toJSON();
      if (typeof options.onError === 'function') options.onError(payload);
      this.emit('request-error', payload);
      this.emit('diagnostic', {
        type: 'error',
        jobId: options.jobId,
        sessionId: options.sessionId,
        requestId: id,
        error: payload,
      });
      throw opencodeError;
    } finally {
      if (options.signal && abortHandler) options.signal.removeEventListener('abort', abortHandler);
      if (this._activeRequest && this._activeRequest.id === id) this._activeRequest = null;
    }
  }

  _cancelledError(active) {
    return new OpenCodeServiceError(
      'OPENCODE_CANCELLED',
      active.cancelReason || 'OpenCode request was cancelled.',
      { retryable: true }
    );
  }

  _catalogEntry(model) {
    return this._modelCatalog?.models?.find(item => item.model === model) || null;
  }

  _fallbackCatalog(available, error = null) {
    return {
      available,
      configuredModel: DEFAULT_OPEN_CODE_MODEL,
      configuredReasoningEffort: null,
      configuredServiceTier: null,
      selectedModel: this.model,
      models: fallbackModels(),
      ...(error ? { error: boundedMessage(error) } : {}),
    };
  }

  async _performPreflight(generation = this._credentialGeneration) {
    if (!this.apiKey) {
      return {
        ok: false,
        available: true,
        authenticated: false,
        authenticationChecked: false,
        errorCode: 'OPENCODE_NOT_AUTHENTICATED',
        retryable: false,
        compatible: true,
        setupMessage: 'Add your OpenCode Go API key in Settings.',
      };
    }
    try {
      // The documented, authenticated config endpoint validates the service key
      // and advertises Go-only routes without issuing a billable model request.
      const catalog = await this._fetchModelCatalog(generation);
      return {
        ok: true,
        available: true,
        authenticated: true,
        authenticationChecked: true,
        compatible: true,
        provider: 'OpenCode Go',
        modelCount: catalog.models.length,
        setupMessage: '',
      };
    } catch (error) {
      const normalized = asOpenCodeError(error);
      if (generation === this._credentialGeneration) {
        this._modelCatalog = null;
        this._modelRoutes = new Map();
      }
      const authenticated = normalized.details?.authenticationAccepted === true;
      return {
        ok: false,
        available: normalized.code !== 'OPENCODE_NETWORK_ERROR',
        authenticated,
        authenticationChecked: authenticated,
        errorCode: normalized.code,
        retryable: normalized.retryable === true,
        compatible: true,
        setupMessage: normalized.message,
      };
    }
  }

  async _fetchModelCatalog(generation = this._credentialGeneration) {
    const apiKey = this.apiKey;
    const result = await this._request({
      method: 'GET',
      endpoint: CONFIG_PATH,
      baseUrl: this._configUrl,
      apiKey,
      timeoutMs: this.probeTimeoutMs,
      sessionId: this.sessionId,
    });
    const providers = result.json?.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) {
      throw new OpenCodeServiceError('OPENCODE_INVALID_RESPONSE', 'OpenCode returned an invalid account configuration.');
    }
    const provider = providers['opencode-go'];
    if (!provider) {
      throw new OpenCodeServiceError('OPENCODE_GO_UNAVAILABLE',
        'The key was accepted, but this workspace does not advertise an OpenCode Go subscription. Check Go access in the OpenCode console.',
        { details: { authenticationAccepted: true } });
    }
    if (typeof provider !== 'object' || Array.isArray(provider) || !provider.models || typeof provider.models !== 'object'
      || Array.isArray(provider.models)) {
      throw new OpenCodeServiceError('OPENCODE_INVALID_RESPONSE', 'OpenCode returned an invalid Go model configuration.',
        { details: { authenticationAccepted: true } });
    }
    const remoteModels = [];
    const routes = new Map();
    for (const [id, metadata] of Object.entries(provider.models)) {
      const model = normalizeOpenCodeModel(id);
      if (!model || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)
        || (apiKey && model.includes(apiKey))) continue;
      const protocol = protocolFromPackage(metadata.package || provider.package);
      if (!protocol) continue;
      const advertisedUrl = metadata.settings?.baseURL ?? provider.settings?.baseURL;
      const baseUrl = this._normalizeAdvertisedRoute(advertisedUrl, protocol);
      if (!baseUrl) continue;
      const modelID = normalizeOpenCodeModel(metadata.modelID ?? model);
      if (!modelID || (apiKey && modelID.includes(apiKey))) continue;
      // Deliberately project a small public catalog. Do not expose settings,
      // credential templates, headers, costs, or connected-provider secrets.
      remoteModels.push({
        model,
        name: typeof metadata.name === 'string' ? this._redact(metadata.name, apiKey) : undefined,
        protocol,
        capabilities: { input: Array.isArray(metadata.capabilities?.input) ? metadata.capabilities.input : ['text'] },
      });
      routes.set(model, { protocol, baseUrl, modelID, organizationId: organizationHeader(provider, metadata) });
    }
    if (!remoteModels.length) {
      throw new OpenCodeServiceError('OPENCODE_INVALID_RESPONSE', 'OpenCode Go did not advertise any supported, safe model routes.',
        { details: { authenticationAccepted: true } });
    }
    const catalog = {
      available: true,
      configuredModel: DEFAULT_OPEN_CODE_MODEL,
      configuredReasoningEffort: null,
      configuredServiceTier: null,
      models: mergeCatalogModels(remoteModels),
    };
    if (generation === this._credentialGeneration) {
      this._modelRoutes = routes;
      this._modelCatalog = catalog;
      this._modelCatalogLoadedAt = Date.now();
    }
    return catalog;
  }

  _normalizeAdvertisedRoute(value, protocol) {
    if (typeof value !== 'string') return null;
    let url;
    try { url = new URL(value); } catch (_) { return null; }
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.origin !== (this._testOrigin || OPENCODE_ORIGIN)) return null;
    if (!this._testOrigin && url.protocol !== 'https:') return null;
    const family = protocol === OPEN_CODE_PROTOCOLS.MESSAGES ? 'anthropic' : 'openai';
    if (!new RegExp(`^/inference/go/${family}/v1/?$`).test(url.pathname)) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
    return url;
  }

  async _readImage(filename) {
    const imagePath = path.resolve(filename);
    let stat;
    try { stat = await fs.promises.stat(imagePath); }
    catch (error) {
      throw new OpenCodeServiceError('IMAGE_NOT_FOUND', 'The screenshot could not be found.', {
        details: { screenshotPath: imagePath },
        cause: error,
      });
    }
    if (!stat.isFile()) {
      throw new OpenCodeServiceError('IMAGE_NOT_FOUND', 'The screenshot path is not a file.', {
        details: { screenshotPath: imagePath },
      });
    }
    if (stat.size > this.maxImageBytes) {
      throw new OpenCodeServiceError('IMAGE_TOO_LARGE', 'The screenshot is too large to send to OpenCode.');
    }
    const mimeType = MIME_TYPES[path.extname(imagePath).toLowerCase()];
    if (!mimeType) {
      throw new OpenCodeServiceError('INVALID_IMAGE', 'Use a PNG, JPEG, GIF, or WebP screenshot.');
    }
    const data = await fs.promises.readFile(imagePath);
    return { path: imagePath, mimeType, base64: data.toString('base64') };
  }

  _buildRequestBody(runtime, prompt, image) {
    const { model, protocol, reasoningEffort } = runtime;
    if (protocol === OPEN_CODE_PROTOCOLS.RESPONSES) {
      const body = {
        model,
        input: image ? [{
          role: 'user',
          content: [
            { type: 'input_text', text: prompt },
            { type: 'input_image', image_url: `data:${image.mimeType};base64,${image.base64}` },
          ],
        }] : prompt,
        max_output_tokens: this.maxOutputTokens,
        stream: true,
      };
      if (reasoningEffort && reasoningEffort !== 'none') body.reasoning = { effort: reasoningEffort };
      return body;
    }
    if (protocol === OPEN_CODE_PROTOCOLS.MESSAGES) {
      return {
        model,
        max_tokens: this.maxOutputTokens,
        messages: [{
          role: 'user',
          content: image ? [
            { type: 'text', text: prompt },
            { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 } },
          ] : prompt,
        }],
        stream: true,
      };
    }
    return {
      model,
      messages: [{
        role: 'user',
        content: image ? [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.base64}` } },
        ] : prompt,
      }],
      max_tokens: this.maxOutputTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
  }

  _headers(sessionId, body, protocol, apiKey, organizationId) {
    const headers = {
      Accept: 'application/json, text/event-stream',
      'User-Agent': this.userAgent,
      'x-opencode-session': sessionId,
      Authorization: `Bearer ${apiKey}`,
    };
    if (protocol === OPEN_CODE_PROTOCOLS.MESSAGES) {
      headers['anthropic-version'] = '2023-06-01';
    }
    if (organizationId) headers['x-opencode-org-id'] = organizationId;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    return headers;
  }

  _redact(value, apiKey = this.apiKey) {
    let message = String(value || '');
    if (this.apiKey) message = message.split(this.apiKey).join('[redacted]');
    if (apiKey && apiKey !== this.apiKey) message = message.split(apiKey).join('[redacted]');
    return message.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]');
  }

  _httpError(statusCode, rawBody, apiKey) {
    const parsed = safeJsonParse(rawBody);
    const serverMessage = parsed && (
      typeof parsed.error === 'string' ? parsed.error
        : parsed.error && parsed.error.message
        || parsed.message
        || parsed.detail
    );
    const suffix = serverMessage ? ` ${this._redact(serverMessage, apiKey)}` : '';
    if (statusCode === 401) {
      return new OpenCodeServiceError(
        'OPENCODE_NOT_AUTHENTICATED',
        `OpenCode rejected the API key or subscription.${suffix}`,
        { setupAction: 'Add a valid OpenCode Go API key in Settings.', details: { statusCode } }
      );
    }
    if (statusCode === 403) {
      return new OpenCodeServiceError(
        'OPENCODE_FORBIDDEN',
        `OpenCode rejected this request because of an account, policy, or regional restriction.${suffix}`,
        { details: { statusCode } }
      );
    }
    if (statusCode === 429) {
      return new OpenCodeServiceError('OPENCODE_RATE_LIMITED', `OpenCode Go usage is currently limited.${suffix}`, {
        retryable: true,
        details: { statusCode },
      });
    }
    if (statusCode === 408 || statusCode >= 500) {
      return new OpenCodeServiceError('OPENCODE_UNAVAILABLE', `OpenCode is temporarily unavailable.${suffix}`, {
        retryable: true,
        details: { statusCode },
      });
    }
    return new OpenCodeServiceError('OPENCODE_REQUEST_FAILED', `OpenCode rejected the request (HTTP ${statusCode}).${suffix}`, {
      details: { statusCode },
    });
  }

  _request({ method, endpoint, baseUrl = this.baseUrl, organizationId = null, apiKey = this.apiKey,
    body, timeoutMs, sessionId, protocol = null, onText = null, active = null }) {
    const url = endpoint === CONFIG_PATH ? new URL(CONFIG_PATH, baseUrl)
      : new URL(endpoint.replace(/^\/+/, ''), baseUrl);
    const encodedBody = body === undefined ? undefined : JSON.stringify(body);
    const requestOptions = {
      method,
      headers: this._headers(sessionId || this.sessionId, encodedBody, protocol, apiKey, organizationId),
    };
    const transport = this.requestImpl || (url.protocol === 'http:' ? http.request : https.request);

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        if (active && active.request === request) active.request = null;
        if (error) reject(error); else resolve(result);
      };
      let request;
      const connectionError = (error, message) => {
        if (active?.cancelled) return this._cancelledError(active);
        if (timedOut || active?.timedOut) return new OpenCodeServiceError(
          'OPENCODE_TIMEOUT', 'The OpenCode request timed out.', { retryable: true, cause: error }
        );
        return new OpenCodeServiceError('OPENCODE_NETWORK_ERROR', message, { retryable: true, cause: error });
      };
      try {
        request = transport(url, requestOptions, response => {
          let bytes = 0;
          let raw = '';
          let streamedText = '';
          let id = null;
          const publishText = (text, final = false) => {
            const payload = {
              requestId: active?.id || null,
              text,
              fullText: streamedText,
              itemId: 'opencode-output',
              final,
            };
            if (typeof onText === 'function') onText(text, payload);
            this.emit('text', payload);
          };
          const statusCode = response.statusCode || 0;
          const contentType = String(response.headers['content-type'] || '').toLowerCase();
          const isSse = contentType.includes('text/event-stream');
          const parser = isSse ? new SseParser(event => {
            if (event.data === '[DONE]') return;
            const payload = safeJsonParse(event.data);
            if (!payload) throw new OpenCodeServiceError('OPENCODE_INVALID_RESPONSE', 'OpenCode returned invalid streaming data.');
            const streamError = responseError(payload);
            if (streamError) throw new OpenCodeServiceError('OPENCODE_REQUEST_FAILED', this._redact(streamError, apiKey));
            id = id || responseId(payload);
            const delta = extractStreamDelta(payload, protocol);
            if (delta) {
              streamedText += delta;
              if (Buffer.byteLength(streamedText) > MAX_RESPONSE_BYTES) {
                throw new OpenCodeServiceError('OPENCODE_RESPONSE_TOO_LARGE', 'OpenCode returned too much response data.');
              }
              publishText(delta);
            }
          }) : null;

          response.setEncoding('utf8');
          response.on('data', chunk => {
            if (settled) return;
            bytes += Buffer.byteLength(chunk);
            try {
              if (statusCode < 200 || statusCode >= 300) {
                if (Buffer.byteLength(raw) < MAX_ERROR_BODY_BYTES) raw += chunk;
                return;
              }
              if (bytes > MAX_RESPONSE_BYTES) {
                throw new OpenCodeServiceError('OPENCODE_RESPONSE_TOO_LARGE', 'OpenCode returned too much response data.');
              }
              if (parser) parser.push(chunk); else raw += chunk;
            } catch (error) {
              response.destroy();
              finish(asOpenCodeError(error));
            }
          });
          response.once('aborted', () => finish(connectionError(null, 'The OpenCode response ended unexpectedly.')));
          response.once('error', error => finish(connectionError(error, 'Could not read the OpenCode response.')));
          response.once('end', () => {
            if (settled) return;
            try {
              if (statusCode < 200 || statusCode >= 300) {
                finish(this._httpError(statusCode, raw.slice(0, MAX_ERROR_BODY_BYTES), apiKey));
                return;
              }
              if (parser) {
                parser.end();
                if (!streamedText.trim()) {
                  finish(new OpenCodeServiceError('OPENCODE_EMPTY_RESPONSE', 'OpenCode returned an empty response.'));
                  return;
                }
                finish(null, { text: streamedText, id, statusCode });
                return;
              }
              const json = safeJsonParse(raw);
              if (!json) {
                finish(new OpenCodeServiceError('OPENCODE_INVALID_RESPONSE', 'OpenCode returned invalid JSON.'));
                return;
              }
              const streamError = responseError(json);
              if (streamError) {
                finish(new OpenCodeServiceError('OPENCODE_REQUEST_FAILED', this._redact(streamError, apiKey)));
                return;
              }
              if (!protocol) {
                finish(null, { json, statusCode });
                return;
              }
              const text = extractFinalText(json, protocol);
              if (!text.trim()) {
                finish(new OpenCodeServiceError('OPENCODE_EMPTY_RESPONSE', 'OpenCode returned an empty response.'));
                return;
              }
              streamedText = text;
              publishText(text, true);
              finish(null, { text, id: responseId(json), statusCode, json });
            } catch (error) {
              finish(asOpenCodeError(error));
            }
          });
        });
      } catch (error) {
        finish(new OpenCodeServiceError('OPENCODE_NETWORK_ERROR', 'Could not start the OpenCode request.', {
          retryable: true,
          cause: error,
        }));
        return;
      }

      if (active) active.request = request;
      request.setTimeout(timeoutMs, () => {
        timedOut = true;
        if (active) active.timedOut = true;
        request.destroy(new Error('OpenCode request timed out.'));
      });
      request.once('error', error => {
        finish(connectionError(error, 'Could not connect to OpenCode.'));
      });
      if (encodedBody !== undefined) request.end(encodedBody); else request.end();
    });
  }
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_USER_AGENT,
  OpenCodeService,
  extractFinalText,
  extractStreamDelta,
  normalizeApiKey,
  stableSessionId,
};
