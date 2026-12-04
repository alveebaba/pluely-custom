'use strict';

// All controls are ordinary DOM elements inside the existing protected main
// BrowserWindow. Credentials are write-only: the main process reports only
// whether an OpenCode key is configured and never returns the saved value.
class ModelSettings {
  constructor() {
    this.provider = 'codex';
    this.model = '';
    this.reasoningEffort = '';
    this.speed = '';
    this.openCodeConfigured = false;
    this.catalog = { models: [], configuredModel: null };
    this.loading = false;
    this.saving = false;
    this.revision = 0;
    this.button = document.getElementById('modelPickerButton');
    this.options = document.getElementById('modelPickerOptions');
    this.list = document.getElementById('modelOptionsList');
    this.input = document.getElementById('customModelInput');
    this.status = document.getElementById('modelSettingsStatus');
    this.keyInput = document.getElementById('openCodeKeyInput');
    this.keyStatus = document.getElementById('openCodeKeyStatus');
    this.runtimeDetails = document.getElementById('modelRuntimeSettings');
    this.followUpDetails = document.getElementById('followUpSettings');

    this.button.addEventListener('click', () => this.setExpanded(this.options.hidden));
    document.getElementById('showAdditionalModels').addEventListener('change', () => this.render());
    this.runtimeDetails.addEventListener('toggle', () => this.resize());
    this.options.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        this.setExpanded(false);
      }
    });
    for (const button of document.querySelectorAll('#answerProviderOptions [data-provider]')) {
      button.addEventListener('click', event => {
        event.stopPropagation();
        this.saveProvider(button.dataset.provider);
      });
    }
    document.getElementById('refreshModelsButton').addEventListener('click', () => this.load(true));
    document.getElementById('saveCustomModelButton').addEventListener('click', () => this.save(this.input.value));
    document.getElementById('pasteCustomModelButton').addEventListener('click', () => this.pasteInto(this.input, 'Model ID pasted. Click Use model to save.'));
    document.getElementById('pasteOpenCodeKeyButton').addEventListener('click', () => this.pasteInto(this.keyInput, 'OpenCode key pasted. Click Save key.'));
    document.getElementById('saveOpenCodeKeyButton').addEventListener('click', () => this.saveOpenCodeKey());
    this.input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.save(this.input.value); }
    });
    this.keyInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.saveOpenCodeKey(); }
    });

    const onChanged = window.electronAPI?.onAnswerModelChanged || window.electronAPI?.onCodexModelChanged;
    onChanged?.(data => {
      if (!data || typeof data.model !== 'string') return;
      this.revision += 1;
      this.provider = data.provider === 'opencode' ? 'opencode' : 'codex';
      this.model = data.model;
      this.openCodeConfigured = data.openCodeConfigured === true || this.openCodeConfigured;
      this.reasoningEffort = data.reasoningEffort || '';
      this.speed = data.speed || '';
      this.catalog = { models: [], configuredModel: null };
      this.render();
      void this.load(true);
    });

    const revision = this.revision;
    window.electronAPI?.getSettings?.().then(settings => {
      if (revision !== this.revision) return;
      this.applySettings(settings || {});
      this.render();
      void this.load();
    }).catch(() => this.setStatus('Open Settings again to load the saved model.', true));
    this.render();
  }

  applySettings(settings) {
    this.provider = settings.answerProvider === 'opencode' ? 'opencode' : 'codex';
    this.model = settings.answerModel || (this.provider === 'opencode' ? settings.openCodeModel : settings.codexModel) || '';
    this.openCodeConfigured = settings.openCodeConfigured === true;
    this.reasoningEffort = settings.codexReasoningEffort || '';
    this.speed = settings.codexSpeed || '';
  }

  providerName() {
    return this.provider === 'opencode' ? 'OpenCode Go' : 'Codex';
  }

  resize() { window.mainWindowUI?.resizeWindowToContent(); }

  setStatus(message = '', error = false) {
    this.status.textContent = message;
    this.status.classList.toggle('is-error', error);
    this.resize();
  }

  setExpanded(expanded) {
    this.options.hidden = !expanded;
    this.button.setAttribute('aria-expanded', String(expanded));
    this.resize();
  }

  async pasteInto(input, message) {
    try {
      const result = await window.electronAPI.readClipboardText();
      if (!result.success) throw new Error(result.error);
      input.value = String(result.text || '').trim();
      this.setStatus(message);
    } catch (error) {
      this.setStatus(error.message || 'Clipboard text is unavailable.', true);
    }
  }

  async load(force = false) {
    const getModels = window.electronAPI?.getAnswerModels || window.electronAPI?.getCodexModels;
    if (this.loading || !getModels) return;
    this.loading = true;
    const revision = this.revision;
    const provider = this.provider;
    document.getElementById('refreshModelsButton').disabled = true;
    this.setStatus('Loading models…');
    try {
      const result = await getModels({ provider, force });
      if (revision !== this.revision || provider !== this.provider) return;
      this.catalog = result || { models: [] };
      if (typeof result?.selectedModel === 'string') this.model = result.selectedModel;
      this.render();
      this.setStatus(result?.available ? '' : (result?.error || 'Models could not be loaded. Try Refresh models.'), !result?.available);
    } catch (_) {
      if (revision === this.revision) this.setStatus('Models could not be loaded. Try Refresh models.', true);
    } finally {
      this.loading = false;
      document.getElementById('refreshModelsButton').disabled = false;
    }
  }

  renderImageWarning() {
    const warning = document.getElementById('modelImageWarning');
    const capability = window.ModelImageCapability.getModelImageCapability(this.catalog, this.model);
    const binding = window.mainWindowUI?.shortcutBindings?.['capture-coding-problem'];
    const shortcut = binding && window.mainWindowUI?.formatAccelerator
      ? window.mainWindowUI.formatAccelerator(binding, { compact: true }) : 'The screenshot shortcut';
    warning.hidden = capability.supportsImages === true || this.catalog.available === undefined;
    warning.textContent = capability.supportsImages === false
      ? `${capability.displayName} is text-only. ${shortcut} cannot answer screenshots with this model. Choose one labeled “Text + images”. Typed and spoken questions still work.`
      : `Image support is not confirmed for ${capability.displayName}. Refresh models or choose one labeled “Text + images” for screenshot answers.`;
    warning.classList.toggle('is-text-only', capability.supportsImages === false);
    this.resize();
  }

  render() {
    const isOpenCode = this.provider === 'opencode';
    const providerName = this.providerName();
    document.getElementById('modelProviderLabel').textContent = providerName;
    for (const button of document.querySelectorAll('#answerProviderOptions [data-provider]')) {
      button.setAttribute('aria-pressed', String(button.dataset.provider === this.provider));
      button.disabled = this.saving;
    }
    document.getElementById('openCodeCredentials').hidden = !isOpenCode;
    this.keyStatus.textContent = this.openCodeConfigured
      ? 'An OpenCode API key is saved locally. Paste and save a new key to replace it.'
      : 'Add the API key from OpenCode Console before requesting an answer.';
    this.runtimeDetails.hidden = isOpenCode;
    this.followUpDetails.hidden = isOpenCode;
    document.getElementById('customModelHint').textContent = isOpenCode
      ? 'Other IDs must be available on your OpenCode Go plan.'
      : 'Other IDs must be supported by your Codex account.';

    const models = Array.isArray(this.catalog.models) ? this.catalog.models : [];
    const selected = models.find(item => item.model === this.model);
    const defaultLabel = isOpenCode
      ? (this.catalog.configuredModel ? `OpenCode default · ${this.catalog.configuredModel}` : 'Use OpenCode default')
      : (this.catalog.configuredModel ? `Codex default · ${this.catalog.configuredModel}` : 'Use Codex default');
    document.getElementById('selectedModelLabel').textContent = this.model
      ? (selected?.displayName || this.model) : defaultLabel;
    const capability = window.ModelImageCapability.getModelImageCapability(this.catalog, this.model);
    const note = capability.supportsImages === true
      ? 'Supports typed, spoken, and screenshot answers.' : 'Supports typed and spoken questions.';
    const effort = !isOpenCode && (this.reasoningEffort || (this.model ? selected?.defaultReasoningEffort : this.catalog.configuredReasoningEffort));
    const speedLabel = isOpenCode ? 'OpenCode Go' : this.speed === 'fast' ? 'Fast' : this.speed === 'standard' ? 'Standard'
      : ['fast', 'priority'].includes(this.catalog.configuredServiceTier) ? 'Codex default: Fast' : 'Codex default';
    document.getElementById('modelSettingsDescription').textContent = `${note} ${speedLabel}${effort ? ` · Reasoning: ${effort}` : ''}.`;
    this.list.replaceChildren();
    const choices = [{ model: '', displayName: defaultLabel, description: `Follow ${providerName}'s recommended model.` },
      ...models.filter(item => !item.hidden || item.model === this.model || document.getElementById('showAdditionalModels').checked)];
    if (this.model && !selected) choices.push({ model: this.model, displayName: this.model, description: 'Saved custom model.' });
    for (const choice of choices) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'model-option';
      option.setAttribute('aria-pressed', String(choice.model === this.model));
      option.dataset.model = choice.model;
      option.disabled = this.saving;
      const label = document.createElement('span');
      label.className = 'model-option-name';
      label.textContent = choice.displayName;
      const description = document.createElement('span');
      description.className = 'model-option-description';
      const support = window.ModelImageCapability.getModelImageCapability(this.catalog, choice.model).supportsImages;
      const labelText = support === true ? 'Text + images' : support === false ? 'Text only · no screenshots' : 'Image support unverified';
      description.textContent = `${choice.description || ''} ${labelText}.${!isOpenCode && window.ModelRuntimeOptions.supportsFast(choice) ? ' Fast mode available.' : ''}`;
      option.append(label, description);
      option.addEventListener('click', event => { event.stopPropagation(); this.save(choice.model); });
      this.list.appendChild(option);
    }
    this.renderImageWarning();
    this.renderRuntime();
    if (!isOpenCode) window.followUpSettings?.updateCatalog?.(this.catalog);
  }

  renderRuntime() {
    if (this.provider !== 'codex') {
      this.resize();
      return;
    }
    const policy = window.ModelRuntimeOptions;
    const selected = policy.selectedModel(this.catalog, this.model);
    const fast = policy.supportsFast(selected);
    const populate = (id, choices, current, setting) => {
      const host = document.getElementById(id); host.replaceChildren();
      for (const choice of choices) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'model-option';
        button.textContent = choice.label; button.dataset.value = choice.value;
        button.setAttribute('aria-pressed', String(choice.value === current));
        button.disabled = this.saving || choice.disabled === true;
        button.addEventListener('click', event => { event.stopPropagation(); this.saveRuntime(setting, choice.value); }); host.append(button);
      }
    };
    populate('modelSpeedOptions', [{ value: '', label: 'Codex default' }, { value: 'standard', label: 'Standard' }, { value: 'fast', label: 'Fast', disabled: !fast }], this.speed, 'codexSpeed');
    populate('modelEffortOptions', [{ value: '', label: 'Model default' }, ...(selected?.supportedReasoningEfforts || []).map(item => ({ value: item.reasoningEffort, label: ({ xhigh: 'Extra high' })[item.reasoningEffort] || item.reasoningEffort[0].toUpperCase() + item.reasoningEffort.slice(1) }))], this.reasoningEffort, 'codexReasoningEffort');
    document.getElementById('modelSpeedHint').textContent = fast
      ? `${selected.serviceTiers.find(tier => ['fast', 'priority'].includes(tier.id))?.description || 'Faster processing with increased usage'}. Fast keeps the same model and reasoning depth, uses more credits, and does not guarantee an answer time.`
      : 'Fast is not advertised for this model. Refresh models to check account availability; other models may offer it.';
    const effective = this.reasoningEffort || (this.model ? selected?.defaultReasoningEffort : this.catalog.configuredReasoningEffort) || selected?.defaultReasoningEffort;
    document.getElementById('modelEffortHint').textContent = policy.hints[effective] || 'Refresh models to see the reasoning levels this model supports.';
    this.resize();
  }

  async saveProvider(provider) {
    if (this.saving || provider === this.provider || !['codex', 'opencode'].includes(provider)) return;
    this.saving = true;
    this.revision += 1;
    this.render();
    this.setStatus(`Switching to ${provider === 'opencode' ? 'OpenCode Go' : 'Codex'}…`);
    try {
      const result = await window.electronAPI.saveSettings({ answerProvider: provider });
      if (!result?.success) throw new Error(result?.error || 'The provider could not be saved.');
      const settings = await window.electronAPI.getSettings();
      this.applySettings(settings || { answerProvider: provider });
      this.catalog = { models: [], configuredModel: null };
      this.setExpanded(false);
      this.setStatus('Provider saved. Applies to the next answer.');
    } catch (error) {
      this.setStatus(error.message || 'The provider could not be saved.', true);
    } finally {
      this.saving = false;
      this.render();
      void this.load(true);
    }
  }

  async saveOpenCodeKey() {
    if (this.saving) return;
    const key = String(this.keyInput.value || '').trim();
    if (!key) {
      this.setStatus('Paste an OpenCode API key first.', true);
      return;
    }
    this.saving = true;
    this.revision += 1;
    this.render();
    this.setStatus('Saving OpenCode key…');
    try {
      const result = await window.electronAPI.saveSettings({ openCodeKey: key });
      if (!result?.success) throw new Error(result?.error || 'The OpenCode key could not be saved.');
      this.keyInput.value = '';
      this.openCodeConfigured = result.openCodeConfigured === true;
      this.setStatus('OpenCode key saved locally. Refreshing models…');
    } catch (error) {
      this.setStatus(error.message || 'The OpenCode key could not be saved.', true);
    } finally {
      this.saving = false;
      this.render();
      void this.load(true);
    }
  }

  async saveRuntime(key, value) {
    if (this.saving || this.provider !== 'codex') return;
    this.saving = true; this.revision++; this.render(); this.setStatus('Saving…');
    try {
      const result = await window.electronAPI.saveSettings({ [key]: value });
      if (!result?.success) throw new Error(result?.error || 'The option could not be saved.');
      if (key === 'codexSpeed') this.speed = value; else this.reasoningEffort = value;
      this.setStatus('Saved. Applies to the next answer.');
    } catch (error) { this.setStatus(error.message, true); }
    finally { this.saving = false; this.render(); }
  }

  async save(value) {
    if (this.saving || !window.electronAPI?.saveSettings) return;
    const model = String(value).trim();
    if (model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) {
      this.setStatus('Enter a valid model ID with no spaces.', true);
      return;
    }
    this.saving = true;
    this.revision += 1;
    this.render();
    document.getElementById('saveCustomModelButton').disabled = true;
    this.setStatus('Saving model…');
    try {
      const update = { answerProvider: this.provider, answerModel: model };
      if (this.provider === 'codex') Object.assign(update, { codexReasoningEffort: '', codexSpeed: '' });
      const result = await window.electronAPI.saveSettings(update);
      if (!result?.success) throw new Error(result?.error || 'The model choice could not be saved.');
      this.provider = result.answerProvider === 'opencode' ? 'opencode' : 'codex';
      this.model = typeof result.answerModel === 'string' ? result.answerModel : model;
      if (this.provider === 'codex') { this.reasoningEffort = ''; this.speed = ''; }
      this.input.value = '';
      this.setExpanded(false);
      this.setStatus(`Model saved${this.provider === 'codex' ? '; speed and reasoning reset to defaults' : ''}. Applies to the next answer.`);
    } catch (error) {
      this.setStatus(error.message || 'The model choice could not be saved.', true);
    } finally {
      this.saving = false;
      document.getElementById('saveCustomModelButton').disabled = false;
      this.render();
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.modelSettings = new ModelSettings();
});
