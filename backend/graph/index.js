'use strict';

// 纯图模型层统一入口。本层不依赖 express/sqlite，可独立测试。

const canonical = require('./canonical');
const model = require('./model');
const diff = require('./diff');
const cache = require('./cache');
const incremental = require('./incremental');
const windows = require('./windows');
const rootcause = require('./rootcause');

module.exports = {
  ...canonical,
  ...model,
  ...diff,
  ...cache,
  ...incremental,
  ...windows,
  ...rootcause
};
