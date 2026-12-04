'use strict';

const EventEmitter = require('events');

const PROVIDERS = Object.freeze(['codex', 'opencode']);

function normalizeProvider(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const provider = value.trim().toLowerCase();
  return PROVIDERS.includes(provider) ? provider : fallback;
}

class ProviderRouter extends EventEmitter {
  constructor({ providers = {}, provider = 'codex' } = {}) {
    super();
    this.providers = new Map();
    for (const [id, service] of Object.entries(providers)) {
      const normalized = normalizeProvider(id);
      if (normalized && service) this.providers.set(normalized, service);
    }
    this.provider = normalizeProvider(provider, 'codex');
    this._forwarded = [];
    this._forwardEvents();
  }

  _forwardEvents() {
    for (const [provider, service] of this.providers) {
      if (typeof service.on !== 'function') continue;
      for (const name of ['diagnostic', 'text', 'complete', 'request-error']) {
        const listener = payload => this.emit(name, { provider, ...payload });
        service.on(name, listener);
        this._forwarded.push({ service, name, listener });
      }
    }
  }

  get active() {
    const service = this.providers.get(this.provider);
    if (!service) throw new Error(`The ${this.provider} answer provider is not available.`);
    return service;
  }

  get model() {
    return this.active.model || '';
  }

  get _preflightResult() {
    return this.active._preflightResult || null;
  }

  serviceFor(provider = this.provider) {
    const normalized = normalizeProvider(provider);
    const service = normalized && this.providers.get(normalized);
    if (!service) throw new Error('Choose a supported answer provider.');
    return { provider: normalized, service };
  }

  setProvider(value) {
    const provider = normalizeProvider(value);
    if (!provider || !this.providers.has(provider)) {
      throw new Error('Choose Codex or OpenCode Go as the answer provider.');
    }
    if (provider !== this.provider) this.cancelCurrent('The answer provider changed.');
    this.provider = provider;
    return provider;
  }

  setModel(value, provider = this.provider) {
    return this.serviceFor(provider).service.setModel(value);
  }

  setFollowUp(value) {
    return this.active.setFollowUp?.(value);
  }

  setRuntimeOptions(value) {
    return this.active.setRuntimeOptions?.(value);
  }

  getRuntimeOptions(options = {}) {
    const selectedProvider = normalizeProvider(options.provider, this.provider);
    const { service } = this.serviceFor(selectedProvider);
    const runtime = service.getRuntimeOptions?.(options) || { model: service.model || '' };
    return { ...runtime, provider: selectedProvider };
  }

  async prepareRequest(options = {}) {
    const selectedProvider = normalizeProvider(options.provider, this.provider);
    const { service } = this.serviceFor(selectedProvider);
    const result = await service.prepareRequest?.(options);
    return { ...(result || {}), provider: selectedProvider };
  }

  async getModelCatalog(options = {}) {
    const selectedProvider = normalizeProvider(options.provider, this.provider);
    const { service } = this.serviceFor(selectedProvider);
    const catalog = await service.getModelCatalog?.(options);
    return { ...(catalog || { available: false, models: [] }), provider: selectedProvider };
  }

  assertImageSupport(model = this.model, provider = this.provider) {
    return this.serviceFor(provider).service.assertImageSupport?.(model);
  }

  preflight(options = {}) {
    const selectedProvider = normalizeProvider(options.provider, this.provider);
    return this.serviceFor(selectedProvider).service.preflight?.(options);
  }

  ensureReady(options = {}) {
    const selectedProvider = normalizeProvider(options.provider, this.provider);
    return this.serviceFor(selectedProvider).service.ensureReady?.(options);
  }

  cancelCurrent(reason) {
    let cancelled = false;
    for (const service of this.providers.values()) {
      cancelled = Boolean(service.cancelCurrent?.(reason)) || cancelled;
    }
    return cancelled;
  }

  requestAnswer(options = {}) {
    const selectedProvider = normalizeProvider(options.provider, this.provider);
    return this.serviceFor(selectedProvider).service.requestAnswer({ ...options, provider: selectedProvider });
  }

  requestText(options = {}) {
    return this.requestAnswer({ ...options, screenshotPath: null });
  }

  requestScreenshot(options = {}) {
    if (!options.screenshotPath) throw new Error('A screenshot path is required.');
    return this.requestAnswer(options);
  }

  dispose() {
    for (const { service, name, listener } of this._forwarded) {
      service.removeListener?.(name, listener);
    }
    this._forwarded = [];
  }
}

module.exports = { PROVIDERS, ProviderRouter, normalizeProvider };
