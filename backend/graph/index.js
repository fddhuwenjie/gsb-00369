'use strict';

/**
 * Pure network-topology graph layer.
 *
 * This module contains NO database access and NO HTTP concerns. It takes
 * in-memory snapshots of devices, links and metric values and produces
 * deterministic, stably-sorted analysis output. See ./model for the pure
 * algorithms, ./diff for change sets, ./analyzer for the cached facade, and
 * ./version + ./ordering for determinism primitives.
 */

const ordering = require('./ordering');
const version = require('./version');
const model = require('./model');
const diff = require('./diff');
const { TopologyAnalyzer, sliceSnapshot } = require('./analyzer');
const window = require('./window');
const rootcause = require('./rootcause');
const { RootCauseAnalyzer } = require('./incident');

module.exports = {
  ...ordering,
  ...version,
  ...model,
  ...diff,
  ...window,
  ...rootcause,
  TopologyAnalyzer,
  sliceSnapshot,
  RootCauseAnalyzer
};
