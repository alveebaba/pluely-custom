'use strict';

function editChatDraft(value, start, end, input = {}, direction = 'none') {
  value = String(value);
  start = Math.max(0, Math.min(value.length, start));
  end = Math.max(start, Math.min(value.length, end));
  const result = { value, start, end, direction, action: null };
  const replace = text => ({ ...result, value: value.slice(0, start) + text + value.slice(end),
    start: start + text.length, end: start + text.length, direction: 'none' });
  const left = index => index - (Array.from(value.slice(0, index)).pop()?.length || 0);
  const right = index => index + (Array.from(value.slice(index))[0]?.length || 0);
  const wordLeft = index => index - (value.slice(0, index).match(/\S+\s*$/)?.[0].length || 1);
  const wordRight = index => index + (value.slice(index).match(/^\s*\S+/)?.[0].length || 1);
  if (typeof input.text === 'string') return replace(input.text.replace(/\r\n?/g, '\n'));
  if (['Copy', 'Cut', 'Paste', 'Undo', 'Redo'].includes(input.key)) return { ...result, action: input.key };
  if (input.key === 'SelectAll') return { ...result, start: 0, end: value.length, direction: 'forward' };
  if (input.key === 'Enter') return input.shift ? replace('\n') : { ...result, action: 'Send' };
  if (input.key === 'Tab') return replace('\t');
  if (input.key === 'Backspace') {
    if (start === end) start = Math.max(0, input.control ? wordLeft(start) : left(start));
    return replace('');
  }
  if (input.key === 'Delete') {
    if (start === end) end = Math.min(value.length, input.control ? wordRight(end) : right(end));
    return replace('');
  }
  const caret = direction === 'backward' ? start : end;
  const anchor = direction === 'backward' ? end : start;
  let next = caret;
  if (input.key === 'ArrowLeft') next = !input.shift && start !== end ? start : (input.control ? wordLeft(caret) : left(caret));
  if (input.key === 'ArrowRight') next = !input.shift && start !== end ? end : (input.control ? wordRight(caret) : right(caret));
  if (input.key === 'Home') next = input.control ? 0 : value.lastIndexOf('\n', caret - 1) + 1;
  if (input.key === 'End') {
    const newline = value.indexOf('\n', caret);
    next = input.control || newline < 0 ? value.length : newline;
  }
  if (input.key === 'ArrowUp' || input.key === 'ArrowDown') {
    const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
    const column = caret - lineStart;
    if (input.key === 'ArrowUp') {
      const previousEnd = lineStart - 1;
      const previousStart = value.lastIndexOf('\n', previousEnd - 1) + 1;
      next = previousEnd < 0 ? 0 : Math.min(previousStart + column, previousEnd);
    } else {
      const lineEnd = value.indexOf('\n', caret);
      const nextEnd = lineEnd < 0 ? -1 : value.indexOf('\n', lineEnd + 1);
      next = lineEnd < 0 ? value.length : Math.min(lineEnd + 1 + column, nextEnd < 0 ? value.length : nextEnd);
    }
  }
  next = Math.max(0, Math.min(value.length, next));
  return input.shift
    ? { ...result, start: Math.min(anchor, next), end: Math.max(anchor, next), direction: next < anchor ? 'backward' : 'forward' }
    : { ...result, start: next, end: next, direction: 'none' };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { editChatDraft };
else window.editChatDraft = editChatDraft;
