'use strict';
const { extractResume } = require('./resume-extractor');
process.title = 'Core Temp Helper';
process.on('disconnect', () => process.exit(0));
process.once('message', async task => {
  let result;
  try { result = { success: true, ...(await extractResume(task.data, task.extension)) }; }
  catch (error) {
    const message = error.name === 'PasswordException' ? 'This PDF is password protected. Use an unlocked copy.'
      : error.message === 'RESUME_TOO_MANY_PAGES' ? 'Choose a resume with 20 pages or fewer.'
      : 'This file could not be read. Use a readable PDF, DOCX, TXT, or Markdown resume.';
    result = { success: false, error: message };
  }
  if (process.connected) process.send(result, () => { if (process.connected) process.disconnect(); });
});
