'use strict';

const os = require('os');
const path = require('path');

const APP_NAME = 'Core Temp Helper';
const APP_ID = 'com.personal.coretemphelper';
const FIRST_RUN_MARKER = '.core-temp-helper-firstrun-completed';

function appDataDirectory({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  if (platform === 'win32' && (env.LOCALAPPDATA || env.APPDATA)) {
    return path.resolve(env.LOCALAPPDATA || env.APPDATA, APP_NAME);
  }
  return path.resolve(homeDir, '.core-temp-helper');
}

module.exports = { APP_NAME, APP_ID, FIRST_RUN_MARKER, appDataDirectory };
