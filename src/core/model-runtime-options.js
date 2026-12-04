(function (root) {
  'use strict';
  const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const hints = {
    none: 'Lowest reasoning delay; best for straightforward replies. Less suitable for complex debugging.',
    minimal: 'Very short reasoning; favors speed on simple follow-ups.',
    low: 'Faster replies with lighter reasoning. Complex problems may benefit from more depth.',
    medium: 'Balances response speed and reasoning depth.',
    high: 'More reasoning for difficult problems; expect a longer wait.',
    xhigh: 'Extra reasoning depth; usually slower than High.',
    max: 'Maximum reasoning depth; a longer wait for demanding problems.',
    ultra: 'Most intensive reasoning; can take substantially longer on difficult problems.',
  };
  function normalizeEffort(value) { return value === '' || efforts.includes(value) ? value : null; }
  function normalizeSpeed(value) { return ['', 'standard', 'fast'].includes(value) ? value : null; }
  function normalizeFollowUp(value) {
    if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean' || typeof value.model !== 'string' ||
        (value.model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value.model)) ||
        normalizeEffort(value.reasoningEffort) === null || normalizeSpeed(value.speed) === null) return null;
    return { enabled: value.enabled, model: value.model, reasoningEffort: value.reasoningEffort, speed: value.speed };
  }
  function readFollowUp(value) {
    try { return normalizeFollowUp(typeof value === 'string' ? JSON.parse(value) : value) || { enabled: false, model: '', reasoningEffort: '', speed: '' }; }
    catch (_) { return { enabled: false, model: '', reasoningEffort: '', speed: '' }; }
  }
  function selectedModel(catalog = {}, model = '') {
    const id = model || catalog.configuredModel || catalog.models?.find(item => item.isDefault)?.model;
    return catalog.models?.find(item => item.model === id) || null;
  }
  function supportsFast(model) { return model?.serviceTiers?.some(tier => ['fast', 'priority'].includes(tier.id)) || false; }
  function resolve(catalog, options) {
    const entry = selectedModel(catalog, options.model);
    const effort = normalizeEffort(options.reasoningEffort ?? '');
    const speed = normalizeSpeed(options.speed ?? '');
    if (effort === null || speed === null) throw new Error('Choose a valid reasoning level and speed mode in Settings.');
    if (effort && !entry?.supportedReasoningEfforts?.some(item => item.reasoningEffort === effort)) {
      throw new Error('This reasoning level is not advertised for the selected model. Refresh models or choose Model default in Settings.');
    }
    if (speed === 'fast' && !supportsFast(entry)) {
      throw new Error('Fast mode is not advertised for the selected model. Refresh models or choose Standard in Settings.');
    }
    const defaultEffort = options.model ? entry?.defaultReasoningEffort : catalog.configuredReasoningEffort;
    return { model: options.model || '', reasoningEffort: effort || (options.model ? defaultEffort || '' : ''),
      effectiveEffort: effort || defaultEffort || entry?.defaultReasoningEffort || null,
      speed, serviceTier: speed === 'fast' ? 'fast' : speed === 'standard' ? 'default' : null };
  }
  const api = { efforts, hints, normalizeEffort, normalizeSpeed, normalizeFollowUp, readFollowUp, selectedModel, supportsFast, resolve };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ModelRuntimeOptions = api;
})(typeof window === 'object' ? window : globalThis);
