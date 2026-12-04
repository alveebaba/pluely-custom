// Simple logger for renderer process
const logger = {
    info: (...args) => console.log('[MainWindowUI]', ...args),
    debug: (...args) => console.log('[MainWindowUI DEBUG]', ...args),
    error: (...args) => console.error('[MainWindowUI ERROR]', ...args),
    warn: (...args) => console.warn('[MainWindowUI WARN]', ...args)
};

class MainWindowUI {
    constructor() {
        this.isInteractive = false;
        this.isHidden = false;
        this.currentSkill = 'dsa'; // Default, will be updated from settings
        this.statusDot = null;
        this.skillIndicator = null;
        this.micButton = null;
        this.isRecording = false;
        this.speechAvailable = false; // track availability
        this._popoverHideTimeout = null;
        this.shortcutDefinitions = [];
        this.shortcutBindings = {};
        this.fixedShortcuts = [];
        this.shortcutFailures = [];
        this._capturingShortcutId = null;
        this._shortcutCaptureReady = false;
        this._languageSaveSequence = 0;
        this.shortcutMenuTransparency = 12;
        this.savedShortcutMenuTransparency = 12;
        this._shortcutMenuTransparencySaveSequence = 0;
        this._shortcutMenuTransparencyUiRevision = 0;
        // Renderer-side audio capture state (used for Whisper on Windows)
        this._audioContext = null;
        this._mediaStream = null;
        this._scriptNode = null;
        this._captureInterval = null;
        
        // Define available skills for navigation
        this.availableSkills = [
            'dsa'
        ];
        
        this.init();
    }

    async init() {
        try {
            this.setupElements();
            this.setupEventListeners();
            // Font/icon loading and monitor scaling can change intrinsic bar
            // width after the first frame. Measure again when that happens.
            document.fonts?.ready.then(() => this.resizeWindowToContent());
            window.addEventListener('resize', () => this.resizeWindowToContent());
            this._toolbarResizeObserver = new ResizeObserver(() => this.resizeWindowToContent());
            this._toolbarResizeObserver.observe(document.querySelector('.command-tab'));
            
            // Load current skill from settings
            await this.loadCurrentSkill();

            // Load saved global key bindings into the protected inline editor.
            await this.loadKeyBindings();
            
            // Load current interaction state
            await this.loadCurrentInteractionState();
            
            // Fetch speech availability
            await this.loadSpeechAvailability();
            
            this.updateSkillIndicator();
            this.updateAllElementStates(); // Update all elements with current state
            this.resizeWindowToContent();
            
            logger.info('Main window UI initialized', {
                component: 'MainWindowUI',
                skill: this.currentSkill,
                interactive: this.isInteractive
            });

            // Notify the main process that the overlay renderer is ready
            // so it can push the latest speech availability state.
            if (window.electronAPI && window.electronAPI.notifyMainWindowReady) {
                window.electronAPI.notifyMainWindowReady();
            }
            
        } catch (error) {
            logger.error('Failed to initialize main window UI', {
                component: 'MainWindowUI',
                error: error.message
            });
        }
    }

    async loadCurrentSkill() {
        try {
            if (window.electronAPI && window.electronAPI.getSettings) {
                const settings = await window.electronAPI.getSettings();
                if (settings && settings.activeSkill) {
                    this.currentSkill = settings.activeSkill;
                    logger.debug('Loaded current skill from settings', {
                        component: 'MainWindowUI',
                        skill: this.currentSkill
                    });
                }
                if (settings && settings.shortcutMenuTransparency !== undefined) {
                    this.applyShortcutMenuTransparency(settings.shortcutMenuTransparency, { committed: true });
                }
            }
        } catch (error) {
            logger.warn('Failed to load current skill from settings', {
                component: 'MainWindowUI',
                error: error.message
            });
        }
    }

    async loadCurrentInteractionState() {
        try {
            // Request current interaction state from main process
            if (window.electronAPI && window.electronAPI.getWindowStats) {
                const stats = await window.electronAPI.getWindowStats();
                this.updateChatToggle(Boolean(stats?.windows?.chat?.isVisible));
                if (stats && typeof stats.isInteractive === 'boolean') {
                    this.isInteractive = stats.isInteractive;
                    logger.debug('Loaded current interaction state', {
                        component: 'MainWindowUI',
                        interactive: this.isInteractive
                    });
                }
            }
        } catch (error) {
            // If we can't get the state, assume non-interactive (safer default)
            this.isInteractive = false;
            logger.warn('Failed to load current interaction state, defaulting to non-interactive', {
                component: 'MainWindowUI',
                error: error.message
            });
        }
    }

    async loadSpeechAvailability() {
        try {
            if (window.electronAPI && window.electronAPI.getSpeechAvailability) {
                this.speechAvailable = await window.electronAPI.getSpeechAvailability();
                this.applyMicVisibility();
            }
        } catch (e) {
            this.speechAvailable = false;
            this.applyMicVisibility();
        }
    }

    applyMicVisibility() {
        if (this.micButton) {
            this.micButton.style.display = '';
            this.micButton.disabled = !this.isInteractive || !this.speechAvailable;
            this.micButton.setAttribute('aria-pressed', String(this.isRecording));
            this.micButton.setAttribute('aria-label', !this.speechAvailable ? 'Microphone unavailable' : this.isRecording ? 'Stop listening' : 'Start listening');
            // Resize to reflect layout change
            setTimeout(() => this.resizeWindowToContent(), 50);
        }
    }

    updateAllElementStates() {
        // Update all interactive elements with current state
        this.updateStatusDot();
        this.updateSkillIndicatorState();
        this.updateMicButtonState();
        this.updateSettingsIndicatorState();
    }

    updateStatusDot() {
        if (this.statusDot) {
            logger.debug('Updating status dot', {
                component: 'MainWindowUI',
                isInteractive: this.isInteractive,
                currentClasses: this.statusDot.className
            });
            
            // Remove both classes first
            this.statusDot.classList.remove('interactive', 'non-interactive');
            
            // Add the appropriate class
            if (this.isInteractive) {
                this.statusDot.classList.add('interactive');
            } else {
                this.statusDot.classList.add('non-interactive');
            }
            
            logger.debug('Status dot updated', {
                component: 'MainWindowUI',
                interactive: this.isInteractive,
                newClasses: this.statusDot.className
            });
        } else {
            logger.error('Status dot element not found');
        }
    }

    updateSkillIndicatorState() {
        if (this.skillIndicator) {
            // Remove both classes first
            this.skillIndicator.classList.remove('interactive', 'non-interactive');
            
            // Add the appropriate class
            if (this.isInteractive) {
                this.skillIndicator.classList.add('interactive');
            } else {
                this.skillIndicator.classList.add('non-interactive');
            }
            
            logger.debug('Skill indicator state updated', {
                component: 'MainWindowUI',
                interactive: this.isInteractive,
                classes: this.skillIndicator.className
            });
        }
    }

    updateMicButtonState() {
        if (this.micButton) {
            // Also hide when unavailable
            this.applyMicVisibility();
            // Remove both classes first
            this.micButton.classList.remove('interactive', 'non-interactive');
            
            // Add the appropriate class
            if (this.isInteractive) {
                this.micButton.classList.add('interactive');
            } else {
                this.micButton.classList.add('non-interactive');
            }
            
            // Update button state
            this.micButton.disabled = !this.isInteractive || !this.speechAvailable;
            
            logger.debug('Mic button state updated', {
                component: 'MainWindowUI',
                interactive: this.isInteractive,
                disabled: !this.isInteractive
            });
        }
    }

    updateSettingsIndicatorState() {
        if (this.settingsIndicator) {
            // Remove both classes first
            this.settingsIndicator.classList.remove('interactive', 'non-interactive');
            
            // Add the appropriate class
            if (this.isInteractive) {
                this.settingsIndicator.classList.add('interactive');
            } else {
                this.settingsIndicator.classList.add('non-interactive');
            }
            
            logger.debug('Settings indicator state updated', {
                component: 'MainWindowUI',
                interactive: this.isInteractive
            });
        } else {
            logger.debug('Settings indicator not found, skipping state update');
        }
    }

