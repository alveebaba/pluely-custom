'use strict';

const DEFAULT_COMPOSITOR_REFRESH_MS = 34;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Serial capture transaction:
 *   snapshot/hide assistant windows -> wait for DWM -> capture one monitor ->
 *   overwrite current PNG -> restore only prior visibility/focus.
 */
class CaptureTransaction {
  constructor(options = {}) {
    if (!options.windowRegistry) throw new TypeError('windowRegistry is required');
    if (!options.monitorCapture) throw new TypeError('monitorCapture is required');
    if (!options.screenshotStore) throw new TypeError('screenshotStore is required');
    this._windows = options.windowRegistry;
    this._capture = options.monitorCapture;
    this._store = options.screenshotStore;
    this._wait = options.wait || delay;
    this._refreshMs = Number.isFinite(options.compositorRefreshMs)
      ? options.compositorRefreshMs
      : DEFAULT_COMPOSITOR_REFRESH_MS;
    this._inFlight = null;
  }

  get isCapturing() {
    return Boolean(this._inFlight);
  }

  run(options = {}) {
    if (this._inFlight) return this._inFlight;
    this._inFlight = this._run(options).finally(() => {
      this._inFlight = null;
    });
    return this._inFlight;
  }

  async _run(options) {
    const startedAt = Date.now();
    const snapshot = this._windows.hideAllForCapture();
    let exclusionDiagnostics = null;
    try {
      await this._wait(this._refreshMs);
      exclusionDiagnostics = this._windows.captureExclusionDiagnostics(snapshot);
      if (!exclusionDiagnostics.allAssistantWindowsHiddenAtCapture) {
        throw new Error('One or more assistant windows remained visible before capture');
      }

      const capture = await this._capture.capture(options);
      const screenshotPath = await this._store.save(capture.imageBuffer);
      return {
        ...capture,
        screenshotPath,
        diagnostics: {
          reason: options.reason || 'manual',
          elapsedMs: Date.now() - startedAt,
          compositorRefreshWaitMs: this._refreshMs,
          assistantWindowExclusion: exclusionDiagnostics,
          monitorCapture: capture.diagnostics,
          verificationRequired: true,
        },
      };
    } finally {
      this._windows.restoreAfterCapture(snapshot);
    }
  }

  clearCurrentScreenshot() {
    return this._store.clear();
  }
}

module.exports = {
  CaptureTransaction,
  DEFAULT_COMPOSITOR_REFRESH_MS,
  delay,
};
