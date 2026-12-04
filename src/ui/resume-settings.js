'use strict';

class ResumeSettings {
  constructor() {
    this.resume = null;
    this.busy = false;
    this.revision = 0;
    this.input = document.getElementById('resumePath');
    this.status = document.getElementById('resumeStatus');
    this.preview = document.getElementById('resumePreview');
    this.dropZone = document.getElementById('resumeDropZone');
    this.buttons = ['selectResumePath', 'pasteResumePath', 'refreshResume', 'previewResume', 'removeResume']
      .map(id => document.getElementById(id));
    document.getElementById('selectResumePath').addEventListener('click', event => {
      event.stopPropagation();
      this.update(() => window.electronAPI.chooseResumeFile());
    });
    document.getElementById('pasteResumePath').addEventListener('click', event => {
      event.stopPropagation();
      this.pastePath();
    });
    document.getElementById('refreshResume').addEventListener('click', () => this.update(() => window.electronAPI.refreshResumeFile()));
    document.getElementById('removeResume').addEventListener('click', () => this.update(() => window.electronAPI.clearResumeFile()));
    document.getElementById('previewResume').addEventListener('click', async () => {
      if (!this.preview.hidden) { this.preview.hidden = true; this.resize(); return; }
      const result = await window.electronAPI.getResumePreview();
      if (!result.success) { this.message(result.error, true); return; }
      this.preview.textContent = result.text;
      this.preview.hidden = false;
      this.resize();
    });
    this.dropZone.addEventListener('dragover', event => {
      event.preventDefault(); event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      this.dropZone.classList.add('is-dragging');
    });
    this.dropZone.addEventListener('dragleave', () => this.dropZone.classList.remove('is-dragging'));
    window.electronAPI.onResumeFileDropped(({ sourcePath, error }) => {
      this.dropZone.classList.remove('is-dragging');
      if (error) { this.message(error, true); return; }
      this.update(() => window.electronAPI.selectResumeFile(sourcePath));
    });
    window.electronAPI.onResumeContextChanged(resume => {
      this.revision++;
      this.apply(resume);
    });
    this.load();
  }

  resize() { window.mainWindowUI?.resizeWindowToContent(); }
  message(text, error = false) {
    this.status.textContent = text || '';
    this.status.classList.toggle('is-error', error);
    this.resize();
  }
  apply(resume) {
    this.resume = resume;
    this.input.value = resume.sourcePath || '';
    document.getElementById('resumeFileName').textContent = resume.fileName || 'Drop your resume here';
    this.preview.hidden = true;
    this.preview.textContent = '';
    this.message(resume.warning || (resume.ready
      ? `Ready · ${resume.words.toLocaleString()} words · Included in every answer.` : 'No resume file linked.'), Boolean(resume.warning));
    this.buttons.forEach(button => { button.disabled = this.busy || (!resume.ready && ['refreshResume', 'previewResume', 'removeResume'].includes(button.id)); });
  }
  async load() {
    if (this.busy) return;
    const revision = this.revision;
    try {
      const result = await window.electronAPI.getResumeSettings();
      if (revision !== this.revision) return;
      if (!result.success) throw new Error(result.error);
      this.apply(result.resume);
    } catch (error) { this.message(error.message || 'Resume settings are unavailable.', true); }
  }
  async pastePath() {
    return this.update(async () => {
      const result = await window.electronAPI.readClipboardText();
      if (!result.success) throw new Error(result.error || 'Clipboard text is unavailable.');
      const sourcePath = String(result.text || '').trim();
      if ((result.kind === 'files' && result.paths?.length > 1) || /[\r\n]/.test(sourcePath)) {
        throw new Error('Copy one resume file or its full path.');
      }
      if (!sourcePath) throw new Error('Copy a resume file or its full path first.');
      return window.electronAPI.selectResumeFile(sourcePath);
    });
  }
  async update(operation) {
    if (this.busy) return;
    this.busy = true;
    this.revision++;
    this.buttons.forEach(button => { button.disabled = true; });
    this.message('Updating resume…');
    let failure = '';
    try {
      const result = await operation();
      if (!result.success) throw new Error(result.error);
      this.resume = result.resume;
    } catch (error) { failure = error.message || 'The resume could not be updated.'; }
    finally {
      this.busy = false;
      if (this.resume) this.apply(this.resume);
      else this.buttons.filter(button => ['selectResumePath', 'pasteResumePath'].includes(button.id)).forEach(button => { button.disabled = false; });
      if (failure) this.message(failure, true);
    }
  }
}

document.addEventListener('DOMContentLoaded', () => { window.resumeSettings = new ResumeSettings(); });
