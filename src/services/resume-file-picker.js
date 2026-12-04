'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const PICKER_FLAG = '--core-temp-helper-resume-picker';

async function runPicker() {
  const { app, dialog } = require('electron');
  const { APP_NAME, appDataDirectory } = require('../core/app-identity');
  const index = process.argv.indexOf(PICKER_FLAG);
  const nonce = process.argv[index + 1];
  const parentPid = Number(process.argv[index + 2]);
  if (!/^[a-f0-9-]{36}$/.test(nonce || '') || !Number.isInteger(parentPid) || parentPid < 1) { app.exit(1); return; }
  app.setName(APP_NAME);
  process.title = APP_NAME;
  const directory = path.join(appDataDirectory(), 'resume-picker');
  fs.mkdirSync(directory, { recursive: true });
  app.setPath('userData', directory); app.setPath('sessionData', directory);
  const parentCheck = setInterval(() => { try { process.kill(parentPid, 0); } catch (_) { app.exit(0); } }, 1000);
  try {
    await app.whenReady();
    const result = await dialog.showOpenDialog({ title: 'Select resume — Core Temp Helper', buttonLabel: 'Use resume',
      properties: ['openFile', 'dontAddToRecent'], filters: [{ name: 'Resume files', extensions: ['pdf', 'docx', 'txt', 'md'] }] });
    process.stdout.write(JSON.stringify({ nonce, canceled: result.canceled, sourcePath: result.filePaths[0] || '' }) + '\n');
  } catch (_) { process.stdout.write(JSON.stringify({ nonce, error: 'The file picker could not open. Try again or drop your resume into Settings.' }) + '\n'); }
  finally { clearInterval(parentCheck); app.quit(); }
}

class ResumeFilePicker {
  constructor({ app, beforeOpen = () => {}, afterClose = () => {}, spawnImpl = spawn }) {
    this.app = app; this.beforeOpen = beforeOpen; this.afterClose = afterClose; this.spawn = spawnImpl;
  }
  pick() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const snapshot = await this.beforeOpen();
      try {
        return await new Promise((resolve, reject) => {
          const nonce = randomUUID();
          const args = [...(!this.app.isPackaged ? [this.app.getAppPath()] : []), PICKER_FLAG, nonce, String(process.pid)];
          const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
          const child = this.spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
          this.child = child;
          let buffer = '', result, error;
          child.stdout.setEncoding('utf8'); child.stderr.resume();
          child.stdout.on('data', chunk => {
            buffer += chunk;
            if (buffer.length > 16384) { error = new Error('The file picker returned an invalid response.'); child.kill(); return; }
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
              try { const value = JSON.parse(line); if (value.nonce === nonce) result = value; } catch (_) {}
            }
          });
          child.once('error', () => reject(new Error('The file picker could not start. Try again.')));
          child.once('close', () => {
            this.child = null;
            if (error || result?.error) reject(error || new Error(result.error));
            else if (!result) reject(new Error('The file picker closed unexpectedly. Your resume was not changed.'));
            else resolve(result);
          });
        });
      } finally { await this.afterClose(snapshot); }
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  close() { this.child?.kill(); }
}

module.exports = { ResumeFilePicker, PICKER_FLAG, runPicker };
