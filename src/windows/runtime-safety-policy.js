'use strict';

const DEFAULT_RENDERER_HEARTBEAT_TIMEOUT_MS = 2500;

function staleTimestamp(timestamp, now, timeoutMs) {
  return !Number.isFinite(timestamp) || now - timestamp > timeoutMs;
}

function evaluateRendererHeartbeat(
  heartbeat,
  now,
  timeoutMs = DEFAULT_RENDERER_HEARTBEAT_TIMEOUT_MS
) {
  const current = heartbeat && typeof heartbeat === 'object' ? heartbeat : {};
  const effectiveNow = Number.isFinite(now) ? now : 0;
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_RENDERER_HEARTBEAT_TIMEOUT_MS;
  const timerStale = staleTimestamp(current.timer, effectiveNow, effectiveTimeout);
  const rafStale = staleTimestamp(current.raf, effectiveNow, effectiveTimeout);
  return {
    // Zoom, DWM occlusion, and hidden BrowserWindows may pause rAF while the
    // renderer's event loop remains healthy. A true renderer hang stops both.
    stale: timerStale && rafStale,
    timerStale,
    rafStale,
  };
}

function refreshRendererHeartbeat(heartbeat, now) {
  const timestamp = Number.isFinite(now) ? now : 0;
  return {
    ...(heartbeat && typeof heartbeat === 'object' ? heartbeat : {}),
    timer: timestamp,
    raf: timestamp,
    visibleSince: timestamp,
  };
}

function shouldFailClosedForChildProcess(details = {}) {
  const type = String(details.type || '').trim().toLowerCase();
  const reason = String(details.reason || '').trim().toLowerCase();
  const recoverableHelper = type === 'utility' || type === 'gpu';
  const normalChurn = reason === 'clean-exit' || reason === 'killed';
  return !(recoverableHelper && normalChurn);
}

module.exports = {
  DEFAULT_RENDERER_HEARTBEAT_TIMEOUT_MS,
  evaluateRendererHeartbeat,
  refreshRendererHeartbeat,
  shouldFailClosedForChildProcess,
};
