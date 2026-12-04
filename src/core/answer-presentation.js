(function (root) {
  'use strict';
  const policy = {
    target(question = {}) {
      return question.intent === 'prep' && !question.requiresScreenshot ? 'chat' : 'overlay';
    },
    showInChat(entry, mode = 'prep') {
      if (entry.source !== 'Assistant') return true;
      // Older sessions did not record a destination. Keep their prep history
      // readable, but never mix assistant answers into the live transcript.
      return mode !== 'interview' && entry.metadata?.target !== 'overlay';
    },
  };
  if (typeof module === 'object' && module.exports) module.exports = policy;
  else root.AnswerPresentation = policy;
})(typeof window === 'object' ? window : globalThis);
