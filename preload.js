const { contextBridge, ipcRenderer, webUtils } = require('electron')

const DEFAULT_INTERFACE_TRANSPARENCY = 12;
let interfaceAppearanceRevision = 0;
const resumeDropListeners = new Set();

function normalizeInterfaceTransparency(value) {
  const source = value && typeof value === 'object' && value.transparency !== undefined
    ? value.transparency
    : value;
  const numeric = Math.round(Number(source));
  return Number.isFinite(numeric)
    ? Math.max(5, Math.min(35, numeric))
    : DEFAULT_INTERFACE_TRANSPARENCY;
}

function applyInterfaceTransparency(value) {
  const transparency = normalizeInterfaceTransparency(value);
  const surfaceOpacity = ((100 - transparency) / 100).toFixed(2);
  if (document.documentElement) {
    document.documentElement.style.setProperty('--overlay-surface-opacity', surfaceOpacity);
    document.documentElement.style.setProperty('--shortcut-menu-opacity', surfaceOpacity);
  }
  return transparency;
}

// Every packaged window uses this preload, so the saved interface appearance
// is applied consistently to the toolbar, chat, answer, and in-window menus.
ipcRenderer.on('shortcut-menu-transparency-changed', (_event, value) => {
  interfaceAppearanceRevision += 1;
  applyInterfaceTransparency(value);
});
ipcRenderer.on('shortcut-menu-transparency-preview', (_event, value) => {
  interfaceAppearanceRevision += 1;
  applyInterfaceTransparency(value);
});

