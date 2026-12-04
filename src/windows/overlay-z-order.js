'use strict';

// Setting an already-topmost HWND topmost again raises it above its siblings.
// Protection checks must observe the existing band instead of rotating windows.
function ensureOverlayZOrder(window, platform = process.platform) {
  if (!window || window.isDestroyed()) return false;
  try {
    if (window.isAlwaysOnTop()) return true;
    if (platform === 'win32') window.setAlwaysOnTop(true, 'screen-saver', 1);
    else window.setAlwaysOnTop(true);
    return window.isAlwaysOnTop();
  } catch (_) { return false; }
}

module.exports = { ensureOverlayZOrder };
