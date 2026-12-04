'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { ProviderRouter, normalizeProvider } = require('../src/services/providers/provider-router.service');

class FakeProvider extends EventEmitter {
  constructor(model) {
    super();
    this.model = model;
    this.cancelled = 0;
  }

  setModel(model) { this.model = model; return model; }
  getRuntimeOptions() { return { model: this.model }; }
  async prepareRequest(options) { return { model: options.model || this.model }; }
  async getModelCatalog() { return { available: true, selectedModel: this.model, models: [] }; }
  async preflight() { return { ok: true, errors: [] }; }
  cancelCurrent() { this.cancelled += 1; return true; }
  async requestAnswer(options) { return { text: `${options.provider}:${options.question}` }; }
}

test('normalizeProvider accepts only supported provider IDs', () => {
  assert.equal(normalizeProvider(' OpenCode '), 'opencode');
  assert.equal(normalizeProvider('codex'), 'codex');
  assert.equal(normalizeProvider('other'), null);
});

test('routes each request to the provider captured at question start', async () => {
  const codex = new FakeProvider('codex-default');
  const opencode = new FakeProvider('kimi-k2.7-code');
  const router = new ProviderRouter({ provider: 'codex', providers: { codex, opencode } });

  assert.deepEqual(router.getRuntimeOptions(), { provider: 'codex', model: 'codex-default' });
  assert.equal((await router.requestAnswer({ provider: 'opencode', question: 'solve' })).text, 'opencode:solve');
  assert.equal(router.provider, 'codex');
});

test('switching provider cancels in-flight work and exposes the new model', () => {
  const codex = new FakeProvider('codex-default');
  const opencode = new FakeProvider('glm-5.3-flash');
  const router = new ProviderRouter({ provider: 'codex', providers: { codex, opencode } });

  router.setProvider('opencode');
  assert.equal(router.provider, 'opencode');
  assert.equal(router.model, 'glm-5.3-flash');
  assert.equal(codex.cancelled, 1);
  assert.equal(opencode.cancelled, 1);
});