async function loadSavedInterfaceTransparency() {
  const requestedAtRevision = interfaceAppearanceRevision;
  try {
    const settings = await ipcRenderer.invoke('get-settings');
    if (requestedAtRevision !== interfaceAppearanceRevision) return;
    applyInterfaceTransparency(settings && settings.shortcutMenuTransparency);
  } catch (_) {
    if (requestedAtRevision === interfaceAppearanceRevision) {
      applyInterfaceTransparency(DEFAULT_INTERFACE_TRANSPARENCY);
    }
  }
}

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  // Screenshot and OCR
  takeScreenshot: () => ipcRenderer.invoke('take-screenshot'),
  
  // Speech recognition
  startSpeechRecognition: () => ipcRenderer.invoke('start-speech-recognition'),
  stopSpeechRecognition: () => ipcRenderer.invoke('stop-speech-recognition'),
  sendAudioChunk: (buffer) => ipcRenderer.send('audio-chunk', { buffer }),
  getSpeechAvailability: () => ipcRenderer.invoke('get-speech-availability'),
  
  // Window management
  showAllWindows: () => ipcRenderer.invoke('show-all-windows'),
  hideAllWindows: () => ipcRenderer.invoke('hide-all-windows'),
  enableWindowInteraction: () => ipcRenderer.invoke('enable-window-interaction'),
  disableWindowInteraction: () => ipcRenderer.invoke('disable-window-interaction'),
  switchToChat: () => ipcRenderer.invoke('switch-to-chat'),
  hideChat: () => ipcRenderer.invoke('hide-chat'),
  resizeChatWindow: request => ipcRenderer.invoke('resize-chat-window', request),
  onChatWindowShown: callback => {
    const wrapped = () => callback();
    ipcRenderer.on('chat-window-shown', wrapped);
    return () => ipcRenderer.removeListener('chat-window-shown', wrapped);
  },
  requestFollowUp: (action, text = '') => ipcRenderer.invoke('chat-follow-up', { action, text }),
  onChatVisibilityChanged: callback => {
    const wrapped = (_event, data) => callback(data);
    ipcRenderer.on('chat-visibility-changed', wrapped);
    return () => ipcRenderer.removeListener('chat-visibility-changed', wrapped);
  },
  switchToSkills: () => ipcRenderer.invoke('switch-to-skills'),
  resizeWindow: (width, height, options = {}) => ipcRenderer.invoke('resize-window', {
    width,
    height,
    shortcutPopoverOpen: Boolean(options.shortcutPopoverOpen),
    popoverTop: Number.isFinite(options.popoverTop) ? options.popoverTop : 36,
  }),
  moveWindow: (deltaX, deltaY) => ipcRenderer.invoke('move-window', { deltaX, deltaY }),
  getWindowStats: () => ipcRenderer.invoke('get-window-stats'),
  
  // Session memory
  getSessionHistory: () => ipcRenderer.invoke('get-session-history'),
  getInterviewSessions: () => ipcRenderer.invoke('get-interview-sessions'),
  exportSessionDiagnostics: (id, includeImages = true) => ipcRenderer.invoke('export-session-diagnostics', { id, includeImages }),
  revealSessionExport: file => ipcRenderer.invoke('reveal-session-export', file),
  interviewSessionOptions: () => ipcRenderer.invoke('interview-session-options'),
  createInterviewSession: input => ipcRenderer.invoke('create-interview-session', input),
  openInterviewSession: id => ipcRenderer.invoke('open-interview-session', id),
  updateInterviewSession: (id, details) => ipcRenderer.invoke('update-interview-session', { id, details }),
  finishInterviewSession: () => ipcRenderer.invoke('finish-interview-session'),
  archiveInterviewSession: (id, archived) => ipcRenderer.invoke('archive-interview-session', { id, archived }),
  deleteInterviewSession: id => ipcRenderer.invoke('delete-interview-session', id),
  saveInterviewDraft: (id, text) => ipcRenderer.invoke('save-interview-draft', { id, text }),
  olderInterviewMessages: (id, before) => ipcRenderer.invoke('older-interview-messages', { id, before }),
  importLegacyInterview: entries => ipcRenderer.invoke('import-legacy-interview', entries),
  onInterviewSessionActivated: callback => ipcRenderer.on('interview-session-activated', (_event, state) => callback(state)),
  onInterviewSessionsChanged: callback => ipcRenderer.on('interview-sessions-changed', (_event, state) => callback(state)),
  onInterviewSessionEntry: callback => ipcRenderer.on('interview-session-entry', (_event, data) => callback(data)),
  onInterviewSessionError: callback => ipcRenderer.on('interview-session-error', (_event, data) => callback(data)),
  getLLMSessionHistory: () => ipcRenderer.invoke('get-llm-session-history'),
  clearSessionMemory: () => ipcRenderer.invoke('clear-session-memory'),
  formatSessionHistory: () => ipcRenderer.invoke('format-session-history'),
  sendChatMessage: (text) => ipcRenderer.invoke('send-chat-message', text),
  getSkillPrompt: (skillName) => ipcRenderer.invoke('get-skill-prompt', skillName),
  
  // Gemini LLM configuration
  setGeminiApiKey: (apiKey) => ipcRenderer.invoke('set-gemini-api-key', apiKey),
  getGeminiStatus: () => ipcRenderer.invoke('get-gemini-status'),
  testGeminiConnection: () => ipcRenderer.invoke('test-gemini-connection'),
  
  // Settings
  showSettings: () => ipcRenderer.invoke('show-settings'),
  hideSettings: () => ipcRenderer.invoke('hide-settings'),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  getAnswerView: () => ipcRenderer.invoke('get-answer-view'),
  selectAnswerView: (id, options = {}) => ipcRenderer.invoke('select-answer-view', { id, live: options.live === true }),
  cancelAnswerQuestion: id => ipcRenderer.invoke('cancel-answer-question', id),
  newScreenQuestion: () => ipcRenderer.invoke('new-screen-question'),
  solveScreenProblem: () => ipcRenderer.invoke('new-screen-question'),
  onAnswerViewState: callback => ipcRenderer.on('answer-view-state', (_event, state) => callback(state)),
  getAnswerModels: (options = {}) => ipcRenderer.invoke('get-answer-models', {
    provider: typeof options.provider === 'string' ? options.provider : undefined,
    force: options.force === true,
  }),
  onAnswerModelChanged: (callback) => {
    const wrapped = (_event, data) => callback(data);
    ipcRenderer.on('answer-model-changed', wrapped);
    return () => ipcRenderer.removeListener('answer-model-changed', wrapped);
  },
  getCodexModels: (options = {}) => ipcRenderer.invoke('get-codex-models', { force: options.force === true }),
  onCodexModelChanged: (callback) => {
    const wrapped = (_event, data) => callback(data);
    ipcRenderer.on('codex-model-changed', wrapped);
    return () => ipcRenderer.removeListener('codex-model-changed', wrapped);
  },
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  getKeyBindings: () => ipcRenderer.invoke('get-key-bindings'),
  getResumeSettings: () => ipcRenderer.invoke('get-resume-settings'),
  getProjectSettings: () => ipcRenderer.invoke('get-project-settings'),
  listMemoryFolders: input => ipcRenderer.invoke('list-memory-folders', input),
  prepareProject: input => ipcRenderer.invoke('prepare-project', input),
  useProject: input => ipcRenderer.invoke('use-project', input),
  reviewProject: id => ipcRenderer.invoke('review-project', id),
  projectFileExcerpt: input => ipcRenderer.invoke('project-file-excerpt', input),
  refreshProject: id => ipcRenderer.invoke('refresh-project', id),
  cancelProjectIndex: id => ipcRenderer.invoke('cancel-project-index', id),
  removeProject: id => ipcRenderer.invoke('remove-project', id),
  enableProject: input => ipcRenderer.invoke('enable-project', input),
  refreshProjectSession: () => ipcRenderer.invoke('refresh-project-session'),
  onProjectContextChanged: callback => ipcRenderer.on('project-context-changed', (_event, state) => callback(state)),
  onAnswerContext: callback => ipcRenderer.on('answer-context', (_event, state) => callback(state)),
  selectResumeFile: sourcePath => ipcRenderer.invoke('select-resume-file', sourcePath),
  chooseResumeFile: () => ipcRenderer.invoke('choose-resume-file'),
  onResumeFileDropped: callback => {
    resumeDropListeners.add(callback);
    return () => resumeDropListeners.delete(callback);
  },
  refreshResumeFile: () => ipcRenderer.invoke('refresh-resume-file'),
  clearResumeFile: () => ipcRenderer.invoke('clear-resume-file'),
  getResumePreview: () => ipcRenderer.invoke('get-resume-preview'),
  onResumeContextChanged: callback => {
    const wrapped = (_event, resume) => callback(resume);
    ipcRenderer.on('resume-context-changed', wrapped);
    return () => ipcRenderer.removeListener('resume-context-changed', wrapped);
  },
  setKeyBinding: (id, accelerator) => ipcRenderer.invoke('set-key-binding', { id, accelerator }),
  resetKeyBindings: () => ipcRenderer.invoke('reset-key-bindings'),
  setShortcutCaptureActive: (active) => ipcRenderer.invoke('set-shortcut-capture-active', Boolean(active)),
  onKeyBindingsChanged: (callback) => {
    const wrapped = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('key-bindings-changed', wrapped);
    return () => ipcRenderer.removeListener('key-bindings-changed', wrapped);
  },
  onShortcutMenuTransparencyChanged: (callback) => {
    const wrapped = (_event, value) => callback(value);
    ipcRenderer.on('shortcut-menu-transparency-changed', wrapped);
    return () => ipcRenderer.removeListener('shortcut-menu-transparency-changed', wrapped);
  },
  previewInterfaceTransparency: transparency => ipcRenderer.send('preview-interface-transparency', transparency),
  onShortcutCaptureInput: (callback) => {
    const wrapped = (_event, input) => callback(input);
    ipcRenderer.on('shortcut-capture-input', wrapped);
    return () => ipcRenderer.removeListener('shortcut-capture-input', wrapped);
  },

  // First-run onboarding
  getFirstRunStatus: () => ipcRenderer.invoke('get-first-run-status'),
  completeFirstRun: () => ipcRenderer.invoke('complete-first-run'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  closeOnboarding: () => ipcRenderer.invoke('close-onboarding'),
  detectWhisper: () => ipcRenderer.invoke('detect-whisper'),
  installWhisper: () => ipcRenderer.invoke('install-whisper'),
  downloadWhisperModel: (modelName) => ipcRenderer.invoke('download-whisper-model', modelName),
  onInstallProgress: (callback) => {
    const wrapped = (_event, line) => {
      try { callback(line); } catch (e) { console.error('onInstallProgress error:', e); }
    };
    ipcRenderer.on('install-progress', wrapped);
    return () => ipcRenderer.removeListener('install-progress', wrapped);
  },
  updateAppIcon: (iconKey) => ipcRenderer.invoke('update-app-icon', iconKey),
  updateActiveSkill: (skill) => ipcRenderer.invoke('update-active-skill', skill),
  restartAppForStealth: () => ipcRenderer.invoke('restart-app-for-stealth'),
  closeWindow: () => ipcRenderer.invoke('close-window'),
  notifyMainWindowReady: () => {
    try {
      ipcRenderer.send('main-window-ready');
    } catch (error) {
      console.error('Error notifying main window ready:', error);
    }
  },
  killApp: () => ipcRenderer.invoke('kill-app-tree'),
  readClipboardText: () => ipcRenderer.invoke('read-clipboard-text'),
  setChatTyping: (enabled, region, updateOnly = false) => ipcRenderer.invoke('set-chat-typing', Boolean(enabled), region, Boolean(updateOnly)),
  setProjectTyping: (enabled, region, updateOnly = false) => ipcRenderer.invoke('set-project-typing', Boolean(enabled), region, Boolean(updateOnly)),
  setSessionTyping: (enabled, region, updateOnly = false) => ipcRenderer.invoke('set-session-typing', Boolean(enabled), region, Boolean(updateOnly)),
  onChatTypingState: callback => ipcRenderer.on('chat-typing-state', (_event, state) => callback(state)),
  onChatTypingInput: callback => ipcRenderer.on('chat-typing-input', (_event, input) => callback(input)),
  quit: () => {
    try {
      ipcRenderer.send('quit-app');
    } catch (error) {
      console.error('Error in quit:', error);
    }
  },
  
  // LLM window specific methods
  expandLlmWindow: (contentMetrics) => ipcRenderer.invoke('expand-llm-window', contentMetrics),
  resizeLlmWindowForContent: (contentMetrics) => ipcRenderer.invoke('resize-llm-window-for-content', contentMetrics),
  onAnswerWindowShown: callback => {
    const wrapped = () => callback();
    ipcRenderer.on('answer-window-shown', wrapped);
    return () => ipcRenderer.removeListener('answer-window-shown', wrapped);
  },

  // Clipboard helper for reliable copy actions
  copyToClipboard: (text) => {
    try {
      return ipcRenderer.invoke('copy-to-clipboard', String(text ?? ''));
    } catch (e) {
      console.error('copyToClipboard failed:', e);
      return false;
    }
  },
  
  // Display management
  listDisplays: () => ipcRenderer.invoke('list-displays'),
  captureArea: (options) => ipcRenderer.invoke('capture-area', options),
  
  // Event listeners
  onTranscriptionReceived: (callback) => ipcRenderer.on('transcription-received', callback),
  onInterimTranscription: (callback) => ipcRenderer.on('interim-transcription', callback),
  onSpeechStatus: (callback) => ipcRenderer.on('speech-status', callback),
  onSpeechError: (callback) => ipcRenderer.on('speech-error', callback),
  onSpeechAvailability: (callback) => ipcRenderer.on('speech-availability', callback),
  onSessionEvent: (callback) => ipcRenderer.on('session-event', callback),
  onSessionCleared: (callback) => ipcRenderer.on('session-cleared', callback),
  onOcrCompleted: (callback) => ipcRenderer.on('ocr-completed', callback),
  onOcrError: (callback) => ipcRenderer.on('ocr-error', callback),
  onLlmResponse: (callback) => ipcRenderer.on('llm-response', callback),
  onLlmError: (callback) => ipcRenderer.on('llm-error', callback),
  onTranscriptionLlmResponse: (callback) => ipcRenderer.on('transcription-llm-response', callback),
  onTranscriptionLlmResponseStart: (callback) => ipcRenderer.on('transcription-llm-response-start', callback),
  onTranscriptionLlmResponseChunk: (callback) => ipcRenderer.on('transcription-llm-response-chunk', callback),
  onOpenGeminiConfig: (callback) => ipcRenderer.on('open-gemini-config', callback),
  onDisplayLlmResponse: (callback) => ipcRenderer.on('display-llm-response', callback),
  reportAnswerRendered: data => ipcRenderer.send('answer-rendered', data),
  onShowLoading: (callback) => ipcRenderer.on('show-loading', callback),
  onSkillChanged: (callback) => ipcRenderer.on('skill-changed', callback),
  onInteractionModeChanged: (callback) => ipcRenderer.on('interaction-mode-changed', callback),
  onRecordingStarted: (callback) => ipcRenderer.on('recording-started', callback),
  onRecordingStopped: (callback) => ipcRenderer.on('recording-stopped', callback),
  onCodingLanguageChanged: (callback) => ipcRenderer.on('coding-language-changed', callback),
  onMainWindowShown: (callback) => ipcRenderer.on('main-window-shown', callback),
  
  // Generic receive method
  receive: (channel, callback) => ipcRenderer.on(channel, callback),
  
  // Remove listeners
  removeAllListeners: (channel) => ipcRenderer.removeAllListeners(channel)
})

