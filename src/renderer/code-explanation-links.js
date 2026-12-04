(function installCodeExplanationLinks(root) {
  'use strict';

  function parseResponse(value) {
    const lines = String(value || '').replace(/\r\n/g, '\n').split('\n');
    const visible = [];
    const links = [];
    let fence = null;
    let metadata = null;
    for (const line of lines) {
      if (metadata !== null) {
        metadata += `\n${line}`;
      } else if (!fence && /^\s*<!--\s*code-links\s*:/i.test(line)) {
        metadata = line.replace(/^\s*<!--\s*code-links\s*:\s*/i, '');
      } else {
        const marker = line.match(/^\s*(`{3,}|~{3,})/);
        if (marker) {
          if (!fence) fence = marker[1];
          else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        }
        // Do not show a partially streamed metadata opening line.
        if (!fence && line.trim().startsWith('<!--') && '<!-- code-links:'.startsWith(line.trim())) continue;
        visible.push(line);
      }
      if (metadata !== null && metadata.includes('-->')) {
        try {
          const parsed = JSON.parse(metadata.slice(0, metadata.indexOf('-->')).trim());
          if (Array.isArray(parsed)) links.push(...parsed.slice(0, 12));
        } catch (_) { /* An incomplete or invalid map never becomes an arrow. */ }
        metadata = null;
      }
    }
    return { text: visible.join('\n'), links: links.slice(0, 12) };
  }

  function resolveLinks(blocks, links, stepCount) {
    const resolved = [];
    const usedSteps = new Set();
    for (const link of links) {
      if (!link || !Number.isInteger(link.step) || link.step < 1 || link.step > stepCount ||
          usedSteps.has(link.step) || !Number.isInteger(link.block) || link.block < 1 || link.block > blocks.length ||
          typeof link.start !== 'string' || typeof link.end !== 'string' ||
          !link.start.trim() || !link.end.trim() || link.start.length > 2000 || link.end.length > 2000) continue;
      const lines = blocks[link.block - 1].code.replace(/\r\n/g, '\n').split('\n');
      const starts = lines.flatMap((line, index) => line.trim() === link.start.trim() ? [index] : []);
      if (starts.length !== 1) continue;
      const start = starts[0];
      const ends = lines.flatMap((line, index) => index >= start && line.trim() === link.end.trim() ? [index] : []);
      if (ends.length !== 1) continue;
      resolved.push({ step: link.step, block: link.block, start: start + 1, end: ends[0] + 1 });
      usedSteps.add(link.step);
    }
    return resolved;
  }

  function normalizeHeading(value) {
    return String(value || '').trim().replace(/[’‘]/g, "'").toLowerCase();
  }

  function responseHeadings(value) {
    const headings = [];
    let fence = null;
    for (const line of String(value || '').split(/\r?\n/)) {
      const marker = line.match(/^\s*(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        continue;
      }
      if (fence) continue;
      const heading = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
      if (heading) headings.push(normalizeHeading(heading[1]));
    }
    return headings;
  }

  function isReviewResponse(value) {
    const headings = responseHeadings(value);
    const formats = [
      ['what it does', "what i'd change", 'checks', 'technical details'],
      ['existing behavior', 'suspected bug', 'failing example', 'minimal fix and tests', 'what to say'],
    ];
    return formats.some(format => {
      let index = 0;
      for (const heading of headings) if (heading === format[index]) index++;
      return index === format.length;
    });
  }

  function extractCodeBlocks(value) {
    const text = String(value || '');
    const blocks = [];
    const regex = /(```|~~~)([^\n]*)\n([\s\S]*?)\1/g;
    let match, previousEnd = 0, heading = '';
    while ((match = regex.exec(text)) !== null) {
      // Scan only prose BETWEEN fences; headings inside source are not labels.
      const labels = [...text.slice(previousEnd, match.index).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)];
      if (labels.length) heading = labels.at(-1)[1];
      const language = match[2].trim().split(/\s+/)[0] || 'text';
      blocks.push({ language, code: match[3], fullMatch: match[0], heading,
        sourceBlock: blocks.length + 1 });
      previousEnd = regex.lastIndex;
    }
    return blocks;
  }

  function prepareSplitResponse(response, blocks, links = []) {
    const review = isReviewResponse(response);
    const primary = review ? blocks.filter(block =>
      /^(?:corrected|reviewed) (?:code|excerpt)$/.test(normalizeHeading(block.heading))) : [];
    // Older reviews lack a distinct corrected-code section. Keep their code
    // visible in order and label each block, without inventing links.
    const displayed = primary.length ? primary : blocks;
    let text = response;
    for (const block of displayed) text = text.replace(block.fullMatch, '');
    if (review) {
      text = text.replace(/^#{1,6}\s+(?:Corrected|Reviewed) (?:code|excerpt)\s*\n(?=\s*(?:#{1,6}\s|$))/gim, '');
    }
    const positions = new Map(displayed.map((block, index) => [block.sourceBlock, index + 1]));
    return { review, text: text.replace(/\n\s*\n\s*\n/g, '\n\n').trim(), blocks: displayed,
      links: links.filter(link => link && positions.has(link.block))
        .map(link => ({ ...link, block: positions.get(link.block) })) };
  }

  const api = Object.freeze({ parseResponse, resolveLinks, isReviewResponse, normalizeHeading,
    extractCodeBlocks, prepareSplitResponse });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CodeExplanationLinks = api;
})(typeof window === 'undefined' ? globalThis : window);
