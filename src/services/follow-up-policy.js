'use strict';
const { classifySpokenTurn } = require('./spoken-question');
function useFollowUpProfile(question, history = []) {
  if (question.requiresScreenshot || ['prep', 'solve-screen'].includes(question.intent) || question.questionSource === 'screen') return false;
  if (['say', 'recap', 'questions'].includes(question.intent)) return true;
  if (!history.some(entry => entry.source === 'Assistant')) return false;
  return question.detection === 'follow-up' || classifySpokenTurn(question.question, { hasContext: true })?.kind === 'follow-up';
}
module.exports = { useFollowUpProfile };
