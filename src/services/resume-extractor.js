'use strict';

async function extractResume(data, extension) {
  const buffer = Buffer.from(data);
  if (extension === '.pdf') {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = getDocument({ data: new Uint8Array(buffer), isEvalSupported: false,
      useSystemFonts: false, disableFontFace: true, verbosity: 0 });
    try {
      const document = await task.promise;
      if (document.numPages > 20) throw new Error('RESUME_TOO_MANY_PAGES');
      const pages = [];
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number);
        const content = await page.getTextContent();
        pages.push(content.items.filter(item => typeof item.str === 'string')
          .map(item => item.str + (item.hasEOL ? '\n' : ' ')).join(''));
        page.cleanup();
      }
      return { text: pages.join('\n\n'), pages: document.numPages };
    } finally { await task.destroy(); }
  }
  if (extension === '.docx') {
    const result = await require('mammoth').extractRawText({ buffer });
    return { text: result.value };
  }
  const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf-16le'
    : buffer[0] === 0xfe && buffer[1] === 0xff ? 'utf-16be' : 'utf-8';
  return { text: new TextDecoder(encoding, { fatal: true }).decode(buffer) };
}

module.exports = { extractResume };
