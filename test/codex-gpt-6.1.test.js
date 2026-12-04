'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const ModelRuntimeOptions = require('../src/core/model-runtime-options');
const { getModelImageCapability } = require('../src/core/model-image-capability');
const { CodexService } = require('../src/services/codex/codex.service');
const {
  CODEX_MODEL_CAPABILITIES,
  DEFAULT_CODEX_MODEL,
  GPT_6_1_SOL_EFFORTS,
  createFallbackModelCatalog,
  normalizeCatalogModel,
  preferDefaultModel,
} = require('../src/services/codex/model-catalog');

test('GPT-6.1 Sol catalog metadata enforces its documented capability contract', () => {
  const model = normalizeCatalogModel({
    model: 'gpt-6.1-sol',
    supportedReasoningEfforts: [
      { reasoningEffort: 'none' },
      { reasoningEffort: 'minimal' },
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'max' },
      { reasoningEffort: 'ultra' },
    ],
    defaultReasoningEffort: 'none',
    inputModalities: ['text'],
  });

  assert.equal(DEFAULT_CODEX_MODEL, 'gpt-6.1-sol');
  assert.equal(model.displayName, 'GPT-6.1 Sol');
  assert.deepEqual(
    model.supportedReasoningEfforts.map(item => item.reasoningEffort),
    GPT_6_1_SOL_EFFORTS
  );
  assert.equal(model.defaultReasoningEffort, 'medium');
  assert.deepEqual(model.inputModalities, ['text', 'image']);
  assert.equal(CODEX_MODEL_CAPABILITIES[DEFAULT_CODEX_MODEL].wireApi, 'responses');
});

test('GPT-6.1 Sol becomes the fallback default without overriding a live advertised default', () => {
  const sol = normalizeCatalogModel({ model: DEFAULT_CODEX_MODEL });
  const luna = normalizeCatalogModel({ model: 'gpt-6-luna', displayName: 'GPT-6 Luna' });
  const preferred = preferDefaultModel([luna, sol]);
  assert.equal(preferred.find(item => item.model === DEFAULT_CODEX_MODEL).isDefault, true);

  const liveDefault = preferDefaultModel([
    { ...luna, isDefault: true },
    sol,
  ]);
  assert.equal(liveDefault.find(item => item.model === 'gpt-6-luna').isDefault, true);
  assert.equal(liveDefault.find(item => item.model === DEFAULT_CODEX_MODEL).isDefault, false);
});

test('fallback catalog drives image capability and rejects unsupported reasoning efforts', () => {
  const catalog = createFallbackModelCatalog();
  assert.equal(catalog.available, false);
  assert.equal(catalog.configuredModel, null);
  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].isDefault, true);

  const image = getModelImageCapability(catalog);
  assert.equal(image.model, DEFAULT_CODEX_MODEL);
  assert.equal(image.supportsImages, true);

  assert.throws(
    () => ModelRuntimeOptions.resolve(catalog, {
      model: DEFAULT_CODEX_MODEL,
      reasoningEffort: 'none',
      speed: '',
    }),
    /not advertised/
  );
  const runtime = ModelRuntimeOptions.resolve(catalog, {
    model: DEFAULT_CODEX_MODEL,
    reasoningEffort: '',
    speed: '',
  });
  assert.equal(runtime.reasoningEffort, 'medium');
  assert.equal(runtime.effectiveEffort, 'medium');
});

test('Codex service returns the GPT-6.1 Sol fallback when live discovery fails', async () => {
  const service = new CodexService({
    executable: 'codex',
    platform: 'linux',
    spawn() { throw new Error('mock app-server unavailable'); },
    promptBuilder: { async build() { return 'unused'; } },
  });
  service.ensureReady = async () => ({ ok: true });

  const catalog = await service.getModelCatalog({ force: true });
  assert.equal(catalog.available, false);
  assert.equal(catalog.selectedModel, '');
  assert.match(catalog.error, /could not start model discovery/i);
  assert.deepEqual(catalog.models.map(item => item.model), [DEFAULT_CODEX_MODEL]);

  service._modelCatalog = catalog;
  const image = await service.assertImageSupport(DEFAULT_CODEX_MODEL);
  assert.equal(image.supportsImages, true);
});
