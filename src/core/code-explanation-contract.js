'use strict';

const CODE_EXPLANATION_INSTRUCTIONS = `Explanation-to-code links for implementation and review/debugging answers with code:
- After the final code fence, add one hidden HTML comment in this exact format:
<!-- code-links: [{"step":1,"block":1,"start":"exact first code line","end":"exact last code line"}] -->
- For implementation answers, include one entry per Approach bullet. For review/debugging answers, include one entry per "What I'd change" bullet, pointing into the corresponding Corrected code or Reviewed code block. Number steps from 1 in that list's order, and number ALL fenced code blocks from 1 in their order in the full answer, including any original excerpts or test blocks.
- Link only a bullet that refers to a specific, verifiable code range. Omit entries for unsupported or ambiguous targets, or for a narrow follow-up without one of these step lists.
- Copy start and end verbatim from the corresponding code, without indentation. Choose unique, nonblank lines that identify that bullet's specific code section. For one line, use the same line for start and end. Keep each range as small as the explanation allows.
- Never use a bare closing brace or another repeated line as an anchor. End on the last distinctive statement in the section, even when a closing brace follows it.
- Use valid JSON with escaped quotes and backslashes. Put this comment on its own line outside all code fences. It is display metadata, not another visible answer section.
- Do not insert link markers, step numbers, or annotations into the actual code. Do not add this comment to non-coding answers.`;

module.exports = { CODE_EXPLANATION_INSTRUCTIONS };
