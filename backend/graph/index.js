'use strict';

const { TopologyGraph, buildSnapshot, canonicalSnapshot } = require('./model');
const {
  analyzeTopology,
  shortestPath,
  connectedComponents,
  findBridges,
  componentDiameter,
  buildAdjacency,
  buildActiveAdjacency,
  classifyMetric,
  computeVersion,
  METRIC_THRESHOLDS
} = require('./algorithms');
const { diffSnapshots, incrementalAnalyze } = require('./diff');
const { AnalysisCache } = require('./cache');
const {
  analyzeWindows,
  normalizeParams,
  windowStart,
  eventId,
  paramsSignature,
  buildComponentMapFromAnalysis,
  DEFAULT_PARAMS
} = require('./windows');
const { IncrementalWindowAnalyzer, analyzeWindowsIncremental, compareResults } = require('./windows-incremental');
const {
  correlateRootCause,
  propagationFor,
  correlationId,
  CONFIDENCE,
  EVIDENCE_WEIGHTS
} = require('./correlation');
const { CorrelationTracker } = require('./correlation-tracker');
const { sortById, compareId, stableStringify, stableHashString } = require('./util');

module.exports = {
  TopologyGraph,
  buildSnapshot,
  canonicalSnapshot,
  analyzeTopology,
  shortestPath,
  connectedComponents,
  findBridges,
  componentDiameter,
  buildAdjacency,
  buildActiveAdjacency,
  classifyMetric,
  computeVersion,
  METRIC_THRESHOLDS,
  diffSnapshots,
  incrementalAnalyze,
  AnalysisCache,
  analyzeWindows,
  normalizeParams,
  windowStart,
  eventId,
  paramsSignature,
  buildComponentMapFromAnalysis,
  DEFAULT_WINDOW_PARAMS: DEFAULT_PARAMS,
  IncrementalWindowAnalyzer,
  analyzeWindowsIncremental,
  compareWindowResults: compareResults,
  correlateRootCause,
  propagationFor,
  correlationId,
  CORRELATION_CONFIDENCE: CONFIDENCE,
  CORRELATION_EVIDENCE_WEIGHTS: EVIDENCE_WEIGHTS,
  CorrelationTracker,
  sortById,
  compareId,
  stableStringify,
  stableHashString
};
