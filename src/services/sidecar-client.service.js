const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

// AudioEngine catches these errors per block/utterance and continues its
// capture/transcription loop. They do not mean that the session stopped.
const RECOVERABLE_AUDIO_ERRORS = new Set(['transcription_failed', 'audio_processing_failed']);

class SidecarClient extends EventEmitter {
  constructor({ executablePath, modelPath, spawnImpl = spawn, logger = null } = {}) {
    super();
    this.executablePath = executablePath;
    this.modelPath = modelPath;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.process = null;
    this.stdoutBuffer = "";
    this.started = false;
    this.audioState = 'idle';
  }

  static resolvePaths({ app, resourcesPath = process.resourcesPath, cwd = process.cwd() } = {}) {
    const packaged = Boolean(app && app.isPackaged);
    if (packaged) {
      return {
        executablePath: path.join(resourcesPath, "sidecar", "Core Temp Helper.exe"),
        modelPath: path.join(resourcesPath, "models", "base.en"),
      };
    }
    return {
      executablePath: process.env.INTERVIEW_COPILOT_SIDECAR || path.join(cwd, "..", "sidecar", "dist", "CoreTempHelperAudio", "Core Temp Helper.exe"),
      modelPath: process.env.INTERVIEW_COPILOT_MODEL || path.join(cwd, "..", "resources", "models", "base.en"),
    };
  }

  preflight() {
    const errors = [];
    if (!this.executablePath || !fs.existsSync(this.executablePath)) {
      errors.push(`Audio service not found: ${this.executablePath || "not configured"}`);
    }
    if (!this.modelPath || !fs.existsSync(this.modelPath)) {
      errors.push(`Speech model not found: ${this.modelPath || "not configured"}`);
    }
    return { ok: errors.length === 0, errors };
  }

  launch(extraArgs = []) {
    if (this.process) {
      return this.process;
    }
    const check = this.preflight();
    if (!check.ok) {
      throw new Error(check.errors.join("; "));
    }

    const args = ["--model", this.modelPath, ...extraArgs];
    const child = this.spawnImpl(this.executablePath, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.process = child;
    this.stdoutBuffer = '';
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (this.process === child) this._handleStdout(chunk); });
    child.stderr.on("data", (chunk) => this._log("warn", "Audio service diagnostic", { detail: String(chunk).trim() }));
    child.on("error", (error) => { if (this.process === child) this._emitError("Audio service failed to start", error); });
    child.on("exit", (code, signal) => {
      if (this.process !== child) return;
      this.process = null;
      this.started = false;
      this.emit("exit", { code, signal });
      if (code && code !== 0) {
        this._emitError(`Audio service exited with code ${code}`);
      }
    });
    return child;
  }

  start() {
    this.launch();
    this.send({ command: "initialize", model: this.modelPath });
    this.send({ command: "start" });
    this.started = true;
    this.audioState = 'starting';
  }

  stop() {
    if (!this.process) return;
    this.send({ command: "stop" });
    this.started = false;
    if (!['idle', 'stopped'].includes(this.audioState)) this.audioState = 'stopping';
  }

  async stopAndDrain() {
    if (!this.process || ['idle', 'stopped'].includes(this.audioState)) return;
    const child = this.process;
    const stopped = this.waitForStatus('stopped', { timeoutMs: 12000 });
    this.stop();
    try { await stopped; }
    catch (_) {
      // A stale decoder must never deliver audio into the next interview.
      if (this.process === child) { this.process = null; this.started = false; this.stdoutBuffer = ''; }
      child.kill();
    }
  }

  waitForStatus(eventName, { timeoutMs = 45000 } = {}) {
    const expected = String(eventName || "").trim();
    if (!expected) return Promise.reject(new Error("A sidecar status event name is required"));

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.removeListener("status", onStatus);
        this.removeListener("service-error", onError);
        this.removeListener("exit", onExit);
        if (error) reject(error);
        else resolve(event);
      };
      const onStatus = (event) => {
        if (event && event.event === expected) finish(null, event);
      };
      const onError = (error) => finish(
        error instanceof Error ? error : new Error(String(error || "Audio service failed"))
      );
      const onExit = ({ code, signal } = {}) => finish(
        new Error(`Audio service exited before ${expected} (${code ?? "unknown"}/${signal || "no-signal"})`)
      );
      const timer = setTimeout(
        () => finish(new Error(`Timed out waiting for audio service status: ${expected}`)),
        Math.max(1000, Number(timeoutMs) || 45000)
      );
      this.on("status", onStatus);
      this.on("service-error", onError);
      this.on("exit", onExit);
    });
  }

  shutdown() {
    if (!this.process) return;
    try {
      this.send({ command: "shutdown" });
    } catch (_) {
      this.process.kill();
    }
    this.process = null;
    this.started = false;
  }

  send(command) {
    if (!this.process || !this.process.stdin || this.process.stdin.destroyed) {
      throw new Error("Audio service is not running");
    }
    this.process.stdin.write(`${JSON.stringify(command)}\n`);
  }

  _handleStdout(chunk) {
    this.stdoutBuffer += String(chunk);
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this._handleLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  _handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      this._emitError("Audio service returned invalid output", error);
      return;
    }

    if (event.type === "transcript") {
      const source = this._normalizeSource(event.source || event.label || event.speaker);
      if (!source || !event.text) return;
      this.emit("transcript", {
        timestamp: event.timestamp || new Date().toISOString(),
        source,
        text: String(event.text).trim(),
        finalized: event.finalized !== false && event.final !== false,
      });
      return;
    }
    if (event.type === "error") {
      const details = { code: event.code, source: this._normalizeSource(event.speaker || event.source) };
      if (RECOVERABLE_AUDIO_ERRORS.has(event.code)) {
        this._log('warn', 'Audio service skipped a segment; listening continues', details);
        this.emit('warning', { ...details, message: event.message || 'An audio segment could not be processed.', recoverable: true });
      } else {
        this._emitError(event.message || "Audio service error", null, details);
      }
      return;
    }
    if (event.type === 'status' && ['listening', 'stopped'].includes(event.event)) this.audioState = event.event;
    this.emit(event.type || "status", event);
  }

  _normalizeSource(value) {
    const source = String(value || "").toLowerCase();
    if (["you", "microphone", "mic", "capture"].includes(source)) return "You";
    if (["interviewer", "system", "loopback", "render"].includes(source)) return "Interviewer";
    return null;
  }

  _emitError(message, cause, details = {}) {
    const error = cause instanceof Error ? cause : new Error(message);
    Object.assign(error, details);
    if (cause instanceof Error && message && cause.message !== message) {
      error.message = `${message}: ${cause.message}`;
    }
    this._log("error", message, { error: error.message });
    this.emit("service-error", error);
  }

  _log(level, message, metadata) {
    if (this.logger && typeof this.logger[level] === "function") {
      this.logger[level](message, metadata);
    }
  }
}

module.exports = SidecarClient;
