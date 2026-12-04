'use strict';

class AnswerWindowLayout {
  constructor({ window, screen }) {
    this.window = window;
    this.screen = screen;
    const bounds = window.getBounds();
    this.anchor = { x: bounds.x, y: bounds.y };
    this.expectedPosition = null;
    this.lastRequest = null;
    this.applying = false;
    this.onMove = () => {
      if (this.applying || window.isDestroyed()) return;
      const current = window.getBounds();
      if (this.expectedPosition && Math.abs(current.x - this.expectedPosition.x) <= 1 &&
          Math.abs(current.y - this.expectedPosition.y) <= 1) return;
      this.anchor = { x: current.x, y: current.y };
      this.expectedPosition = null;
    };
    window.on?.('move', this.onMove);
  }

  beginLoading() {
    return this.resize({ layout: 'loading', height: 108, preferredWidth: 360, measuredWidth: 360 });
  }

  resize(request = {}) {
    if (!request || this.window.isDestroyed() || !['loading', 'full', 'split'].includes(request.layout) ||
        !Number.isFinite(request.height) || request.height <= 0 ||
        !Number.isFinite(request.preferredWidth) || request.preferredWidth <= 0 ||
        !Number.isFinite(request.measuredWidth) || request.measuredWidth <= 0) {
      return { success: false, error: 'Invalid answer size' };
    }
    this.lastRequest = { ...request };
    return this.apply(request);
  }

  reflow() {
    if (this.lastRequest && !this.window.isDestroyed()) return this.apply(this.lastRequest);
    return { success: false };
  }

  apply(request) {
    const current = this.window.getBounds();
    const display = this.screen.getDisplayMatching({ ...current, ...this.anchor });
    const area = display.workArea || display.bounds;
    const zoom = this.window.webContents.getZoomFactor() || 1;
    const [contentWidth, contentHeight] = this.window.getContentSize();
    const frameWidth = current.width - contentWidth;
    const frameHeight = current.height - contentHeight;
    const maxWidth = Math.max(1, Math.floor(Math.min(area.width - 16, area.width * 0.9)));
    const maxHeight = Math.max(1, Math.floor(Math.min(area.height - 16, area.height * 0.9)));
    const minWidth = Math.min(maxWidth, Math.ceil((request.layout === 'split' ? 640 : 300) * zoom + frameWidth));
    const minHeight = Math.min(maxHeight, Math.ceil((request.layout === 'split' ? 150 : 88) * zoom + frameHeight));
    const width = Math.round(Math.max(minWidth, Math.min(maxWidth, request.preferredWidth * zoom + frameWidth)));
    const targetCssWidth = (width - frameWidth) / zoom;
    // A change of width changes wrapping. Set width first, then use the next
    // renderer measurement instead of sizing from lines wrapped at the old width.
    const needsMeasure = request.layout !== 'loading' && Math.abs(request.measuredWidth - targetCssWidth) > 1.5;
    const desiredHeight = needsMeasure ? current.height : request.height * zoom + frameHeight;
    const height = Math.round(Math.max(minHeight, Math.min(maxHeight, desiredHeight)));
    const x = Math.round(Math.max(area.x + 8, Math.min(this.anchor.x, area.x + area.width - width - 8)));
    const y = Math.round(Math.max(area.y + 8, Math.min(this.anchor.y, area.y + area.height - height - 8)));
    this.expectedPosition = { x, y };
    this.applying = true;
    try {
      this.window.setMinimumSize(minWidth, minHeight);
      if (Math.abs(width - current.width) > 1 || Math.abs(height - current.height) > 1 ||
          Math.abs(x - current.x) > 1 || Math.abs(y - current.y) > 1) {
        // Geometry only: no show/hide, focus, or z-order changes.
        this.window.setBounds({ x, y, width, height }, false);
      }
    } finally { this.applying = false; }
    return { success: true, needsMeasure, bounds: this.window.getBounds() };
  }
}

module.exports = { AnswerWindowLayout };
