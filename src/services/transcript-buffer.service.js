class TranscriptBuffer {
  constructor({ maxEntries = 240, maxChars = 14000, maxAgeMs = 6 * 60 * 1000 } = {}) {
    this.maxEntries = maxEntries;
    this.maxChars = maxChars;
    this.maxAgeMs = maxAgeMs;
    this.entries = [];
  }

  add(event) {
    const text = String(event && event.text || "").replace(/\s+/g, " ").trim();
    const source = String(event && (event.source || event.label) || "").trim();
    if (!text || !["You", "Interviewer"].includes(source)) {
      return null;
    }

    const timestamp = this._toTimestamp(event.timestamp);
    const entry = {
      timestamp: new Date(timestamp).toISOString(),
      source,
      text,
    };
    this.entries.push(entry);
    this._prune(Date.now());
    return entry;
  }

  recent({ maxChars = this.maxChars, maxAgeMs = this.maxAgeMs, now = Date.now() } = {}) {
    const cutoff = now - maxAgeMs;
    const eligible = this.entries.filter((entry) => Date.parse(entry.timestamp) >= cutoff);
    const selected = [];
    let used = 0;

    for (let index = eligible.length - 1; index >= 0; index -= 1) {
      const entry = eligible[index];
      const lineLength = entry.timestamp.length + entry.source.length + entry.text.length + 6;
      if (selected.length && used + lineLength > maxChars) {
        break;
      }
      selected.push(entry);
      used += lineLength;
    }
    return selected.reverse();
  }

  toPromptText(options = {}) {
    return this.recent(options)
      .map((entry) => `[${entry.timestamp}] ${entry.source}: ${entry.text}`)
      .join("\n");
  }

  clear() {
    this.entries = [];
  }

  _prune(now) {
    const cutoff = now - this.maxAgeMs;
    this.entries = this.entries.filter((entry) => Date.parse(entry.timestamp) >= cutoff);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }

    let totalChars = this.entries.reduce((sum, entry) => sum + entry.text.length, 0);
    while (this.entries.length > 1 && totalChars > this.maxChars * 2) {
      totalChars -= this.entries.shift().text.length;
    }
  }

  _toTimestamp(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? Date.now() : parsed;
  }
}

module.exports = TranscriptBuffer;

