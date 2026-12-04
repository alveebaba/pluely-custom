'use strict';

const EDITABLE_SHORTCUTS = Object.freeze([
  { id: 'capture-coding-problem', label: 'Capture screen and answer', defaultAccelerator: 'CommandOrControl+Shift+S', action: 'captureCodingProblem' },
  { id: 'answer-current-question', label: 'Answer current question', defaultAccelerator: 'CommandOrControl+Shift+Enter', action: 'answerCurrentQuestion' },
  { id: 'toggle-overlay', label: 'Show or hide overlay', defaultAccelerator: 'CommandOrControl+Shift+V', action: 'toggleOverlay' },
  { id: 'toggle-interaction', label: 'Toggle click-through mode', defaultAccelerator: 'Alt+A', action: 'toggleInteraction' },
  { id: 'open-chat', label: 'Show or hide chat', defaultAccelerator: 'CommandOrControl+Shift+C', action: 'openChat' },
  { id: 'toggle-listening', label: 'Start or stop listening', defaultAccelerator: 'CommandOrControl+Alt+L', action: 'toggleListening' },
  { id: 'clear-current-answer', label: 'Clear current answer', defaultAccelerator: 'CommandOrControl+Shift+\\', action: 'clearCurrentAnswer' },
  { id: 'kill-app', label: 'Kill switch', defaultAccelerator: 'CommandOrControl+Shift+H', owner: 'watchdog' },
].map(definition => Object.freeze({
  ...definition,
  accelerator: definition.defaultAccelerator,
})));

const ESSENTIAL_SHORTCUTS = Object.freeze(EDITABLE_SHORTCUTS.filter(definition => definition.owner !== 'watchdog'));

const FIXED_SHORTCUTS = Object.freeze([]);

const RESERVED_ACCELERATORS = Object.freeze([
  ...FIXED_SHORTCUTS.map(definition => definition.accelerator),
  'CommandOrControl+Shift+T',
  'CommandOrControl+Shift+Alt+T',
  'CommandOrControl+Up',
  'CommandOrControl+Down',
  'CommandOrControl+Left',
  'CommandOrControl+Right',
]);

