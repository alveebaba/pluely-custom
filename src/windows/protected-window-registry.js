'use strict';
const { ensureOverlayZOrder } = require('./overlay-z-order');
const { protectWindowFocus } = require('./window-focus-guard');

const DEFAULT_WINDOW_OPTIONS = Object.freeze({
  show: false,
  alwaysOnTop: true,
  skipTaskbar: true,
});

function isUsableWindow(window) {
  return Boolean(window) &&
    (typeof window.isDestroyed !== 'function' || !window.isDestroyed());
}

function callSafely(window, method, ...args) {
  if (!isUsableWindow(window) || typeof window[method] !== 'function') return false;
  try {
    window[method](...args);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Owns the policy that every Interview Copilot window is protected and shown
 * without activating it. Existing OpenCluely windows can be adopted with
 * register(); new/recreated windows can be built with create().
 */
class ProtectedWindowRegistry {
  constructor(options = {}) {
    this._BrowserWindow = options.BrowserWindow || null;
    this._platform = options.platform || process.platform;
    this._logger = options.logger || null;
    this._windows = new Map();
    this._generation = new Map();
    this._protectionState = new Map();
    this._failClosedLatched = false;
    this._externalSafetyLatch = () => false;
    this._onFailClosed = typeof options.onFailClosed === 'function' ? options.onFailClosed : null;
  }

  setSafetyLatchCheck(check) {
    this._externalSafetyLatch = typeof check === 'function' ? check : () => false;
  }

  setFailClosedHandler(handler) {
    this._onFailClosed = typeof handler === 'function' ? handler : null;
  }

  _isFailClosed() {
    if (this._failClosedLatched) return true;
    try {
      if (this._externalSafetyLatch()) {
        this._failClosedLatched = true;
        return true;
      }
    } catch (_) {
      this._failClosedLatched = true;
      return true;
    }
    return false;
  }

  _browserWindowClass() {
    if (this._BrowserWindow) return this._BrowserWindow;
    // Lazy loading keeps the module mockable in a plain Node test process.
    this._BrowserWindow = require('electron').BrowserWindow;
    return this._BrowserWindow;
  }

  async create(name, browserWindowOptions = {}, load = null) {
    if (!name) throw new TypeError('A protected window name is required');
    const BrowserWindow = this._browserWindowClass();
    const window = new BrowserWindow({
      ...DEFAULT_WINDOW_OPTIONS,
      ...browserWindowOptions,
      show: false,
      alwaysOnTop: true,
      ...(this._platform === 'win32' ? { focusable: false } : {}),
    });

    this.register(name, window);
    try {
      if (typeof load === 'function') {
        await load(window);
      } else if (load && load.file) {
        await window.loadFile(load.file, load.options);
      } else if (load && load.url) {
        await window.loadURL(load.url, load.options);
      }
      return window;
    } catch (error) {
      callSafely(window, 'destroy');
      throw error;
    }
  }

  async recreate(name, browserWindowOptions = {}, load = null) {
    const previous = this.get(name);
    if (previous) callSafely(previous, 'destroy');
    return this.create(name, browserWindowOptions, load);
  }

  register(name, window) {
    if (!name) throw new TypeError('A protected window name is required');
    if (!isUsableWindow(window)) throw new TypeError('A live BrowserWindow is required');

    const generation = (this._generation.get(name) || 0) + 1;
    this._generation.set(name, generation);
    this._windows.set(name, window);
    if (this._isFailClosed()) {
      this.hideAllFailClosed(`safety-latch-active:${name}`);
      if (typeof window.on === 'function') {
        window.on('show', () => callSafely(window, 'hide'));
        window.on('restore', () => callSafely(window, 'hide'));
      }
      return window;
    }
    if (!this._applyProtection(name, window)) {
      this.hideAllFailClosed(`initial-protection-unavailable:${name}`);
    }

    if (typeof window.on === 'function') {
      // Reapply on every lifecycle path that can recreate the underlying
      // native surface or alter z-order.
      for (const eventName of ['ready-to-show', 'show', 'restore']) {
        window.on(eventName, () => {
          if (this._windows.get(name) === window && this._generation.get(name) === generation) {
            if (this._isFailClosed() || !this._applyProtection(name, window)) {
              this.hideAllFailClosed(`lifecycle-protection-unavailable:${name}:${eventName}`);
            }
          }
        });
      }
      window.on('always-on-top-changed', (_event, onTop) => {
        if (!onTop && this._windows.get(name) === window && !this._isFailClosed()) {
          this.ensureProtected(name);
        }
      });
      window.on('closed', () => {
        if (this._windows.get(name) === window) {
          this._windows.delete(name);
          this._protectionState.delete(name);
        }
      });
      window.on('unresponsive', () => {
        this.hideAllFailClosed(`window-unresponsive:${name}`);
      });
    }
    if (window.webContents && typeof window.webContents.on === 'function') {
      window.webContents.on('render-process-gone', (_event, details) => {
        this.hideAllFailClosed(`renderer-gone:${name}:${details && details.reason || 'unknown'}`);
      });
    }

    return window;
  }

  _applyProtection(name, window) {
    if (!isUsableWindow(window)) return false;
    const contentProtectionCalled = callSafely(window, 'setContentProtection', true);
    let contentProtectionReported = contentProtectionCalled;
    if (contentProtectionCalled && typeof window.isContentProtected === 'function') {
      try { contentProtectionReported = window.isContentProtected() === true; }
      catch (_) { contentProtectionReported = false; }
    }
    const contentProtection = contentProtectionCalled && contentProtectionReported;

    const alwaysOnTop = ensureOverlayZOrder(window, this._platform);
    const skipTaskbar = callSafely(window, 'setSkipTaskbar', true);
    let focusPrevented = this._platform !== 'win32';
    let nativeProtectionError = null;
    if (this._platform === 'win32') {
      try { focusPrevented = protectWindowFocus(window, this._platform); }
      catch (error) { focusPrevented = false; nativeProtectionError = error.message; }
    }
    this._protectionState.set(name, {
      window,
      generation: this._generation.get(name),
      contentProtectionApplied: contentProtection,
      alwaysOnTopApplied: alwaysOnTop,
      skipTaskbarApplied: skipTaskbar,
      focusPrevented,
      nativeProtectionError,
      appliedAt: new Date().toISOString(),
    });

    if ((!contentProtection || !alwaysOnTop || !skipTaskbar || !focusPrevented) && this._logger && this._logger.warn) {
      this._logger.warn('Protected window policy was only partially applied', {
        name,
        contentProtection,
        alwaysOnTop,
        skipTaskbar,
        focusPrevented,
        nativeProtectionError,
      });
    }
    return contentProtection && alwaysOnTop && skipTaskbar && focusPrevented;
  }

  get(name) {
    const window = this._windows.get(name);
    if (!isUsableWindow(window)) {
      if (window) this._windows.delete(name);
      return null;
    }
    return window;
  }

  entries() {
    return Array.from(this._windows.entries()).filter(([, window]) => isUsableWindow(window));
  }

  names() {
    return this.entries().map(([name]) => name);
  }

  showInactive(name) {
    const window = this.get(name);
    if (!window) return false;
    if (this._isFailClosed()) {
      this.hideAllFailClosed(`safety-latch-active:${name}`);
      return false;
    }
    if (!this._applyProtection(name, window)) {
      this.hideAllFailClosed(`protection-unavailable:${name}`);
      return false;
    }
    // Showing an already-visible surface can also raise it above siblings.
    if (typeof window.isVisible === 'function' && window.isVisible()) return true;
    if (typeof window.showInactive === 'function') {
      window.showInactive();
      return true;
    }

    // Older Electron/platform fallback. setFocusable(false) prevents the show
    // from taking focus; restoring focusability does not activate the window.
    const focusableChanged = callSafely(window, 'setFocusable', false);
    const shown = callSafely(window, 'show');
    if (focusableChanged && this._platform !== 'win32') callSafely(window, 'setFocusable', true);
    return shown;
  }

  hide(name) {
    return callSafely(this.get(name), 'hide');
  }

  ensureProtected(name) {
    const window = this.get(name);
    if (!window) return false;
    if (this._isFailClosed()) {
      this.hideAllFailClosed(`safety-latch-active:${name}`);
      return false;
    }
    const protectedSuccessfully = this._applyProtection(name, window);
    if (!protectedSuccessfully) {
      this.hideAllFailClosed(`protection-unavailable:${name}`);
    }
    return protectedSuccessfully;
  }

  hideAllFailClosed(reason = 'unspecified') {
    this._failClosedLatched = true;
    const hidden = [];
    for (const [name, window] of this.entries()) {
      if (callSafely(window, 'hide')) hidden.push(name);
    }
    if (this._logger && this._logger.error) {
      this._logger.error('Assistant windows hidden fail-closed', { reason, hidden });
    }
    if (this._onFailClosed) {
      try { this._onFailClosed(reason); } catch (_) { /* already fail-closed */ }
    }
    return hidden;
  }

  toggle(name) {
    const window = this.get(name);
    if (!window) return false;
    if (typeof window.isVisible === 'function' && window.isVisible()) return this.hide(name);
    return this.showInactive(name);
  }

  hideAllForCapture() {
    const snapshot = {
      capturedAt: new Date().toISOString(),
      windows: [],
    };

    for (const [name, window] of this.entries()) {
      const state = {
        name,
        window,
        generation: this._generation.get(name),
        wasVisible: typeof window.isVisible === 'function' ? window.isVisible() : false,
        wasFocused: typeof window.isFocused === 'function' ? window.isFocused() : false,
      };
      snapshot.windows.push(state);
      callSafely(window, 'hide');
    }
    return snapshot;
  }

  captureExclusionDiagnostics(snapshot) {
    const windows = (snapshot && snapshot.windows ? snapshot.windows : []).map((state) => {
      const current = this.get(state.name);
      const sameWindow = current === state.window &&
        this._generation.get(state.name) === state.generation;
      const visibleAtCheck = sameWindow && typeof current.isVisible === 'function'
        ? current.isVisible()
        : false;
      const protection = this._protectionState.get(state.name);
      const currentProtection = Boolean(protection) &&
        protection.window === current &&
        protection.generation === state.generation;
      return {
        name: state.name,
        sameWindow,
        wasVisible: state.wasVisible,
        wasFocused: state.wasFocused,
        hiddenAtCapture: !visibleAtCheck,
        contentProtectionApplied: currentProtection && protection.contentProtectionApplied,
        alwaysOnTopApplied: currentProtection && protection.alwaysOnTopApplied,
        skipTaskbarApplied: currentProtection && protection.skipTaskbarApplied,
      };
    });

    return {
      strategy: 'hide-all-then-content-protection',
      assistantWindowCount: windows.length,
      allAssistantWindowsHiddenAtCapture: windows.every((item) => item.hiddenAtCapture),
      allContentProtectionApplied: windows.every((item) => item.contentProtectionApplied),
      allSkipTaskbarApplied: windows.every((item) => item.skipTaskbarApplied),
      windows,
      limitation: 'This records Electron window state; inspect the PNG to verify pixel exclusion.',
    };
  }

  restoreAfterCapture(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.windows)) return;
    let previouslyFocused = null;

    for (const state of snapshot.windows) {
      const current = this.get(state.name);
      if (current !== state.window || this._generation.get(state.name) !== state.generation) continue;
      if (!this._applyProtection(state.name, current)) {
        this.hideAllFailClosed(`restore-protection-unavailable:${state.name}`);
        continue;
      }
      const restored = !state.wasVisible || this.showInactive(state.name);
      if (state.wasFocused && restored && !this._isFailClosed()) previouslyFocused = current;
    }

    // Only restore application focus when an assistant window owned focus at
    // transaction start. Normal answer/capture flows therefore never activate
    // the overlay over the interviewer's app.
    if (this._platform !== 'win32' && !this._isFailClosed() && previouslyFocused && isUsableWindow(previouslyFocused)) {
      callSafely(previouslyFocused, 'focus');
    }
  }

  diagnostics() {
    return this.entries().map(([name, window]) => {
      const protection = this._protectionState.get(name) || {};
      return {
        name,
        generation: this._generation.get(name),
        visible: typeof window.isVisible === 'function' ? window.isVisible() : null,
        focused: typeof window.isFocused === 'function' ? window.isFocused() : null,
        alwaysOnTop: typeof window.isAlwaysOnTop === 'function' ? window.isAlwaysOnTop() : null,
        contentProtectionApplied: protection.window === window && protection.contentProtectionApplied === true,
        alwaysOnTopApplied: protection.window === window && protection.alwaysOnTopApplied === true,
        skipTaskbarApplied: protection.window === window && protection.skipTaskbarApplied === true,
        focusPrevented: protection.window === window && protection.focusPrevented === true,
        nativeProtectionError: protection.nativeProtectionError || null,
        protectionAppliedAt: protection.appliedAt || null,
      };
    });
  }
}

module.exports = {
  DEFAULT_WINDOW_OPTIONS,
  ProtectedWindowRegistry,
  isUsableWindow,
};