contextBridge.exposeInMainWorld('api', {
    send: (channel, data) => {
        let validChannels = [
            'close-settings',
            'quit-app',
            'save-settings',
            'toggle-recording',
            'toggle-interaction-mode',
            'update-skill',
            'window-loaded'
        ];
        if (validChannels.includes(channel)) {
            ipcRenderer.send(channel, data);
        } else {
            console.warn('Invalid IPC channel:', channel);
        }
    },
    receive: (channel, func) => {
        let validChannels = [
            'load-settings',
            'recording-state-changed',
            'interaction-mode-changed',
            'skill-updated',
            'update-skill',
            'recording-started',
            'recording-stopped'
        ];
        if (validChannels.includes(channel)) {
            ipcRenderer.on(channel, (event, ...args) => func(...args));
        }
    }
});

// Replace every native <select> with an in-renderer control while keeping the
// original element hidden as the state/form API. Chromium implements native
// select popups as separate OS surfaces, outside BrowserWindow protection.
function installProtectedSelectControls() {
  if (document.getElementById('protected-select-styles')) return;
  const style = document.createElement('style');
  style.id = 'protected-select-styles';
  style.textContent = `
    .protected-select-shell { position: relative; display: inline-block; min-width: 120px; }
    .protected-select-button { width: 100%; min-height: 30px; padding: 6px 28px 6px 9px; border: 1px solid rgba(255,255,255,.2); border-radius: 6px; background: rgba(30,30,34,.98); color: #fff; text-align: left; cursor: pointer; position: relative; }
    .protected-select-button::after { content: '▾'; position: absolute; right: 9px; top: 50%; transform: translateY(-50%); }
    .protected-select-menu { position: fixed; display: none; flex-direction: column; gap: 2px; min-width: 140px; max-height: 240px; overflow-y: auto; padding: 5px; border: 1px solid rgba(255,255,255,.18); border-radius: 8px; background: rgba(16,16,18,.99); box-shadow: 0 12px 30px rgba(0,0,0,.55); z-index: 2147483647; }
    .protected-select-menu.is-open { display: flex; }
    .protected-select-option { border: 0; border-radius: 5px; padding: 7px 9px; background: transparent; color: #fff; text-align: left; cursor: pointer; }
    .protected-select-option:hover, .protected-select-option[aria-selected='true'] { background: rgba(76,175,80,.34); }
  `;
  document.head.appendChild(style);

  const closeAll = except => {
    document.querySelectorAll('.protected-select-menu.is-open').forEach(menu => {
      if (menu !== except) menu.classList.remove('is-open');
    });
    document.querySelectorAll('.protected-select-button[aria-expanded="true"]').forEach(button => {
      if (!except || button.getAttribute('aria-controls') !== except.id) {
        button.setAttribute('aria-expanded', 'false');
      }
    });
  };

  const upgrade = select => {
    if (!(select instanceof HTMLSelectElement) || select.dataset.protectedSelect === 'true') return;
    select.dataset.protectedSelect = 'true';
    const shell = document.createElement('span');
    shell.className = 'protected-select-shell';
    const button = document.createElement('button');
    const menu = document.createElement('span');
    const menuId = `protected-select-${select.id || Math.random().toString(36).slice(2)}`;
    button.type = 'button';
    button.className = 'protected-select-button';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', menuId);
    menu.id = menuId;
    menu.className = 'protected-select-menu';
    menu.setAttribute('role', 'listbox');

    const sync = () => {
      const selected = select.options[select.selectedIndex] || select.options[0];
      button.textContent = selected ? selected.textContent : '';
      button.disabled = select.disabled;
      menu.querySelectorAll('.protected-select-option').forEach(option => {
        option.setAttribute('aria-selected', String(option.dataset.value === select.value));
      });
    };
    const buildOptions = () => {
      menu.replaceChildren();
      Array.from(select.options).forEach(source => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'protected-select-option';
        option.dataset.value = source.value;
        option.textContent = source.textContent;
        option.disabled = source.disabled;
        option.setAttribute('role', 'option');
        option.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          select.value = source.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          closeAll();
          sync();
        });
        menu.appendChild(option);
      });
      sync();
    };
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const opening = !menu.classList.contains('is-open');
      closeAll(opening ? menu : null);
      menu.classList.toggle('is-open', opening);
      button.setAttribute('aria-expanded', String(opening));
      if (opening) {
        const rect = button.getBoundingClientRect();
        const menuHeight = Math.min(240, Math.max(40, select.options.length * 34 + 10));
        const top = rect.bottom + menuHeight <= window.innerHeight
          ? rect.bottom + 3
          : Math.max(3, rect.top - menuHeight - 3);
        menu.style.left = `${Math.max(3, Math.min(rect.left, window.innerWidth - 160))}px`;
        menu.style.top = `${top}px`;
        menu.style.minWidth = `${Math.max(140, rect.width)}px`;
      }
    });
    select.addEventListener('change', sync);
    select.style.display = 'none';
    select.parentNode.insertBefore(shell, select);
    shell.appendChild(select);
    shell.appendChild(button);
    shell.appendChild(menu);
    buildOptions();
    const syncTimer = setInterval(sync, 250);
    window.addEventListener('unload', () => clearInterval(syncTimer), { once: true });
  };

  document.querySelectorAll('select').forEach(upgrade);
  new MutationObserver(records => {
    records.forEach(record => record.addedNodes.forEach(node => {
      if (!(node instanceof Element)) return;
      if (node.matches('select')) upgrade(node);
      node.querySelectorAll && node.querySelectorAll('select').forEach(upgrade);
    }));
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('click', () => closeAll());
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeAll();
  });
}

