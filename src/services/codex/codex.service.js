'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { CodexServiceError, asCodexError } = require('./errors');
const { CodexJsonlParser } = require('./jsonl-parser');
const { PromptBuilder, defaultProfileDir } = require('./prompt-builder');
const { createFallbackModelCatalog, normalizeModel, readModelCatalog } = require('./model-catalog');
const { spawnInWorker } = require('./worker-spawn');
const { getModelImageCapability } = require('../../core/model-image-capability');
const ModelRuntimeOptions = require('../../core/model-runtime-options');

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
const MAX_PROBE_OUTPUT_CHARS = 80_000;
const MAX_ERROR_OUTPUT_CHARS = 6000;

function envValue(env, name, { caseInsensitive = process.platform === 'win32' } = {}) {
  if (!env || !name) return null;
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    return env[name] ? String(env[name]) : null;
  }
  if (!caseInsensitive) return null;
  const wanted = String(name).toLowerCase();
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === wanted);
  return key && env[key] ? String(env[key]) : null;
}

function expandWindowsEnvironment(value, env) {
  return String(value || '').replace(
    /%([^%]+)%/g,
    (match, name) => envValue(env, name, { caseInsensitive: true }) || match
  );
}

function windowsPathEntries(env) {
  const value = envValue(env, 'PATH', { caseInsensitive: true }) || '';
  return value
    .split(';')
    .map(entry => expandWindowsEnvironment(entry.trim().replace(/^"|"$/g, ''), env))
    // Reject relative PATH entries. Discovery and execution use different
    // working directories, so keeping them would create a path-confusion race.
    .filter(entry => entry && path.win32.isAbsolute(entry));
}

function isFile(candidate, fsImpl = fs) {
  try {
    return fsImpl.statSync(candidate).isFile();
  } catch (_) {
    return false;
  }
}

function npmNativeCodexCandidates(prefix, arch = process.arch) {
  const architectureLayouts = arch === 'arm64'
    ? [
      ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
      ['codex-win32-x64', 'x86_64-pc-windows-msvc']
    ]
    : [
      ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
      ['codex-win32-arm64', 'aarch64-pc-windows-msvc']
    ];
  const packageParents = [
    ['node_modules', '@openai', 'codex', 'node_modules', '@openai'],
    ['node_modules', '@openai']
  ];
  const executableLayouts = [
    ['bin', 'codex.exe'],
    ['codex', 'codex.exe'],
    ['codex.exe']
  ];
  const candidates = [];

  for (const packageParent of packageParents) {
    for (const [packageName, targetTriple] of architectureLayouts) {
      for (const executableLayout of executableLayouts) {
        candidates.push(path.win32.join(
          prefix,
          ...packageParent,
          packageName,
          'vendor',
          targetTriple,
          ...executableLayout
        ));
      }
    }
  }
  return candidates;
}

/**
 * Locate native Windows Codex executables without invoking a shell. npm's
 * public `codex` command is a .cmd shim, which CreateProcess cannot execute
 * with shell:false. Electron can also inherit an Explorer PATH that predates
 * a recent Codex install, so the known per-user install roots are inspected
 * directly as well.
 */
