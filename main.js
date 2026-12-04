const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const { fileURLToPath } = require("url");
const electron = require("electron");
const { app, BrowserWindow, Menu, globalShortcut, session, ipcMain, screen } = electron;
const { ResumeFilePicker, PICKER_FLAG, runPicker } = require('./src/services/resume-file-picker');
if (process.argv.includes(PICKER_FLAG)) {
  runPicker().catch(() => app.exit(1));
  return;
}
const { APP_NAME, FIRST_RUN_MARKER, appDataDirectory } = require("./src/core/app-identity");

const BOOT_TRACE_PATH = process.env.INTERVIEW_COPILOT_BOOT_LOG || null;
function bootTrace(stage, details = {}) {
  if (!BOOT_TRACE_PATH) return;
  try {
    fs.appendFileSync(
      BOOT_TRACE_PATH,
      `${new Date().toISOString()} ${stage} ${JSON.stringify(details)}\n`,
      "utf8"
    );
  } catch (_) {
    // Boot tracing is diagnostic-only and must never block startup.
  }
}
bootTrace("module-start", { pid: process.pid, execPath: process.execPath });

// Use the current data folder directly; startup never touches older installs.
app.setName(APP_NAME);
const appDataPath = appDataDirectory();
fs.mkdirSync(appDataPath, { recursive: true });
app.setPath("userData", appDataPath);
app.setPath("sessionData", appDataPath);
app.setAppLogsPath(path.join(appDataPath, "logs"));
const crashDirectory = path.join(appDataPath, "Crashpad");
fs.mkdirSync(crashDirectory, { recursive: true });
app.setPath("crashDumps", crashDirectory);

const SHARE_SAFE_MARKER_PATH = path.join(app.getPath("userData"), "share-safe.active");

function hasArgument(argv, name) {
  return Array.isArray(argv) && argv.includes(name);
}

function isShareSafeRequested(argv = process.argv) {
  return hasArgument(argv, "--zero-surface") || (
    process.platform === "win32" && fs.existsSync(SHARE_SAFE_MARKER_PATH)
  );
}

function shareSafeReadyFileFromArgs(argv = process.argv) {
  if (!Array.isArray(argv)) return { requested: false, path: null };
  const index = argv.indexOf("--share-safe-ready-file");
  if (index < 0) return { requested: false, path: null };
  const raw = argv[index + 1];
  if (!raw) return { requested: true, path: null };

  const candidate = path.resolve(raw);
  const userData = path.resolve(app.getPath("userData"));
  const sameDirectory = path.dirname(candidate).toLowerCase() === userData.toLowerCase();
  const safeName = /^share-safe-[a-z0-9-]+\.ready$/i.test(path.basename(candidate));
  return { requested: true, path: sameDirectory && safeName ? candidate : null };
}

// ── Resolve a stable .env location ──
// In packaged builds process.cwd() is unstable and frequently read-only
// (NSIS install dir, AppImage mount, .app bundle), so the canonical config
// lives in Electron's userData directory. We still prefer an existing
// project-local .env in development (npm start) so the dev workflow is
// unchanged. Both onboarding (FirstRunManager) and persistEnvUpdates() write
// to this same path so settings survive restarts on every platform.
function resolveEnvPath() {
  try {
    const userDataEnv = path.join(app.getPath("userData"), ".env");
    const projectEnv = path.join(process.cwd(), ".env");
    // Prefer a project .env only when it already exists and userData has none
    // (i.e. a developer running from the repo). Otherwise use userData.
    if (!fs.existsSync(userDataEnv) && fs.existsSync(projectEnv)) {
      return projectEnv;
    }
    return userDataEnv;
  } catch (_) {
    // On packaged macOS builds, process.cwd() may be inside a read-only .app
    // bundle. Fall back to userData so .env writes never fail.
    try {
      return path.join(app.getPath("userData"), ".env");
    } catch (e2) {
      return path.join(process.cwd(), ".env");
    }
  }
}
const ENV_PATH = resolveEnvPath();
require("dotenv").config({ path: ENV_PATH });

