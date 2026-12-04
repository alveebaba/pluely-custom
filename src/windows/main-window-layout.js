'use strict';

const fs = require('fs');
const path = require('path');

function validPosition(value) {
  return value && Number.isFinite(value.x) && Number.isFinite(value.y) &&
    Math.abs(value.x) < 100000 && Math.abs(value.y) < 100000;
}

function clampPosition(position, size, workArea) {
  return {
    x: Math.round(Math.max(workArea.x, Math.min(position.x, workArea.x + Math.max(0, workArea.width - size.width)))),
    y: Math.round(Math.max(workArea.y, Math.min(position.y, workArea.y + Math.max(0, workArea.height - size.height)))),
  };
}

// Owns the preferred *toolbar* position, separate from temporary menu bounds.
// Coordinates are Electron DIPs, so Windows display scaling is handled once.
class MainWindowLayout {
  constructor({ filePath, screen, logger = null, fsImpl = fs }) {
    this.filePath = filePath;
    this.screen = screen;
    this.logger = logger;
    this.fs = fsImpl;
    this.anchor = null;
    this.expectedPosition = null;
    this.window = null;
    this.adjusting = false;
    this.pendingSave = null;
    this.saveTimer = null;
    this.lastRequest = null;
    this.autoCenter = false;
  }

  load() {
    try {
      const saved = JSON.parse(this.fs.readFileSync(this.filePath, 'utf8'));
      if (saved.version === 1 && validPosition(saved)) return saved;
    } catch (_) { /* Missing or corrupt preferences use the normal starting point. */ }
    return null;
  }

  displayFor(position) {
    const displays = this.screen.getAllDisplays();
    return displays.find(display => String(display.id) === String(position.displayId)) ||
      displays.find(display => {
        const area = display.workArea || display.bounds;
        return position.x >= area.x && position.x < area.x + area.width &&
          position.y >= area.y && position.y < area.y + area.height;
      }) || this.screen.getPrimaryDisplay();
  }

  attach(window, fallback) {
    this.window = window;
    const saved = this.load();
    this.autoCenter = !saved && fallback.centered === true;
    const display = this.displayFor(saved || fallback);
    const area = display.workArea || display.bounds;
    let desired = saved || fallback;
    if (this.autoCenter) desired = { x: area.x + (area.width - window.getBounds().width) / 2, y: area.y + 48 };
    if (saved && String(display.id) === String(saved.displayId) && validPosition(saved.workArea)) {
      desired = { x: area.x + saved.x - saved.workArea.x, y: area.y + saved.y - saved.workArea.y };
    }
    this.anchor = { x: desired.x, y: desired.y, displayId: display.id };
    const position = clampPosition(this.anchor, window.getBounds(), area);
    this.adjusting = true;
    try { this.setPosition(position); } finally { this.adjusting = false; }
    this.onMove = () => this.handleMove();
    window.on('move', this.onMove);
    window.on('moved', this.onMove);
    window.once('closed', () => this.dispose());
  }

  setPosition(position) {
    this.expectedPosition = { x: position.x, y: position.y };
    const bounds = this.window.getBounds();
    if (bounds.x !== position.x || bounds.y !== position.y) {
      this.window.setPosition(position.x, position.y);
    }
    // Native rounding at fractional display scaling can differ by one DIP.
    const actual = this.window.getBounds();
    this.expectedPosition = { x: actual.x, y: actual.y };
  }

  handleMove() {
    if (this.adjusting || !this.window || this.window.isDestroyed()) return;
    const bounds = this.window.getBounds();
    if (this.expectedPosition && bounds.x === this.expectedPosition.x && bounds.y === this.expectedPosition.y) return;
    this.remember(bounds);
  }

  remember(bounds) {
    this.autoCenter = false;
    const display = this.screen.getDisplayMatching(bounds);
    const area = display.workArea || display.bounds;
    this.anchor = { x: bounds.x, y: bounds.y, displayId: display.id };
    this.expectedPosition = { x: bounds.x, y: bounds.y };
    this.pendingSave = { version: 1, ...this.anchor, workArea: { x: area.x, y: area.y } };
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 200);
  }

  moveBy(deltaX, deltaY) {
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return false;
    const bounds = this.window.getBounds();
    this.window.setPosition(Math.round(bounds.x + deltaX), Math.round(bounds.y + deltaY));
    this.remember(this.window.getBounds());
    return true;
  }

  resize(request) {
    if (!this.window || this.window.isDestroyed()) return { success: false };
    this.lastRequest = request;
    const display = this.displayFor(this.anchor);
    const area = display.workArea || display.bounds;
    const zoom = this.window.webContents?.getZoomFactor?.() || 1;
    const outer = this.window.getBounds();
    const content = this.window.getContentBounds();
    const frameWidth = Math.max(0, outer.width - content.width);
    const frameHeight = Math.max(0, outer.height - content.height);
    const availableWidth = Math.max(1, Math.floor(area.width - frameWidth));
    const availableHeight = Math.max(1, Math.floor(area.height - frameHeight));
    const finiteSize = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
    const width = Math.min(availableWidth, Math.max(60, Math.ceil(finiteSize(request.width, 520) * zoom)));
    const height = Math.min(availableHeight, Math.ceil(finiteSize(request.height, 36) * zoom));
    this.adjusting = true;
    try {
      if (Math.abs(content.width - width) >= 1 || Math.abs(content.height - height) >= 1) {
        this.window.setContentSize(width, height);
      }
      if (this.autoCenter) {
        this.anchor.x = area.x + (area.width - this.window.getBounds().width) / 2;
        this.anchor.y = area.y + 48;
      }
      this.setPosition(clampPosition(this.anchor, this.window.getBounds(), area));
    } finally { this.adjusting = false; }
    return {
      success: true, width, height,
      availableWidth: availableWidth / zoom,
      availablePopoverHeight: Math.max(40, this.window.getContentBounds().height / zoom - finiteSize(request.popoverTop, 36) - 8),
    };
  }

  reflow() {
    if (this.lastRequest) this.resize(this.lastRequest);
  }

  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.pendingSave) return;
    const temporaryPath = `${this.filePath}.tmp`;
    try {
      this.fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.fs.writeFileSync(temporaryPath, JSON.stringify(this.pendingSave, null, 2), 'utf8');
      this.fs.renameSync(temporaryPath, this.filePath);
      this.pendingSave = null;
    } catch (error) {
      this.logger?.warn('Could not save the menu bar position', { error: error.message });
    }
  }

  dispose() {
    this.flush();
    if (this.window && this.onMove) {
      this.window.removeListener('move', this.onMove);
      this.window.removeListener('moved', this.onMove);
    }
    this.window = null;
  }
}

module.exports = { MainWindowLayout, clampPosition, validPosition };