    resizeWindowToContent() {
        // Wait for DOM to fully render
        clearTimeout(this._resizeWindowTimer);
        const revision = this._resizeRevision = (this._resizeRevision || 0) + 1;
        this._resizeWindowTimer = setTimeout(() => {
            const commandTab = document.querySelector('.command-tab');
            if (commandTab && window.electronAPI && window.electronAPI.resizeWindow) {
                const rect = commandTab.getBoundingClientRect();
                // The DOM border-box includes the right padding, status dot,
                // and rounded border. Reserve a pixel for native DPI rounding.
                let width = Math.ceil(rect.width) + 1;
                let height = Math.ceil(rect.height) + 1;
                const popoverTop = Math.ceil(rect.bottom) + 6;
                if (this.shortcutsPopover) this.shortcutsPopover.style.top = `${popoverTop}px`;

                // If shortcuts popover is visible, extend height to fit it
                if (this.shortcutsPopover && this.shortcutsPopover.classList.contains('is-open')) {
                    const popRect = this.shortcutsPopover.getBoundingClientRect();
                    // Position below the measured bar, including font/zoom changes.
                    width = Math.max(width, Math.ceil(popRect.width + 16));
                    height = Math.max(height, Math.ceil(popoverTop + Math.max(popRect.height, this.shortcutsPopover.scrollHeight + 2) + 8));
                }
                if (this.languageMenu && this.languageMenu.classList.contains('is-open')) {
                    const parentRect = this.languageMenu.offsetParent.getBoundingClientRect();
                    this.languageMenu.style.top = `${Math.ceil(this.languageButton.getBoundingClientRect().bottom - parentRect.top) + 6}px`;
                    const menuRect = this.languageMenu.getBoundingClientRect();
                    height = Math.max(height, Math.ceil(menuRect.bottom + 8));
                }
                
                logger.debug('Resizing window to content', {
                    width,
                    height,
                    component: 'MainWindowUI'
                });
                
                const shortcutPopoverOpen = Boolean(
                    this.shortcutsPopover && this.shortcutsPopover.classList.contains('is-open')
                );
                Promise.resolve(window.electronAPI.resizeWindow(width, height, { shortcutPopoverOpen, popoverTop }))
                    .then(result => {
                        if (revision !== this._resizeRevision) return;
                        if (result && Number(result.availableWidth) > 1) {
                            const maxWidth = `${Math.floor(result.availableWidth) - 1}px`;
                            if (commandTab.style.maxWidth !== maxWidth) commandTab.style.maxWidth = maxWidth;
                        }
                        if (!this.shortcutsPopover) return;
                        if (this.shortcutsPopover.classList.contains('is-open') &&
                            result && Number(result.availablePopoverHeight) > 0) {
                            this.shortcutsPopover.style.maxHeight = `${Math.floor(result.availablePopoverHeight)}px`;
                            this.shortcutsPopover.style.overflowY = 'auto';
                        } else {
                            this.shortcutsPopover.style.removeProperty('max-height');
                            this.shortcutsPopover.style.removeProperty('overflow-y');
                        }
                    })
                    .catch(error => logger.warn('Window resize failed', { error: error.message }));
            }
        }, 100);
    }

