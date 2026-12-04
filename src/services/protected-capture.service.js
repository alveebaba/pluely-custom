const {
  ActiveMonitorSelector,
  CaptureTransaction,
  CurrentScreenshotStore,
  PngMonitorCapture,
} = require("../windows");

class ProtectedCaptureService {
  constructor({ transaction }) {
    if (!transaction) throw new TypeError("A capture transaction is required");
    this.transaction = transaction;
    this.lastDiagnostics = null;
  }

  static create({ electron, windowManager, screenshotDirectory, getFocusedWindowBounds } = {}) {
    if (!electron || !windowManager) {
      throw new TypeError("Electron and the window manager are required");
    }
    const registry = windowManager.getProtectedWindowRegistry();
    const selector = new ActiveMonitorSelector({
      screen: electron.screen,
      BrowserWindow: electron.BrowserWindow,
      getFocusedWindowBounds,
    });
    const monitorCapture = new PngMonitorCapture({
      desktopCapturer: electron.desktopCapturer,
      selector,
    });
    const screenshotStore = new CurrentScreenshotStore({ directory: screenshotDirectory });
    const transaction = new CaptureTransaction({
      windowRegistry: registry,
      monitorCapture,
      screenshotStore,
    });
    return new ProtectedCaptureService({ transaction });
  }

  async captureActiveMonitor(options = {}) {
    const result = await this.transaction.run(options);
    this.lastDiagnostics = result.diagnostics;
    return {
      ...result,
      path: result.screenshotPath,
      imagePath: result.screenshotPath,
    };
  }

  async dispose() {
    await this.transaction.clearCurrentScreenshot();
  }

  diagnostics() {
    return this.lastDiagnostics;
  }
}

module.exports = ProtectedCaptureService;

