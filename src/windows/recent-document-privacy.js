'use strict';

// Matches build.appId in package.json so packaged shortcuts and runtime use
// the same application identity, including when the window icon changes.
const { APP_ID: WINDOWS_APP_USER_MODEL_ID } = require('../core/app-identity');

/**
 * Omit Recent/Frequent document categories from this application's Windows
 * Jump List. This does not change Task Manager or Windows activity tracking.
 */
function applyRecentDocumentPrivacy({
  app,
  platform = process.platform,
  logger = null,
  appId = WINDOWS_APP_USER_MODEL_ID,
}) {
  if (platform !== 'win32') return false;

  try {
    // Set an explicit app-specific ID before touching the shell list. A default
    // Electron identity or an icon-derived ID can be shared with other apps.
    app.setAppUserModelId(appId);
    // [] installs an empty custom list; null restores the Windows-managed list.
    // Do not use app.clearRecentDocuments(): Electron's Windows implementation
    // calls SHAddToRecentDocs with a null item, clearing shared usage history.
    const result = app.setJumpList([]);
    if (result !== 'ok') {
      throw new Error(`Windows returned ${result}`);
    }
    return true;
  } catch (error) {
    // A shell restriction must not interrupt capture protection or startup.
    if (logger && typeof logger.warn === 'function') {
      logger.warn('Could not hide recent documents in the application Jump List', {
        error: error.message,
      });
    }
    return false;
  }
}

module.exports = { WINDOWS_APP_USER_MODEL_ID, applyRecentDocumentPrivacy };