function discoverWindowsCodexExecutables(options = {}) {
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const arch = options.arch || process.arch;
  const candidates = [];
  const seen = new Set();
  const localAppData = envValue(env, 'LOCALAPPDATA', { caseInsensitive: true });
  const appData = envValue(env, 'APPDATA', { caseInsensitive: true });
  const userProfile = envValue(env, 'USERPROFILE', { caseInsensitive: true });
  const desktopBin = localAppData
    ? path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin')
    : null;
  const stableDesktopExecutable = desktopBin
    ? path.win32.join(desktopBin, 'codex.exe')
    : null;
  const stableDesktopKey = stableDesktopExecutable
    ? path.win32.normalize(stableDesktopExecutable).toLowerCase()
    : null;

  const add = candidate => {
    if (!candidate || !isFile(candidate, fsImpl)) return;
    const normalized = path.win32.normalize(candidate);
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(normalized);
  };

  const pathPrefixes = windowsPathEntries(env);
  for (const prefix of pathPrefixes) {
    const candidate = path.win32.join(prefix, 'codex.exe');
    // The stable desktop binary is deliberately the last fallback. The
    // versioned desktop directory normally contains the current binary.
    if (path.win32.normalize(candidate).toLowerCase() !== stableDesktopKey) {
      add(candidate);
    }
  }

  if (desktopBin) {
    const versioned = [];
    try {
      for (const entry of fsImpl.readdirSync(desktopBin, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{8,64}$/i.test(entry.name)) continue;
        const candidate = path.win32.join(desktopBin, entry.name, 'codex.exe');
        if (!isFile(candidate, fsImpl)) continue;
        let modified = 0;
        try { modified = Number(fsImpl.statSync(candidate).mtimeMs) || 0; } catch (_) { /* already checked */ }
        versioned.push({ candidate, modified });
      }
    } catch (_) {
      // A missing or unreadable Codex desktop directory is expected on PCs
      // where Codex was installed only through npm.
    }
    versioned
      .sort((left, right) => right.modified - left.modified)
      .forEach(item => add(item.candidate));
  }

  const npmPrefixes = [];
  if (appData) npmPrefixes.push(path.win32.join(appData, 'npm'));
  npmPrefixes.push(...pathPrefixes);
  for (const prefix of npmPrefixes) {
    npmNativeCodexCandidates(prefix, arch).forEach(add);
  }

  if (userProfile) {
    add(path.win32.join(userProfile, '.local', 'bin', 'codex.exe'));
  }

  add(stableDesktopExecutable);
  return candidates;
}

