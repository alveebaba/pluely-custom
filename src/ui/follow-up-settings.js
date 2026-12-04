'use strict';
class FollowUpSettings {
  constructor() {
    this.host = document.getElementById('followUpSettings');
    this.value = window.ModelRuntimeOptions.readFollowUp(null); this.catalog = { models: [] }; this.saving = false; this.revision = 0;
    this.enabled = document.getElementById('followUpEnabled');
    this.enabled.addEventListener('change', () => this.save({ enabled: this.enabled.checked }));
    this.host.addEventListener('toggle', () => window.mainWindowUI?.resizeWindowToContent());
    window.electronAPI.onCodexModelChanged?.(data => { if (data.followUp) { this.revision++; this.value = data.followUp; } this.render(); });
    const revision = this.revision;
    window.electronAPI.getSettings().then(settings => { if (revision === this.revision) this.value = window.ModelRuntimeOptions.readFollowUp(settings.codexFollowUp); this.render(); });
    this.render();
  }
  updateCatalog(catalog) { this.catalog = catalog; this.render(); }
  render() {
    this.enabled.checked = this.value.enabled; this.enabled.disabled = this.saving;
    const baseModel = window.modelSettings?.model || '';
    const entry = window.ModelRuntimeOptions.selectedModel(this.catalog, this.value.model || baseModel);
    const choices = (id, items, current, patch) => {
      const host = document.getElementById(id); host.replaceChildren();
      for (const item of items) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'model-option';
        button.dataset.value = item.value; button.textContent = item.label; button.disabled = this.saving || item.disabled === true;
        button.setAttribute('aria-pressed', String(item.value === current));
        button.addEventListener('click', event => { event.stopPropagation(); this.save(patch(item.value)); }); host.append(button);
      }
    };
    choices('followUpModels', [{ value: '', label: 'Same model as main settings' }, ...(this.catalog.models || []).filter(model => !model.hidden || model.model === this.value.model).map(model => ({ value: model.model, label: model.displayName }))],
      this.value.model, model => ({ model, reasoningEffort: '', speed: '' }));
    choices('followUpEfforts', [{ value: '', label: 'Model default' }, ...(entry?.supportedReasoningEfforts || []).map(option => ({ value: option.reasoningEffort, label: option.reasoningEffort }))],
      this.value.reasoningEffort, reasoningEffort => ({ reasoningEffort }));
    choices('followUpSpeeds', [{ value: '', label: 'Codex default' }, { value: 'standard', label: 'Standard' }, { value: 'fast', label: 'Fast', disabled: !window.ModelRuntimeOptions.supportsFast(entry) }],
      this.value.speed, speed => ({ speed }));
    document.getElementById('followUpHint').textContent = window.ModelRuntimeOptions.hints[this.value.reasoningEffort || entry?.defaultReasoningEffort] || 'Refresh models to load the supported reasoning levels.';
    window.mainWindowUI?.resizeWindowToContent();
  }
  async save(patch) {
    if (this.saving) return;
    const value = { ...this.value, ...patch }; this.saving = true; this.revision++; this.render();
    const status = document.getElementById('followUpSaveStatus');
    try {
      const result = await window.electronAPI.saveSettings({ codexFollowUp: value });
      if (!result?.success) throw new Error(result?.error || 'Could not save follow-up settings.');
      this.value = value; status.textContent = 'Saved for the next follow-up.';
    } catch (error) { status.textContent = error.message; }
    finally { this.saving = false; this.render(); }
  }
}
document.addEventListener('DOMContentLoaded', () => { window.followUpSettings = new FollowUpSettings(); });
