'use strict';

const CODING_LANGUAGES = Object.freeze({
  cpp: Object.freeze({ label: 'C++', fence: 'cpp' }),
  c: Object.freeze({ label: 'C', fence: 'c' }),
  python: Object.freeze({ label: 'Python', fence: 'python' }),
  java: Object.freeze({ label: 'Java', fence: 'java' }),
  javascript: Object.freeze({ label: 'JavaScript', fence: 'javascript' }),
});

function normalizeCodingLanguage(value, fallback = 'cpp') {
  const normalized = String(value || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(CODING_LANGUAGES, normalized)
    ? normalized
    : fallback;
}

function getCodingLanguageDetails(value) {
  const id = normalizeCodingLanguage(value);
  return { id, ...CODING_LANGUAGES[id] };
}

module.exports = {
  CODING_LANGUAGES,
  getCodingLanguageDetails,
  normalizeCodingLanguage,
};