// Cursor pixels are commonly composited by capture software separately from
// the protected BrowserWindow. Keep a normal arrow over every app-owned
// control so hovering a hidden menu cannot reveal button, text, drag, help, or
// resize affordances. This intentionally does not hide or alter the cursor
// outside Interview Copilot.
function installConstantAppCursor() {
  if (document.getElementById('constant-app-cursor-style')) return;
  const style = document.createElement('style');
  style.id = 'constant-app-cursor-style';
  style.textContent = `
    html, body, body *, body *::before, body *::after {
      cursor: default !important;
    }
  `;
  document.head.appendChild(style);
}

window.addEventListener('DOMContentLoaded', () => {
  loadSavedInterfaceTransparency();
  installConstantAppCursor();
  installProtectedSelectControls();
}, { once: true });

const sendRendererSafetyHeartbeat = kind => {
  try { ipcRenderer.send('renderer-safety-heartbeat', { kind }); } catch (_) { /* main process may be exiting */ }
};
sendRendererSafetyHeartbeat('timer');
sendRendererSafetyHeartbeat('raf');
setInterval(() => sendRendererSafetyHeartbeat('timer'), 500);
let lastRafHeartbeat = 0;
const rendererFrameHeartbeat = timestamp => {
  if (timestamp - lastRafHeartbeat >= 500) {
    lastRafHeartbeat = timestamp;
    sendRendererSafetyHeartbeat('raf');
  }
  requestAnimationFrame(rendererFrameHeartbeat);
};
requestAnimationFrame(rendererFrameHeartbeat);

