'use strict';

const fs = require('fs');
const path = require('path');

const STORE_VERSION = 2;
const SUPPORTED_STORE_VERSIONS = new Set([1, STORE_VERSION]);

class KeybindingStore {
  constructor({ filePath, fsImpl = fs } = {}) {
    if (!filePath) throw new TypeError('A keybinding store path is required');
    this.filePath = path.resolve(filePath);
    this.fs = fsImpl;
  }

  load(defaultBindings) {
    const defaults = { ...(defaultBindings || {}) };
    try {
      const parsed = JSON.parse(this.fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || !SUPPORTED_STORE_VERSIONS.has(parsed.version) || !parsed.bindings || typeof parsed.bindings !== 'object') {
        return defaults;
      }
      const bindings = { ...defaults };
      for (const id of Object.keys(defaults)) {
        if (typeof parsed.bindings[id] === 'string') bindings[id] = parsed.bindings[id];
      }
      return bindings;
    } catch (_) {
      return defaults;
    }
  }

  save(bindings) {
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${this.filePath}.tmp`;
    this.fs.mkdirSync(directory, { recursive: true });
    try {
      this.fs.writeFileSync(
        temporaryPath,
        `${JSON.stringify({ version: STORE_VERSION, bindings }, null, 2)}\n`,
        'utf8'
      );
      this.fs.renameSync(temporaryPath, this.filePath);
    } catch (error) {
      try {
        if (this.fs.existsSync(temporaryPath)) this.fs.unlinkSync(temporaryPath);
      } catch (_) {
        // Preserve the original save error.
      }
      throw error;
    }
  }
}

module.exports = {
  KeybindingStore,
  STORE_VERSION,
};
