'use strict';

function isFiniteRect(bounds) {
  return Boolean(bounds) && ['x', 'y', 'width', 'height'].every((key) =>
    Number.isFinite(bounds[key])) && bounds.width > 0 && bounds.height > 0;
}

function isFinitePoint(point) {
  return Boolean(point) && Number.isFinite(point.x) && Number.isFinite(point.y);
}

function serializeDisplay(display) {
  if (!display) return null;
  return {
    id: display.id,
    bounds: display.bounds,
    size: display.size,
    scaleFactor: display.scaleFactor || 1,
    rotation: display.rotation || 0,
  };
}

/** Selects exactly one display, preferring a focused window and then cursor. */
class ActiveMonitorSelector {
  constructor(options = {}) {
    this._screen = options.screen || null;
    this._BrowserWindow = options.BrowserWindow || null;
    this._getFocusedWindowBounds = options.getFocusedWindowBounds || null;
  }

  _electron() {
    if (!this._screen || !this._BrowserWindow) {
      const electron = require('electron');
      this._screen = this._screen || electron.screen;
      this._BrowserWindow = this._BrowserWindow || electron.BrowserWindow;
    }
  }

  _focusedBounds(explicitBounds) {
    if (isFiniteRect(explicitBounds)) return explicitBounds;
    if (this._getFocusedWindowBounds) {
      const nativeBounds = this._getFocusedWindowBounds();
      if (isFiniteRect(nativeBounds)) return nativeBounds;
    }
    const focused = this._BrowserWindow &&
      typeof this._BrowserWindow.getFocusedWindow === 'function'
      ? this._BrowserWindow.getFocusedWindow()
      : null;
    if (focused &&
        (typeof focused.isDestroyed !== 'function' || !focused.isDestroyed()) &&
        typeof focused.getBounds === 'function') {
      const bounds = focused.getBounds();
      if (isFiniteRect(bounds)) return bounds;
    }
    return null;
  }

  select(options = {}) {
    this._electron();
    const displays = this._screen.getAllDisplays();
    if (!Array.isArray(displays) || displays.length === 0) {
      throw new Error('No displays are available');
    }

    if (options.displayId !== undefined && options.displayId !== null) {
      const selected = displays.find((display) => String(display.id) === String(options.displayId));
      if (selected) return { display: selected, reason: 'explicit-display' };
    }

    const focusedBounds = this._focusedBounds(options.focusedBounds);
    if (focusedBounds && typeof this._screen.getDisplayMatching === 'function') {
      const selected = this._screen.getDisplayMatching(focusedBounds);
      if (selected) {
        return {
          display: selected,
          reason: 'focused-window',
          focusedBounds,
        };
      }
    }

    const cursorPoint = isFinitePoint(options.cursorPoint)
      ? options.cursorPoint
      : this._screen.getCursorScreenPoint();
    if (isFinitePoint(cursorPoint) && typeof this._screen.getDisplayNearestPoint === 'function') {
      const selected = this._screen.getDisplayNearestPoint(cursorPoint);
      if (selected) {
        return {
          display: selected,
          reason: 'cursor',
          cursorPoint,
        };
      }
    }

    return {
      display: this._screen.getPrimaryDisplay() || displays[0],
      reason: 'primary-fallback',
    };
  }

  describe(options = {}) {
    const selection = this.select(options);
    return {
      ...selection,
      display: serializeDisplay(selection.display),
    };
  }
}

module.exports = {
  ActiveMonitorSelector,
  isFinitePoint,
  isFiniteRect,
  serializeDisplay,
};
