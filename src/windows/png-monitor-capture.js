'use strict';

const { ActiveMonitorSelector, serializeDisplay } = require('./active-monitor');

function physicalSize(display) {
  const size = display.size || display.bounds;
  const scaleFactor = Number.isFinite(display.scaleFactor) ? display.scaleFactor : 1;
  return {
    width: Math.max(1, Math.round(size.width * scaleFactor)),
    height: Math.max(1, Math.round(size.height * scaleFactor)),
  };
}

function sourceDisplayId(source) {
  return source && (source.display_id !== undefined ? source.display_id : source.displayId);
}

function imageSize(source) {
  if (!source || !source.thumbnail || typeof source.thumbnail.getSize !== 'function') return null;
  return source.thumbnail.getSize();
}

function chooseSource(sources, display, requestedSize) {
  const exactId = sources.find((source) =>
    sourceDisplayId(source) !== undefined &&
    String(sourceDisplayId(source)) === String(display.id));
  if (exactId) return { source: exactId, match: 'display-id' };

  const exactSize = sources.find((source) => {
    const size = imageSize(source);
    return size && size.width === requestedSize.width && size.height === requestedSize.height;
  });
  if (exactSize) return { source: exactSize, match: 'physical-size-fallback' };

  // Electron on some Windows builds omits display_id. Prefer the nearest
  // thumbnail dimensions, not the first enumerated monitor.
  const ranked = sources
    .map((source) => {
      const size = imageSize(source) || { width: 0, height: 0 };
      return {
        source,
        score: Math.abs(size.width - requestedSize.width) +
          Math.abs(size.height - requestedSize.height),
      };
    })
    .sort((left, right) => left.score - right.score);
  return ranked.length ? { source: ranked[0].source, match: 'nearest-size-fallback' } : null;
}

class PngMonitorCapture {
  constructor(options = {}) {
    this._desktopCapturer = options.desktopCapturer || null;
    this._selector = options.selector || new ActiveMonitorSelector(options);
  }

  _capturer() {
    if (!this._desktopCapturer) this._desktopCapturer = require('electron').desktopCapturer;
    return this._desktopCapturer;
  }

  async capture(options = {}) {
    const selection = this._selector.select(options);
    const requestedSize = physicalSize(selection.display);
    const sources = await this._capturer().getSources({
      types: ['screen'],
      thumbnailSize: requestedSize,
      fetchWindowIcons: false,
    });
    const selected = chooseSource(sources || [], selection.display, requestedSize);
    if (!selected || !selected.source || !selected.source.thumbnail) {
      throw new Error('The selected monitor could not be captured');
    }

    const image = selected.source.thumbnail;
    if (typeof image.isEmpty === 'function' && image.isEmpty()) {
      throw new Error('Electron returned an empty monitor image');
    }
    const buffer = image.toPNG();
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('Electron did not return PNG screenshot bytes');
    }

    return {
      imageBuffer: buffer,
      mimeType: 'image/png',
      display: serializeDisplay(selection.display),
      diagnostics: {
        selectionReason: selection.reason,
        focusedBounds: selection.focusedBounds || null,
        cursorPoint: selection.cursorPoint || null,
        requestedPhysicalSize: requestedSize,
        returnedSize: imageSize(selected.source),
        sourceName: selected.source.name || null,
        sourceDisplayId: sourceDisplayId(selected.source),
        sourceMatch: selected.match,
        pngBytes: buffer.length,
        losslessEncoding: 'png',
      },
    };
  }
}

module.exports = {
  PngMonitorCapture,
  chooseSource,
  physicalSize,
  sourceDisplayId,
};
