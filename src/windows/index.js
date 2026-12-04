'use strict';

module.exports = {
  ...require('./active-monitor'),
  ...require('./capture-actions'),
  ...require('./capture-transaction'),
  ...require('./current-screenshot-store'),
  ...require('./png-monitor-capture'),
  ...require('./protected-window-registry'),
  ...require('./shortcuts'),
};
