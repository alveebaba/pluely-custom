'use strict';
class InterviewSessionsUI {
  constructor() {
    this.api = window.electronAPI; this.enabled = false; this.state = null; this.seen = new Set(); this.visibleEntries = []; this.busy = false;
    this.panel = document.getElementById('interviewSessionPanel'); this.body = this.panel.querySelector('.session-panel-body');
    this.status = document.getElementById('sessionStatus'); this.fields = {};
    const form = document.getElementById('sessionPrepFields');
    for (const [key, label, placeholder, multiline, max] of [
      ['title','Session name (optional)','For example, Acme · Backend round',false,120],
      ['company','Company','Company name',false,150], ['role','Position','For example, Senior Backend Engineer',false,150],
      ['interviewDate','Interview date (optional)','For example, September 22 at 10 am',false,80],
      ['jobDescription','Job description','Paste the role description and requirements',true,24000],
      ['notes','Background and prep notes','Interview format, topics to practice, interviewer details, or points to emphasize',true,24000],
    ]) {
      const labelNode = document.createElement('label'); labelNode.className = 'session-field';
      const caption = document.createElement('span'); caption.textContent = label; labelNode.append(caption);
      const row = document.createElement('div'); row.className = 'session-field-row';
      const field = document.createElement(multiline ? 'textarea' : 'input'); field.id = `session-${key}`; field.readOnly = true; field.tabIndex = -1; field.placeholder = placeholder; field.maxLength = max;
      row.append(field, this.button('Paste', () => this.typing.paste(field)));
      labelNode.append(row); form.append(labelNode); this.fields[key] = field;
      field.addEventListener('input', () => { this.formDirty = true; this.message('Changes will be saved when you close this form.'); });
    }
    const search = document.getElementById('sessionSearch');
    this.typing = new window.ProjectFieldTyping(this.panel, [search, ...Object.values(this.fields)], document.getElementById('sessionTypingStatus'),
      { owner: 'session-prep', setTyping: this.api.setSessionTyping, clipRoot: this.body });
    search.addEventListener('input', () => this.renderList());
    document.getElementById('sessionArchived').addEventListener('change', () => this.renderList());
    document.getElementById('sessionTitleButton').addEventListener('click', () => this.showHistory());
    document.getElementById('sessionHistoryButton').addEventListener('click', () => this.showHistory());
    document.getElementById('sessionNewButton').addEventListener('click', () => this.newChat());
    document.getElementById('sessionPanelNew').addEventListener('click', () => this.newChat());
    document.getElementById('sessionDetailsButton').addEventListener('click', () => this.showForm(false));
    document.getElementById('sessionExportButton').addEventListener('click', () => this.exportDiagnostics());
    document.getElementById('sessionPanelClose').addEventListener('click', () => this.close());
    document.getElementById('sessionSaveButton').addEventListener('click', () => this.save());
    document.getElementById('sessionFinishButton').addEventListener('click', () => this.withSavedPrep(() => this.action(() => this.api.finishInterviewSession())));
    document.getElementById('sessionDuplicateButton').addEventListener('click', () => this.withSavedPrep(() => this.action(() => this.api.createInterviewSession({ copyFrom: this.state.active.id }))));
    document.getElementById('sessionArchiveButton').addEventListener('click', () => this.withSavedPrep(() => this.action(() => this.api.archiveInterviewSession(this.state.active.id, !this.state.active.archived))));
    document.getElementById('sessionModeButton').addEventListener('click', () => this.action(() => this.api.updateInterviewSession(this.state.active.id, { mode: this.state.active.mode === 'prep' ? 'interview' : 'prep' })));
    document.getElementById('sessionPrepPlan').addEventListener('click', () => window.sendPrepPrompt?.('Help me build a practical interview preparation plan for this role using the background I shared.'));
    document.getElementById('sessionMockInterview').addEventListener('click', () => window.sendPrepPrompt?.('Run a mock interview for this role or field. Ask one question at a time and coach me after each answer.'));
    document.getElementById('sessionRefreshBackground').addEventListener('change', () => {
      document.getElementById('sessionBackgroundHint').textContent = 'Saving will copy the selected resume and project revisions from Settings into this interview.';
    });
    const draft = document.getElementById('messageInput');
    draft.addEventListener('input', () => {
      if (!this.enabled) return;
      this.pendingDraft = { id: this.state.active.id, text: draft.value }; clearTimeout(this.draftTimer);
      this.draftTimer = setTimeout(() => this.flushDraft(), 200);
    });
    document.getElementById('sessionPrep').addEventListener('change', () => { this.formDirty = true; });
    this.api.onInterviewSessionActivated?.(state => { this.apply(state); this.formDirty = false; this.close(true); });
    this.api.onInterviewSessionsChanged?.(state => {
      if (!this.state) return;
      this.state.sessions = state.sessions; this.state.changing = state.changing;
      const oldMode = this.state.active.mode;
      const current = state.sessions.find(session => session.id === this.state.active.id); if (current) Object.assign(this.state.active, current);
      if (oldMode !== this.state.active.mode) this.renderConversation();
      this.header(); if (!document.getElementById('sessionHistory').hidden) this.renderList();
      if (state.changing) this.message('Saving and opening the interview…');
    });
    this.api.onInterviewSessionEntry?.(({ sessionId, entry, summary }) => {
      if (!this.enabled || sessionId !== this.state.active.id || this.seen.has(entry.id)) return;
      this.visibleEntries.push(entry); this.renderEntry(entry);
      if (summary) {
        Object.assign(this.state.active, summary);
        const listed = this.state.sessions.find(session => session.id === sessionId); if (listed) Object.assign(listed, summary);
      } else this.state.active.messageCount += 1;
      this.header();
    });
    this.api.onInterviewSessionError?.(data => { this.message(data.error, true); window.addMessage?.(data.error, 'system', true); });
    this.load();
  }
  button(label, action) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'icon-button'; button.textContent = label;
    button.addEventListener('click', event => { event.preventDefault(); Promise.resolve().then(action).catch(error => this.message(error.message, true)); }); return button;
  }
  async exportDiagnostics() {
    if (!this.enabled || this.exporting) return;
    this.exporting = true;
    const sessionId = this.state.active.id, sessionTitle = this.state.active.title || 'this session';
    const button = document.getElementById('sessionExportButton'), status = document.getElementById('sessionExportStatus');
    button.disabled = true; button.textContent = 'Exporting…'; status.hidden = false; status.textContent = `Saving the diagnostic ZIP for ${sessionTitle}…`;
    try {
      await this.flushDraft();
      const result = await this.api.exportSessionDiagnostics(sessionId, true);
      if (!result.success) throw new Error(result.error);
      status.textContent = `Export ready for ${sessionTitle}: ${result.export.events} events and ${result.export.screenshots} screenshots. Includes conversation and supplied background. `;
      status.append(this.button('Show file', () => this.api.revealSessionExport(result.export.path)), this.button('Dismiss', () => { status.hidden = true; }));
    } catch (error) { status.textContent = error.message || 'The log could not be exported.'; }
    finally { this.exporting = false; button.disabled = false; button.textContent = 'Export log'; }
  }
  message(text = '', error = false) {
    this.status.textContent = text; this.status.classList.toggle('is-error', error);
    if (error && this.panel.hidden) document.getElementById('chatActionStatus').textContent = text;
  }
  async load() {
    try {
      const result = await this.api.getInterviewSessions(); if (!result.success) throw new Error(result.error);
      this.apply(result.state);
      if (!result.state.legacyImported) {
        let old = []; try { old = JSON.parse(localStorage.getItem('opencluely_chat_history_v1') || '[]'); } catch (_) {}
        const imported = await this.api.importLegacyInterview(old); if (imported.success) { this.state.sessions = imported.state.sessions; this.state.legacyImported = true; }
      }
    } catch (error) {
      this.message(error.message || 'Interview history is unavailable.', true);
      if ((this.loadAttempts = (this.loadAttempts || 0) + 1) < 8) setTimeout(() => this.load(), 500);
    }
  }
  header() {
    if (!this.state?.active) return;
    const active = this.state.active;
    document.getElementById('sessionTitleButton').textContent = active.title;
    const prep = (active.mode || 'prep') === 'prep';
    document.getElementById('sessionBadge').textContent = active.archived ? 'Archived' : active.status === 'finished' ? 'Finished' : prep ? 'Preparation' : 'Interview';
    document.getElementById('sessionModeButton').textContent = prep ? 'Prep chat' : 'Interview answers';
    document.getElementById('sessionModeButton').setAttribute('aria-pressed', String(prep));
    document.getElementById('sessionPrepPlan').hidden = !prep; document.getElementById('sessionMockInterview').hidden = !prep;
    document.getElementById('messageInput').placeholder = prep ? active.messageCount ? 'Reply, ask a prep question, or add more background…' : 'Paste a job description or tell me what you’re preparing for…' : 'Click here to ask about this interview…';
  }
  apply(state) {
    if (!state?.active) return;
    const sameSession = this.state?.active?.id === state.active.id;
    const sameMode = this.state?.active?.mode === state.active.mode;
    const preserveMessages = sameSession && (state.active.revision < this.state.active.revision ||
      (state.active.messageCount >= this.state.active.messageCount && state.active.messages.length <= this.visibleEntries.length && state.active.messages.every((entry, index) =>
        this.visibleEntries[this.visibleEntries.length - state.active.messages.length + index]?.id === entry.id)));
    if (!sameSession) {
      if (!this.exporting) document.getElementById('sessionExportStatus').hidden = true;
      this.typing.reset();
      if (window.chatTypingUI) {
        window.chatTypingUI.setEnabled(false); window.chatTypingUI.requestVersion += 1;
        window.chatTypingUI.pending = false; window.chatTypingUI.history = []; window.chatTypingUI.redo = [];
      }
    }
    if (preserveMessages) {
      state.active.messageCount = Math.max(state.active.messageCount, this.state.active.messageCount);
      state.active.historyOffset = Math.max(0, state.active.messageCount - this.visibleEntries.length);
    }
    this.state = state; this.enabled = true; this.header();
    if (!preserveMessages) this.visibleEntries = [...state.active.messages];
    if (!preserveMessages || !sameMode) this.renderConversation();
    const draft = document.getElementById('messageInput'); draft.value = this.pendingDraft?.id === state.active.id ? this.pendingDraft.text : state.active.draft || ''; draft.dispatchEvent(new Event('input', { bubbles: true }));
    window.ProjectSources?.render(document.getElementById('chatContext'), { contextLabel: [state.active.resumeName, ...state.active.projects.map(project => project.name)].filter(Boolean).join(' + '), sources: [] });
    if (!this.visibleEntries.length && !preserveMessages) window.showInterviewEmptyState?.(state.active);
    this.message(state.warning || '');
  }
  renderEntry(entry) {
    if (this.seen.has(entry.id)) return;
    this.seen.add(entry.id); window.renderInterviewEntry?.(entry);
  }
  renderConversation() {
    this.seen.clear(); window.replaceInterviewConversation?.();
    for (const entry of this.visibleEntries) this.renderEntry(entry);
    this.olderButton();
  }
  olderButton() {
    document.getElementById('sessionOlderMessages')?.remove();
    if (!this.state.active.historyOffset) return;
    const button = this.button('Show earlier messages', async () => {
      const id = this.state.active.id, result = await this.api.olderInterviewMessages(id, this.state.active.historyOffset);
      if (!result.success) throw new Error(result.error); if (id !== this.state.active.id) return;
      this.state.active.historyOffset = result.page.historyOffset;
      this.visibleEntries = [...result.page.messages, ...this.visibleEntries];
      const messages = document.getElementById('chatMessages'), previousHeight = messages.scrollHeight;
      window.replaceInterviewConversation?.(); this.seen.clear(); this.visibleEntries.forEach(entry => this.renderEntry(entry)); this.olderButton();
      messages.scrollTop = messages.scrollHeight - previousHeight;
    });
    button.id = 'sessionOlderMessages'; button.classList.add('session-older'); document.getElementById('chatMessages').prepend(button);
  }
  async flushDraft() {
    clearTimeout(this.draftTimer); const draft = this.pendingDraft; this.pendingDraft = null;
    if (draft) { const result = await this.api.saveInterviewDraft(draft.id, draft.text); if (!result.success) this.message(result.error, true); }
  }
  async openPanel(title, kind = 'prep') {
    await window.chatTypingUI?.setEnabled(false);
    document.getElementById('chatContainer').classList.add('session-panel-open');
    this.panel.hidden = false; document.getElementById('sessionPanelTitle').textContent = title;
    await this.api.resizeChatWindow({ mode: 'panel', open: true, kind });
  }
  async close(force = false) {
    if (!force && this.formDirty && !document.getElementById('sessionPrep').hidden) return this.save();
    this.typing.stop(); if (this.panel.hidden) return;
    this.panel.hidden = true;
    document.getElementById('chatContainer').classList.remove('session-panel-open');
    try { await this.api.resizeChatWindow({ mode: 'panel', open: false }); } catch (error) { this.message(error.message, true); }
    if (document.getElementById('chatFitButton').getAttribute('aria-pressed') === 'true') window.fitChatToContent?.();
  }
  async showHistory() {
    if (!this.enabled) return this.load();
    if (this.formDirty && !await this.save()) return;
    document.getElementById('sessionHistory').hidden = false; document.getElementById('sessionPrep').hidden = true;
    document.getElementById('sessionSaveArea').hidden = true;
    this.renderList(); await this.openPanel('Interview sessions', 'history');
  }
  renderList() {
    const list = document.getElementById('sessionList'); list.replaceChildren();
    const query = document.getElementById('sessionSearch').value.trim().toLowerCase(), archived = document.getElementById('sessionArchived').checked;
    const sessions = this.state.sessions.filter(session => (archived || !session.archived) && `${session.title} ${session.company} ${session.role} ${session.preview} ${session.searchText || ''}`.toLowerCase().includes(query));
    for (const session of sessions.slice(0, 100)) {
      const row = document.createElement('div'); row.className = `session-row${session.id === this.state.active.id ? ' is-current' : ''}`;
      const open = this.button('', () => this.action(() => this.api.openInterviewSession(session.id))); open.className = 'session-open';
      const name = document.createElement('strong'); name.textContent = session.title;
      const detail = document.createElement('small'); detail.textContent = `${session.archived ? 'Archived' : session.status === 'finished' ? 'Finished' : session.status === 'prepared' ? 'Prepared' : 'In progress'} · ${session.interviewDate || new Date(session.updatedAt).toLocaleDateString()} · ${session.messageCount} messages`;
      open.append(name, detail); row.append(open);
      if (session.id !== this.state.active.id) {
        row.append(this.button(session.archived ? 'Restore' : 'Archive', () => this.action(() => this.api.archiveInterviewSession(session.id, !session.archived), false)));
        const remove = this.button('Delete', async () => {
          if (!remove.dataset.confirm || Date.now() > Number(remove.dataset.confirm)) { remove.dataset.confirm = String(Date.now() + 4000); remove.textContent = 'Confirm delete'; return; }
          await this.action(() => this.api.deleteInterviewSession(session.id), false);
        }); row.append(remove);
      }
      list.append(row);
    }
    if (!sessions.length) { const empty = document.createElement('p'); empty.className = 'session-empty'; empty.textContent = query ? 'No matching interviews.' : 'No sessions here yet. Use New interview to prepare one.'; list.append(empty); }
    if (sessions.length > 100) { const note = document.createElement('p'); note.className = 'session-help'; note.textContent = 'Showing 100 matches. Search by company or role to narrow the list.'; list.append(note); }
  }
  async showForm(isNew) {
    if (!this.enabled) return this.load();
    if (this.busy) return;
    if (this.formDirty && !await this.save()) return;
    try {
      const requestedId = this.state.active.id;
      const fresh = await this.api.getInterviewSessions();
      if (fresh.success && fresh.state.active.id === this.state.active.id) this.state.active = fresh.state.active;
      const result = await this.api.interviewSessionOptions(); if (!result.success) throw new Error(result.error);
      if (this.busy || requestedId !== this.state.active.id) return;
      this.newSession = isNew; this.editId = isNew ? null : this.state.active.id;
      this.typing.reset();
      const current = isNew ? {} : this.state.active;
      document.getElementById('sessionChatBackground').hidden = !current.chatBackground;
      document.getElementById('sessionChatBackgroundText').textContent = current.chatBackground || '';
      for (const [key, field] of Object.entries(this.fields)) field.value = key === 'title' ? current.customTitle || '' : current[key] || '';
      document.getElementById('sessionUseResume').checked = isNew ? result.options.resume.ready : current.useResume;
      document.getElementById('sessionResumeLabel').textContent = isNew ? result.options.resume.fileName || 'No resume selected in Settings' : current.resumeName || result.options.resume.fileName || 'No saved resume';
      document.getElementById('sessionRefreshBackground').checked = false;
      document.getElementById('sessionRefreshLabel').hidden = isNew;
      const selected = new Set(isNew ? result.options.projects.filter(project => project.enabled && project.available).map(project => project.id) : current.projects.map(project => project.id));
      const choices = [...result.options.projects]; if (!isNew) for (const project of current.projects) if (!choices.some(item => item.id === project.id)) choices.push({ ...project, available: true, savedOnly: true });
      const projectList = document.getElementById('sessionProjects'); projectList.replaceChildren();
      for (const project of choices) {
        const label = document.createElement('label'); label.className = 'session-project';
        const check = document.createElement('input'); check.type = 'checkbox'; check.value = project.id; check.checked = selected.has(project.id); check.disabled = !project.available && !check.checked;
        label.append(check, document.createTextNode(` ${project.name}${project.savedOnly ? ' · saved copy' : !project.available ? ' · verify public access in Settings' : ''}`)); projectList.append(label);
      }
      if (!choices.length) projectList.textContent = 'Add local folders or public GitHub projects in Settings to include them here.';
      document.getElementById('sessionBackgroundHint').textContent = isNew ? 'A copy of this background will be saved for this interview.' : 'This interview uses its saved background. Updates in Settings do not change it automatically.';
      document.getElementById('sessionSaveButton').textContent = isNew ? 'Create interview' : 'Save details';
      document.getElementById('sessionExistingActions').hidden = isNew;
      document.getElementById('sessionArchiveButton').textContent = current.archived ? 'Restore from archive' : 'Archive';
      this.formDirty = false;
      document.getElementById('sessionHistory').hidden = true; document.getElementById('sessionPrep').hidden = false;
      document.getElementById('sessionSaveArea').hidden = false;
      await this.openPanel(isNew ? 'Prepare a new interview' : 'Interview details');
      this.body.scrollTop = 0; this.message('');
    } catch (error) { this.message(error.message, true); }
  }
  async action(run, close = true) {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.typing.stop(); await window.chatTypingUI?.setEnabled(false); await this.flushDraft();
      this.message('Saving…');
      const result = await run(); if (!result.success) throw new Error(result.error);
      const changed = result.state?.active?.id !== this.state?.active?.id;
      if (result.state && (changed || close)) this.apply(result.state);
      else if (result.state) { this.state = result.state; this.header(); this.renderList(); }
      if (close) { this.formDirty = false; await this.close(true); } this.message(''); return true;
    } catch (error) { this.message(error.message, true); return false; }
    finally { this.busy = false; }
  }
  save() {
    const details = Object.fromEntries(Object.entries(this.fields).map(([key, field]) => [key, field.value]));
    details.useResume = document.getElementById('sessionUseResume').checked;
    details.projectIds = [...document.querySelectorAll('#sessionProjects input:checked')].map(input => input.value);
    details.refreshBackground = document.getElementById('sessionRefreshBackground').checked;
    return this.action(() => this.newSession ? this.api.createInterviewSession(details) : this.api.updateInterviewSession(this.editId, details));
  }
  async newChat() {
    if (!this.enabled) return this.load();
    if (this.formDirty && !await this.save()) return;
    return this.action(() => this.api.createInterviewSession({}));
  }
  async withSavedPrep(action) { if (this.formDirty && !await this.save()) return; return action(); }
}
document.addEventListener('DOMContentLoaded', () => { window.interviewSessionsUI = new InterviewSessionsUI(); });
