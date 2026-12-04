'use strict';

const path = require('path');
let nativeGuard = null;

function protectWindowFocus(window, platform = process.platform) {
  if (platform !== 'win32') return true;
  // Plain Node test doubles do not expose an actual native HWND.
  if (typeof window.getNativeWindowHandle !== 'function') {
    window.setFocusable(false);
    return true;
  }
  if (!nativeGuard) nativeGuard = require(path.resolve(__dirname, '../../native/core-temp-helper-focus.node'));
  // The native guard also sets and verifies capture exclusion while the HWND
  // is still hidden, before Electron's visibility lifecycle can expose it.
  return nativeGuard.protectWindow(window.getNativeWindowHandle());
}

module.exports = { protectWindowFocus };
