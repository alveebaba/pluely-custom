'use strict';
class ProjectSettings {
  constructor() {
    this.root = document.getElementById('projectSettings'); this.state = { projects: [], jobs: [] }; this.pages = new Map(); this.excluded = new Map(); this.kind = 'local'; this.scope = 'project';
    this.folderRequest = 0; this.folderListing = null; this.folderLoading = false;
    this.root.innerHTML = `<h2 class="settings-section-title">Local folder memory</h2>
      <p class="model-description">Link a folder of notes, documents, or code to keep as memory across restarts. Enabled memory is available for new questions. Relevant excerpts are sent to your chosen AI model.</p>
      <div class="project-actions" id="memoryAddActions"></div>
      <p class="model-description">Files are cached locally after review. Refresh to include changes. Exclude files, disable memory, or remove it without deleting the original folder. Indexing reads files; it never runs project code.</p>
      <h3 class="project-section-label">Memory and projects</h3>
      <div class="project-actions" id="projectAddActions"></div><div id="projectList"></div>
      <div id="projectForm" hidden><h3 id="projectFormTitle">Add project</h3><p id="projectFormHint" class="model-description"></p><div id="projectFields"></div>
      <div id="memoryFolderBrowser" class="memory-folder-browser" role="group" aria-label="Select a local memory folder" hidden>
        <h4>Select folder</h4><p class="model-description">Browse folders here, or paste a full path. Only the folder you choose will be prepared for review.</p>
        <div class="project-field"><label for="memoryFolderPath">Folder path</label><div class="custom-model-row">
          <input id="memoryFolderPath" type="text" readonly tabindex="-1" maxlength="4096" placeholder="Paste a full folder path" autocomplete="off" spellcheck="false">
          <button id="memoryFolderPaste" class="model-secondary-button" type="button">Paste</button>
          <button id="memoryFolderOpen" class="model-secondary-button" type="button">Open path</button>
        </div></div>
        <div id="memoryFolderRoots" class="project-actions" role="group" aria-label="Drives and starting folders"></div>
        <button id="memoryFolderUp" class="model-secondary-button" type="button" disabled>Parent folder</button>
        <div id="memoryFolderDirectories" class="memory-folder-directories" role="group" aria-label="Child folders"></div>
        <p id="memoryFolderStatus" class="resume-status" role="status" aria-live="polite"></p>
        <div class="project-actions">
          <button id="memoryFolderChoose" class="model-secondary-button" type="button" disabled>Choose this folder</button>
          <button id="memoryFolderClose" class="model-secondary-button" type="button">Cancel browsing</button>
        </div>
      </div>
      <details><summary>File selection and limits</summary><div id="projectExtraFields"></div>
      <label>Maximum files <output id="projectFilesValue"></output><input id="projectFilesLimit" type="range" min="100" max="10000" step="100" value="5000"></label>
      <label>Per-file text (KB) <output id="projectFileValue"></output><input id="projectFileLimit" type="range" min="64" max="1024" step="64" value="256"></label>
      <label>Total text (MB) <output id="projectTotalValue"></output><input id="projectTotalLimit" type="range" min="1" max="100" step="1" value="20"></label></details>
      <div class="project-actions" id="projectFormActions"></div></div>
      <p id="projectStatus" class="resume-status" role="status" aria-live="polite"></p><div id="projectJobs"></div>`;
    this.root.addEventListener('click', event => event.stopPropagation());
    this.root.addEventListener('toggle', () => this.resize(), true);
    this.fields = {}; this.fieldLabels = {};
    const main = this.root.querySelector('#projectFields'), extra = this.root.querySelector('#projectExtraFields');
    for (const [key, label, placeholder] of [
      ['location', 'Folder path or GitHub repository URL', 'Paste a full folder path or https://github.com/owner/repo'],
      ['name', 'Project name (optional)', 'Defaults to the folder or repository name'],
      ['alias', 'Name used on your resume (optional)', 'For example, Atlas'],
      ['contribution', 'My contribution (optional)', 'Describe what you personally worked on'],
      ['branch', 'GitHub branch or revision (optional)', 'Uses the default branch when blank'],
      ['includePaths', 'Override ignore rules for these paths (one per line)', 'src/useful-file.py'],
      ['excludePaths', 'Exclude these paths (one per line)', 'examples/private-demo'],
    ]) {
      const box = document.createElement('div'); box.className = 'project-field';
      const text = document.createElement('label'); text.textContent = label; text.htmlFor = `project-${key}`;
      const row = document.createElement('div'); row.className = 'custom-model-row';
      const input = document.createElement(['contribution', 'includePaths', 'excludePaths'].includes(key) ? 'textarea' : 'input');
      input.id = `project-${key}`; input.readOnly = true; input.tabIndex = -1; input.placeholder = placeholder; input.maxLength = ['includePaths', 'excludePaths'].includes(key) ? 20000 : key === 'contribution' ? 2000 : 4096;
      row.append(input, this.button('Paste', () => this.typing.paste(input)));
      box.append(text, row); (['includePaths', 'excludePaths'].includes(key) ? extra : main).append(box);
      this.fields[key] = input; this.fieldLabels[key] = text;
    }
    this.folderSelectButton = this.button('Select folder', () => this.openFolderBrowser());
    this.fields.location.parentElement.append(this.folderSelectButton);
    const note = document.createElement('p'); note.className = 'model-description';
    note.textContent = 'GitHub links must be public. No sign-in or token is used. Ignore overrides cannot include credentials, binaries, or dependency folders.';
    this.sourceHint = note;
    main.append(note);
    const typingStatus = document.createElement('p'); typingStatus.id = 'projectTypingStatus'; typingStatus.className = 'model-description'; typingStatus.setAttribute('role', 'status');
    typingStatus.textContent = 'Click a field to type or paste'; main.append(typingStatus);
    this.folderPath = this.root.querySelector('#memoryFolderPath');
    this.typing = new window.ProjectFieldTyping(this.root, [...Object.values(this.fields), this.folderPath], typingStatus);
    this.root.querySelector('#memoryAddActions').append(this.button('Paste folder path', async () => { this.form('local', null, 'memory'); await this.typing.paste(this.fields.location); }),
      this.button('Select folder', () => { this.form('local', null, 'memory'); return this.openFolderBrowser(); }));
    this.root.querySelector('#memoryFolderPaste').addEventListener('click', () => this.typing.paste(this.folderPath).catch(error => this.folderMessage(error.message, true)));
    this.root.querySelector('#memoryFolderOpen').addEventListener('click', () => this.browseFolders(this.folderPath.value));
    this.root.querySelector('#memoryFolderUp').addEventListener('click', () => { if (this.folderListing?.parent) this.browseFolders(this.folderListing.parent); });
    this.root.querySelector('#memoryFolderChoose').addEventListener('click', () => this.chooseFolder());
    this.root.querySelector('#memoryFolderClose').addEventListener('click', () => this.closeFolderBrowser());
    this.folderPath.addEventListener('input', () => this.updateFolderControls());
    this.root.querySelector('#projectAddActions').append(this.button('Add project folder', () => this.form('local')), this.button('Add GitHub repo', () => this.form('github')),
      this.button('Refresh enabled folders', async () => {
        if (this.refreshingAll) return;
        this.refreshingAll = true;
        try { this.message('Refreshing enabled memory and projects. Current answers keep their captured context.'); await this.call('refreshProjectSession'); this.message('Refresh finished. Each folder shows its latest status.'); }
        finally { this.refreshingAll = false; }
      }));
    this.indexButton = this.button('Index & review', () => this.prepare());
    this.root.querySelector('#projectFormActions').append(this.indexButton, this.button('Cancel', () => { this.closeFolderBrowser(); this.typing.reset(); this.root.querySelector('#projectForm').hidden = true; this.resize(); }));
    for (const [field, output] of [['Files', 'Files'], ['File', 'File'], ['Total', 'Total']]) {
      const slider = this.root.querySelector(`#project${field}Limit`), label = this.root.querySelector(`#project${output}Value`);
      slider.addEventListener('input', () => { label.textContent = slider.value; }); label.textContent = slider.value;
    }
    window.electronAPI.onProjectContextChanged(state => { this.state = state; this.render(); });
    this.load();
  }
  resize() { window.mainWindowUI?.resizeWindowToContent(); }
  message(text, error = false) { const node = this.root.querySelector('#projectStatus'); node.textContent = text || ''; node.classList.toggle('is-error', error); this.resize(); }
  button(text, action) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'model-secondary-button'; button.textContent = text;
    button.addEventListener('click', event => { event.stopPropagation(); Promise.resolve().then(action).catch(error => this.message(error.message || 'Project action failed.', true)); });
    return button;
  }
  async call(method, input) {
    const target = method === 'useProject' ? this.state.jobs.find(job => job.id === input?.jobId) : this.state.projects.find(project => project.id === (input?.id || input));
    const memory = target?.scope === 'memory';
    const result = await window.electronAPI[method](input); if (!result.success) throw new Error(result.error);
    if (result.state) { this.state = result.state; this.render(); }
    const messages = { useProject: memory ? 'Memory saved locally and available for new questions. Refresh it when the folder changes.' : 'Project ready. Relevant files will accompany new questions.', removeProject: `${memory ? 'Memory' : 'Project'} removed. Original source files were left unchanged.`,
      cancelProjectIndex: 'Review cancelled.', enableProject: `${memory ? 'Memory availability' : 'Project selection'} updated for new questions.`, refreshProject: `Refreshing ${memory ? 'memory' : 'project context'}…` };
    if (messages[method]) this.message(messages[method]); return result;
  }
  async load() { try { await this.call('getProjectSettings'); } catch (error) { this.message(error.message, true); } }
  form(kind, project = null, scope = project?.scope || 'project') {
    this.closeFolderBrowser(); this.typing.reset();
    this.kind = kind; this.scope = scope === 'memory' ? 'memory' : 'project'; this.editId = project?.id || null;
    const memory = this.scope === 'memory';
    for (const [key, input] of Object.entries(this.fields)) input.value = Array.isArray(project?.[key]) ? project[key].join('\n') : project?.[key] || '';
    this.fields.branch.parentElement.parentElement.hidden = kind !== 'github';
    this.fields.alias.parentElement.parentElement.hidden = memory;
    this.fieldLabels.contribution.textContent = memory ? 'Notes / purpose (optional)' : 'My contribution (optional)';
    this.fields.contribution.placeholder = memory ? 'What should these documents help with?' : 'Describe what you personally worked on';
    this.fieldLabels.location.textContent = kind === 'local' ? 'Folder path' : 'Public GitHub repository URL';
    this.fields.location.placeholder = kind === 'local' ? 'Paste a full local folder path' : 'https://github.com/owner/repo';
    this.fieldLabels.name.textContent = memory ? 'Memory label (optional)' : 'Project name (optional)';
    this.folderSelectButton.hidden = kind !== 'local';
    for (const [id, value] of [['Files', project?.limits?.files || 5000], ['File', (project?.limits?.fileBytes || 262144) / 1024], ['Total', (project?.limits?.totalBytes || 20971520) / 1048576]]) {
      this.root.querySelector(`#project${id}Limit`).value = value; this.root.querySelector(`#project${id}Value`).textContent = value;
    }
    this.root.querySelector('#projectFormTitle').textContent = project ? `Edit ${memory ? 'memory: ' : ''}${project.name}` : memory ? 'Add local folder memory' : kind === 'local' ? 'Add project folder' : 'Add GitHub repository';
    this.root.querySelector('#projectFormHint').textContent = memory ? 'Paste or select a folder, then index and review its files. It becomes available to your questions only after you select Use memory.' : 'Index and review files before using them as project context.';
    if (this.sourceHint) this.sourceHint.textContent = memory
      ? 'Reads text, Markdown, PDF, DOCX, and code from your chosen folder. PDF/DOCX files can be up to 10 MiB; extracted text follows the per-file limit. Credentials, detected secrets, generated files, and unsupported formats are skipped. Your original files stay unchanged.'
      : kind === 'github'
        ? 'GitHub links must be public. No sign-in or token is used. Ignore overrides cannot include credentials, unsupported binaries, or dependency folders.'
        : 'Reads source files from your chosen local folder. Credentials, detected secrets, generated files, and unsupported formats are skipped. Your original files stay unchanged.';
    this.root.querySelector('#projectForm').hidden = false; this.resize();
  }
  folderMessage(text, error = false) {
    const status = this.root.querySelector('#memoryFolderStatus');
    status.textContent = text || ''; status.classList.toggle('is-error', error); this.resize();
  }
  updateFolderControls() {
    const listing = this.folderListing;
    const visible = !this.root.querySelector('#memoryFolderBrowser').hidden;
    this.root.querySelector('#memoryFolderChoose').disabled = !visible || this.folderLoading || !listing?.path || this.folderPath.value !== listing.path;
    this.root.querySelector('#memoryFolderUp').disabled = this.folderLoading || !listing?.parent;
    this.root.querySelector('#memoryFolderOpen').disabled = this.folderLoading || !this.folderPath.value.trim();
    this.root.querySelector('#memoryFolderPaste').disabled = this.folderLoading;
    if (this.indexButton) this.indexButton.disabled = Boolean(visible || this.preparing);
  }
  async openFolderBrowser() {
    this.root.querySelector('#memoryFolderBrowser').hidden = false;
    await this.browseFolders(this.fields.location.value || undefined);
  }
  closeFolderBrowser() {
    this.folderRequest += 1; this.folderLoading = false; this.folderListing = null;
    if (this.typing?.field === this.folderPath) this.typing.stop();
    this.root.querySelector('#memoryFolderBrowser').hidden = true;
    this.updateFolderControls(); this.resize();
  }
  async browseFolders(sourcePath) {
    const path = typeof sourcePath === 'string' ? sourcePath.trim() : '';
    const request = ++this.folderRequest;
    this.typing.stop(); this.folderLoading = true; this.folderListing = null;
    if (path) this.folderPath.value = path;
    this.root.querySelector('#memoryFolderRoots').replaceChildren();
    this.root.querySelector('#memoryFolderDirectories').replaceChildren();
    this.folderMessage('Loading folders…'); this.updateFolderControls();
    try {
      const result = await window.electronAPI.listMemoryFolders(path ? { path } : {});
      if (request !== this.folderRequest || this.root.querySelector('#memoryFolderBrowser').hidden) return;
      if (!result.success) throw new Error(result.error || 'This folder could not be opened.');
      this.folderListing = result;
      this.folderPath.value = result.path || '';
      this.folderPath.setSelectionRange(this.folderPath.value.length, this.folderPath.value.length);
      const roots = this.root.querySelector('#memoryFolderRoots');
      for (const root of result.roots || []) roots.append(this.button(root.name, () => this.browseFolders(root.path)));
      const directories = this.root.querySelector('#memoryFolderDirectories');
      for (const folder of result.directories || []) {
        const button = this.button(folder.name, () => this.browseFolders(folder.path));
        button.classList.add('memory-folder-entry'); button.setAttribute('aria-label', `Open folder ${folder.name}`); directories.append(button);
      }
      if (!(result.directories || []).length) directories.textContent = result.path ? 'No child folders. You can choose this folder.' : 'Choose a drive or starting folder above.';
      this.folderMessage(result.truncated ? 'Only part of this folder list is shown. Paste a full path to open another folder.' : result.path ? 'Choose this folder, or open a child folder. No files have been indexed yet.' : 'Select a starting folder.');
    } catch (error) {
      if (request === this.folderRequest) this.folderMessage(error.message || 'Folders are unavailable. Paste a full path and try again.', true);
    } finally {
      if (request === this.folderRequest) { this.folderLoading = false; this.updateFolderControls(); this.resize(); }
    }
  }
  chooseFolder() {
    if (this.folderLoading || !this.folderListing?.path || this.folderPath.value !== this.folderListing.path || this.root.querySelector('#memoryFolderBrowser').hidden) return;
    const path = this.folderListing.path;
    this.fields.location.value = path;
    this.fields.location.setSelectionRange(path.length, path.length);
    this.fields.location.dispatchEvent(new Event('input', { bubbles: true }));
    this.closeFolderBrowser();
    this.message('Folder selected. Click Index & review to inspect the files before using them.');
  }
  async prepare() {
    if (this.preparing) return;
    this.preparing = true;
    try {
    const input = Object.fromEntries(Object.entries(this.fields).map(([key, node]) => [key, ['includePaths', 'excludePaths'].includes(key) ? node.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) : node.value]));
    input.kind = this.kind; input.id = this.editId; input.scope = this.scope;
    input.limits = { files: Number(this.root.querySelector('#projectFilesLimit').value), fileBytes: Number(this.root.querySelector('#projectFileLimit').value) * 1024, totalBytes: Number(this.root.querySelector('#projectTotalLimit').value) * 1048576 };
   
    await this.call('prepareProject', input); this.closeFolderBrowser(); this.typing.reset(); this.root.querySelector('#projectForm').hidden = true;
    this.message(`Indexing for review. Exclude any unwanted files, then click ${input.scope === 'memory' ? 'Use memory' : 'Use project'}.`); await this.load();
    } finally { this.preparing = false; this.updateFolderControls(); }
  }
  render() {
    const list = this.root.querySelector('#projectList'); list.replaceChildren();
    for (const project of this.state.projects) {
      const memory = project.scope === 'memory';
      const card = document.createElement('div'); card.className = 'project-card';
      const label = document.createElement('label'), toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = project.enabled;
      toggle.setAttribute('aria-label', `${memory ? 'Use memory' : 'Use project'} ${project.name} for new questions`);
      toggle.addEventListener('change', () => this.call('enableProject', { id: project.id, enabled: toggle.checked }).catch(error => this.message(error.message, true)));
      label.append(toggle, document.createTextNode(` ${memory ? 'Memory' : 'Project'} · ${project.name}`)); card.append(label);
      const detail = document.createElement('p'); detail.className = 'model-description';
      detail.textContent = `${project.status} · ${project.snapshot.stats.files} files · ${(project.snapshot.revision.commit || project.snapshot.revision.contentHash).slice(0, 8)} · ${new Date(project.snapshot.indexedAt).toLocaleString()}`;
      card.append(detail);
      if (memory) { const note = document.createElement('p'); note.className = 'model-description'; note.textContent = `${project.enabled ? 'Available for new questions' : 'Disabled'} · Saved locally across restarts. Refresh to include folder changes.`; card.append(note); }
      if (project.error) { const error = document.createElement('p'); error.className = 'project-notice'; error.textContent = project.error; card.append(error); }
      const actions = document.createElement('div'); actions.className = 'project-actions';
      actions.append(this.button('Review files', async () => { await this.call('reviewProject', project.id); await this.load(); }),
        this.button('Edit', () => this.form(project.kind, project)), this.button('Refresh', () => this.call('refreshProject', project.id)),
        this.button(memory ? 'Remove memory' : 'Remove project', () => this.call('removeProject', project.id)));
      card.append(actions); list.append(card);
    }
    if (!this.state.projects.length) list.textContent = 'No folder memory or projects linked yet.';
    const jobs = this.root.querySelector('#projectJobs'); jobs.replaceChildren();
    for (const job of this.state.jobs) {
      const card = document.createElement('div'); card.className = 'project-card';
      const heading = document.createElement('strong'); heading.textContent = `${job.scope === 'memory' ? 'Memory · ' : ''}${job.name} · ${job.status === 'review' ? 'Review files' : job.status}`; card.append(heading);
      if (job.status === 'indexing') { const progress = document.createElement('p'); progress.textContent = `${job.progress?.visited || 0} entries checked · ${job.progress?.included || 0} files included`; card.append(progress); }
      if (job.error) { const error = document.createElement('p'); error.className = 'project-notice'; error.textContent = job.error; card.append(error); }
      if (job.report) this.reviewCard(card, job);
      card.append(this.button(job.status === 'indexing' ? 'Cancel indexing' : 'Dismiss review', () => this.call('cancelProjectIndex', job.id)));
      jobs.append(card);
    }
    if (this.state.error) this.message(this.state.error, true);
    this.resize();
  }
  reviewCard(card, job) {
    const report = job.report;
    if (!this.excluded.has(job.id)) this.excluded.set(job.id, new Set());
    const excluded = this.excluded.get(job.id), page = this.pages.get(job.id) || 0;
    const summary = document.createElement('p'); summary.className = 'model-description';
    summary.textContent = `${report.files.length - excluded.size} selected · ${report.stats.omitted} omitted${report.stats.listingIncomplete ? ' · Listing limit reached; index is partial' : ''}. Excluded files stay on disk.`; card.append(summary);
    const rows = document.createElement('div'); rows.className = 'project-file-list';
    for (const file of report.files.slice(page * 100, page * 100 + 100)) {
      const row = document.createElement('div'); row.className = 'project-file-row';
      const check = document.createElement('input'); check.type = 'checkbox'; check.checked = !excluded.has(file.path); check.setAttribute('aria-label', `Include ${file.path}`);
      check.addEventListener('change', () => { if (check.checked) excluded.delete(file.path); else excluded.add(file.path); summary.textContent = `${report.files.length - excluded.size} selected · ${report.stats.omitted} omitted.`; });
      row.append(check, this.button(file.path, async () => {
        const result = await this.call('projectFileExcerpt', { jobId: job.id, path: file.path });
        let pre = card.querySelector('.project-preview'); if (!pre) { pre = document.createElement('pre'); pre.className = 'project-preview'; card.append(pre); }
        pre.textContent = result.text + (result.truncated ? '\n[Preview shortened]' : ''); this.resize();
      })); rows.append(row);
    }
    card.append(rows);
    const actions = document.createElement('div'); actions.className = 'project-actions';
    if (page) actions.append(this.button('Previous files', () => { this.pages.set(job.id, page - 1); this.render(); }));
    if ((page + 1) * 100 < report.files.length) actions.append(this.button('Next files', () => { this.pages.set(job.id, page + 1); this.render(); }));
    actions.append(this.button('Select all', () => { excluded.clear(); this.render(); }), this.button('Select none', () => { report.files.forEach(file => excluded.add(file.path)); this.render(); }),
      this.button(job.scope === 'memory' ? 'Use memory' : 'Use project', () => this.call('useProject', { jobId: job.id, excluded: [...excluded] })));
    card.append(actions);
    const omitted = document.createElement('details'), title = document.createElement('summary'); title.textContent = 'Omitted files and reasons'; omitted.append(title);
    const text = document.createElement('pre'); text.className = 'project-preview';
    text.textContent = Object.entries(report.stats.reasons).map(([reason, count]) => `${reason}: ${count}`).join('\n') + '\n\n' + report.omitted.map(file => `${file.path} — ${file.reason}`).join('\n'); omitted.append(text); card.append(omitted);
  }
}
document.addEventListener('DOMContentLoaded', () => { window.projectSettings = new ProjectSettings(); });