function sanitizedOutput(value, maxChars = MAX_ERROR_OUTPUT_CHARS) {
  const text = String(value || '').replace(/\u001b\[[0-9;]*m/g, '').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function parseVersion(output) {
  const text = sanitizedOutput(output, 200);
  const match = text.match(/(?:codex(?:-cli)?\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/i);
  return match ? match[1] : text || null;
}

function parseAuthMethod(output) {
  const text = sanitizedOutput(output, 500);
  const match = text.match(/logged in(?: using| with| via)?\s+(.+)/i);
  return match ? match[1].trim().replace(/[.\s]+$/, '') : null;
}

function setupMessage(status) {
  if (!status.available) {
    return 'Codex CLI was not found. Install Codex and make sure the codex command is available.';
  }
  if (!status.authenticated) {
    return 'Codex is not signed in. Run codex login, then try again.';
  }
  if (!status.capabilities.execJson) {
    return 'The installed Codex CLI is incompatible: codex exec --json is required. Update Codex and try again.';
  }
  if (!status.capabilities.image) {
    return 'The installed Codex CLI cannot attach screenshots. Update Codex to a version with -i or --image support.';
  }
  return null;
}

function cliFailure(message, details) {
  const rawMessage = sanitizedOutput(message, 1000);
  if (/authenticat|unauthori[sz]ed|not logged in|sign[ -]?in|\b401\b/i.test(rawMessage)) {
    return new CodexServiceError(
      'CODEX_NOT_AUTHENTICATED',
      'Codex authentication is no longer valid. Run codex login, then try again.',
      {
        setupAction: 'Run codex login, then try again.',
        details
      }
    );
  }
  if (/rate.?limit|usage limit|quota|too many requests|\b429\b/i.test(rawMessage)) {
    return new CodexServiceError(
      'CODEX_RATE_LIMITED',
      'Codex usage is temporarily limited. Try again after the limit resets.',
      { retryable: true, details }
    );
  }
  if (/service[_ ]tier|fast mode|priority (?:is |not |unavailable|unsupported)|reasoning[_ ]effort/i.test(rawMessage)) {
    return new CodexServiceError('CODEX_MODEL_OPTIONS_UNAVAILABLE',
      'The service could not use the selected speed or reasoning option. Refresh models in Settings, or choose Standard speed and Model default reasoning, then retry.',
      { retryable: true, details });
  }
  if (/network|connection|dns|socket|temporarily unavailable|timed?\s*out/i.test(rawMessage)) {
    return new CodexServiceError(
      'CODEX_NETWORK_ERROR',
      'Codex could not reach the service. Check the network connection and try again.',
      { retryable: true, details }
    );
  }
  return new CodexServiceError(
    'CODEX_CLI_ERROR',
    rawMessage || 'Codex reported an unsuccessful turn.',
    { retryable: true, details }
  );
}

class CodexService extends EventEmitter {
  constructor(options = {}) {
    super();
    this.env = options.env || process.env;
    this.platform = options.platform || process.platform;
    const configuredExecutable = options.executable || envValue(
      this.env,
      'INTERVIEW_COPILOT_CODEX_PATH',
      { caseInsensitive: this.platform === 'win32' }
    );
    this._executableWasExplicit = Boolean(configuredExecutable);
    this._windowsExecutableCandidates = !configuredExecutable && this.platform === 'win32'
      ? discoverWindowsCodexExecutables({ env: this.env })
      : [];
    this.executable = configuredExecutable
      || this._windowsExecutableCandidates[0]
      || (this.platform === 'win32' ? 'codex.exe' : 'codex');
    this.executableArgs = Array.isArray(options.executableArgs) ? [...options.executableArgs] : [];
    this.cwd = path.resolve(options.cwd || process.cwd());
    this.spawnImpl = options.spawn || (this.platform === 'win32' ? spawnInWorker : spawn);
    this.probeTimeoutMs = options.probeTimeoutMs || DEFAULT_PROBE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
    this.promptBuilder = options.promptBuilder || new PromptBuilder({
      profileDir: options.profileDir || defaultProfileDir(),
      ...(options.promptOptions || {})
    });
    this._preflightResult = null;
    this._preflightPromise = null;
    this._activeRequest = null;
    this._requestSequence = 0;
    this.model = normalizeModel(options.model ?? envValue(this.env, 'CODEX_MODEL') ?? '') || '';
    this.reasoningEffort = ModelRuntimeOptions.normalizeEffort(options.reasoningEffort ?? envValue(this.env, 'CODEX_REASONING_EFFORT') ?? '') || '';
    this.speed = ModelRuntimeOptions.normalizeSpeed(options.speed ?? envValue(this.env, 'CODEX_SPEED') ?? '') || '';
    this.followUp = ModelRuntimeOptions.readFollowUp(options.followUp ?? envValue(this.env, 'CODEX_FOLLOW_UP'));
    this._modelCatalog = null;
    this._modelCatalogPromise = null;
    this._modelCatalogLoadedAt = 0;
  }

  setModel(value) {
    const model = normalizeModel(value);
    if (model === null) throw new CodexServiceError('INVALID_MODEL', 'Enter a valid model ID.');
    this.model = model;
    return model;
  }
  getRuntimeOptions({ followUp = false, solveScreen = false } = {}) {
    if (solveScreen) {
      const entry = ModelRuntimeOptions.selectedModel(this._modelCatalog || {}, this.model);
      const effort = this.reasoningEffort || (this.model ? entry?.defaultReasoningEffort : this._modelCatalog?.configuredReasoningEffort) || '';
      return { model: this.model, reasoningEffort: ModelRuntimeOptions.efforts.indexOf(effort) >= ModelRuntimeOptions.efforts.indexOf('high') ? effort : 'high', speed: this.speed, profile: 'Main · Solve' };
    }
    if (followUp && this.followUp.enabled) return { model: this.followUp.model || this.model,
      reasoningEffort: this.followUp.reasoningEffort, speed: this.followUp.speed, profile: 'Follow-up' };
    return { model: this.model, reasoningEffort: this.reasoningEffort, speed: this.speed, profile: 'Main' };
  }
  setFollowUp(value) {
    const options = ModelRuntimeOptions.normalizeFollowUp(value);
    if (!options) throw new CodexServiceError('INVALID_MODEL_OPTIONS', 'Choose valid follow-up settings.');
    this.followUp = options;
  }
  setRuntimeOptions({ reasoningEffort = this.reasoningEffort, speed = this.speed }) {
    if (ModelRuntimeOptions.normalizeEffort(reasoningEffort) === null || ModelRuntimeOptions.normalizeSpeed(speed) === null) {
      throw new CodexServiceError('INVALID_MODEL_OPTIONS', 'Choose a valid reasoning level and speed mode.');
    }
    this.reasoningEffort = reasoningEffort; this.speed = speed;
  }
  async prepareRequest(options = this.getRuntimeOptions()) {
    await this.ensureReady();
    // Discovery is warmed at startup. The cached capabilities are sufficient
    // for each answer; Settings Refresh explicitly rechecks account changes.
    const catalog = this._modelCatalog || await this.getModelCatalog();
    try { return ModelRuntimeOptions.resolve(catalog, options); }
    catch (error) { throw new CodexServiceError('INVALID_MODEL_OPTIONS', error.message); }
  }

  async getModelCatalog({ force = false } = {}) {
    if (this._modelCatalogPromise) return this._modelCatalogPromise;
    if (!force && this._modelCatalog && Date.now() - this._modelCatalogLoadedAt < 300000) {
      return { ...this._modelCatalog, selectedModel: this.model };
    }
    this._modelCatalogPromise = (async () => {
      try {
        await this.ensureReady();
        const catalog = await readModelCatalog({
          executable: this.executable, executableArgs: this.executableArgs,
          cwd: this.cwd, env: this.env, spawn: this.spawnImpl,
        });
        this._modelCatalog = catalog;
        this._modelCatalogLoadedAt = Date.now();
        return { ...catalog, selectedModel: this.model };
      } catch (error) {
        return {
          ...(this._modelCatalog || createFallbackModelCatalog()),
          available: false, selectedModel: this.model, error: error.message,
        };
      }
    })();
    try { return await this._modelCatalogPromise; }
    finally { this._modelCatalogPromise = null; }
  }

  async assertImageSupport(model = this.model) {
    const catalog = this._modelCatalog || await this.getModelCatalog();
    const capability = getModelImageCapability(catalog, model);
    if (capability.supportsImages === false) {
      throw new CodexServiceError('MODEL_NO_IMAGES',
        `${capability.displayName} is text-only and cannot analyze screenshots. The screenshot shortcut will not work with this model. Open Settings and choose a model labeled "Text + images". Typed and spoken questions still work.`,
        { details: { model: capability.model } });
    }
    return capability;
  }

  get isBusy() {
    return Boolean(this._activeRequest);
  }

  async checkAvailability() {
    try {
      return { available: true, version: await this.getVersion() };
    } catch (error) {
      const codexError = asCodexError(error, 'CODEX_NOT_FOUND');
      return {
        available: false,
        version: null,
        setupMessage: codexError.setupAction || codexError.message
      };
    }
  }

  async _runProbe(args) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let child;

      try {
        child = this.spawnImpl(
          this.executable,
          [...this.executableArgs, ...args],
          {
            cwd: this.cwd,
            env: this.env,
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
          }
        );
      } catch (error) {
        reject(new CodexServiceError('CODEX_NOT_FOUND', 'Codex CLI could not be started.', {
          setupAction: 'Install Codex and make sure the codex command is available.',
          cause: error
        }));
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch (_) {
          // The close/error handler below completes the probe.
        }
      }, this.probeTimeoutMs);

      const append = (current, chunk) => {
        if (current.length >= MAX_PROBE_OUTPUT_CHARS) {
          return current;
        }
        return `${current}${chunk.toString('utf8')}`.slice(0, MAX_PROBE_OUTPUT_CHARS);
      };
      child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
      child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
      child.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CodexServiceError('CODEX_NOT_FOUND', 'Codex CLI could not be started.', {
          setupAction: 'Install Codex and make sure the codex command is available.',
          cause: error
        }));
      });
      child.once('close', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (timedOut) {
          reject(new CodexServiceError('CODEX_TIMEOUT', 'Codex CLI status check timed out.', {
            retryable: true
          }));
          return;
        }
        resolve({ code, signal, stdout, stderr });
      });
    });
  }

  async getVersion() {
    const result = await this._runProbe(['--version']);
    if (result.code !== 0) {
      throw new CodexServiceError('CODEX_NOT_FOUND', 'Codex CLI did not return a version.', {
        setupAction: 'Install or repair Codex, then try again.',
        details: { exitCode: result.code, stderr: sanitizedOutput(result.stderr) }
      });
    }
    return parseVersion(result.stdout || result.stderr);
  }

  async getHelp() {
    const [root, exec] = await Promise.all([
      this._runProbe(['--help']),
      this._runProbe(['exec', '--help'])
    ]);
    return {
      root: root.code === 0 ? root.stdout || root.stderr : '',
      exec: exec.code === 0 ? exec.stdout || exec.stderr : '',
      rootAvailable: root.code === 0,
      execAvailable: exec.code === 0
    };
  }

  async checkImageCapability() {
    const help = await this.getHelp();
    if (/(?:^|\s)-i(?:[,\s]|$)/m.test(help.exec)) {
      return { supported: true, flag: '-i' };
    }
    if (/--image\b/.test(help.exec)) {
      return { supported: true, flag: '--image' };
    }
    return { supported: false, flag: null };
  }

  async checkLogin() {
    const result = await this._runProbe(['login', 'status']);
    const output = `${result.stdout}\n${result.stderr}`;
    const authenticated = result.code === 0 && /\blogged in\b/i.test(output) && !/\bnot logged in\b/i.test(output);
    return {
      authenticated,
      method: authenticated ? parseAuthMethod(output) : null
    };
  }

  async _performPreflightForExecutable() {
    const status = {
      ok: false,
      available: false,
      version: null,
      helpAvailable: false,
      authenticated: false,
      authMethod: null,
      capabilities: {
        exec: false,
        json: false,
        execJson: false,
        image: false,
        imageFlag: null
      },
      setupMessage: null
    };

    try {
      status.version = await this.getVersion();
      status.available = true;
    } catch (error) {
      const codexError = asCodexError(error, 'CODEX_NOT_FOUND');
      status.setupMessage = codexError.setupAction || codexError.message;
      return status;
    }

    try {
      const help = await this.getHelp();
      const execHelp = help.exec || '';
      status.helpAvailable = help.rootAvailable && help.execAvailable;
      status.capabilities.exec = help.execAvailable && /\bcodex\s+exec\b|run codex non-interactively/i.test(execHelp);
      status.capabilities.json = /--json\b/.test(execHelp);
      status.capabilities.execJson = status.capabilities.exec && status.capabilities.json;
      if (/(?:^|\s)-i(?:[,\s]|$)/m.test(execHelp)) {
        status.capabilities.image = true;
        status.capabilities.imageFlag = '-i';
      } else if (/--image\b/.test(execHelp)) {
        status.capabilities.image = true;
        status.capabilities.imageFlag = '--image';
      }
    } catch (_) {
      // The compatibility message below is more useful than probe internals.
    }

    try {
      const login = await this.checkLogin();
      status.authenticated = login.authenticated;
      status.authMethod = login.method;
    } catch (_) {
      status.authenticated = false;
    }

    status.ok = status.available
      && status.authenticated
      && status.capabilities.execJson
      && status.capabilities.image;
    status.setupMessage = setupMessage(status);
    return status;
  }

  async _performPreflight() {
    if (this._executableWasExplicit || this.platform !== 'win32') {
      return this._performPreflightForExecutable();
    }

    // Refresh on every uncached attempt so installing Codex while this app is
    // already open can recover without inheriting a new Explorer environment.
    this._windowsExecutableCandidates = discoverWindowsCodexExecutables({ env: this.env });
    if (!this._windowsExecutableCandidates.length) {
      this.executable = 'codex.exe';
      return this._performPreflightForExecutable();
    }

    let bestFailure = null;
    for (const executable of this._windowsExecutableCandidates) {
      this.executable = executable;
      const status = await this._performPreflightForExecutable();
      if (status.ok) return status;

      // If no candidate is fully compatible, report the most useful failure
      // (for example, "sign in" instead of "not found") without exposing any
      // executable path to the renderer.
      const score = (status.available ? 8 : 0)
        + (status.authenticated ? 4 : 0)
        + (status.capabilities.execJson ? 2 : 0)
        + (status.capabilities.image ? 1 : 0);
      if (!bestFailure || score > bestFailure.score) {
        bestFailure = { executable, score, status };
      }
    }

    this.executable = bestFailure.executable;
    return bestFailure.status;
  }

  async preflight(options = {}) {
    if (!options.force && this._preflightResult && this._preflightResult.ok) {
      return this._preflightResult;
    }
    if (!options.force && this._preflightPromise) {
      return this._preflightPromise;
    }

    this._preflightPromise = this._performPreflight();
    try {
      this._preflightResult = await this._preflightPromise;
      return this._preflightResult;
    } finally {
      this._preflightPromise = null;
    }
  }

  async ensureReady() {
    const status = await this.preflight();
    if (status.ok) {
      return status;
    }
    if (!status.available) {
      throw new CodexServiceError('CODEX_NOT_FOUND', status.setupMessage, {
        setupAction: status.setupMessage
      });
    }
    if (!status.authenticated) {
      throw new CodexServiceError('CODEX_NOT_AUTHENTICATED', status.setupMessage, {
        setupAction: 'Run codex login, then try again.'
      });
    }
    throw new CodexServiceError('CODEX_INCOMPATIBLE', status.setupMessage, {
      setupAction: 'Update Codex to a version with exec --json and -i/--image support.'
    });
  }

  cancelCurrent(reason = 'Cancelled by user.') {
    if (!this._activeRequest) {
      return false;
    }
    this._activeRequest.cancelled = true;
    this._activeRequest.cancelReason = reason;
    if (this._activeRequest.child) {
      try {
        this._activeRequest.child.kill();
      } catch (_) {
        // The process close/error handler reports the cancellation.
      }
    }
    return true;
  }

  async requestText(options = {}) {
    return this.requestAnswer({ ...options, screenshotPath: null });
  }

  async requestScreenshot(options = {}) {
    if (!options.screenshotPath) {
      throw new CodexServiceError('INVALID_REQUEST', 'A screenshot path is required.');
    }
    return this.requestAnswer(options);
  }

  async requestAnswer(options = {}) {
    // Capture the choice before any await: a settings change applies only to
    // the next answer, never to a question already being processed.
    const requestedModel = options.model === undefined ? this.model : normalizeModel(options.model);
    const requestedOptions = { model: requestedModel, reasoningEffort: options.reasoningEffort ?? this.reasoningEffort, speed: options.speed ?? this.speed };
    if (requestedModel === null) throw new CodexServiceError('INVALID_MODEL', 'The answer model is invalid. Choose a model in Settings.');
    if (this._activeRequest) {
      throw new CodexServiceError('CODEX_BUSY', 'Codex is already answering a question.', {
        retryable: true,
        details: { activeRequestId: this._activeRequest.id }
      });
    }

    const id = ++this._requestSequence;
    const active = {
      id,
      child: null,
      cancelled: false,
      cancelReason: null,
      timedOut: false
    };
    this._activeRequest = active;
    const startedAt = Date.now();
    let abortHandler = null;

    try {
      if (options.signal && options.signal.aborted) {
        throw new CodexServiceError('CODEX_CANCELLED', 'Codex request was cancelled.', {
          retryable: true
        });
      }
      if (options.signal) {
        abortHandler = () => this.cancelCurrent('Cancelled by abort signal.');
        options.signal.addEventListener('abort', abortHandler, { once: true });
      }

      const status = await this.ensureReady();
      const runtime = await this.prepareRequest(requestedOptions);
      if (options.screenshotPath) await this.assertImageSupport(requestedModel);
      if (active.cancelled) {
        throw new CodexServiceError('CODEX_CANCELLED', active.cancelReason || 'Codex request was cancelled.', {
          retryable: true
        });
      }

      let screenshotPath = null;
      if (options.screenshotPath) {
        screenshotPath = path.resolve(options.screenshotPath);
        let stat;
        try {
          stat = await fs.promises.stat(screenshotPath);
        } catch (error) {
          throw new CodexServiceError('IMAGE_NOT_FOUND', 'The screenshot could not be found.', {
            details: { screenshotPath },
            cause: error
          });
        }
        if (!stat.isFile()) {
          throw new CodexServiceError('IMAGE_NOT_FOUND', 'The screenshot path is not a file.', {
            details: { screenshotPath }
          });
        }
      }

      const prompt = await this.promptBuilder.build({
        context: options.context,
        question: options.question,
        transcript: options.transcript,
        conversationContext: options.conversationContext,
        screenContext: options.screenContext,
        intent: options.intent,
        questionSource: options.questionSource,
        screenshotPath,
        hasImage: Boolean(screenshotPath),
        programmingLanguage: options.programmingLanguage,
      });

      const args = [
        'exec',
        '--json',
        '--color', 'never',
        '--sandbox', 'read-only',
        '--ephemeral',
        '--ignore-rules',
        '--skip-git-repo-check'
      ];
      if (requestedModel) {
        args.push('--model', requestedModel);
      }
      if (runtime.reasoningEffort) args.push('-c', `model_reasoning_effort=${JSON.stringify(runtime.reasoningEffort)}`);
      if (runtime.serviceTier) args.push('-c', `service_tier=${JSON.stringify(runtime.serviceTier)}`);
      if (runtime.speed === 'fast') args.push('-c', 'features.fast_mode=true');
      if (screenshotPath) {
        args.push(status.capabilities.imageFlag || '-i', screenshotPath);
      }
      args.push('-');

      const diagnostic = event => this.emit('diagnostic', { ...event, requestId: id, jobId: options.jobId, sessionId: options.sessionId });
      diagnostic({ type: 'request', model: requestedModel || this._modelCatalog?.configuredModel, reasoningEffort: runtime.effectiveEffort,
        requestedServiceTier: runtime.serviceTier || this._modelCatalog?.configuredServiceTier, intent: options.intent, questionSource: options.questionSource,
        prompt, imageAttached: Boolean(screenshotPath), timeoutMs: options.timeoutMs || this.requestTimeoutMs });

      const result = await this._runRequest({
        id,
        active,
        args,
        prompt,
        timeoutMs: options.timeoutMs || this.requestTimeoutMs,
        onText: options.onText,
        diagnostic
      });

      const response = {
        sources: options.context?.sources || [],
        contextLabel: options.context?.label || '',
        contextNotices: options.context?.notices || [],
        requestId: id,
        model: requestedModel || null,
        reasoningEffort: runtime.effectiveEffort,
        speed: runtime.speed,
        text: result.text,
        threadId: result.threadId,
        imageAttached: Boolean(screenshotPath),
        durationMs: Date.now() - startedAt
      };
      if (typeof options.onComplete === 'function') {
        options.onComplete(response);
      }
      this.emit('complete', response);
      diagnostic({ type: 'completed', ...response });
      return response;
    } catch (error) {
      const codexError = asCodexError(error);
      const payload = codexError.toJSON();
      if (typeof options.onError === 'function') {
        options.onError(payload);
      }
      this.emit('request-error', payload);
      this.emit('diagnostic', { type: 'error', jobId: options.jobId, sessionId: options.sessionId, requestId: id, error: payload });
      throw codexError;
    } finally {
      if (options.signal && abortHandler) {
        options.signal.removeEventListener('abort', abortHandler);
      }
      if (this._activeRequest && this._activeRequest.id === id) {
        this._activeRequest = null;
      }
    }
  }

  async _runRequest({ id, active, args, prompt, timeoutMs, onText, diagnostic = () => {} }) {
    return new Promise((resolve, reject) => {
      let child;
      let stderr = '';
      let settled = false;
      let parserError = null;
      const parser = new CodexJsonlParser({
        onEvent: event => diagnostic({ type: 'event', event }),
        onAssistantText: update => {
          const payload = { requestId: id, ...update };
          if (typeof onText === 'function') {
            onText(update.text, payload);
          }
          this.emit('text', payload);
        }
      });

      try {
        child = this.spawnImpl(
          this.executable,
          [...this.executableArgs, ...args],
          {
            cwd: this.cwd,
            env: this.env,
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
          }
        );
        active.child = child;
      } catch (error) {
        reject(new CodexServiceError('CODEX_SPAWN_FAILED', 'Codex request could not be started.', {
          retryable: true,
          cause: error
        }));
        return;
      }

      const timer = setTimeout(() => {
        active.timedOut = true;
        try {
          child.kill();
        } catch (_) {
          // The close/error handler below completes the request.
        }
      }, timeoutMs);

      child.stdout.on('data', chunk => {
        if (parserError) return;
        try {
          parser.feed(chunk);
        } catch (error) {
          parserError = asCodexError(error, 'CODEX_MALFORMED_OUTPUT');
          try {
            child.kill();
          } catch (_) {
            // The close/error handler below completes the request.
          }
        }
      });
      child.stderr.on('data', chunk => {
        if (stderr.length < MAX_ERROR_OUTPUT_CHARS) {
          stderr = `${stderr}${chunk.toString('utf8')}`.slice(0, MAX_ERROR_OUTPUT_CHARS);
        }
      });
      child.stdin.on('error', () => {
        // Exit handling supplies the useful structured error.
      });
      child.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CodexServiceError('CODEX_SPAWN_FAILED', 'Codex request could not be started.', {
          retryable: true,
          cause: error
        }));
      });
      child.once('close', (code, signal) => {
        if (settled) return;
        diagnostic({ type: 'process-exit', code, signal, stderr, cancelled: active.cancelled, timedOut: active.timedOut });
        settled = true;
        clearTimeout(timer);
        active.child = null;

        if (active.cancelled) {
          reject(new CodexServiceError('CODEX_CANCELLED', active.cancelReason || 'Codex request was cancelled.', {
            retryable: true
          }));
          return;
        }
        if (active.timedOut) {
          reject(new CodexServiceError('CODEX_TIMEOUT', 'Codex took too long to answer.', {
            retryable: true,
            details: { timeoutMs }
          }));
          return;
        }
        if (parserError) {
          reject(parserError);
          return;
        }
        try {
          parser.end();
        } catch (error) {
          reject(asCodexError(error, 'CODEX_MALFORMED_OUTPUT'));
          return;
        }

        if (parser.cliError) {
          reject(cliFailure(parser.cliError, {
            exitCode: code,
            signal,
            stderr: sanitizedOutput(stderr)
          }));
          return;
        }
        if (code !== 0) {
          const details = { exitCode: code, signal, stderr: sanitizedOutput(stderr) };
          const classified = cliFailure(stderr, details);
          if (classified.code === 'CODEX_CLI_ERROR') {
            reject(new CodexServiceError('CODEX_FAILED', 'Codex could not answer the question.', {
              retryable: true,
              details
            }));
          } else {
            reject(classified);
          }
          return;
        }

        const text = parser.getFinalText();
        if (!text) {
          reject(new CodexServiceError('CODEX_EMPTY_RESPONSE', 'Codex completed without an assistant answer.', {
            retryable: true,
            details: { exitCode: code, stderr: sanitizedOutput(stderr) }
          }));
          return;
        }
        resolve({ text, threadId: parser.threadId });
      });

      child.stdin.end(prompt, 'utf8');
    });
  }
}

module.exports = {
  CodexService,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  parseAuthMethod,
  parseVersion,
  setupMessage,
  cliFailure,
  discoverWindowsCodexExecutables
};
