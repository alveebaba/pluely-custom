'use strict';

// Whisper often omits question marks and includes feedback before the ask.
// Recognize speech acts, while leaving their meaning/referents to the answer
// model with the conversation context. No extra model call per audio segment.
const FILLER_ONLY = /^(?:(?:um+|uh+|hmm+|okay|ok|right|sure|yeah|yes|yep|mhm|mm-?hmm|got it|thank you|thanks|great|good|perfect|that makes sense|sounds good|that's (?:right|correct|good))\b[.!?,\s]*)+$/i;
const PREFACE = /^(?:(?:um+|uh+|okay|ok|right|sure|yeah|yes|great|good|perfect|thanks|well|so|and|but|then|now|also|please|kindly|actually|next|just|alright|all right|that's (?:right|correct|good)|that makes sense|sounds good|following up|follow[- ]up|one more (?:thing|question))\b[\s,:-]*)+/i;
const AUX = "(?:can|could|would|will|should|do|does|did|is|are|was|were|have|has|had|must)(?:n't)?";
const DIRECT = new RegExp(`^(?:${AUX}\\b|(?:what|why|when|where|who|which|how)(?:'s|'re|'d)?\\b(?!\\s+(?:I|we|you)\\b))`, 'i');
const EMBEDDED = new RegExp(`\\b(?:why|how|when|where)\\s+${AUX}\\b|\\b(?:what|which)\\s+(?:${AUX}|if|about)\\b|\\b(?:can|could|would|will)\\s+you\\b`, 'i');
const IMPERATIVE = /^(?:tell me|describe|explain|walk (?:me|us) through|talk (?:me|us) through|design|implement|write|solve|find|review|debug|fix|inspect|check|correct|compare|discuss|give (?:me|us)|show (?:me|us)|elaborate|expand on|go (?:deeper|into)|take me through|talk (?:a (?:bit|little) )?(?:more )?about|look at|see (?:this|the))\b/i;
const INDIRECT = /\b(?:(?:I|we)(?:'d| would) (?:like|want|love) (?:you to|to (?:hear|know|understand))|(?:I|we) (?:want|need) (?:you to|to (?:hear|know|understand))|(?:I am|I'm|we are|we're) (?:curious|interested in|wondering)|help me understand|let(?:'s|s| us) (?:consider|discuss|explore|try|say|assume|change|talk about|start with|move on to)|suppose|imagine|consider (?:the|a|an|this|that))\b/i;
const CONTEXTUAL = /^(?:(?:if|with|without|for|instead of)\s+\S|(?:any(?: other)?|another|other)\s+(?:tests?|edge cases?|tradeoffs?|trade-offs?|ways?|approaches?|options?|concerns?|ideas?)\b|(?:time|space) complexity$|(?:the )?(?:complexity|tradeoffs?|trade-offs?|edge cases?|downsides?|alternatives?)$|(?:anything|what) else\b|why not\b|how so\b|meaning\b|go on\b)/i;
const HOLD = /\b(?:don't answer|do not answer|hold (?:on|that thought)|let me (?:finish|answer)|(?:I'll|I will|let me) answer (?:that|this|my own)|(?:that|this) (?:was|is) (?:a )?rhetorical question)\b/i;

// Interviewers often invite a further answer by naming a gap, rather than
// asking a grammatical question. Require a concrete topic after that cue.
const GAP_CUE = /\b(?:(?:(?:one|an?|the) (?:other |more |remaining |last |additional )?(?:case|scenario|concern|issue|test|point|thing)) (?:still )?(?:remains|is (?:left|missing|unaddressed))|(?:we|you) (?:still (?:need|have) to (?:cover|address|test|consider)|(?:haven't|have not) (?:covered|addressed|tested|considered))|(?:your (?:answer|solution)|that|this) (?:doesn't|does not) (?:cover|address|handle)|(?:you're|you are) (?:still )?missing)\b/i;
function gapTopic(text) {
  const match = GAP_CUE.exec(clean(text));
  if (!match) return null;
  return clean(text).slice(match.index + match[0].length)
    .replace(/^[\s.,:;!?-]+/, '').replace(/^(?:to (?:cover|address|test|consider)|unaddressed|unresolved)\b[\s.,:;!?-]*/i, '');
}
function hasGapTopic(text) {
  const topic = gapTopic(text);
  return topic !== null && topic.split(/\s+/).filter(word => /[a-z0-9]/i.test(word)).length >= 2 &&
    !/^(?:(?:but |and )?(?:we|you|I) (?:already |just |now )?(?:covered|addressed|tested)|(?:but |and )?(?:we're|we are|the interview is) (?:done|finished)|(?:for |until )?(?:next time|another day|later))\b/i.test(topic);
}

function isIncompleteFollowUp(text) {
  const topic = gapTopic(text);
  return topic !== null && !topic.replace(/[.!?,:;\s-]/g, '');
}

function clean(text) {
  return String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
}

function classifySpokenTurn(text, { hasContext = false } = {}) {
  const turn = clean(text);
  if (!turn || FILLER_ONLY.test(turn) || HOLD.test(turn)) return null;
  if (hasContext && hasGapTopic(turn)) return { kind: 'follow-up' };
  const clauses = turn.split(/(?<=[.!?;])\s+/).map(part => part.replace(PREFACE, '').trim()).filter(Boolean);
  for (const clause of clauses) {
    const words = clause.replace(/[.!?]+$/g, '').trim();
    if (FILLER_ONLY.test(words) || isIncompleteQuestion(words)) continue;
    if (/^(?:focus on|say (?:a (?:bit|little) )?more(?: about)?|tell (?:me|us) more(?: about)?|be more specific(?: about)?|expand (?:on|that)|go into (?:more )?detail(?: about)?)\b/i.test(words)) {
      return { kind: hasContext ? 'follow-up' : 'question' };
    }
    if (hasContext && /^(?:why(?: not)?|how so|what about|how would you test (?:that|it|this))\b/i.test(words) &&
        !/\b(?:shown query|new (?:problem|question)|next (?:problem|question)|following (?:code|query))\b/i.test(turn)) return { kind: 'follow-up' };
    if (DIRECT.test(words) || IMPERATIVE.test(words) || INDIRECT.test(words)) {
      return { kind: 'question' };
    }
    // In an unpunctuated turn, find the actual ask after feedback. Avoid
    // treating "I know how it works" as an embedded question.
    if (EMBEDDED.test(words)) return { kind: 'question' };
    if (hasContext && CONTEXTUAL.test(words) && !/\b(?:then|we (?:can|will)|you should)\b/i.test(words)) return { kind: 'follow-up' };
    if (clause.includes('?') && words.split(/\s+/).length >= 3) return { kind: 'question' };
  }
  return null;
}

function isIncompleteQuestion(text) {
  const words = clean(text).replace(PREFACE, '').replace(/[.!?]+$/g, '').trim();
  return /^(?:(?:is|are|was|were|can|could|would|will|should|do|does|did|have|has)|(?:can|could|would|will|should|do|does|did|have|has) (?:you|we|I)(?: (?:explain|describe|tell me|walk me through))?|(?:what|how|why|when|where) (?:would|could|should|do|does|did|is|are)(?: (?:you|we|I|it))?|(?:tell|show|give) me|(?:(?:I would|I'd) like|I (?:want|need)) you to)$/i.test(words);
}

module.exports = { classifySpokenTurn, isIncompleteQuestion, isIncompleteFollowUp, FILLER_ONLY };
