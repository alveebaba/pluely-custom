(function installModelImageCapability(root) {
  'use strict';

  function getModelImageCapability(catalog = {}, selectedModel = '') {
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    const model = selectedModel || catalog?.configuredModel || models.find(item => item.isDefault)?.model || null;
    const entry = models.find(item => item.model === model);
    const modalities = Array.isArray(entry?.inputModalities)
      ? entry.inputModalities.filter(value => typeof value === 'string').map(value => value.toLowerCase()) : [];
    return { model, displayName: entry?.displayName || model || 'The selected model',
      supportsImages: modalities.length ? modalities.includes('image') : null };
  }

  const api = Object.freeze({ getModelImageCapability });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ModelImageCapability = api;
})(typeof window === 'undefined' ? globalThis : window);
