'use strict';

class ChatWindowLayout {
  constructor({ window, screen }) {
    this.window = window;
    this.screen = screen;
    this.autoSize = true;
    this.minimumContentHeight = 300;
  }

  resize(request = {}) {
    if (!request || this.window.isDestroyed()) return { success: false };
    const bounds = this.window.getBounds();
    if (request.mode === 'panel') {
      if (request.open) {
        if (!this.panelOpen) this.panelBefore = { bounds, autoSize: this.autoSize, minHeight: this.minimumContentHeight };
        this.panelOpen = true;
        return this.apply({ ...bounds, height: (request.kind === 'history' ? 460 : 680) * this.window.webContents.getZoomFactor() });
      }
      this.panelOpen = false;
      const before = this.panelBefore; this.panelBefore = null;
      if (before) { this.autoSize = before.autoSize; this.minimumContentHeight = before.minHeight; return this.apply(before.bounds); }
      return this.reflow();
    }
    if (this.panelOpen && request.mode !== 'manual') return this.reflow();
    const zoom = this.window.webContents.getZoomFactor() || 1;
    const [contentWidth, contentHeight] = this.window.getContentSize();
    const frameWidth = bounds.width - contentWidth;
    const frameHeight = bounds.height - contentHeight;
    if (!['auto', 'manual', 'fit'].includes(request.mode) ||
        !Number.isFinite(request.height) || request.height <= 0 ||
        (request.mode === 'manual' && (!Number.isFinite(request.width) || request.width <= 0))) {
      return { success: false, error: 'Invalid chat size' };
    }
    if (Number.isFinite(request.minHeight) && request.minHeight > 0) {
      this.minimumContentHeight = Math.max(300, Math.min(2000, request.minHeight));
    }
    if (request.mode === 'manual') { this.autoSize = false; if (this.panelOpen) this.panelBefore = null; }
    if (request.mode === 'fit') this.autoSize = true;
    if (!this.autoSize && request.mode === 'auto') return this.reflow();
    // Renderer dimensions are CSS pixels; BrowserWindow bounds are screen DIP.
    const width = request.mode === 'manual' ? request.width * zoom + frameWidth : bounds.width;
    let height = request.height * zoom + frameHeight;
    if (this.panelOpen) height = Math.max(height, 680 * zoom + frameHeight);
    if (request.mode === 'auto') height = Math.max(bounds.height, height);
    return this.apply({ ...bounds, width, height });
  }

  reflow() {
    if (!this.window.isDestroyed()) return this.apply(this.window.getBounds());
    return { success: false };
  }

  apply(desired) {
    const current = this.window.getBounds();
    const display = this.screen.getDisplayMatching(current);
    const area = display.workArea || display.bounds;
    const maxWidth = Math.max(1, area.width - 16);
    const maxHeight = Math.max(1, area.height - 16);
    const zoom = this.window.webContents.getZoomFactor() || 1;
    const [contentWidth, contentHeight] = this.window.getContentSize();
    const minWidth = Math.min(maxWidth, Math.ceil(360 * zoom + current.width - contentWidth));
    const minHeight = Math.min(maxHeight, Math.ceil(this.minimumContentHeight * zoom + current.height - contentHeight));
    const width = Math.round(Math.min(maxWidth, Math.max(minWidth, desired.width)));
    const height = Math.round(Math.min(maxHeight, Math.max(minHeight, desired.height)));
    const x = Math.round(Math.max(area.x + 8, Math.min(desired.x, area.x + area.width - width - 8)));
    const y = Math.round(Math.max(area.y + 8, Math.min(desired.y, area.y + area.height - height - 8)));
    this.window.setMinimumSize(minWidth, minHeight);
    if (width !== current.width || height !== current.height || x !== current.x || y !== current.y) {
      // Resizing changes geometry only. Never show, focus or raise the window.
      this.window.setBounds({ x, y, width, height }, false);
    }
    return { success: true, autoSize: this.autoSize, bounds: this.window.getBounds() };
  }
}

module.exports = { ChatWindowLayout };
