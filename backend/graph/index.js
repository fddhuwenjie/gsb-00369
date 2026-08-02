'use strict';

const version = require('./version');
const sort = require('./sort');
const algorithms = require('./algorithms');
const analyzer = require('./analyzer');
const incremental = require('./incremental');
const timeWindow = require('./timeWindow');
const windowAnalyzer = require('./windowAnalyzer');
const rootCause = require('./rootCause');
const rootCauseTracker = require('./rootCauseTracker');

module.exports = {
  ...version,
  ...sort,
  ...algorithms,
  ...analyzer,
  ...incremental,
  ...timeWindow,
  ...windowAnalyzer,
  ...rootCause,
  ...rootCauseTracker
};
