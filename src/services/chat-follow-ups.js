'use strict';
const { SCREEN_QUESTION_PROMPT } = require('../core/current-question-policy');

const FOLLOW_UPS = Object.freeze({
  say: { label: 'What should I say?', prompt: 'Based on the current conversation, what should I say next? Give me a short, natural response I can say aloud. Do not invent personal facts.' },
  screen: { label: 'Ask my screen', prompt: SCREEN_QUESTION_PROMPT },
  questions: { label: 'Follow-up questions', prompt: 'Suggest three short follow-up questions I could ask based on the conversation so far.' },
  recap: { label: 'Recap earlier', prompt: 'Briefly recap the important points from earlier in this conversation. Include decisions, open questions, and anything worth following up on. Use only the supplied history.' },
});

function createFollowUp(action, text = '') {
  if (!Object.prototype.hasOwnProperty.call(FOLLOW_UPS, action)) throw new Error('Choose a valid follow-up action.');
  if (typeof text !== 'string' || text.length > 6000) throw new Error('Keep your follow-up under 6,000 characters.');
  const preset = FOLLOW_UPS[action];
  return {
    question: action === 'screen' && text.trim() ? text.trim()
      : `${preset.prompt}${text.trim() ? `\nMy specific question: ${text.trim()}` : ''}`,
    intent: action, label: text.trim() || preset.label,
    requiresScreenshot: action === 'screen',
    questionSource: action === 'screen' && !text.trim() ? 'screen' : 'question',
  };
}

module.exports = { FOLLOW_UPS, createFollowUp };