    setupElements() {
        this.statusDot = document.getElementById('statusDot');
        this.skillIndicator = document.getElementById('skillIndicator');
        this.settingsIndicator = document.getElementById('settingsIndicator'); // Optional
        this.micButton = document.getElementById('micButton');
    this.infoButton = document.getElementById('infoButton');
    this.shortcutsPopover = document.getElementById('shortcutsPopover');
    this.shortcutBindingsBody = document.getElementById('shortcutBindingsBody');
    this.shortcutEditorStatus = document.getElementById('shortcutEditorStatus');
    this.resetKeyBindingsButton = document.getElementById('resetKeyBindingsButton');
    this.captureShortcutLabel = document.getElementById('captureShortcutLabel');
    this.shortcutMenuTransparencySlider = document.getElementById('shortcutMenuTransparency');
    this.shortcutMenuTransparencyValue = document.getElementById('shortcutMenuTransparencyValue');
    this.shortcutMenuTransparencyStatus = document.getElementById('shortcutMenuTransparencyStatus');
    this.languageButton = document.getElementById('codingLanguageButton');
    this.languageLabel = document.getElementById('codingLanguageLabel');
    this.languageMenu = document.getElementById('codingLanguageMenu');
    this.languageOptions = Array.from(document.querySelectorAll('.language-option'));

        this.screenshotButton = document.getElementById('captureButton');
        this.chatToggleButton = document.getElementById('chatToggleButton');

    if (!this.statusDot || !this.micButton || !this.screenshotButton || !this.chatToggleButton) {
            throw new Error('Required UI elements not found');
        }

        // Screenshot click handler
        this.screenshotButton.addEventListener('click', () => {
            if (this.isInteractive && window.electronAPI && window.electronAPI.takeScreenshot) {
                window.electronAPI.takeScreenshot();
            }
        });

        this.chatToggleButton.addEventListener('click', async () => {
            if (!this.isInteractive) return;
            try {
                const stats = await window.electronAPI.switchToChat();
                this.updateChatToggle(Boolean(stats?.windows?.chat?.isVisible));
            } catch (error) { logger.warn('Could not toggle live chat', { error: error.message }); }
        });

        // Check for required elements (settingsIndicator is optional)
        if (this.settingsIndicator) {
            this.settingsIndicator.addEventListener('click', () => {
                if (this.isInteractive) {
                    this.showSettingsMenu();
                }
            });
        }

        // Add click handler for microphone
        this.micButton.addEventListener('click', async () => {
            if (this.isInteractive && this.speechAvailable) {
                try {
                    if (this.isRecording) {
                        await window.electronAPI.stopSpeechRecognition();
                    } else {
                        await window.electronAPI.startSpeechRecognition();
                    }
                } catch (error) {
                    logger.error('Speech recognition toggle failed', {
                        component: 'MainWindowUI',
                        error: error.message
                    });
                    this.isRecording = false;
                    this.updateMicButtonState();
                }
            } else if (this.isInteractive && !this.speechAvailable) {
                logger.warn('Mic clicked but speech recognition is not available', {
                    component: 'MainWindowUI'
                });
                this.loadSpeechAvailability();
            }
        });

        // Custom in-window language menu. Native <select> popups are separate
        // OS surfaces and can leak into screen captures even when the parent
        // BrowserWindow is protected.
        if (this.languageButton && this.languageMenu && this.languageOptions.length) {
            this.setCodingLanguage('cpp');
            if (window.electronAPI && window.electronAPI.getSettings) {
                window.electronAPI.getSettings().then(settings => {
                    const language = settings && settings.codingLanguage || 'cpp';
                    this.setCodingLanguage(language);
                    if (!settings || !settings.codingLanguage) {
                        window.electronAPI.saveSettings({ codingLanguage: 'cpp' });
                    }
                }).catch(() => this.setCodingLanguage('cpp'));
            }
            this.languageButton.addEventListener('click', (event) => {
                if (!this.isInteractive) return;
                event.stopPropagation();
                this.toggleLanguageMenu();
            });
            this.languageOptions.forEach(option => {
                option.addEventListener('click', (event) => {
                    event.stopPropagation();
                    const language = option.dataset.value;
                    this.setCodingLanguage(language, { persist: true });
                    this.closeLanguageMenu();
                });
            });
            document.addEventListener('click', (event) => {
                if (!this.languageMenu.classList.contains('is-open')) return;
                if (!document.getElementById('languageSelector').contains(event.target)) {
                    this.closeLanguageMenu();
                }
            });
        }

        // Info button / shortcuts popover
        if (this.infoButton && this.shortcutsPopover) {
            this.infoButton.addEventListener('keydown', (event) => {
                if (!this.isInteractive || !['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                this.toggleShortcutsPopover();
            });
            this.infoButton.addEventListener('click', (e) => {
                if (!this.isInteractive) return;
                e.stopPropagation();
                this.toggleShortcutsPopover();
            });

            document.addEventListener('keydown', (event) => {
                this.handleShortcutCaptureKeydown(event);
            }, true);

            if (this.resetKeyBindingsButton) {
                this.resetKeyBindingsButton.addEventListener('click', (event) => {
                    event.stopPropagation();
                    this.resetKeyBindings();
                });
            }

            if (this.shortcutMenuTransparencySlider) {
                this.shortcutMenuTransparencySlider.addEventListener('input', () => {
                    this._shortcutMenuTransparencyUiRevision += 1;
                    this.setShortcutTransparencyStatus('');
                    this.applyShortcutMenuTransparency(this.shortcutMenuTransparencySlider.value, { broadcast: true });
                });
                this.shortcutMenuTransparencySlider.addEventListener('change', () => {
                    this.saveShortcutMenuTransparency(this.shortcutMenuTransparencySlider.value);
                });
            }

            // Close on outside click
            document.addEventListener('click', (e) => {
                if (!this.shortcutsPopover) return;
                const isClickInside = this.shortcutsPopover.contains(e.target) || this.infoButton.contains(e.target);
                if (!isClickInside && this.shortcutsPopover.classList.contains('is-open')) {
                    this.hideShortcutsPopover();
                }
            });

            // Close on Escape
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.shortcutsPopover && this.shortcutsPopover.classList.contains('is-open')) {
                    this.hideShortcutsPopover();
                }
                if (e.key === 'Escape' && this.languageMenu && this.languageMenu.classList.contains('is-open')) {
                    this.closeLanguageMenu();
                }
            });
        }
    }

    updateChatToggle(visible) {
        if (!this.chatToggleButton) return;
        this.chatToggleButton.setAttribute('aria-pressed', String(visible));
        this.chatToggleButton.setAttribute('aria-label', visible ? 'Hide live chat' : 'Show live chat');
        document.getElementById('chatToggleLabel').textContent = visible ? 'Hide' : 'Chat';
    }

    setupEventListeners() {
        if (window.electronAPI) {
            window.electronAPI.onChatVisibilityChanged?.(data => this.updateChatToggle(Boolean(data?.visible)));
            // Fix interaction mode change listener
            window.electronAPI.onInteractionModeChanged((event, interactive) => {
                logger.debug('Interaction mode changed received:', interactive);
                this.handleInteractionModeChanged(interactive);
            });

            window.electronAPI.onRecordingStarted((_event, options) => {
                this.handleRecordingStarted(options);
            });

            window.electronAPI.onRecordingStopped(() => {
                this.handleRecordingStopped();
            });

            if (window.electronAPI.onKeyBindingsChanged) {
                window.electronAPI.onKeyBindingsChanged((snapshot) => {
                    this.applyKeyBindingSnapshot(snapshot);
                });
            }

            if (window.electronAPI.onShortcutCaptureInput) {
                window.electronAPI.onShortcutCaptureInput((input) => {
                    this.handleShortcutCaptureInput(input);
                });
            }

            if (window.electronAPI.onShortcutMenuTransparencyChanged) {
                window.electronAPI.onShortcutMenuTransparencyChanged((data) => {
                    if (data && data.transparency !== undefined) {
                        this.commitShortcutMenuTransparency(data.transparency);
                    }
                });
            }

            window.electronAPI.onSkillChanged((event, data) => {
                if (data && data.skill) {
                    this.handleSkillChanged(data);
                }
            });

            window.electronAPI.onSpeechAvailability((event, data) => {
                this.speechAvailable = !!(data && data.available);
                this.applyMicVisibility();
            });

            // Listen for coding language changes from other windows
            window.electronAPI.onCodingLanguageChanged((event, data) => {
                if (data && data.language && this.languageButton) {
                    this.setCodingLanguage(data.language);
                    logger.debug('Language updated from other window', {
                        component: 'MainWindowUI',
                        language: data.language
                    });
                }
            });

            // Listen for main window shown event to refresh speech availability
            window.electronAPI.onMainWindowShown(() => {
                logger.debug('Main window shown - refreshing speech availability', {
                    component: 'MainWindowUI'
                });
                this.loadSpeechAvailability();
            });
            
        }
        
        // Also listen via the api interface for backup
        if (window.api) {
            
            window.api.receive('interaction-mode-changed', (interactive) => {
                logger.debug('Interaction mode changed via api:', interactive);
                this.handleInteractionModeChanged(interactive);
            });
            
            window.api.receive('skill-updated', (data) => {
                logger.info('Skill updated event received from main process:', data);
                if (data && data.skill) {
                    this.handleSkillChanged(data);
                } else if (typeof data === 'string') {
                    // Handle case where skill is passed directly as string
                    this.handleSkillChanged({ skill: data });
                } else {
                    logger.warn('Skill updated event received but no skill data found:', data);
                }
            });
            
            // Listen for skill updates from settings window  
            window.api.receive('update-skill', (skill) => {
                logger.info('Direct skill update received from settings:', skill);
                this.handleSkillChanged({ skill: skill });
            });
        } else {
            logger.error('window.api not available - event listeners not set up!');
        }
        
        // Keyboard shortcuts
        this.setupKeyboardShortcuts();
        
    }

    async loadKeyBindings() {
        if (!window.electronAPI || !window.electronAPI.getKeyBindings) return;
        try {
            const snapshot = await window.electronAPI.getKeyBindings();
            this.applyKeyBindingSnapshot(snapshot);
        } catch (error) {
            logger.warn('Failed to load key bindings', { error: error.message });
            this.setShortcutEditorStatus('Could not load saved shortcuts.', 'error');
        }
    }

    normalizeShortcutMenuTransparency(value) {
        const numeric = Math.round(Number(value));
        return Number.isFinite(numeric)
            ? Math.max(5, Math.min(35, numeric))
            : 12;
    }

    applyShortcutMenuTransparency(value, { committed = false, broadcast = false } = {}) {
        const transparency = this.normalizeShortcutMenuTransparency(value);
        this.shortcutMenuTransparency = transparency;
        if (committed) this.savedShortcutMenuTransparency = transparency;
        const opacity = ((100 - transparency) / 100).toFixed(2);
        document.documentElement.style.setProperty('--overlay-surface-opacity', opacity);
        document.documentElement.style.setProperty('--shortcut-menu-opacity', opacity);
        if (this.shortcutsPopover) {
            this.shortcutsPopover.style.setProperty('--shortcut-menu-opacity', opacity);
        }
        if (this.shortcutMenuTransparencySlider) {
            this.shortcutMenuTransparencySlider.value = String(transparency);
            this.shortcutMenuTransparencySlider.setAttribute(
                'aria-valuetext',
                `${transparency}% transparent`
            );
        }
        if (this.shortcutMenuTransparencyValue) {
            this.shortcutMenuTransparencyValue.textContent = `${transparency}%`;
        }
        if (broadcast) window.electronAPI?.previewInterfaceTransparency?.(transparency);
    }

    commitShortcutMenuTransparency(value) {
        const transparency = this.normalizeShortcutMenuTransparency(value);
        this.savedShortcutMenuTransparency = transparency;
        if (this.shortcutMenuTransparency === transparency) {
            this.applyShortcutMenuTransparency(transparency);
        }
    }

    saveShortcutMenuTransparency(value) {
        const transparency = this.normalizeShortcutMenuTransparency(value);
        const previousValue = this.savedShortcutMenuTransparency;
        this.applyShortcutMenuTransparency(transparency, { broadcast: true });
        if (!window.electronAPI || !window.electronAPI.saveSettings) return;

        const saveSequence = ++this._shortcutMenuTransparencySaveSequence;
        const uiRevision = this._shortcutMenuTransparencyUiRevision;
        Promise.resolve(window.electronAPI.saveSettings({ shortcutMenuTransparency: transparency }))
            .then(result => {
                if (saveSequence !== this._shortcutMenuTransparencySaveSequence) return;
                if (result && result.success) {
                    this.savedShortcutMenuTransparency = transparency;
                    if (uiRevision === this._shortcutMenuTransparencyUiRevision) {
                        this.applyShortcutMenuTransparency(transparency);
                        this.setShortcutTransparencyStatus(`Saved at ${transparency}%.`);
                    }
                    return;
                }
                if (uiRevision === this._shortcutMenuTransparencyUiRevision) {
                    this.applyShortcutMenuTransparency(previousValue, { committed: true, broadcast: true });
                    this.setShortcutTransparencyStatus(
                        (result && result.error) || 'Interface transparency could not be saved.',
                        'error'
                    );
                }
            })
            .catch(() => {
                if (saveSequence !== this._shortcutMenuTransparencySaveSequence) return;
                if (uiRevision === this._shortcutMenuTransparencyUiRevision) {
                    this.applyShortcutMenuTransparency(previousValue, { committed: true, broadcast: true });
                    this.setShortcutTransparencyStatus('Interface transparency could not be saved.', 'error');
                }
            });
    }

    setShortcutTransparencyStatus(message, type = '') {
        if (!this.shortcutMenuTransparencyStatus) return;
        this.shortcutMenuTransparencyStatus.textContent = message || '';
        this.shortcutMenuTransparencyStatus.classList.toggle('is-error', type === 'error');
        setTimeout(() => this.resizeWindowToContent(), 0);
    }

    applyKeyBindingSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') return;
        if (snapshot.captureActive === false && this._capturingShortcutId && this._shortcutCaptureReady && !this._shortcutDraft) {
            this._capturingShortcutId = null;
            this._shortcutCaptureReady = false;
            this.setShortcutEditorStatus('Shortcut capture timed out. Try again.', 'error');
        }
        this.shortcutDefinitions = Array.isArray(snapshot.definitions) ? snapshot.definitions : [];
        this.shortcutBindings = snapshot.bindings && typeof snapshot.bindings === 'object'
            ? { ...snapshot.bindings }
            : {};
        this.fixedShortcuts = Array.isArray(snapshot.fixed) ? snapshot.fixed : [];
        this.shortcutFailures = Array.isArray(snapshot.failures) ? snapshot.failures : [];
        this.renderKeyBindings();
        if (!this._capturingShortcutId && this.shortcutFailures.length) {
            this.setShortcutEditorStatus(
                'A highlighted shortcut is unavailable. Click it to choose another combination.',
                'error'
            );
        }
        if (this.captureShortcutLabel && this.shortcutBindings['capture-coding-problem']) {
            this.captureShortcutLabel.textContent = this.formatAccelerator(
                this.shortcutBindings['capture-coding-problem'],
                { compact: true }
            );
        }
        window.modelSettings?.renderImageWarning?.();
    }

    renderKeyBindings() {
        if (!this.shortcutBindingsBody) return;
        this.shortcutBindingsBody.textContent = '';

        for (const definition of this.shortcutDefinitions) {
            const row = document.createElement('tr');
            row.dataset.shortcutId = definition.id;
            const actionCell = document.createElement('td');
            actionCell.className = 'shortcut-action';
            actionCell.textContent = definition.label;
            if (definition.id === 'kill-app') {
                const shutdownButton = document.createElement('button');
                shutdownButton.type = 'button';
                shutdownButton.className = 'shortcut-binding-button shortcut-shutdown-button';
                shutdownButton.textContent = 'Shut down';
                shutdownButton.setAttribute('aria-label', 'Shut down the app and all child processes');
                shutdownButton.addEventListener('click', async (event) => {
                    event.stopPropagation();
                    try {
                        const result = await window.electronAPI.killApp();
                        if (!result?.success) throw new Error(result?.error || 'Shutdown could not start');
                    } catch (error) {
                        this.setShortcutEditorStatus(error.message, 'error');
                    }
                });
                actionCell.appendChild(shutdownButton);
            }
            const bindingCell = document.createElement('td');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'shortcut-binding-button';
            button.dataset.shortcutId = definition.id;
            const isCapturing = this._capturingShortcutId === definition.id;
            const failure = this.shortcutFailures.find(item => item.id === definition.id);
            if (isCapturing) button.classList.add('is-capturing');
            if (failure && !isCapturing) button.classList.add('is-unavailable');
            button.textContent = isCapturing
                ? (this._shortcutCaptureReady ? 'Editing…' : 'Saving…')
                : `${this.formatAccelerator(this.shortcutBindings[definition.id])}${failure ? ' · change' : ''}`;
            button.setAttribute('aria-label', `Change ${definition.label}`);
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                this.startShortcutCapture(definition.id);
            });
            bindingCell.appendChild(button);
            row.appendChild(actionCell);
            row.appendChild(bindingCell);
            this.shortcutBindingsBody.appendChild(row);
            if (isCapturing && this._shortcutDraft) this.renderMouseShortcutEditor();
        }

        for (const definition of this.fixedShortcuts) {
            const row = document.createElement('tr');
            row.dataset.shortcutId = definition.id;
            const actionCell = document.createElement('td');
            actionCell.className = 'shortcut-action';
            actionCell.textContent = definition.label;
            const bindingCell = document.createElement('td');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'shortcut-binding-button';
            button.disabled = true;
            button.textContent = this.formatAccelerator(definition.accelerator);
            bindingCell.appendChild(button);
            row.appendChild(actionCell);
            row.appendChild(bindingCell);
            this.shortcutBindingsBody.appendChild(row);
        }

        setTimeout(() => this.resizeWindowToContent(), 0);
    }

    formatAccelerator(accelerator, { compact = false } = {}) {
        const commandLabel = /Mac/i.test(navigator.platform) ? 'Cmd' : 'Ctrl';
        const text = String(accelerator || '')
            .replace(/CommandOrControl/g, commandLabel)
            .replace(/\bControl\b/g, 'Ctrl');
        return compact ? text.replace(/\+/g, '+') : text.split('+').join(' + ');
    }

    eventToAccelerator(event) {
        const control = Boolean(event && (event.ctrlKey || event.control));
        const meta = Boolean(event && (event.metaKey || event.meta));
        const alt = Boolean(event && (event.altKey || event.alt));
        const shift = Boolean(event && (event.shiftKey || event.shift));
        if (!event || (!control && !meta && !alt)) return null;
        const code = String(event.code || '');
        let key = null;
        if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
        else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
        else if (/^F(?:[1-9]|1\d|2[0-4])$/.test(code)) key = code;
        else {
            const keyByCode = {
                Enter: 'Enter',
                Space: 'Space',
                Tab: 'Tab',
                Backspace: 'Backspace',
                Delete: 'Delete',
                Insert: 'Insert',
                Home: 'Home',
                End: 'End',
                PageUp: 'PageUp',
                PageDown: 'PageDown',
                ArrowUp: 'Up',
                ArrowDown: 'Down',
                ArrowLeft: 'Left',
                ArrowRight: 'Right',
                Backslash: '\\',
                Slash: '/',
                Comma: ',',
                Period: '.',
                BracketLeft: '[',
                BracketRight: ']',
                Semicolon: ';',
                Quote: "'",
                Minus: '-',
                Equal: '=',
                Backquote: '`',
            };
            key = keyByCode[code] || null;
        }
        if (!key) {
            const rawKey = String(event.key || '');
            if (/^[a-z0-9]$/i.test(rawKey)) key = rawKey.toUpperCase();
            else if (['\\', '/', ',', '.', '[', ']', ';', "'", '-', '=', '`'].includes(rawKey)) key = rawKey;
        }
        if (!key) return null;

        const parts = [];
        if (control || meta) parts.push('CommandOrControl');
        if (alt) parts.push('Alt');
        if (shift) parts.push('Shift');
        parts.push(key);
        return parts.join('+');
    }

    async startShortcutCapture(id) {
        if (!this.shortcutDefinitions.some(item => item.id === id)) return;
        const parts = String(this.shortcutBindings[id] || '').split('+');
        this._capturingShortcutId = id;
        this._shortcutCaptureReady = true;
        this._shortcutDraft = {
            control: parts.includes('Control') || parts.includes('CommandOrControl'),
            alt: parts.includes('Alt'), shift: parts.includes('Shift'), key: parts.at(-1) || 'K'
        };
        this.renderKeyBindings();
        this.setShortcutEditorStatus('Choose modifiers and a key with the mouse, then Save.');
    }

    renderMouseShortcutEditor() {
        const draft = this._shortcutDraft;
        const row = document.createElement('tr');
        row.className = 'shortcut-editor-row';
        const cell = document.createElement('td');
        cell.colSpan = 2;
        const editor = document.createElement('div');
        editor.className = 'shortcut-mouse-editor';
        const summary = document.createElement('output');
        const modifiers = document.createElement('div');
        modifiers.className = 'shortcut-modifiers';
        const keys = document.createElement('div');
        keys.className = 'shortcut-key-grid';
        keys.setAttribute('role', 'group');
        keys.setAttribute('aria-label', 'Shortcut key');
        const controls = document.createElement('div');
        controls.className = 'shortcut-modifiers';
        const save = document.createElement('button');
        save.type = 'button'; save.textContent = 'Save'; save.dataset.shortcutSave = 'true';
        const cancel = document.createElement('button');
        cancel.type = 'button'; cancel.textContent = 'Cancel';
        const accelerator = () => [draft.control && 'CommandOrControl', draft.alt && 'Alt', draft.shift && 'Shift', draft.key].filter(Boolean).join('+');
        const refresh = () => {
            summary.textContent = this.formatAccelerator(accelerator());
            save.disabled = !this._shortcutCaptureReady || (!draft.control && !draft.alt);
        };
        for (const [property, label] of [['control', 'Ctrl'], ['alt', 'Alt'], ['shift', 'Shift']]) {
            const button = document.createElement('button');
            button.type = 'button'; button.textContent = label; button.dataset.modifier = property;
            button.setAttribute('aria-pressed', String(draft[property]));
            button.addEventListener('click', event => {
                event.stopPropagation(); draft[property] = !draft[property];
                button.setAttribute('aria-pressed', String(draft[property])); refresh();
            });
            modifiers.appendChild(button);
        }
        const choices = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
            'Enter', 'Space', 'Tab', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
            'Up', 'Down', 'Left', 'Right', '\\', '/', ',', '.', '[', ']', ';', "'", '-', '=', '`'];
        for (const key of choices) {
            const button = document.createElement('button');
            button.type = 'button'; button.textContent = key; button.dataset.shortcutKey = key;
            button.setAttribute('aria-pressed', String(draft.key === key));
            button.addEventListener('click', event => {
                event.stopPropagation(); draft.key = key;
                for (const option of keys.children) option.setAttribute('aria-pressed', String(option.dataset.shortcutKey === key));
                refresh();
            });
            keys.appendChild(button);
        }
        save.addEventListener('click', event => { event.stopPropagation(); this.saveCapturedShortcut(accelerator()); });
        cancel.addEventListener('click', event => { event.stopPropagation(); this.cancelShortcutCapture('Shortcut change canceled.'); });
        controls.append(save, cancel); editor.append(summary, modifiers, keys, controls); cell.appendChild(editor); row.appendChild(cell);
        this.shortcutBindingsBody.appendChild(row); refresh();
        setTimeout(() => row.scrollIntoView({ block: 'nearest' }), 0);
    }

    handleShortcutCaptureKeydown(event) {
        if (!this._capturingShortcutId) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        this.handleShortcutCaptureInput(event);
    }

    handleShortcutCaptureInput(input) {
        if (!this._capturingShortcutId || !input || this._shortcutDraft) return;
        if (input.key === 'Escape') {
            this.cancelShortcutCapture('Shortcut change canceled.');
            return;
        }
        if (!this._shortcutCaptureReady || input.repeat) return;
        const accelerator = this.eventToAccelerator(input);
        if (!accelerator) {
            const modifierOnly = ['Control', 'Meta', 'Alt', 'Shift'].includes(input.key);
            if (!modifierOnly) {
                this.setShortcutEditorStatus('Use Ctrl, Cmd, or Alt with another key.', 'error');
            }
            return;
        }
        this.saveCapturedShortcut(accelerator);
    }

    async saveCapturedShortcut(accelerator) {
        const id = this._capturingShortcutId;
        if (!id || !window.electronAPI || !window.electronAPI.setKeyBinding) return;
        this._shortcutCaptureReady = false;
        this.renderKeyBindings();
        this.setShortcutEditorStatus(`Saving ${this.formatAccelerator(accelerator)}…`);
        let result = null;
        try {
            result = await window.electronAPI.setKeyBinding(id, accelerator);
        } catch (error) {
            result = { success: false, error: error.message };
        }
        if (result && result.snapshot) this.applyKeyBindingSnapshot(result.snapshot);
        await this.finishShortcutCapture();
        if (result && result.success) {
            this.setShortcutEditorStatus(`Saved ${this.formatAccelerator(accelerator)}.`, 'success');
        } else {
            this.setShortcutEditorStatus((result && result.error) || 'That shortcut could not be saved.', 'error');
        }
    }

    async finishShortcutCapture() {
        this._shortcutDraft = null;
        this._capturingShortcutId = null;
        this._shortcutCaptureReady = false;
        if (window.electronAPI && window.electronAPI.setShortcutCaptureActive) {
            try {
                const snapshot = await window.electronAPI.setShortcutCaptureActive(false);
                this.applyKeyBindingSnapshot(snapshot);
            } catch (error) {
                logger.warn('Failed to resume key bindings after capture', { error: error.message });
            }
        }
        this.renderKeyBindings();
    }

    async cancelShortcutCapture(message = '') {
        if (!this._capturingShortcutId) return;
        await this.finishShortcutCapture();
        this.setShortcutEditorStatus(message);
    }

    async resetKeyBindings() {
        if (!window.electronAPI || !window.electronAPI.resetKeyBindings) return;
        if (this._capturingShortcutId) await this.finishShortcutCapture();
        this.setShortcutEditorStatus('Resetting shortcuts…');
        try {
            const result = await window.electronAPI.resetKeyBindings();
            if (result && result.snapshot) this.applyKeyBindingSnapshot(result.snapshot);
            this.setShortcutEditorStatus(
                result && result.success ? 'Default shortcuts restored.' : (result && result.error) || 'Reset failed.',
                result && result.success ? 'success' : 'error'
            );
        } catch (error) {
            this.setShortcutEditorStatus('Default shortcuts could not be restored.', 'error');
        }
    }

    setShortcutEditorStatus(message, type = '') {
        if (!this.shortcutEditorStatus) return;
        this.shortcutEditorStatus.textContent = message || '';
        this.shortcutEditorStatus.classList.toggle('is-error', type === 'error');
        this.shortcutEditorStatus.classList.toggle('is-success', type === 'success');
        setTimeout(() => this.resizeWindowToContent(), 0);
    }

    handleLLMResponse(data) {
        const skill = data.skill || data.metadata?.skill || 'General';
        const skillNames = {
            'dsa': 'DSA',
            'behavioral': 'Behavioral', 
            'sales': 'Sales',
            'presentation': 'Presentation',
            'data-science': 'Data Science',
            'programming': 'Programming',
            'devops': 'DevOps',
            'system-design': 'System Design',
            'negotiation': 'Negotiation'
        };
        
        const displaySkill = skillNames[skill] || skill.toUpperCase();
        
        logger.info('LLM response received', {
            component: 'MainWindowUI',
            skill: skill,
            displaySkill: displaySkill
        });
    }

    handleLLMError(data) {
        logger.error('LLM error received', {
            component: 'MainWindowUI',
            error: data.error
        });
    }

    setupKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            if (e.metaKey && e.key === '\\') {
                this.isHidden = !this.isHidden;
                if (this.isHidden) {
                    this.showHiddenIndicator();
                }
            }
            
            // Handle Cmd + Arrow keys based on interaction mode
            if (e.metaKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                e.preventDefault();

                if (this.isInteractive) {
                    // Interactive mode: Cmd + Up/Down for skill navigation
                    if (e.key === 'ArrowUp') {
                        this.navigateSkill(-1); // Previous skill
                    } else if (e.key === 'ArrowDown') {
                        this.navigateSkill(1); // Next skill
                    } else {
                    }
                    // Left/Right arrows do nothing in interactive mode
                } else {
                    // Non-interactive mode: Cmd + Arrow keys for window movement
                    this.moveWindow(e.key);
                }
            }
            
            // Alt+A is handled globally by the main process
            // No need to handle it here since it needs to work even when windows are non-interactive
        });
    }

    handleInteractionModeChanged(interactive) {
        logger.info('Handling interaction mode change', {
            component: 'MainWindowUI',
            newState: interactive,
            previousState: this.isInteractive
        });
        
        // Update the internal state
        this.isInteractive = interactive;
        
        // Update all UI elements to reflect the new state
        this.updateAllElementStates();

        // Auto-hide popover when leaving interactive mode
        if (!this.isInteractive && this.shortcutsPopover && this.shortcutsPopover.style.display !== 'none') {
            this.hideShortcutsPopover();
        }
        
        // Update skill indicator tooltip
        this.updateSkillIndicator();
        
        logger.info('Interaction mode change completed', {
            component: 'MainWindowUI',
            interactive: this.isInteractive,
            statusDotClass: this.statusDot ? this.statusDot.className : 'not found',
            skillIndicatorClass: this.skillIndicator ? this.skillIndicator.className : 'not found'
        });
    }

    handleSkillChanged(data) {
        const oldSkill = this.currentSkill;
        this.currentSkill = data.skill;
        
        logger.info('Handling skill change', {
            component: 'MainWindowUI',
            oldSkill: oldSkill,
            newSkill: data.skill,
            skillIndicatorExists: !!this.skillIndicator
        });
        
        this.updateSkillIndicator();
        
        logger.info('Skill changed successfully', {
            component: 'MainWindowUI',
            skill: data.skill
        });
    }

    handleSkillActivated(skillName) {
        this.currentSkill = skillName;
        this.updateSkillIndicator();
        
        logger.info('Skill activated', {
            component: 'MainWindowUI',
            skill: skillName
        });
    }

    handleScreenshotRequest() {
        logger.debug('Screenshot request received', { component: 'MainWindowUI' });
    }

    handleRecordingStarted(options = {}) {
        this.isRecording = true;
        this.applyMicVisibility();
        if (this.micButton) {
            this.micButton.classList.add('recording');
        }
        // On Windows and macOS, Whisper audio is captured here in the renderer
        // (Web Audio API) rather than the main process: Windows lacks sox/rec/
        // arecord, and macOS avoids an unbundled Homebrew `sox`. Must match the
        // main process's useRendererCapture gate (speech.service.js). Linux uses
        // the native recorder. navigator.userAgentData is preferred when present
        // since navigator.platform is deprecated.
        const platform = (typeof navigator !== 'undefined' &&
          ((navigator.userAgentData && navigator.userAgentData.platform) ||
            navigator.platform || '')).toLowerCase();
        const useRendererCapture = platform.includes('win') || platform.includes('mac');
        if (useRendererCapture && !options.captureOwnedBySidecar) {
            this._startRendererAudioCapture();
        }
        logger.debug('Recording started', { component: 'MainWindowUI' });
    }

    handleRecordingStopped() {
        this.isRecording = false;
        this.applyMicVisibility();
        if (this.micButton) {
            this.micButton.classList.remove('recording');
        }
        this._stopRendererAudioCapture();
        logger.debug('Recording stopped', { component: 'MainWindowUI' });
    }

    setCodingLanguage(language, { persist = false } = {}) {
        const labels = {
            cpp: 'C++',
            c: 'C',
            python: 'Python',
            java: 'Java',
            javascript: 'JavaScript'
        };
        const value = Object.prototype.hasOwnProperty.call(labels, language) ? language : 'cpp';
        const previousValue = this.codingLanguage || 'cpp';
        this.codingLanguage = value;
        if (this.languageLabel) this.languageLabel.textContent = labels[value];
        this.languageOptions.forEach(option => {
            option.setAttribute('aria-selected', String(option.dataset.value === value));
        });
        if (persist && window.electronAPI && window.electronAPI.saveSettings) {
            const saveSequence = ++this._languageSaveSequence;
            Promise.resolve(window.electronAPI.saveSettings({ codingLanguage: value }))
                .then(result => {
                    if (saveSequence !== this._languageSaveSequence || (result && result.success)) return;
                    this.setCodingLanguage(previousValue);
                    this.showNotification((result && result.error) || 'Language could not be saved.', 'error');
                })
                .catch(() => {
                    if (saveSequence !== this._languageSaveSequence) return;
                    this.setCodingLanguage(previousValue);
                    this.showNotification('Language could not be saved.', 'error');
                });
        }
        this.resizeWindowToContent();
    }

    toggleLanguageMenu() {
        if (!this.languageMenu || !this.languageButton) return;
        const open = !this.languageMenu.classList.contains('is-open');
        this.languageMenu.classList.toggle('is-open', open);
        this.languageButton.setAttribute('aria-expanded', String(open));
        this.resizeWindowToContent();
    }

    closeLanguageMenu() {
        if (!this.languageMenu || !this.languageButton) return;
        this.languageMenu.classList.remove('is-open');
        this.languageButton.setAttribute('aria-expanded', 'false');
        this.resizeWindowToContent();
    }

    /**
     * Capture microphone audio in the renderer using the Web Audio API.
     * This is used for Whisper on Windows where node-record-lpcm16's sox/rec
     * dependencies are unavailable.
     */
    async _startRendererAudioCapture() {
        try {
            this._stopRendererAudioCapture();

            const stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    sampleRate: { ideal: 16000 }
                }
            });
            this._mediaStream = stream;

            const audioContext = new (window.AudioContext || window.webkitAudioContext)({
                sampleRate: 16000
            });
            this._audioContext = audioContext;

            const source = audioContext.createMediaStreamSource(stream);
            const bufferSize = 4096;
            const scriptNode = audioContext.createScriptProcessor(bufferSize, 1, 1);
            this._scriptNode = scriptNode;

            scriptNode.onaudioprocess = (event) => {
                if (!this.isRecording || !window.electronAPI || !window.electronAPI.sendAudioChunk) {
                    return;
                }
                const inputData = event.inputBuffer.getChannelData(0);
                const pcm16 = new Int16Array(inputData.length);
                for (let i = 0; i < inputData.length; i++) {
                    const s = Math.max(-1, Math.min(1, inputData[i]));
                    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                }
                window.electronAPI.sendAudioChunk(pcm16.buffer);
            };

            source.connect(scriptNode);
            scriptNode.connect(audioContext.destination);

            logger.info('Renderer audio capture started', { component: 'MainWindowUI' });
        } catch (error) {
            logger.error('Failed to start renderer audio capture', {
                component: 'MainWindowUI',
                error: error.message
            });
            // Notify main process so it can stop the recording state
            try {
                await window.electronAPI.stopSpeechRecognition();
            } catch (_) { /* ignore */ }
        }
    }

    _stopRendererAudioCapture() {
        try {
            if (this._scriptNode) {
                this._scriptNode.disconnect();
                this._scriptNode.onaudioprocess = null;
                this._scriptNode = null;
            }
            if (this._mediaStream) {
                this._mediaStream.getTracks().forEach((track) => track.stop());
                this._mediaStream = null;
            }
            if (this._audioContext) {
                this._audioContext.close().catch(() => {});
                this._audioContext = null;
            }
            if (this._captureInterval) {
                clearInterval(this._captureInterval);
                this._captureInterval = null;
            }
        } catch (error) {
            logger.error('Error stopping renderer audio capture', {
                component: 'MainWindowUI',
                error: error.message
            });
        }
    }

    updateSkillIndicator() {
        const skillNames = {
            'dsa': 'DSA',
            'behavioral': 'Behavioral', 
            'sales': 'Sales',
            'presentation': 'Presentation',
            'data-science': 'Data Science',
            'programming': 'Programming',
            'devops': 'DevOps',
            'system-design': 'System Design',
            'negotiation': 'Negotiation'
        };
        
        logger.info('Updating skill indicator', {
            component: 'MainWindowUI',
            currentSkill: this.currentSkill,
            skillIndicatorExists: !!this.skillIndicator
        });
        
        if (!this.skillIndicator) return;
        
        const skillName = skillNames[this.currentSkill] || this.currentSkill.toUpperCase();
        const skillSpan = this.skillIndicator.querySelector('span');
        
        logger.info('Looking for skill span element', {
            component: 'MainWindowUI',
            spanExists: !!skillSpan,
            skillName: skillName
        });
        
        if (skillSpan) {
            const oldText = skillSpan.textContent;
            skillSpan.textContent = skillName;
                        
            const tooltip = this.isInteractive ? 
                `${skillName} - Use ⌘↑/↓ to navigate skills` : 
                `${skillName} - Enable interactive mode (Alt+A) to navigate`;
            this.skillIndicator.removeAttribute('title');
            this.skillIndicator.setAttribute('aria-label', tooltip);
            
            // Add visual feedback for skill change
            this.animateSkillChange();
            
            logger.info('Skill indicator updated successfully', {
                component: 'MainWindowUI',
                oldText: oldText,
                newText: skillName,
                interactive: this.isInteractive
            });
        } else {
            logger.error('Skill span element not found within skill indicator!');
        }
    }

    animateSkillChange() {
        if (this.skillIndicator) {
            this.skillIndicator.style.transform = 'scale(1.1)';
            this.skillIndicator.style.transition = 'transform 0.2s ease';
            
            setTimeout(() => {
                this.skillIndicator.style.transform = 'scale(1)';
            }, 200);
        }
    }

    navigateSkill(direction) {
        
        if (!this.isInteractive) {
            return;
        }
        
        const currentIndex = this.availableSkills.indexOf(this.currentSkill);
        if (currentIndex === -1) {
            logger.error('Current skill not found in available skills array');
            return;
        }
        
        // Calculate new index with wrapping
        let newIndex = currentIndex + direction;
        if (newIndex >= this.availableSkills.length) {
            newIndex = 0; // Wrap to beginning
        } else if (newIndex < 0) {
            newIndex = this.availableSkills.length - 1; // Wrap to end
        }
        
        const newSkill = this.availableSkills[newIndex];
        
        // Update skill locally and notify main process
        this.currentSkill = newSkill;
        this.updateSkillIndicator();
        
        // Save the skill change via IPC
        if (window.electronAPI && window.electronAPI.updateActiveSkill) {
            window.electronAPI.updateActiveSkill(newSkill).then(() => {
                logger.info('Skill navigation completed', {
                    component: 'MainWindowUI',
                    newSkill,
                    direction: direction > 0 ? 'down' : 'up'
                });
            }).catch(error => {
                logger.error('Failed to update skill via navigation', {
                    component: 'MainWindowUI',
                    error: error.message
                });
            });
        }
        
        // Show visual feedback
        this.showSkillChangeNotification(newSkill, direction);
    }

    showSkillChangeNotification(skill, direction) {
        const skillNames = {
            'dsa': 'DSA',
            'behavioral': 'Behavioral', 
            'sales': 'Sales',
            'presentation': 'Presentation',
            'data-science': 'Data Science',
            'programming': 'Programming',
            'devops': 'DevOps',
            'system-design': 'System Design',
            'negotiation': 'Negotiation'
        };
        
        const displayName = skillNames[skill] || skill.toUpperCase();
        const arrow = direction > 0 ? '↓' : '↑';
        
        // Create temporary notification
        const notification = document.createElement('div');
        notification.className = 'skill-change-notification';
        notification.innerHTML = `${arrow} ${displayName}`;
        notification.style.cssText = `
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            background: var(--overlay-surface);
            color: var(--overlay-text);
            padding: 8px 16px;
            border-radius: var(--overlay-radius);
            border: 1px solid var(--overlay-border);
            box-shadow: var(--overlay-shadow);
            backdrop-filter: var(--overlay-blur);
            font-size: 14px;
            font-weight: 750;
            z-index: 1000;
            opacity: 0;
            transition: opacity 0.2s ease;
        `;
        
        document.body.appendChild(notification);
        
        // Animate in
        setTimeout(() => {
            notification.style.opacity = '1';
        }, 10);
        
        // Remove after 1 second
        setTimeout(() => {
            notification.style.opacity = '0';
            setTimeout(() => {
                if (notification.parentNode) {
                    notification.parentNode.removeChild(notification);
                }
            }, 200);
        }, 1000);
    }

    showHiddenIndicator() {
        const indicator = document.querySelector('.hidden-indicator');
        if (indicator) {
            indicator.classList.add('show');
            setTimeout(() => {
                indicator.classList.remove('show');
            }, 3000);
        }
    }

    toggleInteractiveMode() {
        this.isInteractive = !this.isInteractive;
        this.updateAllElementStates();
        
        logger.debug('Interactive mode toggled', {
            component: 'MainWindowUI',
            interactive: this.isInteractive
        });
    }

    moveWindow(direction) {
        const moveDistance = 20; // pixels
        
        if (window.electronAPI && window.electronAPI.moveWindow) {
            let deltaX = 0, deltaY = 0;
            
            switch(direction) {
                case 'ArrowUp':
                    deltaY = -moveDistance;
                    break;
                case 'ArrowDown':
                    deltaY = moveDistance;
                    break;
                case 'ArrowLeft':
                    deltaX = -moveDistance;
                    break;
                case 'ArrowRight':
                    deltaX = moveDistance;
                    break;
            }
            
            window.electronAPI.moveWindow(deltaX, deltaY);
            logger.debug('Moving window', {
                component: 'MainWindowUI',
                direction: direction,
                deltaX: deltaX,
                deltaY: deltaY,
                interactive: this.isInteractive
            });
        } else {
            logger.warn('moveWindow API not available', { component: 'MainWindowUI' });
        }
    }

    showNotification(message, type = 'info') {
        const notification = document.createElement('div');
        notification.className = `app-toast fixed top-4 right-4 p-4 rounded-lg text-white z-50 ${
            type === 'error' ? 'bg-red-600' : 
            type === 'success' ? 'bg-green-600' :
            'bg-blue-600'
        }`;
        notification.textContent = message;
        
        document.body.appendChild(notification);
        
        setTimeout(() => {
            if (notification.parentNode) {
                notification.parentNode.removeChild(notification);
            }
        }, 5000);
        
        logger.debug('Notification shown', {
            component: 'MainWindowUI',
            message,
            type
        });
    }

    async showGeminiConfig() {
        try {
            const status = await window.electronAPI.getGeminiStatus();
            
            const modal = this.createGeminiConfigModal(status);
            document.body.appendChild(modal);
            
            logger.debug('Gemini config modal shown', { component: 'MainWindowUI' });
        } catch (error) {
            logger.error('Failed to show Gemini config', {
                component: 'MainWindowUI',
                error: error.message
            });
            this.showNotification('Failed to load Gemini configuration', 'error');
        }
    }

    createGeminiConfigModal(status) {
        const modal = document.createElement('div');
        modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50';
        modal.innerHTML = `
            <div class="bg-gray-900 text-white p-6 rounded-lg max-w-md w-full">
                <div class="flex justify-between items-center mb-4">
                    <h2 class="text-xl font-bold">🤖 Gemini Flash 1.5 Configuration</h2>
                    <button class="text-gray-400 hover:text-white" onclick="this.closest('.fixed').remove()">✕</button>
                </div>
                
                <div class="mb-4 p-3 rounded ${status.hasApiKey ? 'bg-green-900' : 'bg-red-900'}">
                    <p><strong>Status:</strong> ${status.hasApiKey ? 'Configured' : 'Not Configured'}</p>
                    <p><strong>Model:</strong> ${status.model}</p>
                </div>
                
                <div class="mb-4">
                    <label class="block text-sm font-medium mb-2">API Key:</label>
                    <input type="password" id="geminiApiKey" placeholder="Enter your Gemini API key" 
                           class="w-full p-2 bg-gray-800 border border-gray-600 rounded text-white">
                    <p class="text-xs text-gray-400 mt-1">
                        Get your API key from: <a href="https://aistudio.google.com/app/apikey" target="_blank" class="text-blue-400">Google AI Studio</a>
                    </p>
                </div>
                
                <div class="flex space-x-2">
                    <button onclick="mainWindowUI.configureGemini()" class="flex-1 bg-blue-600 hover:bg-blue-700 px-4 py-2 rounded">
                        Configure
                    </button>
                    <button onclick="mainWindowUI.testGeminiConnection()" class="flex-1 bg-green-600 hover:bg-green-700 px-4 py-2 rounded">
                        Test Connection
                    </button>
                </div>
                
                <div class="mt-4 text-center">
                    <button class="bg-gray-600 hover:bg-gray-700 px-4 py-2 rounded" onclick="this.closest('.fixed').remove()">
                        Close
                    </button>
                </div>
            </div>
        `;
        return modal;
    }

    async configureGemini() {
        const apiKey = document.getElementById('geminiApiKey').value.trim();
        if (!apiKey) {
            this.showNotification('Please enter an API key', 'error');
            return;
        }
        
        try {
            const result = await window.electronAPI.setGeminiApiKey(apiKey);
            if (result.success) {
                this.showNotification('Gemini API key configured successfully!', 'success');
                document.querySelector('.fixed').remove();
                
                logger.info('Gemini API key configured', { component: 'MainWindowUI' });
            } else {
                this.showNotification(`Configuration failed: ${result.error}`, 'error');
                logger.error('Gemini configuration failed', {
                    component: 'MainWindowUI',
                    error: result.error
                });
            }
        } catch (error) {
            this.showNotification(`Error: ${error.message}`, 'error');
            logger.error('Gemini configuration error', {
                component: 'MainWindowUI',
                error: error.message
            });
        }
    }

    async testGeminiConnection() {
        try {
            const result = await window.electronAPI.testGeminiConnection();
            if (result.success) {
                this.showNotification('Gemini connection test successful!', 'success');
                logger.info('Gemini connection test successful', { component: 'MainWindowUI' });
            } else {
                this.showNotification(`Connection test failed: ${result.error}`, 'error');
                logger.error('Gemini connection test failed', {
                    component: 'MainWindowUI',
                    error: result.error
                });
            }
        } catch (error) {
            this.showNotification(`Error: ${error.message}`, 'error');
            logger.error('Gemini connection test error', {
                component: 'MainWindowUI',
                error: error.message
            });
        }
    }

    setupSettingsShortcut() {
        document.addEventListener('keydown', (e) => {
            // Cmd+, or Ctrl+, for settings
            if ((e.metaKey || e.ctrlKey) && e.key === ',') {
                logger.debug('Settings keyboard shortcut pressed');
                e.preventDefault();
                this.openSettings();
            }
        });
    }

    openSettings() {
        try {
            if (window.electronAPI && window.electronAPI.showSettings) {
                window.electronAPI.showSettings();
            } else {
                logger.error('electronAPI or showSettings not available');
                return;
            }
            
            // Add visual feedback
            if (this.settingsIndicator) {
                this.settingsIndicator.style.transform = 'scale(1.1)';
                this.settingsIndicator.style.transition = 'transform 0.2s ease';
                
                setTimeout(() => {
                    this.settingsIndicator.style.transform = 'scale(1)';
                }, 200);
            }
            
            logger.info('Settings window opened', { component: 'MainWindowUI' });
        } catch (error) {
            logger.error('Failed to open settings', {
                component: 'MainWindowUI',
                error: error.message
            });
            this.showNotification('Failed to open settings', 'error');
        }
    }

    showSettingsMenu() {
        const menu = document.createElement('div');
        menu.className = 'settings-menu';
        menu.style.cssText = `
            position: absolute;
            right: 10px;
            top: 35px;
            background: var(--overlay-surface);
            backdrop-filter: var(--overlay-blur);
            border-radius: var(--overlay-radius);
            border: 1px solid var(--overlay-border);
            box-shadow: var(--overlay-shadow);
            padding: 8px 0;
            min-width: 150px;
            z-index: 1000;
        `;

        const settingsOption = this.createMenuItem('Settings', 'fa-cog', () => {
            this.openSettings();
            document.body.removeChild(menu);
        });

        const quitOption = this.createMenuItem('Quit Core Temp Helper', 'fa-power-off', () => {
            if (window.electronAPI && window.electronAPI.quit) {
                window.electronAPI.quit();
            }
        });

        menu.appendChild(settingsOption);
        menu.appendChild(this.createMenuSeparator());
        menu.appendChild(quitOption);

        // Add click outside listener to close menu
        const closeMenu = (e) => {
            if (!menu.contains(e.target) && !this.settingsIndicator.contains(e.target)) {
                document.body.removeChild(menu);
                document.removeEventListener('click', closeMenu);
            }
        };
        document.addEventListener('click', closeMenu);

        document.body.appendChild(menu);
    }

    createMenuItem(text, iconClass, onClick) {
        const item = document.createElement('div');
        item.className = 'settings-menu-item';
        item.style.cssText = `
            padding: 8px 16px;
            color: var(--overlay-text-muted);
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            display: flex;
            align-items: center;
            gap: 8px;
            transition: all 0.2s ease;
        `;
        item.innerHTML = `<i class="fas ${iconClass}"></i>${text}`;
        item.addEventListener('mouseover', () => {
            item.style.background = 'var(--overlay-control-hover)';
        });
        item.addEventListener('mouseout', () => {
            item.style.background = 'transparent';
        });
        item.addEventListener('click', onClick);
        return item;
    }

    createMenuSeparator() {
        const separator = document.createElement('div');
        separator.className = 'settings-menu-separator';
        separator.style.cssText = `
            height: 1px;
            background: var(--overlay-border-soft);
            margin: 8px 0;
        `;
        return separator;
    }

    toggleShortcutsPopover() {
        if (!this.shortcutsPopover) return;
    const isOpen = this.shortcutsPopover.classList.contains('is-open');
    if (!isOpen) {
            this.showShortcutsPopover();
        } else {
            this.hideShortcutsPopover();
        }
    }

    showShortcutsPopover() {
        if (!this.shortcutsPopover) return;
        if (this._popoverHideTimeout) {
            clearTimeout(this._popoverHideTimeout);
            this._popoverHideTimeout = null;
        }
    this.shortcutsPopover.classList.add('is-open');
        if (window.modelSettings) window.modelSettings.load();
        window.resumeSettings?.load();
        window.projectSettings?.load();
        this.shortcutsPopover.style.removeProperty('max-height');
        this.shortcutsPopover.style.removeProperty('overflow-y');
        this.loadKeyBindings();
        // Resize main window to fit popover
        setTimeout(() => this.resizeWindowToContent(), 50);
    }

    hideShortcutsPopover() {
        if (!this.shortcutsPopover) return;
        if (this._capturingShortcutId) this.cancelShortcutCapture();
    this.shortcutsPopover.classList.remove('is-open');
        if (window.modelSettings) window.modelSettings.setExpanded(false);
    // resize back to compact after transition
    setTimeout(() => this.resizeWindowToContent(), 130);
    }

    queueHideShortcutsPopover() {
        if (!this.shortcutsPopover) return;
        if (this._popoverHideTimeout) clearTimeout(this._popoverHideTimeout);
        this._popoverHideTimeout = setTimeout(() => this.hideShortcutsPopover(), 180);
    }
}

// Initialize when DOM is ready
let mainWindowUI;
if (typeof document !== 'undefined') {
    // Add immediate visual indicator that script is loading
    const style = document.createElement('style');
    document.head.appendChild(style);
    
    document.addEventListener('DOMContentLoaded', () => {
                
        mainWindowUI = new MainWindowUI();
        // Make it globally accessible for debugging
        window.mainWindowUI = mainWindowUI;
        logger.info('MainWindowUI initialized and available as window.mainWindowUI');
    });
}

// module.exports = MainWindowUI; // Not needed in browser context
