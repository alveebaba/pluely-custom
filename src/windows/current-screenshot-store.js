'use strict';

const fs = require('fs');
const path = require('path');
const { appDataDirectory } = require('../core/app-identity');

function defaultScreenshotDirectory() {
  return path.join(appDataDirectory(), 'tmp');
}

/** A one-slot store: every save overwrites the only screenshot path. */
class CurrentScreenshotStore {
  constructor(options = {}) {
    this.directory = options.directory || defaultScreenshotDirectory();
    this.filename = options.filename || 'current-screen.png';
    this._fs = options.fs || fs.promises;
  }

  get path() {
    return path.join(this.directory, this.filename);
  }

  async save(pngBuffer) {
    if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
      throw new TypeError('A non-empty PNG buffer is required');
    }
    await this._fs.mkdir(this.directory, { recursive: true });
    // A fixed filename provides overwrite semantics and prevents history.
    await this._fs.writeFile(this.path, pngBuffer);
    return this.path;
  }

  async clear() {
    try {
      await this._fs.unlink(this.path);
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
  }
}

module.exports = {
  CurrentScreenshotStore,
  defaultScreenshotDirectory,
};