// Format a value for a single .env line. Newlines are collapsed to spaces and
// backslashes are kept verbatim (doubling them corrupts Windows paths on the
// next load). Values containing whitespace, a double-quote, or a leading '#'
// are wrapped in single quotes so dotenv parses them as one token — essential
// for Whisper commands like:  "C:\Users\Jane Doe\...\python.exe" -m whisper
function formatEnvValue(raw) {
  const v = String(raw).replace(/[\r\n]+/g, " ").trim();
  if (!/[\s"#]/.test(v)) return v;
  if (!v.includes("'")) return `'${v}'`;
  // Rare: value already contains a single quote — fall back to double quotes.
  return `"${v.replace(/"/g, '\\"')}"`;
}

// ── Linux GPU process crash workaround ──
// On many Linux setups (Wayland, X11 without GPU drivers, Docker, headless,
// or systems with broken Mesa/NVIDIA stacks), Chromium's GPU process crashes
// on startup with:
//   FATAL:gpu_data_manager_impl_private.cc(448)] GPU process isn't usable.
// This kills the entire app and can leave orphan helper processes that
// exhaust the X11 client limit, producing "Maximum number of clients reached".
//
// Disabling hardware acceleration and the GPU subprocess forces Chromium to
// render via the CPU (SwiftShader). OpenCluely's UI is light enough that
// this is imperceptible, and it eliminates the GPU crash entirely.
if (process.platform === "linux") {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-compositing");
  app.commandLine.appendSwitch("disable-software-rasterizer");
  app.commandLine.appendSwitch("disable-gpu-sandbox");
  // On X11 only; harmless on Wayland. Prevents Chromium from spawning a
  // compositor process that adds another X11 client.
  app.commandLine.appendSwitch("in-process-gpu");
}

// Keep Chromium network noise out of the terminal; app-level logs still go through Winston.
app.commandLine.appendSwitch("log-level", "3");
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-domain-reliability");
app.commandLine.appendSwitch("no-pings");

const logger = require("./src/core/logger").createServiceLogger("MAIN");
const config = require("./src/core/config");
const FirstRunManager = require("./src/core/first-run");

let displaySafetyLatched = false;
let watchdogLatchPath = null;

function hideAllElectronWindowsFailClosed(reason) {
  displaySafetyLatched = true;
  if (watchdogLatchPath) {
    try {
      // Preserve the first failure reason. Later safety callbacks must not
      // overwrite the evidence that explains why the watchdog latched.
      fs.writeFileSync(watchdogLatchPath, String(reason), { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error && error.code !== "EEXIST") {
        logger.warn("Could not record the first display-safety failure", { error: error.message });
      }
    }
  }
  BrowserWindow.getAllWindows().forEach(window => {
    try { if (!window.isDestroyed()) window.hide(); } catch (_) { /* best effort */ }
  });
  logger.error("All Electron windows hidden fail-closed", { reason });
}

// ── Global crash guard ──
// The speech path spawns external processes (Whisper CLI, and on macOS/Linux
// the sox/rec/arecord recorders via node-record-lpcm16). A missing recorder
// binary makes that library emit an 'error' on its child process with no
// listener, which would otherwise become an uncaughtException and quit the
// entire app the moment the user clicks the mic. We log and stay alive — the
// speech service surfaces a friendly status to the UI instead.
process.on("uncaughtException", (err) => {
  hideAllElectronWindowsFailClosed("uncaught-exception");
  logger.error("Uncaught exception (kept alive)", {
    error: err && err.message,
    stack: err && err.stack,
  });
});
process.on("unhandledRejection", (reason) => {
  hideAllElectronWindowsFailClosed("unhandled-rejection");
  logger.error("Unhandled rejection (kept alive)", {
    reason: String((reason && reason.message) || reason),
  });
});

// Services
// Screen capture (image-based)
const captureService = require("./src/services/capture.service");
const speechService = require("./src/services/speech.service");
const clipboardService = require('./src/services/clipboard.service');
const llmService = require("./src/services/llm.service");
const SidecarClient = require("./src/services/sidecar-client.service");
const InterviewCopilotController = require("./src/services/interview-copilot.controller");
const ProtectedCaptureService = require("./src/services/protected-capture.service");
const { createCodexService } = require("./src/services/codex");
const {
  DEFAULT_OPEN_CODE_MODEL,
  createOpenCodeService,
  normalizeOpenCodeModel,
} = require("./src/services/opencode");
const { ProviderRouter, normalizeProvider } = require("./src/services/providers/provider-router.service");
const { normalizeModel } = require("./src/services/codex/model-catalog");
const ModelRuntimeOptions = require('./src/core/model-runtime-options');
const AnswerView = require('./src/services/answer-view.service');
const { SessionDiagnostics } = require('./src/services/session-diagnostics');
const { ensureProfileDirectory } = require("./src/services/profile-directory.service");
const { ResumeContextService, stopResumeParsers } = require("./src/services/resume-context.service");
const { ProjectContextService } = require('./src/services/projects/project-context.service');
const { listMemoryFolders } = require('./src/services/projects/local-folder-browser');
const { InterviewSessionsService } = require('./src/services/interview-sessions.service');
const { ContextAssembler } = require('./src/services/context-assembler');
const {
  EDITABLE_SHORTCUTS,
  FIXED_SHORTCUTS,
  findBlockingShortcutFailures,
  getDefaultShortcutBindings,
  migrateLegacyShortcutBindings,
  registerEssentialShortcuts,
  validateShortcutBindings,
} = require("./src/windows/shortcuts");
const { KeybindingStore } = require("./src/windows/keybinding-store");
const { normalizeCodingLanguage } = require("./src/core/coding-language");
const {
  normalizeShortcutMenuTransparency,
} = require("./src/core/shortcut-menu-appearance");
const {
  evaluateRendererHeartbeat,
  refreshRendererHeartbeat,
  shouldFailClosedForChildProcess,
} = require("./src/windows/runtime-safety-policy");
const { applyRecentDocumentPrivacy } = require("./src/windows/recent-document-privacy");

// Managers
const windowManager = require("./src/managers/window.manager");
const sessionManager = require("./src/managers/session.manager");

class ApplicationController {
  constructor() {
    this.isReady = false;
    this.starting = false;
    this.activeSkill = "dsa";
    this.codingLanguage = normalizeCodingLanguage(process.env.CODING_LANGUAGE);
    this.answerProvider = normalizeProvider(process.env.AI_PROVIDER, 'codex');
    this.codexModel = normalizeModel(process.env.CODEX_MODEL || '') || '';
    this.openCodeModel = normalizeOpenCodeModel(process.env.OPENCODE_MODEL || '') || DEFAULT_OPEN_CODE_MODEL;
    this.codexReasoningEffort = ModelRuntimeOptions.normalizeEffort(process.env.CODEX_REASONING_EFFORT || '') || '';
    this.codexSpeed = ModelRuntimeOptions.normalizeSpeed(process.env.CODEX_SPEED || '') || '';
    this.codexFollowUp = ModelRuntimeOptions.readFollowUp(process.env.CODEX_FOLLOW_UP);
    this.shortcutMenuTransparency = normalizeShortcutMenuTransparency(
      process.env.SHORTCUT_MENU_TRANSPARENCY
    );
    this.speechAvailable = false;
    this.interviewCopilot = null;
    this.codexService = null;
    this.openCodeService = null;
    this.answerService = null;
    this.resumeContext = new ResumeContextService({ filePath: path.join(appDataPath, 'profile', 'resume-context.json') });
    this.resumeFilePicker = new ResumeFilePicker({ app,
      beforeOpen: async () => {
        await this.configureChatTyping(false);
        return windowManager.protectedWindows.hideAllForCapture();
      },
      afterClose: snapshot => {
        if (!this._resumePickerClosing) windowManager.protectedWindows.restoreAfterCapture(snapshot);
      },
    });
    app.on('before-quit', () => { this._resumePickerClosing = true; this.resumeFilePicker.close(); stopResumeParsers(); });
    const projectDirectory = path.join(appDataPath, 'projects');
    this.projectContext = new ProjectContextService({ directory: projectDirectory });
    this.contextAssembler = new ContextAssembler({ resume: this.resumeContext, projects: this.projectContext });
    this.projectContext.on('changed', state => {
      const mainWindow = windowManager.getWindow('main');
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('project-context-changed', state);
    });
    app.on('before-quit', () => this.projectContext.close());
    this.resumeContext.on('changed', resume => {
      const mainWindow = windowManager.getWindow('main');
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('resume-context-changed', resume);
    });
    this.sidecarClient = null;
    this.protectedCapture = null;
    this.copilotPreflight = null;
    this._currentCopilotMessageId = null;
    this.windowWatchdog = null;
    this.windowWatchdogHeartbeat = null;
    this.windowWatchdogTimer = null;
    this.windowWatchdogRestartTimer = null;
    this.watchdogShortcutFailure = null;
    this.watchdogShortcutQueue = Promise.resolve();
    this.watchdogShortcutRequest = 0;
    this.chatTypingActive = false;
    this.chatTypingSession = null;
    this.chatTypingTargetId = null;
    this.chatTypingQueue = Promise.resolve();
    this.chatTypingWaiters = new Map();
    this.chatTypingRequest = 0;
    this._isQuitting = false;
    this.rendererHeartbeats = new Map();
    this.rendererSafetyTimer = null;
    this.keybindingStore = new KeybindingStore({
      filePath: path.join(app.getPath("userData"), "keybindings.json"),
    });
    this.shortcutBindings = this.loadShortcutBindings();
    this.shortcutRegistration = null;
    this.shortcutRegistrationFailures = [];
    this.shortcutCaptureActive = false;
    this.shortcutCaptureTimer = null;
    this.internalShortcutsRegistered = false;
    this.internalShortcutAccelerators = [];
    this.zeroSurfaceMode = isShareSafeRequested();
    this.pendingZeroSurfaceAutoListen = false;
    const shareSafeReady = shareSafeReadyFileFromArgs();
    this.shareSafeReadyRequested = shareSafeReady.requested;
    this.shareSafeReadyFile = shareSafeReady.path;

    // Utterance coalescing: VAD emits a transcript per natural pause, but a
    // single spoken question can still arrive as a few fragments (mid-thought
    // pauses). We buffer fragments and debounce so one question yields one LLM
    // call instead of several slow, half-answered ones.
    this._utteranceBuffer = "";
    this._utteranceTimer = null;
    this._utteranceDispatchInFlight = false;
    this._utteranceCoalesceMs = 800;

    // First-run onboarding: detects missing .env / API key and triggers
    // a settings-window prompt on first launch so users don't have to
    // dig through docs to figure out they need a Gemini API key.
    this.firstRunManager = new FirstRunManager({
      logger: logger,
      // .env and the sentinel both live in userData so they survive cwd
      // changes and read-only install dirs (the app may be launched from
      // any directory). ENV_PATH is the same file dotenv loaded at startup
      // and that persistEnvUpdates() writes to.
      envPath: ENV_PATH,
      sentinelPath: path.join(app.getPath("userData"), FIRST_RUN_MARKER),
    });
    // Lazily-initialised in getWhisperInstaller() so tests can mock
    // the constructor without polluting main-process startup.
    this._whisperInstaller = null;
    this.isFirstRun = false;

    // Window configurations for reference
    this.windowConfigs = {
      main: { title: "Core Temp Helper" },
      chat: { title: "Chat" },
      llmResponse: { title: "AI Response" },
      settings: { title: "Settings" },
    };

    this.setupStealth();
    this.setupEventHandlers();
  }

  setupStealth() {
    if (config.get("stealth.disguiseProcess")) {
      process.title = config.get("app.processTitle");
    }

    // Capture protection is a privacy control, not an identity disguise.
    if (app && typeof app.setName === 'function') {
      app.setName("Core Temp Helper");
    }
    process.title = "Core Temp Helper";

    if (
      process.platform === "darwin" &&
      config.get("stealth.noAttachConsole")
    ) {
      process.env.ELECTRON_NO_ATTACH_CONSOLE = "1";
      process.env.ELECTRON_NO_ASAR = "1";
    }
  }

  setupEventHandlers() {
    app.on("browser-window-created", (_event, window) => {
      this.hardenEveryBrowserWindow(window);
    });
    app.whenReady().then(() => this.onAppReady());
    app.on("window-all-closed", () => this.onWindowAllClosed());
    app.on("activate", () => this.onActivate());
    app.on("will-quit", () => this.onWillQuit());
    app.on("child-process-gone", (_event, details = {}) => {
      const reason = `child-process-gone:${details.type || "unknown"}:${details.reason || "unknown"}`;
      if (shouldFailClosedForChildProcess(details)) {
        hideAllElectronWindowsFailClosed(reason);
        return;
      }
      // Zoom and Windows graphics changes can intentionally recycle Electron
      // GPU/utility helpers. Protected renderer loss is handled separately by
      // each webContents `render-process-gone` listener.
      logger.warn("Recoverable Electron helper process exited", {
        type: details.type || "unknown",
        reason: details.reason || "unknown",
      });
    });

    this.setupIPCHandlers();
    this.setupServiceEventHandlers();
    this.rendererSafetyTimer = setInterval(() => this.checkRendererHeartbeats(), 500);
    if (typeof this.rendererSafetyTimer.unref === "function") this.rendererSafetyTimer.unref();
  }

  checkRendererHeartbeats() {
    if (displaySafetyLatched || !app.isReady()) return;
    const now = performance.now();
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed() || !window.isVisible()) continue;
      const heartbeat = this.rendererHeartbeats.get(window.webContents.id) || { timer: 0, raf: 0 };
      const state = evaluateRendererHeartbeat(heartbeat, now);
      if (state.stale) {
        hideAllElectronWindowsFailClosed(`renderer-heartbeat-stale:${window.webContents.id}`);
        return;
      }
    }
  }

  hardenEveryBrowserWindow(window) {
    if (!window || window.isDestroyed()) return;
    window.on('hide', () => {
      if (this.chatTypingActive && this.chatTypingTargetId === window.webContents.id) {
        this.configureChatTyping(false).catch(() => {});
      }
    });
    const failClosed = reason => hideAllElectronWindowsFailClosed(reason);
    if (this.zeroSurfaceMode || isShareSafeRequested()) {
      failClosed("browser-window-created-in-zero-surface-mode");
      try { window.hide(); } catch (_) { /* already gone */ }
      return;
    }
    const latchActive = () =>
      displaySafetyLatched || Boolean(watchdogLatchPath && fs.existsSync(watchdogLatchPath));
    const contents = window.webContents;
    const hideIfLatched = () => {
      if (!latchActive()) return;
      try { window.hide(); } catch (_) { /* already gone */ }
    };
    const refreshVisibleRendererHeartbeat = () => {
      hideIfLatched();
      if (latchActive() || !contents) return;
      const now = performance.now();
      const current = this.rendererHeartbeats.get(contents.id);
      this.rendererHeartbeats.set(contents.id, refreshRendererHeartbeat(current, now));
    };
    window.on("show", refreshVisibleRendererHeartbeat);
    window.on("restore", refreshVisibleRendererHeartbeat);
    if (latchActive()) {
      hideIfLatched();
      return;
    }
    try {
      window.setContentProtection(true);
      if (typeof window.isContentProtected === "function" && !window.isContentProtected()) {
        throw new Error("Electron did not report capture protection as active");
      }
    } catch (error) {
      failClosed(`content-protection-failed:${error.message}`);
    }
    try { window.setSkipTaskbar(true); } catch (error) { failClosed(`skip-taskbar-failed:${error.message}`); }
    try { window.setMenuBarVisibility(false); } catch (error) { failClosed(`menu-visibility-failed:${error.message}`); }
    try { window.setAutoHideMenuBar(true); } catch (error) { failClosed(`auto-hide-menu-failed:${error.message}`); }
    try { window.removeMenu(); } catch (error) { failClosed(`remove-menu-failed:${error.message}`); }
    window.on("unresponsive", () => failClosed("browser-window-unresponsive"));
    if (!contents) return;
    this.rendererHeartbeats.set(contents.id, {
      timer: performance.now(),
      raf: performance.now(),
    });
    contents.once("destroyed", () => this.rendererHeartbeats.delete(contents.id));
    contents.on("render-process-gone", (_event, details) => {
      failClosed(`render-process-gone:${details && details.reason || "unknown"}`);
    });
    contents.on("preload-error", (_event, _preloadPath, error) => {
      failClosed(`preload-error:${error && error.message || "unknown"}`);
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame !== false) {
        failClosed(`did-fail-load:${errorCode}:${errorDescription}:${validatedURL}`);
      }
    });
    contents.on("context-menu", event => event.preventDefault());
    contents.on("will-attach-webview", event => event.preventDefault());
    try {
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
    } catch (error) {
      failClosed(`window-open-handler-failed:${error.message}`);
    }
    contents.on("will-navigate", event => event.preventDefault());
    contents.on("will-redirect", event => event.preventDefault());
    contents.on("devtools-opened", () => {
      failClosed("devtools-opened");
      try { contents.closeDevTools(); } catch (_) { /* already closed */ }
    });
    contents.on("before-input-event", (event, input) => {
      const key = String(input.key || "").toLowerCase();
      if (
        this.shortcutCaptureActive &&
        input.type === "keyDown" &&
        this.isShortcutEditorSender(contents)
      ) {
        event.preventDefault();
        contents.send("shortcut-capture-input", {
          key: String(input.key || ""),
          code: String(input.code || ""),
          control: Boolean(input.control),
          meta: Boolean(input.meta),
          alt: Boolean(input.alt),
          shift: Boolean(input.shift),
          repeat: Boolean(input.isAutoRepeat),
        });
        return;
      }
      if (key === "f12" || (input.control && input.shift && key === "i")) {
        event.preventDefault();
      }
    });
  }

  handleSecondInstance(argv = []) {
    if (Array.isArray(argv) && argv.includes("--zero-surface")) {
      this.enterZeroSurfaceMode({ autoListen: argv.includes("--auto-listen") })
        .catch(error => hideAllElectronWindowsFailClosed(`zero-surface-transition-failed:${error.message}`));
      return;
    }
    if (this.zeroSurfaceMode || displaySafetyLatched) return;
    logger.info("Second instance launch detected; focusing existing windows");

    const focusExistingWindows = () => {
      try {
        const mainWindow = windowManager.getWindow("main");
        if (mainWindow) {
          if (mainWindow.isMinimized && mainWindow.isMinimized()) {
            mainWindow.restore();
          }
          windowManager.showAllWindows();
          windowManager.showOnCurrentDesktop(mainWindow);
          return;
        }

        if (this.isReady) {
          windowManager.showAllWindows();
        }
      } catch (error) {
        logger.error("Failed to focus existing instance", {
          error: error.message,
        });
      }
    };

    if (app.isReady()) {
      focusExistingWindows();
    } else {
      app.whenReady().then(focusExistingWindows);
    }
  }

  async onAppReady() {
    bootTrace("app-ready-enter", { pid: process.pid });
    if (this.starting || this.isReady) {
      logger.debug("onAppReady skipped: already starting or ready");
      return;
    }
    this.starting = true;

    Menu.setApplicationMenu(null);

    app.setName("Core Temp Helper");
    process.title = "Core Temp Helper";
    applyRecentDocumentPrivacy({ app, logger });

    logger.info("Application starting", {
      version: config.get("app.version"),
      environment: config.get("app.isDevelopment")
        ? "development"
        : "production",
      platform: process.platform,
    });

    try {
      this.setupPermissions();
      this.setupNetworkConfiguration();

      // Small delay to ensure desktop/space detection is accurate
      await new Promise((resolve) => setTimeout(resolve, 200));

      // The portable alpha uses saved Codex CLI authentication and editable
      // Markdown profile files. It does not need OpenCluely's Gemini/Whisper
      // onboarding flow.
      const status = { needsOnboarding: false };
      this.isFirstRun = false;
      const isFirstRun = false;
      this.zeroSurfaceMode = this.zeroSurfaceMode || isShareSafeRequested();

      const sidecarPaths = SidecarClient.resolvePaths({
        app,
        resourcesPath: process.resourcesPath,
        cwd: __dirname,
      });
      await this.startWindowWatchdog(sidecarPaths.executablePath);
      windowManager.setSafetyLatchCheck(() =>
        displaySafetyLatched || Boolean(watchdogLatchPath && fs.existsSync(watchdogLatchPath))
      );
      windowManager.setFailClosedHandler(reason => hideAllElectronWindowsFailClosed(reason));
      this.setupGlobalShortcuts();
      if (!this.zeroSurfaceMode) {
        await windowManager.initializeWindows({ showMainWindow: !isFirstRun });
      } else {
        logger.info("Zero-surface share mode active; no BrowserWindow will be created");
      }
      if (this.zeroSurfaceMode && BrowserWindow.getAllWindows().length) {
        windowManager.destroyAllWindows();
      }
      await this.initializeInterviewCopilot(sidecarPaths);
      const autoListen = process.argv.includes("--auto-listen") || this.pendingZeroSurfaceAutoListen;
      if (this.shareSafeReadyRequested && (!this.zeroSurfaceMode || !autoListen)) {
        throw new Error("Share Safe launcher requires zero-surface auto-listening mode.");
      }
      const sidecarListeningReady = this.shareSafeReadyRequested
        ? this.sidecarClient.waitForStatus("listening", { timeoutMs: 45000 })
        : null;
      if (this.zeroSurfaceMode && autoListen) {
        await this.toggleSpeechRecognition();
      }
      if (sidecarListeningReady) await sidecarListeningReady;
      this.signalShareSafeReady();
      this.scheduleSmokeListeningFromArgs();
      this.scheduleOverlayVisibilitySmokeFromArgs();
      this.scheduleSafetyFaultInjectionFromArgs();

      this.starting = false;
      this.isReady = true;

      // Launch the onboarding wizard if this is the first run.
      if (this.isFirstRun) {
        // Defer slightly so all windows finish loading before we pop
        // the wizard on top of them.
        setTimeout(() => {
          try {
            windowManager.showOnboarding();
            windowManager.broadcastToAllWindows("first-run", status);
            logger.info("First-run onboarding: wizard opened");
          } catch (e) {
            logger.warn("Could not open first-run onboarding window", {
              error: e.message
            });
            // Fallback to legacy settings prompt
            try { this.showSettings(); } catch (_) { /* ignore */ }
          }
        }, 800);
      } else {
        // Already configured — mark completed so we never nag again.
        this.firstRunManager.markCompleted();
      }

      logger.info("Application initialized successfully", {
        windowCount: Object.keys(windowManager.getWindowStats().windows).length,
        currentDesktop: "detected",
      });

      sessionManager.addEvent("Application started");
      bootTrace("app-ready-complete", { pid: process.pid });
    } catch (error) {
      bootTrace("app-ready-failed", { error: error.message, stack: error.stack });
      this.starting = false;
      logger.error("Application initialization failed", {
        error: error.message,
      });
      app.quit();
    }
  }

  setupNetworkConfiguration() {
    // Configure session to handle network requests better
    const ses = session.defaultSession;
    
    // Allow HTTPS requests to Google APIs
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      if (details.url.includes('generativelanguage.googleapis.com')) {
        const platformUA = process.platform === 'darwin'
          ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.156 Safari/537.36'
          : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.156 Safari/537.36';
        details.requestHeaders['User-Agent'] = platformUA;
      }
      callback({ requestHeaders: details.requestHeaders });
    });
    
    // Handle certificate errors for Google APIs
    ses.setCertificateVerifyProc((request, callback) => {
      if (request.hostname === 'generativelanguage.googleapis.com') {
        callback(0); // Trust Google's certificates
      } else {
        callback(-2); // Use default verification
      }
    });
    
    logger.debug('Network configuration applied for Gemini API');
  }

  setupPermissions() {
    const appSession = session.defaultSession;
    const isTrustedAppContents = (webContents) => {
      if (!webContents || webContents.isDestroyed()) {
        return false;
      }
      try {
        const pagePath = path.resolve(fileURLToPath(webContents.getURL()));
        const appRoot = path.resolve(__dirname);
        const normalizeForComparison = (value) => process.platform === "win32"
          ? value.toLowerCase()
          : value;
        const page = normalizeForComparison(pagePath);
        const root = normalizeForComparison(appRoot + path.sep);
        return page.startsWith(root);
      } catch (_) {
        return false;
      }
    };

    // Electron exposes camera/microphone access as the single `media`
    // permission. The requested device type is provided separately in details.
    appSession.setPermissionCheckHandler(
      (webContents, permission, _requestingOrigin, details = {}) => {
        if (!isTrustedAppContents(webContents)) {
          return false;
        }
        if (permission === "media") {
          return !details.mediaType || details.mediaType === "audio";
        }
        return permission === "display-capture";
      }
    );

    appSession.setPermissionRequestHandler(
      (webContents, permission, callback, details = {}) => {
        let granted = false;
        if (isTrustedAppContents(webContents)) {
          if (permission === "media") {
            const mediaTypes = Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
            granted = mediaTypes.length === 0 || mediaTypes.includes("audio");
          } else {
            granted = permission === "display-capture";
          }
        }

        logger.debug("Permission request", {
          permission,
          mediaTypes: details.mediaTypes || [],
          granted
        });
        callback(granted);
      }
    );
  }

  async initializeInterviewCopilot(sidecarPaths) {
    const profileDir = ensureProfileDirectory({ app });
    this.sidecarClient = new SidecarClient({ ...sidecarPaths, logger });
    this.codexService = createCodexService({
      cwd: app.getPath("userData"),
      profileDir,
      model: this.codexModel,
      reasoningEffort: this.codexReasoningEffort,
      speed: this.codexSpeed,
      followUp: this.codexFollowUp,
      promptOptions: { resumeProvider: () => this.resumeContext.getContext() },
    });
    this.openCodeService = createOpenCodeService({
      env: process.env,
      profileDir,
      model: this.openCodeModel,
      promptOptions: { resumeProvider: () => this.resumeContext.getContext() },
    });
    this.openCodeModel = this.openCodeService.model || this.openCodeModel;
    this.answerService = new ProviderRouter({
      provider: this.answerProvider,
      providers: {
        codex: this.codexService,
        opencode: this.openCodeService,
      },
    });
    this.protectedCapture = ProtectedCaptureService.create({
      electron,
      windowManager,
    });
    this.interviewCopilot = new InterviewCopilotController({
      sidecar: this.sidecarClient,
      codex: this.answerService,
      capture: this.protectedCapture,
      contextAssembler: this.contextAssembler,
      getProgrammingLanguage: () => this.codingLanguage,
      logger,
    });
    this.interviewCopilot.bind();
    this.interviewSessions = new InterviewSessionsService({ directory: path.join(app.getPath('userData'), 'sessions'),
      controller: this.interviewCopilot, resume: this.resumeContext, projects: this.projectContext,
      stopTyping: () => this.configureChatTyping(false),
    });
    this.interviewSessions.on('activated', state => {
      sessionManager.clear(); windowManager.hideLLMResponse();
      this.answerView?.reset();
      windowManager.broadcastToAllWindows('interview-session-activated', state);
    });
    this.interviewSessions.on('changed', state => windowManager.broadcastToAllWindows('interview-sessions-changed', state));
    this.interviewSessions.on('entry', event => windowManager.broadcastToAllWindows('interview-session-entry', event));
    this.interviewSessions.on('storage-error', error => windowManager.broadcastToAllWindows('interview-session-error', { error: error.message }));
    await this.interviewSessions.ready;
    this.sessionDiagnostics = new SessionDiagnostics({ directory: path.join(app.getPath('userData'), 'diagnostics'),
      controller: this.interviewCopilot, store: this.interviewSessions.store,
      runtime: () => ({ app: { name: APP_NAME, version: app.getVersion() }, platform: process.platform, arch: process.arch,
        versions: process.versions, answerProvider: this.answerProvider,
        mainModel: this.answerService.getRuntimeOptions(), followUp: this.codexFollowUp,
        codexVersion: this.codexService._preflightResult?.version, listening: this.interviewCopilot.listening,
        displays: screen.getAllDisplays().map(display => ({ id: display.id, bounds: display.bounds, workArea: display.workArea, scaleFactor: display.scaleFactor })),
        windows: windowManager.getWindowStats() }),
    });
    this.interviewCopilot.diagnostics = this.sessionDiagnostics;
    this.sessionDiagnostics.record(this.interviewCopilot.sessionId, 'diagnostic-start', { appVersion: app.getVersion() });
    this.interviewSessions.on('activated', state => this.sessionDiagnostics.record(state.active?.id, 'session-opened', { id: state.active?.id, mode: state.active?.mode }));
    require('./src/core/logger').logger.on('data', info => this.sessionDiagnostics.record(this.interviewCopilot.sessionId, 'runtime-log', info));
    for (const name of ['main', 'chat', 'llmResponse']) {
      const contents = windowManager.getWindow(name)?.webContents;
      contents?.on('console-message', (_event, details) => {
        if (['warning', 'error'].includes(details.level)) this.sessionDiagnostics.record(this.interviewCopilot.sessionId, 'renderer-log', { window: name, level: details.level, message: details.message, line: details.lineNumber, source: details.sourceId });
      });
      contents?.on('render-process-gone', (_event, details) => this.sessionDiagnostics.record(this.interviewCopilot.sessionId, 'renderer-exit', { window: name, ...details }));
    }
    this.setupInterviewCopilotEvents();
    this.copilotPreflight = await this.interviewCopilot.preflight();
    if (this.copilotPreflight.ok) void this.answerService.getModelCatalog();
    this.speechAvailable = Boolean(this.copilotPreflight.audio && this.copilotPreflight.audio.ok);
    windowManager.broadcastToAllWindows("speech-availability", { available: this.speechAvailable });

    if (!this.copilotPreflight.ok) {
      const message = this.copilotPreflight.errors.join("\n");
      logger.warn("Core Temp Helper setup is incomplete", { errors: this.copilotPreflight.errors });
      if (this.zeroSurfaceMode && this.shareSafeReadyRequested) {
        throw new Error(`Share Safe setup is incomplete: ${message}`);
      }
      if (!this.zeroSurfaceMode) {
        windowManager.showLLMResponse(`Setup required:\n\n${message}`, { error: true });
      }
    } else {
      windowManager.broadcastToAllWindows("speech-status", {
        status: "Ready. Use your saved listening shortcut to start.",
        available: true,
      });
    }
  }

  async startWindowWatchdog(executablePath) {
    if (process.platform !== "win32" || !executablePath || !fs.existsSync(executablePath)) {
      throw new Error(`Fail-closed window watchdog is unavailable: ${executablePath || "not configured"}`);
    }
    this.windowWatchdogHeartbeat = path.join(
      app.getPath("userData"),
      "window-watchdog-heartbeat"
    );
    const watchdogNonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.windowWatchdogNonce = watchdogNonce;
    this.windowWatchdogShutdownFile = path.join(app.getPath("userData"), `window-watchdog-${watchdogNonce}.shutdown`);
    this.windowWatchdogControlFile = path.join(app.getPath("userData"), `window-watchdog-${watchdogNonce}.control.json`);
    this.windowWatchdogResultFile = path.join(app.getPath("userData"), `window-watchdog-${watchdogNonce}.result.json`);
    this.windowWatchdogTypingFile = path.join(app.getPath("userData"), `window-watchdog-${watchdogNonce}.typing.json`);
    const readyFile = path.join(app.getPath("userData"), `window-watchdog-${watchdogNonce}.ready`);
    watchdogLatchPath = path.join(app.getPath("userData"), `window-watchdog-${watchdogNonce}.latch`);
    const writeHeartbeat = () => {
      try {
        fs.mkdirSync(path.dirname(this.windowWatchdogHeartbeat), { recursive: true });
        fs.writeFileSync(this.windowWatchdogHeartbeat, String(Date.now()), "utf8");
        if (!displaySafetyLatched && watchdogLatchPath && fs.existsSync(watchdogLatchPath)) {
          hideAllElectronWindowsFailClosed("external-watchdog-latched");
        }
      } catch (error) {
        logger.error("Could not update window watchdog heartbeat", { error: error.message });
      }
    };
    writeHeartbeat();
    this.windowWatchdogTimer = setInterval(writeHeartbeat, 1000);
    if (typeof this.windowWatchdogTimer.unref === "function") {
      this.windowWatchdogTimer.unref();
    }

    const watchdogArgs = [
      "--window-watchdog",
      "--target-pid", String(process.pid),
      "--heartbeat", this.windowWatchdogHeartbeat,
      "--ready-file", readyFile,
      "--latch-file", watchdogLatchPath,
      "--shutdown-file", this.windowWatchdogShutdownFile,
      "--kill-shortcut", this.shortcutBindings["kill-app"],
      "--hotkey-control-file", this.windowWatchdogControlFile,
      "--hotkey-result-file", this.windowWatchdogResultFile,
      "--typing-control-file", this.windowWatchdogTypingFile,
      "--nonce", watchdogNonce,
      "--timeout-ms", "5000",
    ];
    if (this.zeroSurfaceMode) watchdogArgs.push("--require-zero-windows");
    const child = spawn(executablePath, watchdogArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
    });
    this.windowWatchdog = child;
    let typingBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      typingBuffer += chunk;
      let newline;
      while ((newline = typingBuffer.indexOf('\n')) >= 0) {
        const line = typingBuffer.slice(0, newline);
        typingBuffer = typingBuffer.slice(newline + 1);
        try { this.handleChatTypingEvent(JSON.parse(line), child); } catch (_) { /* ignore malformed helper output */ }
      }
      if (typingBuffer.length > 65536) typingBuffer = '';
    });
    let spawnError = null;
    let exitedCode = null;
    let watchdogExited = false;
    let watchdogReady = false;
    child.once("error", error => { spawnError = error; });
    child.once("exit", code => {
      watchdogExited = true;
      exitedCode = code;
      if (this.windowWatchdog === child) this.windowWatchdog = null;
      if (watchdogReady && !this._isQuitting) {
        hideAllElectronWindowsFailClosed(`window-watchdog-exited:${code}`);
      }
    });
    const deadline = Date.now() + 4000;
    let handshake = null;
    while (Date.now() < deadline && !handshake) {
      if (spawnError) break;
      if (watchdogExited || child.exitCode !== null || child.signalCode !== null) break;
      try { handshake = JSON.parse(fs.readFileSync(readyFile, "utf8")); }
      catch (_) { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (
      spawnError || watchdogExited || child.exitCode !== null || child.signalCode !== null || !handshake ||
      !handshake.ready ||
      handshake.emergencyAction !== "terminate-process-tree" ||
      !handshake.chatTypingAvailable ||
      handshake.killShortcut !== this.shortcutBindings["kill-app"] ||
      handshake.targetPid !== process.pid || handshake.nonce !== watchdogNonce ||
      Boolean(handshake.requireZeroWindows) !== this.zeroSurfaceMode
    ) {
      try { child.kill(); } catch (_) { /* already exited */ }
      this.stopWindowWatchdog();
      throw new Error(
        spawnError && spawnError.message ||
        `Window watchdog failed readiness handshake: ${JSON.stringify(handshake)}`
      );
    }
    watchdogReady = true;
    this.watchdogShortcutFailure = handshake.hotkeyRegistered ? null : {
      id: "kill-app", accelerator: this.shortcutBindings["kill-app"], error: "accelerator-unavailable",
    };
    if (watchdogExited || child.exitCode !== null || child.signalCode !== null) {
      hideAllElectronWindowsFailClosed("window-watchdog-exited-during-handshake");
      throw new Error("Window watchdog exited during readiness handshake.");
    }
    child.unref();
    logger.info("Fail-closed window watchdog ready", {
      watchdogPid: child.pid,
      killSwitchShortcut: this.shortcutBindings["kill-app"],
      timeoutMs: 3000,
      requireZeroWindows: this.zeroSurfaceMode,
    });
    return true;
  }

  signalShareSafeReady() {
    if (!this.shareSafeReadyRequested) return;
    if (!this.zeroSurfaceMode || !this.shareSafeReadyFile) {
      throw new Error("Invalid Share Safe readiness request.");
    }
    if (BrowserWindow.getAllWindows().length !== 0) {
      throw new Error("Share Safe readiness refused because an application window exists.");
    }
    if (!this.interviewCopilot || !this.interviewCopilot.listening) {
      throw new Error("Share Safe readiness refused because listening did not start.");
    }

    const temporaryPath = `${this.shareSafeReadyFile}.${process.pid}.tmp`;
    const payload = {
      ready: true,
      pid: process.pid,
      listening: true,
      browserWindowCount: 0,
      watchdogPid: this.windowWatchdog && this.windowWatchdog.pid || null,
    };
    fs.mkdirSync(path.dirname(this.shareSafeReadyFile), { recursive: true });
    fs.writeFileSync(temporaryPath, JSON.stringify(payload), "utf8");
    fs.renameSync(temporaryPath, this.shareSafeReadyFile);
    logger.info("Share Safe mode ready", payload);
  }

  stopWindowWatchdog() {
    if (this.windowWatchdogTimer) clearInterval(this.windowWatchdogTimer);
    if (this.windowWatchdogRestartTimer) clearTimeout(this.windowWatchdogRestartTimer);
    this.windowWatchdogTimer = null;
    this.windowWatchdogRestartTimer = null;
    if (this.windowWatchdog) {
      try { this.windowWatchdog.kill(); } catch (_) { /* already exited */ }
      this.windowWatchdog = null;
    }
  }

  killApplicationTree() {
    if (this.windowWatchdog && this.windowWatchdogShutdownFile) {
      try {
        fs.writeFileSync(this.windowWatchdogShutdownFile, this.windowWatchdogNonce, "utf8");
        return { success: true };
      } catch (error) {
        logger.warn("Could not signal the shutdown helper", { error: error.message });
      }
    }
    const killer = spawn(
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(process.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore", shell: false, detached: true }
    );
    killer.on("error", error => logger.error("Could not terminate the application", { error: error.message }));
    killer.unref();
    return { success: true };
  }

  configureWatchdogShortcut(accelerator, { suspended = false } = {}) {
    const request = this.watchdogShortcutQueue.then(async () => {
      let result;
      try {
        if (!this.windowWatchdog || !this.windowWatchdogControlFile) {
          throw new Error("The shutdown helper is unavailable.");
        }
        const requestId = `${this.windowWatchdogNonce}-${++this.watchdogShortcutRequest}`;
        const payload = { requestId, nonce: this.windowWatchdogNonce, accelerator, suspended };
        const temporary = `${this.windowWatchdogControlFile}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(payload), "utf8");
        fs.renameSync(temporary, this.windowWatchdogControlFile);
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          try {
            const reply = JSON.parse(fs.readFileSync(this.windowWatchdogResultFile, "utf8"));
            if (reply.requestId === requestId && reply.nonce === this.windowWatchdogNonce) {
              result = reply;
              break;
            }
          } catch (_) { /* wait for the matching acknowledgement */ }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (!result) throw new Error("The shutdown helper did not confirm the shortcut change.");
      } catch (error) {
        result = { ok: false, error: error.message };
      }
      if (!suspended) {
        this.watchdogShortcutFailure = result.ok ? null : {
          id: "kill-app", accelerator, error: result.error || "accelerator-unavailable",
        };
      }
      return result;
    });
    this.watchdogShortcutQueue = request.catch(() => {});
    return request;
  }

  handleChatTypingEvent(message, child) {
    if (child !== this.windowWatchdog || message.nonce !== this.windowWatchdogNonce) return;
    const waiter = this.chatTypingWaiters.get(message.requestId);
    if (message.type === 'chat-typing-state') {
      if (!waiter && message.requestId !== this.chatTypingSession) return;
      this.chatTypingActive = Boolean(message.active);
      this.chatTypingSession = message.active ? message.requestId : null;
      const target = this.getTypingWindow();
      if (target) {
        target.webContents.send('chat-typing-state', {
          active: this.chatTypingActive, reason: message.reason, error: message.error, requestId: message.requestId, owner: this.chatTypingOwner,
        });
      }
      if (waiter) {
        this.chatTypingWaiters.delete(message.requestId);
        waiter({ success: !message.error, active: this.chatTypingActive, error: message.error });
      }
    } else if (message.type === 'chat-typing-input' && this.chatTypingActive && message.requestId === this.chatTypingSession) {
      const target = this.getTypingWindow();
      if (target && target.isVisible()) {
        target.webContents.send('chat-typing-input', { text: message.text, key: message.key, owner: this.chatTypingOwner, requestId: message.requestId,
          control: Boolean(message.control), shift: Boolean(message.shift) });
      }
    }
  }

  getTypingWindow() {
    return ['main', 'chat'].map(kind => windowManager.getWindow(kind)).find(window =>
      window && !window.isDestroyed() && window.webContents.id === this.chatTypingTargetId);
  }

  configureChatTyping(enabled, region, updateOnly = false, targetKind = null, expectedRequest = null, editorOwner = null) {
    const operation = this.chatTypingQueue.then(async () => {
      if (expectedRequest !== null && expectedRequest !== this.chatTypingRequest) return { success: true, active: false };
      const target = enabled || targetKind ? windowManager.getWindow(targetKind || 'chat') : this.getTypingWindow();
      const owner = editorOwner || (targetKind === 'main' ? 'project' : 'chat-draft');
      // A delayed outside-click/resize from one surface must never stop or
      // redirect the typing session that has since moved to another surface.
      if (targetKind && (!enabled || updateOnly) && (target?.webContents.id !== this.chatTypingTargetId || (this.chatTypingOwner && this.chatTypingOwner !== owner))) return { success: true, active: false };
      if (updateOnly && !this.chatTypingActive) return { success: true, active: false };
      if (enabled && (!region || !['left', 'top', 'right', 'bottom'].every(key =>
        Number.isFinite(region[key]) && region[key] >= 0 && region[key] <= 1) ||
        region.left >= region.right || region.top >= region.bottom)) {
        return { success: false, active: false, error: 'The text field is unavailable.' };
      }
      if (enabled && (!target || target.isDestroyed() || !target.isVisible())) {
        return { success: false, active: false, error: 'Open the text field before typing.' };
      }
      if (!this.windowWatchdog) return { success: !enabled, active: false, error: enabled ? 'The input helper is unavailable.' : undefined };
      const requestNumber = ++this.chatTypingRequest;
      const requestId = `${this.windowWatchdogNonce}-chat-${requestNumber}`;
      let nativeWindow = '0';
      if (enabled) {
        const previous = this.getTypingWindow();
        if (previous && (previous !== target || this.chatTypingOwner !== owner)) previous.webContents.send('chat-typing-state', { active: false, reason: 'another-field', requestId: this.chatTypingSession, owner: this.chatTypingOwner });
        if (previous !== target || this.chatTypingOwner !== owner) { this.chatTypingActive = false; this.chatTypingSession = null; }
        const handle = target.getNativeWindowHandle();
        nativeWindow = handle.length >= 8 ? handle.readBigUInt64LE().toString() : String(handle.readUInt32LE());
        this.chatTypingTargetId = target.webContents.id;
        this.chatTypingOwner = owner;
      }
      let timer;
      try {
        const response = new Promise(resolve => {
          this.chatTypingWaiters.set(requestId, resolve);
          timer = setTimeout(() => {
            this.chatTypingWaiters.delete(requestId);
            resolve({ success: false, active: false, error: 'The input helper did not respond.' });
          }, 2500);
        });
        const temporary = `${this.windowWatchdogTypingFile}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ nonce: this.windowWatchdogNonce, requestId,
          enabled, window: nativeWindow, region, updateOnly }), 'utf8');
        // The Windows helper can briefly hold the previous control file open
        // while reading it. Retry the atomic replacement instead of failing
        // an otherwise valid field switch with EPERM.
        for (let attempt = 0; ; attempt++) {
          try { fs.renameSync(temporary, this.windowWatchdogTypingFile); break; }
          catch (error) {
            if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 20) throw error;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        const result = await response;
        if (!result.success && enabled) setTimeout(() => this.configureChatTyping(false, undefined, false, targetKind, requestNumber, editorOwner).catch(() => {}), 0);
        return { ...result, active: this.chatTypingActive, requestId };
      } catch (_) {
        // A stop-only fallback is safe even if a transient partial read is
        // ignored by the helper. Never fall back to enabling via a partial file.
        try { fs.writeFileSync(this.windowWatchdogTypingFile, JSON.stringify({ nonce: this.windowWatchdogNonce, requestId, enabled: false }), 'utf8'); } catch (_) {}
        this.chatTypingActive = false; this.chatTypingSession = null;
        const error = 'The input field could not be enabled. Click the field again.';
        target?.webContents.send('chat-typing-state', { active: false, owner: this.chatTypingOwner, requestId, error });
        return { success: false, active: false, error };
      } finally {
        clearTimeout(timer);
        this.chatTypingWaiters.delete(requestId);
      }
    });
    this.chatTypingQueue = operation.catch(() => {});
    return operation;
  }

  setupInterviewCopilotEvents() {
    const copilot = this.interviewCopilot;
    this.answerView = new AnswerView({
      notify: state => { windowManager.broadcastToAllWindows('answer-view-state', state); this.sessionDiagnostics?.record(copilot.sessionId, 'answer-view', state); },
      loading: () => { if (!this.zeroSurfaceMode) windowManager.showLLMLoading(); },
      display: (content, metadata) => { if (!this.zeroSurfaceMode) windowManager.showLLMResponse(content, metadata); },
    });
    copilot.on('question-state', ({ question, phase, ...details }) => this.answerView.update(question, phase, details));
    copilot.on('answer-cancelled', question => windowManager.broadcastToAllWindows('transcription-llm-response', {
      response: '', metadata: { sessionId: question.sessionId, target: question.target, cancelled: true },
    }));
    copilot.on("transcript", (event) => {
      const text = `${event.source}: ${event.text}`;
      logger.info("Final labelled transcript received", {
        source: event.source,
        textLength: event.text.length,
      });
      sessionManager.addUserInput(text, "interview_transcript");
      windowManager.broadcastToAllWindows("transcription-received", { ...event, text });
    });
    copilot.on("listening", ({ active }) => {
      if (active) windowManager.handleRecordingStarted({ captureOwnedBySidecar: true });
      else windowManager.handleRecordingStopped();
      if (!active && this.zeroSurfaceMode && this.shareSafeReadyRequested && !this._isQuitting) {
        hideAllElectronWindowsFailClosed("share-safe-listening-stopped");
        setImmediate(() => app.exit(1));
      }
    });
    copilot.on("status", (event) => {
      const status = event && (event.message || event.event || event.status) || "Audio service status updated";
      windowManager.broadcastToAllWindows("speech-status", { status, available: this.speechAvailable });
    });
    copilot.on("answer-start", (question) => {
      this._currentCopilotTarget = question.target || 'overlay';
      logger.info("Codex interview answer started", {
        manual: Boolean(question.manual),
        requiresScreenshot: Boolean(question.requiresScreenshot),
        questionLength: question.question.length,
      });
      this._responseSeq = (this._responseSeq || 0) + 1;
      this._currentCopilotMessageId = `codex-${Date.now()}-${this._responseSeq}`;
      const display = question.target !== 'chat' && this.answerView.start(question);
      windowManager.broadcastToAllWindows("transcription-llm-response-start", {
        sessionId: question.sessionId,
        target: question.target,
        display,
        messageId: this._currentCopilotMessageId,
        skill: "interview",
      });
    });
    copilot.on("answer-delta", ({ delta, question }) => {
      windowManager.broadcastToAllWindows("transcription-llm-response-chunk", {
        display: question.target !== 'chat' && this.answerView.chunk(question, delta),
        messageId: this._currentCopilotMessageId,
        target: question.target,
        delta,
        sessionId: question.sessionId,
      });
    });
    copilot.on('answer-context', context => {
      windowManager.broadcastToAllWindows('answer-context', { label: context.label, sources: context.sources,
        display: context.question?.target === 'chat' || this.answerView.currentId === context.question?.jobId,
        notices: context.notices, target: context.question?.target || 'overlay', messageId: this._currentCopilotMessageId });
    });
    copilot.on("answer", (result) => {
      const content = String(result && (result.text || result.response) || "").trim();
      if (!content) return;
      if (this.zeroSurfaceMode) {
        try {
          fs.writeFileSync(
            path.join(app.getPath("userData"), "latest-answer.md"),
            `${content}\n`,
            "utf8"
          );
        } catch (error) {
          hideAllElectronWindowsFailClosed(`headless-answer-write-failed:${error.message}`);
        }
      }
      logger.info("Codex interview answer completed", {
        durationMs: result.durationMs,
        imageAttached: Boolean(result.imageAttached),
        responseLength: content.length,
      });
      sessionManager.addModelResponse(content, {
        provider: "codex-cli",
        processingTime: result.durationMs,
        imageAttached: result.imageAttached,
      });
      const payload = {
        content,
        response: content,
        metadata: {
          sessionId: result.question?.sessionId,
          jobId: result.question?.jobId,
          target: result.question?.target || 'overlay',
          messageId: this._currentCopilotMessageId,
          processingTime: result.durationMs,
          imageAttached: result.imageAttached,
          sources: result.sources || [],
          contextLabel: result.contextLabel || '',
          contextNotices: result.contextNotices || [],
        },
      };
      windowManager.broadcastToAllWindows("transcription-llm-response", payload);
      if (result.question?.target !== 'chat') this.answerView.complete(result.question, content, payload.metadata);
    });
    copilot.on("capture", (capture) => {
      logger.info("Protected active-monitor capture completed", capture.diagnostics || {});
    });
    copilot.on("clear", () => {
      this.answerView.reset();
      windowManager.hideLLMResponse();
      windowManager.broadcastToAllWindows("session-cleared");
    });
    copilot.on("copilot-error", (error) => {
      const message = String(error && error.message || error || "Core Temp Helper failed");
      logger.error("Core Temp Helper request failed", { error: message });
      windowManager.broadcastToAllWindows("llm-error", { error: message, target: this._currentCopilotTarget || 'overlay', sessionId: copilot.sessionId,
        display: !error.question || this.answerView.currentId === error.question.jobId });
      if (!this.zeroSurfaceMode && this._currentCopilotTarget !== 'chat') {
        if (error.question) this.answerView.complete(error.question, `Error: ${message}`, { error: true });
        else windowManager.showLLMResponse(`Error: ${message}`, { error: true });
      }
    });
  }

  scheduleSmokeListeningFromArgs() {
    const index = process.argv.indexOf("--smoke-listening-ms");
    if (index < 0) return;
    const requested = Number(process.argv[index + 1]);
    const durationMs = Number.isFinite(requested)
      ? Math.max(5000, Math.min(requested, 10 * 60 * 1000))
      : 5 * 60 * 1000;
    logger.info("Scheduling local packaged listening smoke", { durationMs });
    setTimeout(async () => {
      await this.toggleSpeechRecognition();
    }, 750);
    setTimeout(() => {
      if (this.interviewCopilot) this.interviewCopilot.shutdown();
      logger.info("Local packaged listening smoke completed", { durationMs });
      windowManager.destroyAllWindows();
      app.quit();
      setTimeout(() => process.exit(0), 2000);
    }, durationMs + 750);
  }

  scheduleOverlayVisibilitySmokeFromArgs() {
    const index = process.argv.indexOf("--smoke-overlay-visibility-file");
    if (index < 0) return;
    const requestedPath = process.argv[index + 1];
    if (!requestedPath) {
      logger.error("Overlay visibility smoke requested without an output file");
      return;
    }
    const reportPath = path.resolve(requestedPath);
    logger.info("Scheduling packaged overlay visibility smoke", { reportPath });
    setTimeout(() => {
      const before = windowManager.getWindowStats();
      windowManager.hideAllWindows();
      setTimeout(() => {
        const hidden = windowManager.getWindowStats();
        windowManager.showAllWindows();
        setTimeout(() => {
          const after = windowManager.getWindowStats();
          const protection = windowManager.getProtectedWindowRegistry().diagnostics();
          const latchReason = watchdogLatchPath && fs.existsSync(watchdogLatchPath)
            ? fs.readFileSync(watchdogLatchPath, "utf8")
            : null;
          const beforeVisible = Object.entries(before.windows)
            .filter(([, state]) => state.isVisible)
            .map(([name]) => name)
            .sort();
          const afterVisible = Object.entries(after.windows)
            .filter(([, state]) => state.isVisible)
            .map(([name]) => name)
            .sort();
          const allHidden = Object.values(hidden.windows).every(state => !state.isVisible);
          const report = {
            success: !displaySafetyLatched && !latchReason &&
              allHidden && JSON.stringify(afterVisible) === JSON.stringify(beforeVisible) &&
              Boolean(after.windows.main && after.windows.main.isVisible) &&
              protection.every(item => item.contentProtectionApplied),
            before,
            hidden,
            after,
            beforeVisible,
            afterVisible,
            allHidden,
            protection,
            displaySafetyLatched,
            latchReason,
          };
          try {
            fs.mkdirSync(path.dirname(reportPath), { recursive: true });
            fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
          } catch (error) {
            logger.error("Could not write overlay visibility smoke report", { error: error.message });
          }
          windowManager.destroyAllWindows();
          app.quit();
          setTimeout(() => process.exit(report.success ? 0 : 2), 1500);
        }, 6000);
      }, 3500);
    }, 1200);
  }

  scheduleSafetyFaultInjectionFromArgs() {
    const mainIndex = process.argv.indexOf("--smoke-block-main-ms");
    if (mainIndex >= 0) {
      const durationMs = Math.max(1000, Math.min(Number(process.argv[mainIndex + 1]) || 5000, 15000));
      setTimeout(() => {
        logger.warn("Starting main-loop safety fault injection", { durationMs });
        const deadline = performance.now() + durationMs;
        while (performance.now() < deadline) { /* deliberate packaged watchdog test */ }
        logger.warn("Main-loop safety fault injection ended", { durationMs });
      }, 1000);
    }
    const rendererIndex = process.argv.indexOf("--smoke-block-renderer-ms");
    if (rendererIndex >= 0) {
      const durationMs = Math.max(1000, Math.min(Number(process.argv[rendererIndex + 1]) || 5000, 15000));
      setTimeout(() => {
        const mainWindow = windowManager.getWindow("main");
        if (!mainWindow || mainWindow.isDestroyed()) return;
        logger.warn("Starting renderer-loop safety fault injection", { durationMs });
        mainWindow.webContents.executeJavaScript(`{
          const deadline = performance.now() + ${durationMs};
          while (performance.now() < deadline) { /* deliberate renderer heartbeat test */ }
        }`).catch(() => {});
      }, 1000);
    }
  }

  async enterZeroSurfaceMode({ autoListen = false } = {}) {
    this.zeroSurfaceMode = true;
    this.pendingZeroSurfaceAutoListen = this.pendingZeroSurfaceAutoListen || autoListen;
    hideAllElectronWindowsFailClosed("zero-surface-share-mode");
    if (!this.isReady) return;
    windowManager.destroyAllWindows();
    if (autoListen && this.interviewCopilot && !this.interviewCopilot.listening) {
      await this.toggleSpeechRecognition();
    }
    logger.info("Transitioned existing instance to zero-surface share mode", {
      autoListen,
      browserWindowCount: BrowserWindow.getAllWindows().length,
    });
  }

  loadShortcutBindings() {
    const defaults = getDefaultShortcutBindings();
    const migration = migrateLegacyShortcutBindings(
      this.keybindingStore.load(defaults),
      defaults
    );
    const stored = migration.bindings;
    if (migration.changed) {
      try {
        this.keybindingStore.save(stored);
        logger.info("Migrated the conflicting Alt+R listening shortcut", {
          accelerator: stored["toggle-listening"],
        });
      } catch (error) {
        logger.warn("Could not persist the listening shortcut migration", {
          error: error.message,
        });
      }
    }
    const validation = validateShortcutBindings(stored, { platform: process.platform });
    if (validation.ok) return validation.bindings;
    logger.warn("Saved key bindings were invalid; using defaults", {
      errors: validation.errors,
    });
    return defaults;
  }

  getShortcutActions() {
    const runWhileNotCapturing = action => () => {
      if (!this.shortcutCaptureActive) return action();
      return undefined;
    };
    return {
      captureCodingProblem: runWhileNotCapturing(() => this.triggerScreenshotOCR()),
      answerCurrentQuestion: runWhileNotCapturing(() => this.answerCurrentQuestion()),
      toggleOverlay: runWhileNotCapturing(() => windowManager.toggleVisibility()),
      toggleInteraction: runWhileNotCapturing(() => windowManager.toggleInteraction()),
      openChat: runWhileNotCapturing(() => windowManager.switchToWindow("chat")),
      toggleListening: runWhileNotCapturing(() => this.toggleSpeechRecognition()),
      clearCurrentAnswer: runWhileNotCapturing(() => this.clearSessionMemory()),
    };
  }

  registerEditableShortcutBindings(bindings = this.shortcutBindings) {
    if (this.shortcutRegistration || this.shortcutCaptureActive) {
      return this.shortcutRegistration;
    }
    const registration = registerEssentialShortcuts(
      globalShortcut,
      this.getShortcutActions(),
      logger,
      bindings
    );
    this.shortcutRegistration = registration;
    this.shortcutRegistrationFailures = registration.failures.map(
      ({ id, accelerator, error }) => ({ id, accelerator, error })
    );
    return registration;
  }

  setupGlobalShortcuts() {
    if (!this.shortcutRegistration && !this.shortcutCaptureActive) {
      this.registerEditableShortcutBindings();
    }

    this.registerInternalShortcuts();
  }

  registerInternalShortcuts() {
    if (this.internalShortcutsRegistered || this.shortcutCaptureActive) return;
    this.internalShortcutsRegistered = true;
    const runWhileNotCapturing = action => () => {
      if (!this.shortcutCaptureActive) return action();
      return undefined;
    };

    const internalShortcuts = {
      "CommandOrControl+Shift+T": runWhileNotCapturing(() => windowManager.forceAlwaysOnTopForAllWindows()),
      "CommandOrControl+Shift+Alt+T": runWhileNotCapturing(() => {
        const results = windowManager.testAlwaysOnTopForAllWindows();
        logger.info('Always-on-top test triggered via shortcut', results);
      }),
      // Context-sensitive shortcuts based on interaction mode
      "CommandOrControl+Up": runWhileNotCapturing(() => this.handleUpArrow()),
      "CommandOrControl+Down": runWhileNotCapturing(() => this.handleDownArrow()),
      "CommandOrControl+Left": runWhileNotCapturing(() => this.handleLeftArrow()),
      "CommandOrControl+Right": runWhileNotCapturing(() => this.handleRightArrow()),
    };

    Object.entries(internalShortcuts).forEach(([accelerator, handler]) => {
      let success = false;
      try {
        success = globalShortcut.register(accelerator, handler);
      } catch (error) {
        logger.warn("Internal global shortcut registration failed", {
          accelerator,
          error: error.message,
        });
      }
      if (success) this.internalShortcutAccelerators.push(accelerator);
      logger.debug("Internal global shortcut registered", { accelerator, success });
    });
  }

  unregisterInternalShortcuts() {
    for (const accelerator of this.internalShortcutAccelerators) {
      try { globalShortcut.unregister(accelerator); } catch (_) { /* already unavailable */ }
    }
    this.internalShortcutAccelerators = [];
    this.internalShortcutsRegistered = false;
  }

  isShortcutEditorSender(sender) {
    const mainWindow = windowManager.getWindow("main");
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents === sender
    ) return true;

    // During the first index.html load, createWindow() has not yet returned to
    // createMainWindow(), so the window is protected but not in the map yet.
    try {
      const senderPath = fileURLToPath(sender.getURL());
      return path.resolve(senderPath) === path.resolve(__dirname, "index.html");
    } catch (_) {
      return false;
    }
  }

  getKeyBindingSnapshot() {
    return {
      bindings: { ...this.shortcutBindings },
      definitions: EDITABLE_SHORTCUTS.map(({ id, label, defaultAccelerator }) => ({
        id,
        label,
        defaultAccelerator,
      })),
      fixed: FIXED_SHORTCUTS.map(definition => ({ ...definition })),
      failures: [...this.shortcutRegistrationFailures, ...(this.watchdogShortcutFailure ? [this.watchdogShortcutFailure] : [])]
        .map(failure => ({ ...failure })),
      captureActive: this.shortcutCaptureActive,
    };
  }

  restoreShortcutRegistration(bindings) {
    if (this.shortcutCaptureActive) {
      this.shortcutRegistration = null;
      return;
    }
    this.registerEditableShortcutBindings(bindings);
  }

  async applyShortcutBindings(candidate, options = {}) {
    const validation = validateShortcutBindings(candidate, { platform: process.platform });
    if (!validation.ok) {
      const error = validation.errors[0];
      const messageByCode = {
        "invalid-accelerator": "Use Ctrl, Cmd, or Alt with one supported key.",
        "reserved-accelerator": "That shortcut is reserved for a fixed safety or window action.",
        "duplicate-accelerator": "That shortcut is already assigned to another action.",
        "unknown-shortcut": "That shortcut action is not editable.",
      };
      return {
        success: false,
        code: error.code,
        error: messageByCode[error.code] || "That key binding is not valid.",
        details: validation.errors,
        snapshot: this.getKeyBindingSnapshot(),
      };
    }

    const previousBindings = { ...this.shortcutBindings };
    const previousFailures = this.getKeyBindingSnapshot().failures;
    const requiredIds = Array.isArray(options.requiredIds)
      ? options.requiredIds
      : EDITABLE_SHORTCUTS.map(definition => definition.id);
    if (this.shortcutRegistration) {
      this.shortcutRegistration.dispose();
      this.shortcutRegistration = null;
    }

    const nativeResult = await this.configureWatchdogShortcut(validation.bindings["kill-app"]);
    const attempted = registerEssentialShortcuts(
      globalShortcut,
      this.getShortcutActions(),
      logger,
      validation.bindings
    );
    const nativeFailures = nativeResult.ok ? [] : [{
      id: "kill-app", accelerator: validation.bindings["kill-app"], error: nativeResult.error,
    }];
    const blockingFailures = findBlockingShortcutFailures([...attempted.failures, ...nativeFailures], {
      requiredIds,
      previousFailures,
    });
    if (blockingFailures.length) {
      attempted.dispose();
      await this.configureWatchdogShortcut(previousBindings["kill-app"]);
      this.restoreShortcutRegistration(previousBindings);
      const failure = blockingFailures[0];
      return {
        success: false,
        code: "accelerator-unavailable",
        error: failure.id === "kill-app" && nativeResult.error
          ? nativeResult.error
          : `${failure.accelerator} is already in use by this computer.`,
        details: blockingFailures.map(({ id, accelerator, error }) => ({ id, accelerator, error })),
        snapshot: this.getKeyBindingSnapshot(),
      };
    }

    try {
      this.keybindingStore.save(validation.bindings);
    } catch (error) {
      attempted.dispose();
      await this.configureWatchdogShortcut(previousBindings["kill-app"]);
      this.restoreShortcutRegistration(previousBindings);
      logger.error("Could not save key bindings", { error: error.message });
      return {
        success: false,
        code: "persist-failed",
        error: "The key binding worked but could not be saved.",
        snapshot: this.getKeyBindingSnapshot(),
      };
    }

    this.shortcutBindings = validation.bindings;
    this.shortcutRegistrationFailures = attempted.failures.map(
      ({ id, accelerator, error }) => ({ id, accelerator, error })
    );
    // Keep the successfully registered candidate. Its handlers are capture-
    // gated until the renderer ends capture, avoiding a second registration
    // race after the settings file has already been saved.
    this.shortcutRegistration = attempted;
    windowManager.broadcastToAllWindows("key-bindings-changed", this.getKeyBindingSnapshot());
    return {
      success: true,
      warnings: this.shortcutRegistrationFailures.map(failure => ({ ...failure })),
      snapshot: this.getKeyBindingSnapshot(),
    };
  }

  setKeyBinding(id, accelerator) {
    if (!EDITABLE_SHORTCUTS.some(definition => definition.id === id)) {
      return {
        success: false,
        code: "unknown-shortcut",
        error: "That shortcut action is not editable.",
        snapshot: this.getKeyBindingSnapshot(),
      };
    }
    return this.applyShortcutBindings(
      {
        ...this.shortcutBindings,
        [id]: accelerator,
      },
      { requiredIds: [id] }
    );
  }

  resetKeyBindings() {
    return this.applyShortcutBindings(getDefaultShortcutBindings());
  }

  async setShortcutCaptureActive(active) {
    this.shortcutCaptureActive = Boolean(active);
    if (this.shortcutCaptureTimer) clearTimeout(this.shortcutCaptureTimer);
    this.shortcutCaptureTimer = null;

    if (this.shortcutCaptureActive) {
      if (this.shortcutRegistration) this.shortcutRegistration.dispose();
      this.shortcutRegistration = null;
      this.unregisterInternalShortcuts();
      const paused = await this.configureWatchdogShortcut(this.shortcutBindings["kill-app"], { suspended: true });
      if (!paused.ok) {
        this.shortcutCaptureActive = false;
        this.registerEditableShortcutBindings();
        this.registerInternalShortcuts();
        throw new Error(paused.error || "Could not pause the kill switch for shortcut capture.");
      }
      this.shortcutCaptureTimer = setTimeout(async () => {
        await this.setShortcutCaptureActive(false);
        windowManager.broadcastToAllWindows("key-bindings-changed", this.getKeyBindingSnapshot());
      }, 20000);
    } else {
      if (!this.shortcutRegistration) this.registerEditableShortcutBindings();
      this.registerInternalShortcuts();
      await this.configureWatchdogShortcut(this.shortcutBindings["kill-app"]);
    }

    return this.getKeyBindingSnapshot();
  }

  setupServiceEventHandlers() {
    speechService.on("recording-started", () => {
      windowManager.handleRecordingStarted();
    });

    speechService.on("recording-stopped", () => {
      windowManager.handleRecordingStopped();
    });

    speechService.on("transcription", (text) => {
      this.handleTranscriptionFragment(text);
    });

    speechService.on("interim-transcription", (text) => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("interim-transcription", { text });
      });
    });

    speechService.on("status", (status) => {
      this.speechAvailable = speechService.isAvailable ? speechService.isAvailable() : false;
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-status", { status, available: this.speechAvailable });
      });
      // Also broadcast availability specifically
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-availability", { available: this.speechAvailable });
      });
    });

    speechService.on("error", (error) => {
      // In error, still compute availability
      this.speechAvailable = speechService.isAvailable ? speechService.isAvailable() : false;
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-error", { error, available: this.speechAvailable });
      });
    });
  }

  setupIPCHandlers() {
  ipcMain.on("renderer-safety-heartbeat", (event, payload = {}) => {
    const current = this.rendererHeartbeats.get(event.sender.id) || { timer: 0, raf: 0 };
    const kind = payload.kind === "raf" ? "raf" : "timer";
    current[kind] = performance.now();
    this.rendererHeartbeats.set(event.sender.id, current);
  });
  ipcMain.handle("take-screenshot", () => this.triggerScreenshotOCR());
  ipcMain.handle("list-displays", () => captureService.listDisplays());
  ipcMain.handle("capture-area", (event, options) => captureService.captureAndProcess(options));
    
    // Provide reliable clipboard write via main process
    ipcMain.handle("copy-to-clipboard", (_event, text) =>
      clipboardService.writeClipboardText(electron.clipboard, text));
    
    ipcMain.handle("get-speech-availability", () => {
      if (this.interviewCopilot) return this.speechAvailable;
      return speechService.isAvailable ? speechService.isAvailable() : false;
    });
    ipcMain.handle('read-clipboard-text', event => {
      const chat = windowManager.getWindow('chat');
      if (!this.isShortcutEditorSender(event.sender) && (!chat || chat.isDestroyed() || chat.webContents !== event.sender)) {
        return { success: false, error: 'Clipboard access is unavailable here.' };
      }
      return clipboardService.readClipboardText(electron.clipboard);
    });
    ipcMain.handle('set-chat-typing', (event, enabled, region, updateOnly) => {
      const chat = windowManager.getWindow('chat');
      if (!chat || chat.isDestroyed() || chat.webContents !== event.sender) return { success: false, error: 'Open Chat to enable typing.' };
      return this.configureChatTyping(Boolean(enabled), region, Boolean(updateOnly), 'chat');
    });
    ipcMain.handle('set-project-typing', (event, enabled, region, updateOnly) => {
      if (!this.isShortcutEditorSender(event.sender)) return { success: false, active: false, error: 'Open project settings to type.' };
      return this.configureChatTyping(Boolean(enabled), region, Boolean(updateOnly), 'main');
    });
    ipcMain.handle('set-session-typing', (event, enabled, region, updateOnly) => {
      const chat = windowManager.getWindow('chat');
      if (!chat || chat.isDestroyed() || chat.webContents !== event.sender) return { success: false, active: false, error: 'Open Chat to edit interview details.' };
      return this.configureChatTyping(Boolean(enabled), region, Boolean(updateOnly), 'chat', null, 'session-prep');
    });

    ipcMain.handle("start-speech-recognition", async () => {
      if (this.interviewCopilot) {
        if (!this.interviewCopilot.listening) await this.toggleSpeechRecognition();
        return { isRecording: this.interviewCopilot.listening, isInitialized: this.speechAvailable };
      }
      speechService.startRecording();
      return speechService.getStatus();
    });

    ipcMain.handle("stop-speech-recognition", () => {
      if (this.interviewCopilot) {
        this.interviewCopilot.stopListening();
        return { isRecording: false, isInitialized: this.speechAvailable };
      }
      speechService.stopRecording();
      return speechService.getStatus();
    });

    // Raw PCM audio captured by the renderer's Web Audio API (Windows Whisper path)
    ipcMain.on("audio-chunk", (_event, data) => {
      if (data && data.buffer) {
        speechService.handleAudioChunkFromRenderer(Buffer.from(data.buffer));
      }
    });

    // Also handle direct send events for fallback
    ipcMain.on("start-speech-recognition", () => {
      if (this.interviewCopilot) {
        if (!this.interviewCopilot.listening) this.toggleSpeechRecognition();
      } else {
        speechService.startRecording();
      }
    });

    ipcMain.on("stop-speech-recognition", () => {
      if (this.interviewCopilot) this.interviewCopilot.stopListening();
      else speechService.stopRecording();
    });

    ipcMain.on("chat-window-ready", () => {});

    ipcMain.on("main-window-ready", () => {
      // Re-check availability whenever the main overlay finishes loading;
      // this covers first-run where the window was hidden during onboarding.
      this.speechAvailable = speechService.isAvailable
        ? speechService.isAvailable()
        : false;
      const { BrowserWindow } = require("electron");
      BrowserWindow.getAllWindows().forEach((win) => {
        if (!win.isDestroyed()) {
          win.webContents.send("speech-availability", { available: this.speechAvailable });
        }
      });
    });

    ipcMain.on("test-chat-window", () => {
      windowManager.broadcastToAllWindows("transcription-received", {
        text: "🧪 IMMEDIATE TEST: Chat window IPC communication test successful!",
      });
    });

    ipcMain.handle("show-all-windows", () => {
      windowManager.showAllWindows();
      return windowManager.getWindowStats();
    });

    ipcMain.handle("hide-all-windows", () => {
      windowManager.hideAllWindows();
      return windowManager.getWindowStats();
    });

    ipcMain.handle("enable-window-interaction", () => {
      windowManager.setInteractive(true);
      return windowManager.getWindowStats();
    });

    ipcMain.handle("disable-window-interaction", () => {
      windowManager.setInteractive(false);
      return windowManager.getWindowStats();
    });

    ipcMain.handle("switch-to-chat", async () => {
      const deadline = Date.now() + 10000;
      while (windowManager.isInitializing && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      windowManager.switchToWindow("chat");
      return windowManager.getWindowStats();
    });

    ipcMain.handle("switch-to-skills", () => {
      windowManager.switchToWindow("skills");
      return windowManager.getWindowStats();
    });

    ipcMain.handle("resize-window", (event, request = {}) => {
      if (!this.isShortcutEditorSender(event.sender) || !windowManager.mainWindowLayout) {
        return { success: false, error: "Main window is unavailable." };
      }
      return windowManager.mainWindowLayout.resize(request);
    });

    ipcMain.handle("hide-chat", () => {
      windowManager.hideChatWindow();
      return { success: true };
    });

    ipcMain.handle("chat-follow-up", (event, payload = {}) => {
      const chat = windowManager.getWindow('chat');
      if (!chat || chat.isDestroyed() || event.sender !== chat.webContents) return { success: false, error: 'Open live chat to use quick actions.' };
      if (!this.interviewCopilot) return { success: false, error: 'The answer service is still starting. Try again in a moment.' };
      if (this.interviewCopilot.sessionTransition) return { success: false, error: 'The interview session is opening. Please try again in a moment.' };
      try {
        const latest = this.answerView?.state().latest;
        if (payload.action === 'say' && !(payload.text || '').trim() && latest?.ready && latest.id !== this.answerView.currentId) {
          this.answerView.select(latest.id, { live: true }); return { success: true, shown: true };
        }
        const queued = Boolean(this.interviewCopilot.answerInFlight);
        this.interviewCopilot.requestFollowUp(payload.action, payload.text || '').catch(error => {
          logger.warn('Chat follow-up failed', { error: error.message });
        });
        return { success: true, queued };
      } catch (error) { return { success: false, error: error.message }; }
    });

    const answerViewSender = sender => ['chat', 'llmResponse', 'main'].some(name => windowManager.getWindow(name)?.webContents === sender);
    ipcMain.handle('get-answer-view', event => answerViewSender(event.sender) ? this.answerView?.state() : null);
    ipcMain.on('answer-rendered', (event, data = {}) => {
      if (windowManager.getWindow('llmResponse')?.webContents !== event.sender) return;
      this.sessionDiagnostics?.record(this.interviewCopilot?.sessionId, 'renderer-answer', {
        jobId: String(data.jobId || '').slice(0, 160), layout: data.layout === 'split' ? 'split' : 'full',
        codeBlocks: Math.max(0, Math.min(100, Number(data.codeBlocks) || 0)),
      });
    });
    ipcMain.handle('select-answer-view', (event, input) => ({ success: answerViewSender(event.sender) && Boolean(this.answerView?.select(typeof input === 'string' ? input : input?.id, { live: input?.live === true })) }));
    ipcMain.handle('cancel-answer-question', (event, id) => ({ success: answerViewSender(event.sender) && Boolean(this.interviewCopilot?.cancelQuestion(id)) }));
    ipcMain.handle('new-screen-question', event => {
      if (!answerViewSender(event.sender)) return { success: false };
      this.interviewCopilot?.captureCurrentProblem({ newTask: true }).catch(error => logger.warn('Screen question failed', { error: error.message }));
      return { success: true };
    });

    ipcMain.handle("move-window", (event, { deltaX, deltaY }) => {
      const mainWindow = windowManager.getWindow("main");
      if (mainWindow) {
        return { success: Boolean(windowManager.mainWindowLayout?.moveBy(deltaX, deltaY)) };
      }
      return { success: true };
    });

    ipcMain.handle("get-session-history", () => {
      return this.interviewCopilot ? this.interviewCopilot.conversationHistory : sessionManager.getOptimizedHistory();
    });

    const sessionAction = action => async (event, payload) => {
      const chat = windowManager.getWindow('chat');
      if (!chat || chat.isDestroyed() || chat.webContents !== event.sender) return { success: false, error: 'Open Chat to manage interviews.' };
      if (!this.interviewSessions) return { success: false, error: 'Interview history is still starting.' };
      try { await this.interviewSessions.ready; return { success: true, ...(await action(payload)) }; }
      catch (error) { return { success: false, error: error.message }; }
    };
    ipcMain.handle('get-interview-sessions', sessionAction(async () => ({ state: this.interviewSessions.state() })));
    ipcMain.handle('export-session-diagnostics', sessionAction(async input => {
      if (this._diagnosticExportInFlight) throw new Error('A diagnostic export is already running.');
      this._diagnosticExportInFlight = true;
      try {
        const result = await this.sessionDiagnostics.export(input?.id || this.interviewCopilot.sessionId, {
          includeImages: input?.includeImages !== false, outputDirectory: path.join(app.getPath('userData'), 'exports') });
        this._diagnosticExports ||= new Set(); this._diagnosticExports.add(result.path);
        return { export: result };
      } finally { this._diagnosticExportInFlight = false; }
    }));
    ipcMain.handle('reveal-session-export', sessionAction(async file => {
      if (!this._diagnosticExports?.has(file)) throw new Error('Export a session log first.');
      await this.configureChatTyping(false);
      electron.shell.showItemInFolder(file); return {};
    }));
    ipcMain.handle('interview-session-options', sessionAction(async () => ({ options: await this.interviewSessions.options() })));
    ipcMain.handle('create-interview-session', sessionAction(async input => ({ state: await this.interviewSessions.create(input) })));
    ipcMain.handle('open-interview-session', sessionAction(async id => ({ state: await this.interviewSessions.open(id) })));
    ipcMain.handle('update-interview-session', sessionAction(async input => ({ state: await this.interviewSessions.update(input.id, input.details) })));
    ipcMain.handle('finish-interview-session', sessionAction(async () => ({ state: await this.interviewSessions.finish() })));
    ipcMain.handle('archive-interview-session', sessionAction(async input => ({ state: await this.interviewSessions.archive(input.id, input.archived) })));
    ipcMain.handle('delete-interview-session', sessionAction(async id => ({ state: await this.interviewSessions.delete(id) })));
    ipcMain.handle('save-interview-draft', sessionAction(async input => { this.interviewSessions.draft(input.id, input.text); return {}; }));
    ipcMain.handle('older-interview-messages', sessionAction(async input => ({ page: this.interviewSessions.store.older(input.id, input.before) })));
    ipcMain.handle('import-legacy-interview', sessionAction(async entries => ({ state: await this.interviewSessions.importLegacy(entries) })));

    ipcMain.handle("clear-session-memory", () => {
      this.clearSessionMemory();
      return { success: true };
    });

    ipcMain.handle("force-always-on-top", () => {
      windowManager.forceAlwaysOnTopForAllWindows();
      return { success: true };
    });

    ipcMain.handle("test-always-on-top", () => {
      const results = windowManager.testAlwaysOnTopForAllWindows();
      return { success: true, results };
    });

    ipcMain.handle("send-chat-message", async (event, text) => {
      if (this.interviewCopilot?.sessionTransition) return { success: false, error: 'The interview session is opening. Please try again in a moment.' };
      if (typeof text !== 'string' || text.length > 24000) return { success: false, error: 'Keep messages under 24,000 characters. You can send the background in parts.' };
      if (!this.interviewCopilot) return { success: false, error: 'The answer service is not ready yet. Wait a moment and try again, or restart Core Temp Helper if this persists.' };
      // Add chat message to session memory
      sessionManager.addUserInput(text, 'chat');
      logger.debug('Chat message added to session memory', { textLength: text.length });

      // Typed messages use the selected answer provider. Never fall back to
      // the legacy Gemini service while the modern copilot is starting.
      const question = this.interviewCopilot.trigger.manual(text);
      if (question) {
        if (this.interviewCopilot.sessionPrep?.mode === 'prep') question.intent = 'prep';
        this.interviewCopilot.answer(question).catch((error) => {
          logger.error("Failed to process typed Codex question", { error: error.message });
        });
      }
      return { success: true };
    });

    ipcMain.handle("get-skill-prompt", (event, skillName) => {
      try {
        const { promptLoader } = require('./prompt-loader');
        const skillPrompt = promptLoader.getSkillPrompt(skillName);
        return skillPrompt;
      } catch (error) {
        logger.error('Failed to get skill prompt', { skillName, error: error.message });
        return null;
      }
    });

    ipcMain.handle("set-gemini-api-key", (event, apiKey) => {
      llmService.updateApiKey(apiKey);
      return llmService.getStats();
    });

    ipcMain.handle("get-gemini-status", () => {
      return llmService.getStats();
    });

    // Window binding IPC handlers
    ipcMain.handle("set-window-binding", (event, enabled) => {
      return windowManager.setWindowBinding(enabled);
    });

    ipcMain.handle("toggle-window-binding", () => {
      return windowManager.toggleWindowBinding();
    });

    ipcMain.handle("get-window-binding-status", () => {
      return windowManager.getWindowBindingStatus();
    });

    ipcMain.handle("get-window-stats", () => {
      return windowManager.getWindowStats();
    });

    ipcMain.handle("set-window-gap", (event, gap) => {
      return windowManager.setWindowGap(gap);
    });

    ipcMain.handle("move-bound-windows", (event, { deltaX, deltaY }) => {
      windowManager.moveBoundWindows(deltaX, deltaY);
      return windowManager.getWindowBindingStatus();
    });

    ipcMain.handle("test-gemini-connection", async () => {
      return await llmService.testConnection();
    });

    ipcMain.handle("run-gemini-diagnostics", async () => {
      try {
        const connectivity = await llmService.checkNetworkConnectivity();
        const apiTest = await llmService.testConnection();
        
        return {
          success: true,
          connectivity,
          apiTest,
          timestamp: new Date().toISOString()
        };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          timestamp: new Date().toISOString()
        };
      }
    });

    // Settings handlers
    ipcMain.handle("show-settings", () => {
      windowManager.showSettings();

      // Send current settings to the settings window
      const settingsWindow = windowManager.getWindow("settings");
      if (settingsWindow) {
        const currentSettings = this.getSettings();
        setTimeout(() => {
          settingsWindow.webContents.send("load-settings", currentSettings);
        }, 100);
      }

      return { success: true };
    });

    ipcMain.handle("get-settings", () => {
      return this.getSettings();
    });
    const resumeAction = operation => async (event, value) => {
      if (!this.isShortcutEditorSender(event.sender)) return { success: false, error: 'Resume settings are available in Settings.' };
      try { return { success: true, ...(await operation(value)) }; }
      catch (error) { return { success: false, error: error.message || 'The resume could not be updated.' }; }
    };
    ipcMain.handle('get-resume-settings', resumeAction(async () => {
      await this.resumeContext.getContext();
      return { resume: this.resumeContext.status() };
    }));
    ipcMain.handle('select-resume-file', resumeAction(async sourcePath => ({ resume: await this.resumeContext.select(sourcePath) })));
    ipcMain.handle('choose-resume-file', resumeAction(async () => {
      const selected = await this.resumeFilePicker.pick();
      if (selected.canceled || !selected.sourcePath) return { canceled: true, resume: this.resumeContext.status() };
      return { resume: await this.resumeContext.select(selected.sourcePath) };
    }));
    ipcMain.handle('refresh-resume-file', resumeAction(async () => ({ resume: await this.resumeContext.refresh() })));
    ipcMain.handle('clear-resume-file', resumeAction(async () => ({ resume: await this.resumeContext.clear() })));
    ipcMain.handle('get-resume-preview', resumeAction(async () => ({ text: this.resumeContext.preview() })));
    ipcMain.handle('get-project-settings', resumeAction(async () => { await this.projectContext.ready; return { state: this.projectContext.state() }; }));
    // Browse folder names inside the already-protected settings surface. This
    // never opens Explorer or a native dialog, and never reads file contents.
    ipcMain.handle('list-memory-folders', async (event, input = {}) => {
      if (!this.isShortcutEditorSender(event.sender)) {
        return { success: false, error: 'Folder memory is available in Settings.' };
      }
      try {
        return { success: true, ...(await listMemoryFolders(input)) };
      } catch (error) {
        return { success: false, error: error.message || 'The folder could not be opened.' };
      }
    });
    ipcMain.handle('prepare-project', resumeAction(input => this.projectContext.prepare(input)));
    ipcMain.handle('use-project', resumeAction(async input => ({ state: await this.projectContext.commit(input.jobId, input.excluded) })));
    ipcMain.handle('review-project', resumeAction(id => this.projectContext.review(id)));
    ipcMain.handle('project-file-excerpt', resumeAction(input => this.projectContext.excerpt(input.jobId, input.path)));
    ipcMain.handle('refresh-project', resumeAction(id => this.projectContext.refresh(id)));
    ipcMain.handle('cancel-project-index', resumeAction(async id => ({ state: await this.projectContext.cancel(id) })));
    ipcMain.handle('remove-project', resumeAction(async id => ({ state: await this.projectContext.remove(id) })));
    ipcMain.handle('enable-project', resumeAction(async input => ({ state: await this.projectContext.enabled(input.id, input.enabled) })));
    ipcMain.handle('refresh-project-session', resumeAction(async () => ({ state: await this.projectContext.refreshAll() })));
    ipcMain.on('preview-interface-transparency', (event, value) => {
      if (this.isShortcutEditorSender(event.sender)) this.previewInterfaceTransparency(value);
    });

    const getAnswerModels = async (event, options = {}) => {
      if (!this.isShortcutEditorSender(event.sender)) {
        return { available: false, models: [], error: "Model settings are available in the main settings panel." };
      }
      if (!this.answerService) {
        const selectedModel = this.answerProvider === 'opencode' ? this.openCodeModel : this.codexModel;
        return { available: false, provider: this.answerProvider, selectedModel, models: [], error: "The answer provider is starting. Try Refresh models in a moment." };
      }
      const provider = normalizeProvider(options && options.provider, this.answerProvider);
      return this.answerService.getModelCatalog({ provider, force: options && options.force === true });
    };
    ipcMain.handle("get-answer-models", getAnswerModels);
    // Compatibility for already-open renderers from older builds.
    ipcMain.handle("get-codex-models", getAnswerModels);

    ipcMain.handle("get-key-bindings", (event) => {
      if (!this.isShortcutEditorSender(event.sender)) {
        throw new Error("Key bindings can only be read from the protected main window.");
      }
      return this.getKeyBindingSnapshot();
    });

    ipcMain.handle("set-key-binding", (event, payload = {}) => {
      if (!this.isShortcutEditorSender(event.sender)) {
        return { success: false, code: "untrusted-sender", error: "Key bindings can only be changed from the main window." };
      }
      return this.setKeyBinding(payload.id, payload.accelerator);
    });

    ipcMain.handle("reset-key-bindings", (event) => {
      if (!this.isShortcutEditorSender(event.sender)) {
        return { success: false, code: "untrusted-sender", error: "Key bindings can only be reset from the main window." };
      }
      return this.resetKeyBindings();
    });

    ipcMain.handle("set-shortcut-capture-active", (event, active) => {
      if (!this.isShortcutEditorSender(event.sender)) {
        throw new Error("Shortcut capture can only run in the protected main window.");
      }
      return this.setShortcutCaptureActive(active);
    });

    // First-run onboarding status — renderer can query to know whether
    // to show the welcome banner / prompt for API-key entry.
    ipcMain.handle("get-first-run-status", () => {
      try {
        return this.firstRunManager.getStatus();
      } catch (e) {
        logger.warn("Failed to get first-run status", { error: e.message });
        return { needsOnboarding: false, error: e.message };
      }
    });

    ipcMain.handle("complete-first-run", async () => {
      try {
        this.firstRunManager.markCompleted();
        this.isFirstRun = false;
        // Reinitialize speech service with the latest persisted settings
        // so the mic button reflects the provider/command set during onboarding.
        speechService.initializeClient();
        this.speechAvailable = speechService.isAvailable
          ? speechService.isAvailable()
          : false;
        // Show the main overlay window now that onboarding is done
        // and API keys are configured.
        await windowManager.showMainWindow();
        // Broadcast speech availability so the mic button appears
        const { BrowserWindow } = require("electron");
        BrowserWindow.getAllWindows().forEach((win) => {
          if (!win.isDestroyed()) {
            win.webContents.send("speech-availability", { available: this.speechAvailable });
          }
        });
        return { success: true };
      } catch (e) {
        return { success: false, error: e.message };
      }
    });

    // External browsers are outside capture protection, so share-safe mode
    // blocks app-triggered browser surfaces entirely.
    ipcMain.handle("open-external", async (_event, url) => {
      logger.warn("Blocked external browser launch from protected app", {
        url: String(url || "").slice(0, 200),
      });
      return { ok: false, error: "External browser launch is disabled in share-safe mode." };
    });

    // Close the onboarding wizard window.
    ipcMain.handle("close-onboarding", () => {
      try {
        windowManager.closeOnboarding();
        return { success: true };
      } catch (e) {
        return { success: false, error: e.message };
      }
    });

    // Detect an installed Whisper CLI across common locations.
    ipcMain.handle("detect-whisper", async () => {
      try {
        const installer = this.getWhisperInstaller();
        return await installer.detect();
      } catch (e) {
        logger.warn("Whisper detection failed", { error: e.message });
        return { found: false, command: null, version: null, error: e.message };
      }
    });

    // Install Whisper. Streams progress lines back via `webContents.send`
    // so the renderer can paint them as they arrive.
    ipcMain.handle("install-whisper", async (event) => {
      try {
        const installer = this.getWhisperInstaller();
        const sender = event.sender;
        const result = await installer.install({
          onProgress: (line) => {
            try { sender.send("install-progress", line); } catch (_) { /* ignore */ }
          },
        });
        return result;
      } catch (e) {
        logger.error("Whisper install failed", { error: e.message });
        return { ok: false, command: null, message: e.message, logs: "" };
      }
    });

    // Download Whisper model. Streams progress lines back via `webContents.send`
    ipcMain.handle("download-whisper-model", async (event, modelName) => {
      try {
        const installer = this.getWhisperInstaller();
        const sender = event.sender;
        const result = await installer.downloadModel(modelName || 'small', {
          onProgress: (line) => {
            try { sender.send("install-progress", line); } catch (_) { /* ignore */ }
          },
        });
        return result;
      } catch (e) {
        logger.error("Whisper model download failed", { error: e.message });
        return { ok: false, message: e.message, path: null };
      }
    });

    ipcMain.handle("save-settings", (event, settings) => {
      if (settings && ['answerProvider', 'answerModel', 'openCodeKey', 'codexModel', 'codexReasoningEffort', 'codexSpeed', 'codexFollowUp'].some(key => Object.prototype.hasOwnProperty.call(settings, key)) &&
          !this.isShortcutEditorSender(event.sender)) {
        return { success: false, error: "Change models from the main settings panel." };
      }
      return this.saveSettings(settings);
    });

    ipcMain.handle("update-app-icon", (event, iconKey) => {
      return this.updateAppIcon(iconKey);
    });

    ipcMain.handle("update-active-skill", (event, skill) => {
      this.activeSkill = skill;
      windowManager.broadcastToAllWindows("skill-changed", { skill });
      return { success: true };
    });

    ipcMain.handle("restart-app-for-stealth", () => {
      // Force restart the app to ensure stealth name changes take effect
      const { app } = require("electron");
      app.relaunch();
      app.exit();
    });

    ipcMain.handle("close-window", (event) => {
      const webContents = event.sender;
      const window = windowManager.windows.forEach((win, type) => {
        if (win.webContents === webContents) {
          win.hide();
          return true;
        }
      });
      return { success: true };
    });

    ipcMain.handle("resize-chat-window", (event, request) => {
      const chat = windowManager.getWindow('chat');
      if (!chat || chat.isDestroyed() || event.sender !== chat.webContents) {
        return { success: false, error: 'Invalid sender' };
      }
      return windowManager.chatWindowLayout?.resize(request) || { success: false };
    });

    // Only the answer renderer can resize its own window.
    ipcMain.handle("expand-llm-window", (event, measurements) =>
      windowManager.resizeAnswerWindow(event.sender, measurements));
    ipcMain.handle("resize-llm-window-for-content", (event, measurements) =>
      windowManager.resizeAnswerWindow(event.sender, measurements));

    ipcMain.handle("kill-app-tree", event => {
      if (!this.isShortcutEditorSender(event.sender)) return { success: false, error: "Invalid sender" };
      return this.killApplicationTree();
    });

    ipcMain.handle("quit-app", () => {
      logger.info("Quit app requested via IPC");
      try {
        // Force quit the application
        const { app } = require("electron");

        // Close all windows first
        windowManager.destroyAllWindows();

        // Unregister shortcuts
        globalShortcut.unregisterAll();

        // Force quit
        app.quit();

        // If the above doesn't work, force exit
        setTimeout(() => {
          process.exit(0);
        }, 2000);
      } catch (error) {
        logger.error("Error during quit:", error);
        process.exit(1);
      }
    });

    // Handle close settings
    ipcMain.on("close-settings", () => {
      const settingsWindow = windowManager.getWindow("settings");
      if (settingsWindow) {
        settingsWindow.hide();
      }
    });

    // Handle save settings (synchronous)
    ipcMain.on("save-settings", (event, settings) => {
      if (settings && ['answerProvider', 'answerModel', 'openCodeKey', 'codexModel', 'codexReasoningEffort', 'codexSpeed', 'codexFollowUp'].some(key => Object.prototype.hasOwnProperty.call(settings, key)) &&
          !this.isShortcutEditorSender(event.sender)) return;
      this.saveSettings(settings);
    });

    // Handle update skill
    ipcMain.on("update-skill", (event, skill) => {
      this.activeSkill = skill;
      windowManager.broadcastToAllWindows("skill-updated", { skill });
    });

    // Handle quit app (alternative method)
    ipcMain.on("quit-app", () => {
      logger.info("Quit app requested via IPC (on method)");
      try {
        const { app } = require("electron");
        windowManager.destroyAllWindows();
        globalShortcut.unregisterAll();
        app.quit();
        setTimeout(() => process.exit(0), 1000);
      } catch (error) {
        logger.error("Error during quit (on method):", error);
        process.exit(1);
      }
    });
  }

  async toggleSpeechRecognition() {
    if (this.interviewCopilot) {
      try {
        if (!this.copilotPreflight || !this.copilotPreflight.ok) {
          this.copilotPreflight = await this.interviewCopilot.preflight();
        }
        if (!this.copilotPreflight.ok) {
          throw new Error(this.copilotPreflight.errors.join("; "));
        }
        const active = this.interviewCopilot.toggleListening();
        logger.info(`Interview listening ${active ? "started" : "stopped"}`);
      } catch (error) {
        logger.error("Could not toggle interview listening", { error: error.message });
        if (!this.zeroSurfaceMode) {
          windowManager.showLLMResponse(`Audio setup required: ${error.message}`, { error: true });
        }
      }
      return;
    }
    const isAvailable = typeof speechService.isAvailable === 'function' ? speechService.isAvailable() : !!speechService.getStatus?.().isInitialized;
    if (!isAvailable) {
      logger.warn("Speech recognition unavailable; toggle ignored");
      try {
        windowManager.broadcastToAllWindows("speech-status", { status: 'Speech recognition unavailable', available: false });
        windowManager.broadcastToAllWindows("speech-availability", { available: false });
      } catch (e) {}
      return;
    }
    const currentStatus = speechService.getStatus();
    if (currentStatus.isRecording) {
      try {
        speechService.stopRecording();
        logger.info("Speech recognition stopped via global shortcut");
      } catch (error) {
        logger.error("Error stopping speech recognition:", error);
      }
    } else {
      try {
        speechService.startRecording();
        windowManager.showChatWindow();
        logger.info("Speech recognition started via global shortcut");
      } catch (error) {
        logger.error("Error starting speech recognition:", error);
      }
    }
  }

  clearSessionMemory() {
    try {
      sessionManager.clear();
      if (this.interviewCopilot) {
        this.interviewCopilot.transcript.clear();
        this.interviewCopilot.clear();
      }
      windowManager.hideLLMResponse();
      windowManager.broadcastToAllWindows("session-cleared");
      logger.info("Session memory cleared via global shortcut");
    } catch (error) {
      logger.error("Error clearing session memory:", error);
    }
  }

  async answerCurrentQuestion() {
    if (!this.interviewCopilot) return;
    try {
      await this.interviewCopilot.answerCurrent();
    } catch (error) {
      logger.error("Manual answer failed", { error: error.message });
    }
  }

  handleUpArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (isInteractive) {
      // Interactive mode: Navigate to previous skill
      this.navigateSkill(-1);
    } else {
      // Non-interactive mode: Move window up
      windowManager.moveBoundWindows(0, -20);
    }
  }

  handleDownArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (isInteractive) {
      // Interactive mode: Navigate to next skill
      this.navigateSkill(1);
    } else {
      // Non-interactive mode: Move window down
      windowManager.moveBoundWindows(0, 20);
    }
  }

  handleLeftArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (!isInteractive) {
      // Non-interactive mode: Move window left
      windowManager.moveBoundWindows(-20, 0);
    }
    // Interactive mode: Left arrow does nothing
  }

  handleRightArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (!isInteractive) {
      // Non-interactive mode: Move window right
      windowManager.moveBoundWindows(20, 0);
    }
    // Interactive mode: Right arrow does nothing
  }

  navigateSkill(direction) {
    const availableSkills = [
      "dsa",
    ];

    const currentIndex = availableSkills.indexOf(this.activeSkill);
    if (currentIndex === -1) {
      logger.warn("Current skill not found in available skills", {
        currentSkill: this.activeSkill,
        availableSkills,
      });
      return;
    }

    // Calculate new index with wrapping
    let newIndex = currentIndex + direction;
    if (newIndex >= availableSkills.length) {
      newIndex = 0; // Wrap to beginning
    } else if (newIndex < 0) {
      newIndex = availableSkills.length - 1; // Wrap to end
    }

    const newSkill = availableSkills[newIndex];
    this.activeSkill = newSkill;

    // Update session manager with the new skill
    sessionManager.setActiveSkill(newSkill);

    logger.info("Skill navigated via global shortcut", {
      from: availableSkills[currentIndex],
      to: newSkill,
      direction: direction > 0 ? "down" : "up",
    });

    // Broadcast the skill change to all windows
    windowManager.broadcastToAllWindows("skill-updated", { skill: newSkill });
  }

  async triggerScreenshotOCR() {
    if (!this.isReady || !this.interviewCopilot || !this.codexService) {
      const error = "The answer service is still starting. Try the screenshot shortcut again in a moment.";
      logger.warn("Screenshot requested before the selected-model service was ready");
      this.broadcastOCRError(error);
      return { success: false, error };
    }
    // The toolbar button and its saved shortcut share the same selected-model
    // service as typed and spoken answers. Never fall back to another provider.
    return this.interviewCopilot.captureCurrentProblem();
  }

  async processWithLLM(text, sessionHistory) {
    try {
      // Add user input to session memory
      sessionManager.addUserInput(text, 'llm_input');

      // Check if current skill needs programming language context
      const skillsRequiringProgrammingLanguage = ['dsa'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(this.activeSkill);

      this._responseSeq = (this._responseSeq || 0) + 1;
      const messageId = `chat-${Date.now()}-${this._responseSeq}`;
      windowManager.broadcastToAllWindows("transcription-llm-response-start", {
        messageId,
        skill: this.activeSkill
      });
      windowManager.showLLMLoading();

      const llmResult = await llmService.processTextWithSkillStream(
        text,
        this.activeSkill,
        sessionHistory.recent,
        needsProgrammingLanguage ? this.codingLanguage : null,
        (delta) => {
          windowManager.broadcastToAllWindows("transcription-llm-response-chunk", {
            messageId,
            delta
          });
        }
      );
      llmResult.metadata = { ...llmResult.metadata, messageId };

      logger.info("LLM processing completed, showing response", {
        responseLength: llmResult.response.length,
        skill: this.activeSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        processingTime: llmResult.metadata.processingTime,
        responsePreview: llmResult.response.substring(0, 200) + "...",
      });

      // Add LLM response to session memory
      sessionManager.addModelResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
      });

      this.broadcastTranscriptionLLMResponse(llmResult);

      windowManager.showLLMResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
      });
    } catch (error) {
      logger.error("LLM processing failed", {
        error: error.message,
        skill: this.activeSkill,
      });

      windowManager.hideLLMResponse();
      sessionManager.addConversationEvent({
        role: 'system',
        content: `LLM processing failed: ${error.message}`,
        action: 'llm_error',
        metadata: {
          error: error.message,
          skill: this.activeSkill
        }
      });

      this.broadcastLLMError(error.message);
    }
  }

  /**
   * Buffer a transcribed fragment and (re)arm the coalesce debounce. Fragments
   * are shown in the UI immediately so speech feels live, but the LLM is only
   * asked once the speaker has actually paused — this is what stops one spoken
   * line from producing two separate, slow answers.
   */
  handleTranscriptionFragment(text) {
    const fragment = (text || "").trim();
    if (!fragment) {
      return;
    }

    // Route speech UI events according to the user's response-target setting.
    sessionManager.addUserInput(fragment, 'speech');
    this.sendToVoiceResponseWindows("transcription-received", { text: fragment });

    this._utteranceBuffer = this._utteranceBuffer
      ? `${this._utteranceBuffer} ${fragment}`
      : fragment;

    if (this._utteranceTimer) {
      clearTimeout(this._utteranceTimer);
      this._utteranceTimer = null;
    }

    // Manual capture emits one complete transcript after the user presses stop,
    // so no debounce/coalescing delay is needed.
    if (speechService.isManualCaptureMode()) {
      this.dispatchCoalescedUtterance();
      return;
    }

    this._utteranceTimer = setTimeout(() => {
      this._utteranceTimer = null;
      this.dispatchCoalescedUtterance();
    }, this._utteranceCoalesceMs);
  }

  /**
   * Send the coalesced utterance to the LLM. If a previous dispatch is still
   * running, leave the buffer intact and let that dispatch's completion pick it
   * up — so we never pile up overlapping requests for the same person talking.
   */
  async dispatchCoalescedUtterance() {
    if (this._utteranceDispatchInFlight) {
      return;
    }
    const combined = this._utteranceBuffer.trim();
    if (!combined) {
      return;
    }
    this._utteranceBuffer = "";
    this._utteranceDispatchInFlight = true;

    try {
      const sessionHistory = sessionManager.getOptimizedHistory();
      await this.processTranscriptionWithLLM(combined, sessionHistory);
    } catch (error) {
      logger.error("Failed to process transcription with LLM", {
        error: error.message,
        text: combined.substring(0, 100)
      });
    } finally {
      this._utteranceDispatchInFlight = false;
      // Anything that arrived while we were busy gets answered now.
      if (this._utteranceBuffer.trim()) {
        this.dispatchCoalescedUtterance();
      }
    }
  }

  async processTranscriptionWithLLM(text, sessionHistory) {
    // Hoisted so the catch block can tie a fallback answer to the same UI
    // bubble the streaming start event created; otherwise a total failure
    // leaves an empty streamed bubble stranded next to the fallback message.
    let messageId = null;
    try {
      // Validate input text
      if (!text || typeof text !== 'string' || text.trim().length === 0) {
        logger.warn("Skipping LLM processing for empty or invalid transcription", {
          textType: typeof text,
          textLength: text ? text.length : 0
        });
        return;
      }

      const cleanText = text.trim();
      if (cleanText.length < 2) {
        logger.debug("Skipping LLM processing for very short transcription", {
          text: cleanText
        });
        return;
      }

      logger.info("Processing transcription with intelligent LLM response", {
        skill: this.activeSkill,
        textLength: cleanText.length,
        textPreview: cleanText.substring(0, 100) + "..."
      });

      // Check if current skill needs programming language context
      const skillsRequiringProgrammingLanguage = ['dsa'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(this.activeSkill);

      // Stream the answer progressively to the configured speech target.
      // A unique messageId ties the start/chunk/final events to one bubble so
      // the UI never duplicates or interleaves concurrent responses.
      this._responseSeq = (this._responseSeq || 0) + 1;
      messageId = `tr-${Date.now()}-${this._responseSeq}`;
      this.sendToVoiceResponseWindows("transcription-llm-response-start", {
        messageId,
        skill: this.activeSkill
      });
      if (this.shouldShowVoiceOverlay()) {
        windowManager.showLLMLoading();
      }
      const llmResult = await llmService.processTranscriptionWithIntelligentResponseStream(
        cleanText,
        this.activeSkill,
        sessionHistory.recent,
        needsProgrammingLanguage ? this.codingLanguage : null,
        (delta) => {
          this.sendToVoiceResponseWindows("transcription-llm-response-chunk", {
            messageId,
            delta
          });
        }
      );
      llmResult.metadata = { ...llmResult.metadata, messageId };

      // Add LLM response to session memory
      sessionManager.addModelResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
        isTranscriptionResponse: true
      });

      this.sendTranscriptionLLMResponseToVoiceTargets(llmResult);
      if (this.shouldShowVoiceOverlay()) {
        windowManager.showLLMResponse(llmResult.response, {
          skill: this.activeSkill,
          processingTime: llmResult.metadata.processingTime,
          usedFallback: llmResult.metadata.usedFallback,
          isTranscriptionResponse: true
        });
      }

      logger.info("Transcription LLM response completed", {
        responseLength: llmResult.response.length,
        skill: this.activeSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        processingTime: llmResult.metadata.processingTime
      });

    } catch (error) {
      logger.error("Transcription LLM processing failed", {
        error: error.message,
        errorStack: error.stack,
        skill: this.activeSkill,
        text: text ? text.substring(0, 100) : 'undefined'
      });

      // Try to provide a fallback response
      try {
        const fallbackResult = llmService.generateIntelligentFallbackResponse(text, this.activeSkill);
        // Carry the streaming messageId so the target replaces the live
        // bubble instead of leaving it stuck and appending a duplicate.
        if (messageId) {
          fallbackResult.metadata = { ...fallbackResult.metadata, messageId };
        }

        sessionManager.addModelResponse(fallbackResult.response, {
          skill: this.activeSkill,
          processingTime: fallbackResult.metadata.processingTime,
          usedFallback: true,
          isTranscriptionResponse: true,
          fallbackReason: error.message
        });

        this.sendTranscriptionLLMResponseToVoiceTargets(fallbackResult);
        if (this.shouldShowVoiceOverlay()) {
          windowManager.showLLMResponse(fallbackResult.response, {
            skill: this.activeSkill,
            processingTime: fallbackResult.metadata.processingTime,
            usedFallback: true,
            isTranscriptionResponse: true
          });
        }
        logger.info("Used fallback response for transcription", {
          skill: this.activeSkill,
          fallbackResponse: fallbackResult.response
        });
        
      } catch (fallbackError) {
        logger.error("Fallback response also failed", {
          fallbackError: fallbackError.message
        });

        sessionManager.addConversationEvent({
          role: 'system',
          content: `Transcription LLM processing failed: ${error.message}`,
          action: 'transcription_llm_error',
          metadata: {
            error: error.message,
            skill: this.activeSkill
          }
        });
      }
    }
  }

  broadcastOCRSuccess(ocrResult) {
    windowManager.broadcastToAllWindows("ocr-completed", {
      text: ocrResult.text,
      metadata: ocrResult.metadata,
    });
  }

  broadcastOCRError(errorMessage) {
    windowManager.broadcastToAllWindows("ocr-error", {
      error: errorMessage,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastLLMSuccess(llmResult) {
    const broadcastData = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      skill: this.activeSkill, // Add the current active skill to the top level
    };

    logger.info("Broadcasting LLM success to all windows", {
      responseLength: llmResult.response.length,
      skill: this.activeSkill,
      dataKeys: Object.keys(broadcastData),
      responsePreview: llmResult.response.substring(0, 100) + "...",
    });

    windowManager.broadcastToAllWindows("llm-response", broadcastData);
  }

  broadcastLLMError(errorMessage) {
    windowManager.broadcastToAllWindows("llm-error", {
      error: errorMessage,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastTranscriptionLLMResponse(llmResult) {
    const broadcastData = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      messageId: llmResult.metadata && llmResult.metadata.messageId,
      skill: this.activeSkill,
      isTranscriptionResponse: true
    };

    logger.info("Broadcasting transcription LLM response to all windows", {
      responseLength: llmResult.response.length,
      skill: this.activeSkill,
      responsePreview: llmResult.response.substring(0, 100) + "..."
    });

    windowManager.broadcastToAllWindows("transcription-llm-response", broadcastData);
  }

  sendToChatWindow(channel, data) {
    const chatWindow = windowManager.getWindow("chat");
    if (!chatWindow || chatWindow.isDestroyed()) {
      logger.warn("Chat window unavailable for speech event", { channel });
      return;
    }
    chatWindow.webContents.send(channel, data);
  }

  getVoiceResponseTarget() {
    const configured = String(process.env.WHISPER_RESPONSE_TARGET || 'both').trim().toLowerCase();
    return ['chat', 'overlay', 'both'].includes(configured) ? configured : 'both';
  }

  shouldShowVoiceOverlay() {
    return ['overlay', 'both'].includes(this.getVoiceResponseTarget());
  }

  sendToVoiceResponseWindows(channel, data) {
    const target = this.getVoiceResponseTarget();
    if (target === 'chat' || target === 'both') {
      this.sendToChatWindow(channel, data);
    }
    if (target === 'overlay' || target === 'both') {
      const responseWindow = windowManager.getWindow("llmResponse");
      if (responseWindow && !responseWindow.isDestroyed()) {
        responseWindow.webContents.send(channel, data);
      }
    }
  }

  sendTranscriptionLLMResponseToVoiceTargets(llmResult) {
    const data = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      messageId: llmResult.metadata && llmResult.metadata.messageId,
      skill: this.activeSkill,
      isTranscriptionResponse: true
    };
    this.sendToVoiceResponseWindows("transcription-llm-response", data);
  }

  onWindowAllClosed() {
    if (this.zeroSurfaceMode) return;
    if (process.platform !== "darwin") {
      app.quit();
    }
  }

  onActivate() {
    if (this.zeroSurfaceMode || displaySafetyLatched) return;
    if (!this.isReady && !this.starting) {
      this.onAppReady();
    } else if (this.isReady) {
      // When app is activated, ensure windows appear on current desktop
      const mainWindow = windowManager.getWindow("main");
      if (mainWindow && mainWindow.isVisible()) {
        windowManager.showOnCurrentDesktop(mainWindow);
      }

      // Also handle other visible windows
      windowManager.windows.forEach((window, type) => {
        if (window.isVisible()) {
          windowManager.showOnCurrentDesktop(window);
        }
      });

      logger.debug("App activated - ensured windows appear on current desktop");
    }
  }

  onWillQuit() {
    this._isQuitting = true;
    if (app.isReady()) applyRecentDocumentPrivacy({ app, logger });
    if (this.rendererSafetyTimer) clearInterval(this.rendererSafetyTimer);
    this.rendererSafetyTimer = null;
    if (this.shortcutCaptureTimer) clearTimeout(this.shortcutCaptureTimer);
    this.shortcutCaptureTimer = null;
    if (this.shortcutRegistration) this.shortcutRegistration.dispose();
    this.shortcutRegistration = null;
    globalShortcut.unregisterAll();
    if (this.interviewCopilot) this.interviewCopilot.shutdown();
    speechService.shutdown();
    BrowserWindow.getAllWindows().forEach(window => {
      try { if (!window.isDestroyed()) window.hide(); } catch (_) { /* exiting */ }
    });
    windowManager.destroyAllWindows();
    this.stopWindowWatchdog();

    const sessionStats = sessionManager.getMemoryUsage();
    logger.info("Application shutting down", {
      sessionEvents: sessionStats.eventCount,
      sessionSize: sessionStats.approximateSize,
    });
  }

  getWhisperInstaller() {
    if (!this._whisperInstaller) {
      const WhisperInstaller = require("./src/core/whisper-installer");
      const { app } = require("electron");
      this._whisperInstaller = new WhisperInstaller({
        cwd: process.cwd(),
        dataDir: app.getPath("userData"),
        platform: process.platform,
      });
    }
    return this._whisperInstaller;
  }

  getSettings() {
    // Surface every value the settings UI can edit, reading the live source
    // of truth (process.env) so the UI shows exactly what the running app is
    // using. Empty strings are returned rather than skipped so the UI can
    // distinguish "unset" from "stale value from a previous load".
    return {
      codingLanguage: this.codingLanguage || "cpp",
      answerProvider: this.answerProvider,
      answerModel: this.answerProvider === 'opencode' ? this.openCodeModel : this.codexModel,
      codexModel: this.codexModel,
      openCodeModel: this.openCodeModel,
      openCodeConfigured: Boolean(process.env.OPENCODE_API_KEY && process.env.OPENCODE_API_KEY !== 'your-opencode-api-key-here'),
      codexReasoningEffort: this.codexReasoningEffort,
      codexSpeed: this.codexSpeed,
      codexFollowUp: this.codexFollowUp,
      activeSkill: this.activeSkill || "dsa",
      appIcon: this.appIcon || "terminal",
      selectedIcon: this.appIcon || "terminal",
      windowGap: windowManager.windowGap,
      shortcutMenuTransparency: this.shortcutMenuTransparency,

      speechProvider: speechService.provider || "whisper",
      azureKey: process.env.AZURE_SPEECH_KEY || "",
      azureRegion: process.env.AZURE_SPEECH_REGION || "",
      whisperCommand: process.env.WHISPER_COMMAND || "",
      whisperModel: process.env.WHISPER_MODEL || "small",
      whisperLanguage: process.env.WHISPER_LANGUAGE || "auto",
      whisperDevice: process.env.WHISPER_DEVICE || "auto",
      whisperCaptureMode: process.env.WHISPER_CAPTURE_MODE ||
        (process.env.WHISPER_MANUAL_CAPTURE === "true" ? "manual" : "vad"),
      whisperResponseTarget: process.env.WHISPER_RESPONSE_TARGET || "both",
      whisperSegmentMs: process.env.WHISPER_SEGMENT_MS || "4000",
      geminiKey: process.env.GEMINI_API_KEY || "",

      azureConfigured: !!process.env.AZURE_SPEECH_KEY && !!process.env.AZURE_SPEECH_REGION,
      speechAvailable: this.speechAvailable
    };
  }

  previewInterfaceTransparency(value) {
    const transparency = normalizeShortcutMenuTransparency(value, null);
    if (transparency === null) return { success: false };
    windowManager.broadcastToAllWindows('shortcut-menu-transparency-preview', { transparency });
    return { success: true, transparency };
  }

  saveSettings(settings) {
    try {
      settings = settings && typeof settings === "object" ? settings : {};
      const envUpdates = {};
      let pendingCodingLanguage = null;
      let pendingAnswerProvider = null;
      let pendingAnswerModel = null;
      let pendingOpenCodeKey = null;
      let pendingCodexModel = null;
      let pendingShortcutMenuTransparency = null;
      const previousAnswerProviderEnv = process.env.AI_PROVIDER;
      const previousOpenCodeModelEnv = process.env.OPENCODE_MODEL;
      const previousOpenCodeKeyEnv = process.env.OPENCODE_API_KEY;
      const previousCodexModelEnv = process.env.CODEX_MODEL;
      const previousCodingLanguageEnv = process.env.CODING_LANGUAGE;
      const previousShortcutMenuTransparencyEnv = process.env.SHORTCUT_MENU_TRANSPARENCY;
      const runtimeUpdates = {};
      let followUpUpdate = null;
      if (Object.hasOwn(settings, 'codexFollowUp')) {
        followUpUpdate = ModelRuntimeOptions.normalizeFollowUp(settings.codexFollowUp);
        if (!followUpUpdate) return { success: false, error: 'Choose valid follow-up model and reasoning settings.' };
        const value = JSON.stringify(followUpUpdate);
        runtimeUpdates.CODEX_FOLLOW_UP = { value, previous: process.env.CODEX_FOLLOW_UP };
        envUpdates.CODEX_FOLLOW_UP = value;
      }
      if (Object.hasOwn(settings, 'codexReasoningEffort')) {
        const value = ModelRuntimeOptions.normalizeEffort(settings.codexReasoningEffort);
        if (value === null) return { success: false, error: 'Choose a valid reasoning level.' };
        runtimeUpdates.CODEX_REASONING_EFFORT = { value, previous: process.env.CODEX_REASONING_EFFORT };
        envUpdates.CODEX_REASONING_EFFORT = value;
      }
      if (Object.hasOwn(settings, 'codexSpeed')) {
        const value = ModelRuntimeOptions.normalizeSpeed(settings.codexSpeed);
        if (value === null) return { success: false, error: 'Choose a valid speed mode.' };
        runtimeUpdates.CODEX_SPEED = { value, previous: process.env.CODEX_SPEED };
        envUpdates.CODEX_SPEED = value;
      }
      // ── In-memory updates + window broadcasts ──
      if (Object.hasOwn(settings, 'answerProvider')) {
        const provider = normalizeProvider(settings.answerProvider);
        if (!provider) return { success: false, error: 'Choose Codex or OpenCode Go as the answer provider.' };
        pendingAnswerProvider = provider;
        envUpdates.AI_PROVIDER = provider;
      }
      if (Object.hasOwn(settings, 'answerModel')) {
        const provider = pendingAnswerProvider || this.answerProvider;
        const model = provider === 'opencode'
          ? normalizeOpenCodeModel(settings.answerModel)
          : normalizeModel(settings.answerModel);
        if (model === null) return { success: false, error: 'Enter a valid model ID (letters, numbers, dots, hyphens, or slashes).' };
        pendingAnswerModel = { provider, model };
        envUpdates[provider === 'opencode' ? 'OPENCODE_MODEL' : 'CODEX_MODEL'] = model;
      }
      if (Object.hasOwn(settings, 'openCodeKey')) {
        const key = String(settings.openCodeKey || '').trim();
        if (key.length > 4096 || /[\r\n\0]/.test(key)) {
          return { success: false, error: 'The OpenCode API key is not valid.' };
        }
        pendingOpenCodeKey = key;
        envUpdates.OPENCODE_API_KEY = key;
      }
      if (Object.prototype.hasOwnProperty.call(settings, "codexModel")) {
        const model = normalizeModel(settings.codexModel);
        if (model === null) return { success: false, error: "Enter a valid model ID (letters, numbers, dots, hyphens, or slashes)." };
        pendingCodexModel = model;
        envUpdates.CODEX_MODEL = model;
      }
      if (Object.prototype.hasOwnProperty.call(settings, "codingLanguage")) {
        const codingLanguage = normalizeCodingLanguage(settings.codingLanguage, null);
        if (!codingLanguage) {
          return { success: false, error: "Unsupported coding language." };
        }
        pendingCodingLanguage = codingLanguage;
        envUpdates.CODING_LANGUAGE = codingLanguage;
      }
      if (Object.prototype.hasOwnProperty.call(settings, "shortcutMenuTransparency")) {
        const transparency = normalizeShortcutMenuTransparency(
          settings.shortcutMenuTransparency,
          null
        );
        if (transparency == null) {
          return { success: false, error: "Interface transparency must be between 5% and 35%." };
        }
        pendingShortcutMenuTransparency = transparency;
        envUpdates.SHORTCUT_MENU_TRANSPARENCY = String(transparency);
      }
      if (settings.activeSkill) {
        this.activeSkill = settings.activeSkill;
        windowManager.broadcastToAllWindows("skill-updated", {
          skill: settings.activeSkill,
        });
      }
      if (settings.appIcon) {
        this.appIcon = settings.appIcon;
      }
      if (settings.selectedIcon) {
        this.appIcon = settings.selectedIcon;
        this.updateAppIcon(settings.selectedIcon);
      }
      if (settings.windowGap !== undefined) {
        const gap = Number(settings.windowGap);
        if (Number.isFinite(gap)) windowManager.setWindowGap(gap);
      }

      // ── Persist provider / API-key fields back to .env ──
      // The settings UI is now the source of truth for these values.
      // Writing to .env ensures they survive app restarts and are picked
      // up the next time the app boots.
      if (settings.speechProvider === "azure" || settings.speechProvider === "whisper") {
        envUpdates.SPEECH_PROVIDER = settings.speechProvider;
      }
      if (settings.azureKey !== undefined) {
        envUpdates.AZURE_SPEECH_KEY = settings.azureKey;
      }
      if (settings.azureRegion !== undefined) {
        envUpdates.AZURE_SPEECH_REGION = settings.azureRegion;
      }
      if (settings.whisperCommand !== undefined) {
        envUpdates.WHISPER_COMMAND = settings.whisperCommand;
      }
      if (settings.whisperModel !== undefined) {
        envUpdates.WHISPER_MODEL = settings.whisperModel;
      }
      if (settings.whisperLanguage !== undefined) {
        envUpdates.WHISPER_LANGUAGE = settings.whisperLanguage;
      }
      if (["auto", "cpu", "cuda"].includes(settings.whisperDevice)) {
        envUpdates.WHISPER_DEVICE = settings.whisperDevice;
      }
      if (["manual", "vad"].includes(settings.whisperCaptureMode)) {
        envUpdates.WHISPER_CAPTURE_MODE = settings.whisperCaptureMode;
      }
      if (["chat", "overlay", "both"].includes(settings.whisperResponseTarget)) {
        envUpdates.WHISPER_RESPONSE_TARGET = settings.whisperResponseTarget;
      }
      if (settings.whisperSegmentMs !== undefined) {
        envUpdates.WHISPER_SEGMENT_MS = String(settings.whisperSegmentMs);
      }
      if (settings.geminiKey !== undefined) {
        envUpdates.GEMINI_API_KEY = settings.geminiKey;
      }

      // Capture the previous whisper command BEFORE persisting — persistEnvUpdates
      // mutates process.env in place, so comparing afterwards would always read
      // equal and skip the speech re-init below (the exact stale-mic-after-install
      // bug the re-init guards against).
      const prevWhisperCommand = process.env.WHISPER_COMMAND || '';

      const persistedKeys = this.persistEnvUpdates(envUpdates);
      const answerProviderSaveFailed = pendingAnswerProvider !== null && !persistedKeys.includes('AI_PROVIDER');
      const answerModelEnvKey = pendingAnswerModel && (pendingAnswerModel.provider === 'opencode' ? 'OPENCODE_MODEL' : 'CODEX_MODEL');
      const answerModelSaveFailed = Boolean(answerModelEnvKey && !persistedKeys.includes(answerModelEnvKey));
      const openCodeKeySaveFailed = pendingOpenCodeKey !== null && !persistedKeys.includes('OPENCODE_API_KEY');
      const modelSaveFailed = pendingCodexModel !== null && !persistedKeys.includes("CODEX_MODEL");
      const runtimeSaveFailed = Object.keys(runtimeUpdates).some(key => !persistedKeys.includes(key));
      const codingLanguageSaveFailed = pendingCodingLanguage &&
        !persistedKeys.includes("CODING_LANGUAGE");
      const menuTransparencySaveFailed = pendingShortcutMenuTransparency != null &&
        !persistedKeys.includes("SHORTCUT_MENU_TRANSPARENCY");
      if (answerProviderSaveFailed || answerModelSaveFailed || openCodeKeySaveFailed || modelSaveFailed || runtimeSaveFailed || codingLanguageSaveFailed || menuTransparencySaveFailed) {
        for (const [key, update] of Object.entries(runtimeUpdates)) {
          if (update.previous === undefined) delete process.env[key]; else process.env[key] = update.previous;
        }
        if (pendingCodexModel !== null) {
          if (previousCodexModelEnv === undefined) delete process.env.CODEX_MODEL;
          else process.env.CODEX_MODEL = previousCodexModelEnv;
        }
        if (pendingAnswerProvider !== null) {
          if (previousAnswerProviderEnv === undefined) delete process.env.AI_PROVIDER;
          else process.env.AI_PROVIDER = previousAnswerProviderEnv;
        }
        if (pendingAnswerModel?.provider === 'opencode') {
          if (previousOpenCodeModelEnv === undefined) delete process.env.OPENCODE_MODEL;
          else process.env.OPENCODE_MODEL = previousOpenCodeModelEnv;
        }
        if (pendingAnswerModel?.provider === 'codex' && pendingCodexModel === null) {
          if (previousCodexModelEnv === undefined) delete process.env.CODEX_MODEL;
          else process.env.CODEX_MODEL = previousCodexModelEnv;
        }
        if (pendingOpenCodeKey !== null) {
          if (previousOpenCodeKeyEnv === undefined) delete process.env.OPENCODE_API_KEY;
          else process.env.OPENCODE_API_KEY = previousOpenCodeKeyEnv;
        }
        if (pendingCodingLanguage) {
          if (previousCodingLanguageEnv === undefined) delete process.env.CODING_LANGUAGE;
          else process.env.CODING_LANGUAGE = previousCodingLanguageEnv;
        }
        if (pendingShortcutMenuTransparency != null) {
          if (previousShortcutMenuTransparencyEnv === undefined) delete process.env.SHORTCUT_MENU_TRANSPARENCY;
          else process.env.SHORTCUT_MENU_TRANSPARENCY = previousShortcutMenuTransparencyEnv;
        }
        return {
          success: false,
          error: answerProviderSaveFailed || answerModelSaveFailed || openCodeKeySaveFailed
            ? 'The answer provider settings could not be saved.'
            : modelSaveFailed || runtimeSaveFailed ? "The model and speed choices could not be saved." : codingLanguageSaveFailed
            ? "The coding language could not be saved."
            : "The interface transparency could not be saved.",
        };
      }
      if (pendingCodingLanguage) {
        this.codingLanguage = pendingCodingLanguage;
        windowManager.broadcastToAllWindows("coding-language-changed", {
          language: pendingCodingLanguage,
        });
      }
      if (pendingAnswerModel) {
        if (pendingAnswerModel.provider === 'opencode') {
          this.openCodeModel = this.openCodeService
            ? this.openCodeService.setModel(pendingAnswerModel.model)
            : (pendingAnswerModel.model || DEFAULT_OPEN_CODE_MODEL);
        } else {
          this.codexModel = pendingAnswerModel.model;
          this.codexService?.setModel(pendingAnswerModel.model);
        }
      }
      if (pendingCodexModel !== null) {
        this.codexModel = pendingCodexModel;
        if (this.codexService) this.codexService.setModel(pendingCodexModel);
      }
      if (pendingOpenCodeKey !== null) this.openCodeService?.updateApiKey?.(pendingOpenCodeKey);
      if (pendingAnswerProvider !== null) {
        this.answerProvider = pendingAnswerProvider;
        this.answerService?.setProvider(pendingAnswerProvider);
      }
      if (runtimeUpdates.CODEX_REASONING_EFFORT) this.codexReasoningEffort = runtimeUpdates.CODEX_REASONING_EFFORT.value;
      if (runtimeUpdates.CODEX_SPEED) this.codexSpeed = runtimeUpdates.CODEX_SPEED.value;
      if (followUpUpdate) { this.codexFollowUp = followUpUpdate; this.codexService?.setFollowUp(followUpUpdate); }
      if (Object.keys(runtimeUpdates).length) this.codexService?.setRuntimeOptions({ reasoningEffort: this.codexReasoningEffort, speed: this.codexSpeed });
      if (pendingAnswerProvider !== null || pendingAnswerModel || pendingOpenCodeKey !== null || pendingCodexModel !== null || Object.keys(runtimeUpdates).length) {
        const payload = {
          provider: this.answerProvider,
          model: this.answerProvider === 'opencode' ? this.openCodeModel : this.codexModel,
          openCodeConfigured: Boolean(process.env.OPENCODE_API_KEY && process.env.OPENCODE_API_KEY !== 'your-opencode-api-key-here'),
          reasoningEffort: this.codexReasoningEffort || '',
          speed: this.codexSpeed || '',
          followUp: this.codexFollowUp,
        };
        windowManager.broadcastToAllWindows('answer-model-changed', payload);
        windowManager.broadcastToAllWindows('codex-model-changed', payload);
      }
      if (pendingShortcutMenuTransparency != null) {
        this.shortcutMenuTransparency = pendingShortcutMenuTransparency;
        windowManager.broadcastToAllWindows("shortcut-menu-transparency-changed", {
          transparency: pendingShortcutMenuTransparency,
        });
      }

      // If the Gemini key was just saved, reinitialize the LLM service
      // so the new client picks up the key. Without this, the test-
      // connection button in the onboarding wizard fails with
      // "Service not initialized" because the client was first created
      // at app startup, before any key was set.
      if (settings.geminiKey !== undefined && envUpdates.GEMINI_API_KEY !== undefined) {
        try {
          llmService.initializeClient();
          logger.info("LLM service reinitialized after Gemini key update");
        } catch (e) {
          logger.warn("Failed to reinitialize LLM service after Gemini key update", {
            error: e.message
          });
        }
      }

      // Reinitialize speech service when provider OR whisper command
      // changes. Without the second check, the install flow (which
      // writes a new whisperCommand after install but keeps the same
      // provider) would leave the speech service pointing at a stale
      // (or non-existent) binary, and the main overlay's mic button
      // would stay hidden / non-functional.
      const providerChanged = settings.speechProvider && speechService.provider !== settings.speechProvider;
      const whisperCommandChanged = settings.whisperCommand !== undefined &&
        prevWhisperCommand !== String(settings.whisperCommand || '');
      if (providerChanged || whisperCommandChanged) {
        try {
          speechService.initializeClient();
          this.speechAvailable = speechService.isAvailable
            ? speechService.isAvailable()
            : false;
          // Broadcast so any open window (settings, overlay, chat)
          // can react immediately — especially the main overlay's
          // mic button, which queries availability on load.
          const { BrowserWindow } = require("electron");
          BrowserWindow.getAllWindows().forEach((win) => {
            if (!win.isDestroyed()) {
              win.webContents.send("speech-availability", { available: this.speechAvailable });
            }
          });
          logger.info('Speech service reinitialized after settings change', {
            providerChanged,
            whisperCommandChanged,
            speechAvailable: this.speechAvailable,
          });
        } catch (e) {
          logger.warn("Failed to reinitialize speech service after settings change", {
            error: e.message
          });
        }
      }

      logger.info("Settings saved successfully", {
        changedKeys: Object.keys(settings),
        persistedEnvKeys: persistedKeys
      });
      return {
        success: true,
        persistedEnvKeys: persistedKeys,
        answerProvider: this.answerProvider,
        answerModel: this.answerProvider === 'opencode' ? this.openCodeModel : this.codexModel,
        openCodeConfigured: Boolean(process.env.OPENCODE_API_KEY && process.env.OPENCODE_API_KEY !== 'your-opencode-api-key-here'),
      };
    } catch (error) {
      logger.error("Failed to save settings", { error: error.message });
      return { success: false, error: error.message };
    }
  }

  persistSettings(settings) {
    // You can extend this to save to a file or database
    // For now, we'll just keep them in memory
    logger.debug("Settings persisted", settings);
  }

  /**
   * Write key=value pairs to the project's .env file. Existing keys are
   * replaced in-place; new keys are appended. Comments and unrelated lines
   * are preserved. Uses an atomic write (temp file + rename) so a crash
   * mid-write cannot corrupt .env.
   *
   * @param {Object<string, string>} updates - keys to upsert
   * @returns {string[]} keys that were actually persisted
   */
  persistEnvUpdates(updates) {
    if (!updates || typeof updates !== "object") return [];
    const keys = Object.keys(updates);
    if (keys.length === 0) return [];

    const fs = require("fs");
    // Single source of truth — the same file dotenv loaded at startup and that
    // FirstRunManager reads/writes (userData in packaged builds, project .env
    // in dev). Writing to process.cwd() here would silently diverge.
    const envPath = ENV_PATH;

    let existing = "";
    try {
      existing = fs.readFileSync(envPath, "utf8");
    } catch (_) {
      // .env doesn't exist yet — we'll create one from scratch
      existing = "";
    }

    const existingLines = existing.length > 0 ? existing.split(/\r?\n/) : [];
    const updated = new Set();
    const outLines = [];

    for (const line of existingLines) {
      // Match "KEY=" (with optional whitespace) but skip comment lines
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
      if (m && Object.prototype.hasOwnProperty.call(updates, m[1])) {
        const key = m[1];
        outLines.push(`${key}=${formatEnvValue(updates[key])}`);
        updated.add(key);
      } else {
        outLines.push(line);
      }
    }

    // Append any keys that weren't already present
    for (const key of keys) {
      if (!updated.has(key)) {
        outLines.push(`${key}=${formatEnvValue(updates[key])}`);
        updated.add(key);
      }
    }

    // Update process.env so the running app picks up the new values
    // immediately (and so the settings UI reads the same source of truth).
    for (const key of keys) {
      process.env[key] = String(updates[key]);
    }

    const newContent = outLines.join("\n");
    try {
      const tmpPath = envPath + ".tmp";
      fs.writeFileSync(tmpPath, newContent, "utf8");
      fs.renameSync(tmpPath, envPath);
    } catch (e) {
      logger.error("Failed to persist .env updates", {
        error: e.message,
        keys
      });
      return [];
    }

    logger.info("Persisted .env updates", { keys: Array.from(updated) });
    return Array.from(updated);
  }

  updateAppIcon(iconKey) {
    try {
      const { app } = require("electron");
      const path = require("path");
      const fs = require("fs");

      // Icon mapping for available icons in assests/icons folder
      const iconPaths = {
        terminal: "assests/icons/core-temp-helper.png",
        activity: "assests/icons/core-temp-helper.png",
        settings: "assests/icons/core-temp-helper.png",
      };

      // App name mapping for stealth mode
      const appNames = {
        terminal: "Core Temp Helper",
        activity: "Core Temp Helper",
        settings: "Core Temp Helper",
      };

      const iconPath = iconPaths[iconKey];
      const appName = appNames[iconKey];

      if (!iconPath) {
        logger.error("Invalid icon key", { iconKey });
        return { success: false, error: "Invalid icon key" };
      }

      const fullIconPath = path.resolve(__dirname, iconPath);

      if (!fs.existsSync(fullIconPath)) {
        logger.error("Icon file not found", {
          iconKey,
          iconPath: fullIconPath,
        });
        return { success: false, error: "Icon file not found" };
      }

      // Set app icon for dock/taskbar
      if (process.platform === "darwin") {
        // macOS - update dock icon (only if dock is available)
        if (app.dock) {
          app.dock.setIcon(fullIconPath);

          // Force dock refresh with multiple attempts
          const retryDockIcon = () => {
            try { app.dock.setIcon(fullIconPath); } catch (_) { /* dock may not exist */ }
          };
          setTimeout(retryDockIcon, 100);
          setTimeout(retryDockIcon, 500);
        }
      } else {
        // Windows/Linux - update window icons
        windowManager.windows.forEach((window, type) => {
          if (window && !window.isDestroyed()) {
            window.setIcon(fullIconPath);
          }
        });
      }

      // Update app name for stealth mode
      this.updateAppName(appName, iconKey);

      logger.info("App icon and name updated successfully", {
        iconKey,
        appName,
        iconPath: fullIconPath,
        platform: process.platform,
        fileExists: fs.existsSync(fullIconPath),
      });

      this.appIcon = iconKey;
      return { success: true };
    } catch (error) {
      logger.error("Failed to update app icon", {
        error: error.message,
        stack: error.stack,
      });
      return { success: false, error: error.message };
    }
  }

  updateAppName(appName, iconKey) {
    try {
      const { app } = require("electron");

      // Force update process title for Activity Monitor stealth - CRITICAL
      process.title = appName;

      // Set app name in dock (macOS) - this affects the dock and Activity Monitor
      if (process.platform === "darwin") {
        // Multiple attempts to ensure the name sticks
        app.setName(appName);

        // Clear dock badge and reset
        if (app.dock) {
          app.dock.setBadge("");
          // Force dock refresh
          setTimeout(() => {
            app.dock.setIcon(
              require("path").resolve(__dirname, "assests/icons/core-temp-helper.png")
            );
          }, 50);
        }
      }

      // Keep the Windows history policy and app identity stable across icon changes.
      if (process.platform === "win32") {
        applyRecentDocumentPrivacy({ app, logger });
      }

      // Update all window titles to match the new app name
      const windows = windowManager.windows;
      windows.forEach((window, type) => {
        if (window && !window.isDestroyed()) {
          // Use stealth name for all windows
          const stealthTitle = appName.trim();
          window.setTitle(stealthTitle);
        }
      });

      // Multiple force refreshes with increasing delays
      const refreshTimes = [50, 100, 200, 500];
      refreshTimes.forEach((delay) => {
        setTimeout(() => {
          process.title = appName;
          if (process.platform === "darwin") {
            app.setName(appName);
            // Force update bundle display name
            if (app.getName() !== appName) {
              app.setName(appName);
            }
          }
        }, delay);
      });

      logger.info("App name updated for stealth mode", {
        appName,
        processTitle: process.title,
        appGetName: app.getName(),
        iconKey,
        platform: process.platform,
      });
    } catch (error) {
      logger.error("Failed to update app name", { error: error.message });
    }
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
bootTrace("single-instance-lock", { acquired: gotSingleInstanceLock });

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  const controller = new ApplicationController();
  app.on("second-instance", (_event, argv) => controller.handleSecondInstance(argv));
}