function hardenRendererDom(root = document) {
  const elements = root instanceof Element ? [root, ...root.querySelectorAll('*')] : Array.from(document.querySelectorAll('*'));
  elements.forEach(element => {
    if (element.hasAttribute && element.hasAttribute('title')) {
      const tooltip = element.getAttribute('title');
      if (tooltip && !element.getAttribute('aria-label')) element.setAttribute('aria-label', tooltip);
      element.removeAttribute('title');
    }
    if (element instanceof HTMLAnchorElement) {
      element.removeAttribute('href');
      element.removeAttribute('target');
      element.removeAttribute('download');
      if (element.draggable) element.draggable = false;
    }
    if (element instanceof HTMLImageElement && element.draggable) element.draggable = false;
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      element.setAttribute('autocomplete', 'off');
      element.setAttribute('autocorrect', 'off');
      element.setAttribute('autocapitalize', 'none');
      element.setAttribute('spellcheck', 'false');
    }
  });
}

window.addEventListener('DOMContentLoaded', () => {
  hardenRendererDom(document);
  new MutationObserver(records => {
    records.forEach(record => {
      if (record.type === 'attributes' && record.target instanceof Element) {
        hardenRendererDom(record.target);
      }
      record.addedNodes.forEach(node => {
        if (node instanceof Element) hardenRendererDom(node);
      });
    });
  }).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['title', 'href', 'target', 'download', 'draggable'],
  });
  document.addEventListener('click', event => {
    if (event.target instanceof Element && event.target.closest('a')) event.preventDefault();
  }, true);
  document.addEventListener('auxclick', event => {
    if (event.target instanceof Element && event.target.closest('a')) event.preventDefault();
  }, true);
  document.addEventListener('dragstart', event => event.preventDefault(), true);
  const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');
  document.addEventListener('dragover', event => { if (hasFiles(event)) event.preventDefault(); }, true);
  document.addEventListener('drop', event => {
    const onResume = event.target instanceof Element && event.target.closest('#resumeDropZone');
    if (!onResume && !hasFiles(event)) return;
    event.preventDefault(); // A dropped PDF must never navigate the app's renderer.
    if (!onResume) return;
    event.stopPropagation();
    let result;
    try {
      const files = event.dataTransfer?.files;
      if (!files || files.length !== 1) result = { error: 'Drop one resume file at a time.' };
      else {
        // Resolve the native File in its own preload world while the drop event
        // is alive. Only plain strings cross contextBridge; never DOM File objects.
        const sourcePath = webUtils.getPathForFile(files[0]);
        result = sourcePath ? { sourcePath } : { error: 'Use Select path to choose a resume file from your computer.' };
      }
    } catch (_) { result = { error: 'The dropped file could not be read. Use Select path instead.' }; }
    for (const listener of resumeDropListeners) { try { listener(result); } catch (_) {} }
  }, true);
  document.addEventListener('contextmenu', event => event.preventDefault(), true);
}, { once: true });