const MODIFIER_ALIASES = new Map([
  ['commandorcontrol', 'CommandOrControl'],
  ['commandorctrl', 'CommandOrControl'],
  ['cmdorctrl', 'CommandOrControl'],
  ['ctrlorcmd', 'CommandOrControl'],
  ['control', 'Control'],
  ['ctrl', 'Control'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
]);

const KEY_ALIASES = new Map([
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['space', 'Space'],
  ['tab', 'Tab'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['insert', 'Insert'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['up', 'Up'],
  ['arrowup', 'Up'],
  ['down', 'Down'],
  ['arrowdown', 'Down'],
  ['left', 'Left'],
  ['arrowleft', 'Left'],
  ['right', 'Right'],
  ['arrowright', 'Right'],
]);

const PUNCTUATION_KEYS = new Set(['\\', '/', ',', '.', '[', ']', ';', "'", '-', '=', '`']);

function normalizeKeyToken(value) {
  const token = String(value || '').trim();
  if (!token) return null;
  const lower = token.toLowerCase();
  if (KEY_ALIASES.has(lower)) return KEY_ALIASES.get(lower);
  if (/^f(?:[1-9]|1\d|2[0-4])$/i.test(token)) return token.toUpperCase();
  if (/^[a-z0-9]$/i.test(token)) return token.toUpperCase();
  if (PUNCTUATION_KEYS.has(token)) return token;
  return null;
}

function normalizeAccelerator(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return null;
  const tokens = value.split('+').map(token => token.trim()).filter(Boolean);
  const modifiers = new Set();
  let key = null;

  for (const token of tokens) {
    const modifier = MODIFIER_ALIASES.get(token.toLowerCase());
    if (modifier) {
      if (modifiers.has(modifier)) return null;
      modifiers.add(modifier);
      continue;
    }
    const normalizedKey = normalizeKeyToken(token);
    if (!normalizedKey || key) return null;
    key = normalizedKey;
  }

  if (!key || (!modifiers.has('CommandOrControl') && !modifiers.has('Control') && !modifiers.has('Alt'))) {
    return null;
  }
  if (modifiers.has('CommandOrControl') && modifiers.has('Control')) return null;

  const ordered = ['CommandOrControl', 'Control', 'Alt', 'Shift']
    .filter(modifier => modifiers.has(modifier));
  return [...ordered, key].join('+');
}

function acceleratorConflictKey(accelerator, platform = process.platform) {
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return null;
  if (platform === 'darwin') return normalized.replace('CommandOrControl', 'Command').toLowerCase();
  return normalized.replace('CommandOrControl', 'Control').toLowerCase();
}

function getDefaultShortcutBindings() {
  return Object.fromEntries(
    EDITABLE_SHORTCUTS.map(definition => [definition.id, definition.defaultAccelerator])
  );
}

function migrateLegacyShortcutBindings(bindings, defaults = getDefaultShortcutBindings()) {
  const migrated = { ...(bindings || {}) };
  let changed = false;
  if (migrated['toggle-listening'] === 'Alt+R') {
    migrated['toggle-listening'] = defaults['toggle-listening'];
    changed = true;
  }
  return { bindings: migrated, changed };
}

function validateShortcutBindings(candidate, options = {}) {
  const platform = options.platform || process.platform;
  const defaults = getDefaultShortcutBindings();
  const input = candidate && typeof candidate === 'object' ? candidate : {};
  const knownIds = new Set(EDITABLE_SHORTCUTS.map(definition => definition.id));
  const errors = [];
  const bindings = {};

  for (const id of Object.keys(input)) {
    if (!knownIds.has(id)) errors.push({ id, code: 'unknown-shortcut' });
  }

  const reserved = new Set(
    RESERVED_ACCELERATORS.map(accelerator => acceleratorConflictKey(accelerator, platform))
  );
  const used = new Map();

  for (const definition of EDITABLE_SHORTCUTS) {
    const raw = Object.prototype.hasOwnProperty.call(input, definition.id)
      ? input[definition.id]
      : defaults[definition.id];
    const accelerator = normalizeAccelerator(raw);
    if (!accelerator) {
      errors.push({ id: definition.id, code: 'invalid-accelerator' });
      continue;
    }
    const conflictKey = acceleratorConflictKey(accelerator, platform);
    if (reserved.has(conflictKey)) {
      errors.push({ id: definition.id, code: 'reserved-accelerator', accelerator });
      continue;
    }
    if (used.has(conflictKey)) {
      errors.push({
        id: definition.id,
        code: 'duplicate-accelerator',
        accelerator,
        conflictsWith: used.get(conflictKey),
      });
      continue;
    }
    used.set(conflictKey, definition.id);
    bindings[definition.id] = accelerator;
  }

  return { ok: errors.length === 0, bindings, errors };
}

function findBlockingShortcutFailures(failures, { requiredIds = [], previousFailures = [] } = {}) {
  const required = new Set(requiredIds);
  const previouslyUnavailable = new Set(previousFailures.map(failure => failure.id));
  return (Array.isArray(failures) ? failures : []).filter(
    failure => required.has(failure.id) || !previouslyUnavailable.has(failure.id)
  );
}

function createEssentialShortcutHandlers(actions, bindings = getDefaultShortcutBindings()) {
  if (!actions || typeof actions !== 'object') throw new TypeError('Shortcut actions are required');
  const validation = validateShortcutBindings(bindings);
  if (!validation.ok) throw new TypeError(`Invalid shortcut bindings: ${JSON.stringify(validation.errors)}`);

  return ESSENTIAL_SHORTCUTS.map((definition) => {
    if (typeof actions[definition.action] !== 'function') {
      throw new TypeError(`Missing shortcut action: ${definition.action}`);
    }
    return {
      ...definition,
      accelerator: validation.bindings[definition.id],
      handler: () => actions[definition.action](),
    };
  });
}

function registerEssentialShortcuts(globalShortcut, actions, logger = null, bindings = getDefaultShortcutBindings()) {
  if (!globalShortcut || typeof globalShortcut.register !== 'function') {
    throw new TypeError('Electron globalShortcut is required');
  }
  const definitions = createEssentialShortcutHandlers(actions, bindings);
  const registered = [];
  const failures = [];

  for (const definition of definitions) {
    let success = false;
    const reportFailure = error => {
      // Request controllers display their own errors. This boundary keeps a
      // rejected async action from reaching process-level crash handling:
      // Electron does not await promises returned by globalShortcut callbacks.
      try {
        if (logger && typeof logger.error === 'function') logger.error('Shortcut action failed', {
          id: definition.id,
          accelerator: definition.accelerator,
          error: error && error.message || String(error),
          code: error && error.code || null,
        });
      } catch (_) { /* Error reporting must not create another unhandled error. */ }
    };
    const invoke = () => {
      try {
        const result = definition.handler();
        return result && typeof result.then === 'function'
          ? Promise.resolve(result).catch(reportFailure)
          : result;
      } catch (error) { reportFailure(error); }
    };
    try {
      success = globalShortcut.register(definition.accelerator, invoke);
    } catch (error) {
      failures.push({ ...definition, handler: undefined, error: error.message });
      continue;
    }
    if (success) registered.push(definition);
    else failures.push({ ...definition, handler: undefined, error: 'accelerator-unavailable' });
  }

  if (failures.length && logger && logger.warn) {
    logger.warn('Some editable shortcuts could not be registered', {
      failures: failures.map(({ id, accelerator, error }) => ({ id, accelerator, error })),
    });
  }

  let disposed = false;
  return {
    registered: registered.map(({ id, accelerator }) => ({ id, accelerator })),
    failures,
    dispose() {
      if (disposed || typeof globalShortcut.unregister !== 'function') return;
      disposed = true;
      for (const definition of registered) globalShortcut.unregister(definition.accelerator);
    },
  };
}

module.exports = {
  EDITABLE_SHORTCUTS,
  ESSENTIAL_SHORTCUTS,
  FIXED_SHORTCUTS,
  RESERVED_ACCELERATORS,
  acceleratorConflictKey,
  createEssentialShortcutHandlers,
  findBlockingShortcutFailures,
  getDefaultShortcutBindings,
  migrateLegacyShortcutBindings,
  normalizeAccelerator,
  registerEssentialShortcuts,
  validateShortcutBindings,
};
