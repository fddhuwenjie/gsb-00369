'use strict';

const { analyzeTopology, shortestPath, buildAdjacency, buildActiveAdjacency, computeVersion, canonicalSnapshot } = require('./algorithms');
const { diffSnapshots, incrementalAnalyze } = require('./diff');
const { AnalysisCache } = require('./cache');
const { analyzeWindows, normalizeParams, buildComponentMapFromAnalysis, paramsSignature } = require('./windows');
const { IncrementalWindowAnalyzer } = require('./windows-incremental');
const { correlateRootCause, propagationFor } = require('./correlation');
const { CorrelationTracker } = require('./correlation-tracker');
const { sortById } = require('./util');

function buildSnapshot(devices, links, deviceStatus, linkStatus, alerts) {
  const canonicalDevices = sortById(devices, 'id').map(d => ({
    id: d.id,
    hostname: d.hostname,
    ip: d.ip,
    type: d.type,
    ports: d.ports,
    subnet: d.subnet,
    x: d.x,
    y: d.y
  }));
  const canonicalLinks = sortById(links, 'id').map(l => ({
    id: l.id,
    source: l.source,
    target: l.target,
    bandwidth: l.bandwidth,
    broken: l.broken === true
  }));

  const metricDevices = {};
  for (const id of Object.keys(deviceStatus || {}).sort()) {
    const s = deviceStatus[id];
    metricDevices[id] = { status: s.status, lastChange: s.lastChange };
  }
  const metricLinks = {};
  for (const id of Object.keys(linkStatus || {}).sort()) {
    const s = linkStatus[id];
    metricLinks[id] = {
      utilization: s.utilization,
      lastUpdate: s.lastUpdate,
      broken: s.broken === true
    };
  }

  return {
    devices: canonicalDevices,
    links: canonicalLinks,
    metrics: { devices: metricDevices, links: metricLinks },
    alerts: sortById(alerts || [], 'id')
  };
}

class TopologyGraph {
  constructor(options = {}) {
    this.cache = new AnalysisCache(options.cache);
    this.windowAnalyzer = null;
    this.windowAnalysis = null;
    this.windowParamsSignature = null;
    this.correlationTracker = null;
  }

  versionOf(snapshot) {
    return computeVersion(snapshot);
  }

  analyze(snapshot, params) {
    return analyzeTopology(snapshot, params || {});
  }

  async analyzeCached(snapshot, params) {
    return this.cache.getOrCompute(snapshot, params || {}, (snap, p) => analyzeTopology(snap, p));
  }

  diff(prevSnapshot, nextSnapshot) {
    return diffSnapshots(prevSnapshot, nextSnapshot);
  }

  async analyzeIncremental(prevAnalysis, prevSnapshot, nextSnapshot) {
    return incrementalAnalyze(prevAnalysis, prevSnapshot, nextSnapshot);
  }

  findPath(snapshot, sourceId, targetId) {
    const adj = buildAdjacency(snapshot.devices.map(d => d.id), snapshot.links);
    const activeAdj = buildActiveAdjacency(adj);
    return shortestPath(activeAdj, sourceId, targetId);
  }

  analyzeWindows(snapshot, samples, params) {
    const analysis = analyzeTopology(snapshot, {
      includeBridges: false,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });
    const componentMap = buildComponentMapFromAnalysis(analysis);
    return analyzeWindows(samples, componentMap, params);
  }

  initWindowAnalyzer(snapshot, params) {
    const analysis = analyzeTopology(snapshot, {
      includeBridges: false,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });
    this.windowAnalyzer = new IncrementalWindowAnalyzer(analysis, params);
    this.windowParamsSignature = paramsSignature(params);
    this.windowAnalysis = analysis;
    return this.windowAnalyzer;
  }

  addWindowSamples(samples) {
    if (!this.windowAnalyzer) {
      throw new Error('Window analyzer not initialized; call initWindowAnalyzer first');
    }
    return this.windowAnalyzer.addSamples(samples);
  }

  getWindowResult() {
    if (!this.windowAnalyzer) return null;
    return this.windowAnalyzer.getResult();
  }

  getWindowEvents(filter) {
    if (!this.windowAnalyzer) return [];
    return this.windowAnalyzer.getEvents(filter);
  }

  getWindows(componentId) {
    if (!this.windowAnalyzer) return {};
    return this.windowAnalyzer.getWindows(componentId);
  }

  correlate(snapshot, windowEvents, changes) {
    const analysis = analyzeTopology(snapshot, {
      includeBridges: true,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });
    return correlateRootCause(snapshot, analysis, windowEvents, changes);
  }

  initCorrelationTracker(snapshot) {
    this.correlationTracker = new CorrelationTracker(snapshot);
    return this.correlationTracker;
  }

  getCorrelationTracker() {
    return this.correlationTracker;
  }

  reviseCorrelation(windowEvents, changes, options) {
    if (!this.correlationTracker) {
      throw new Error('Correlation tracker not initialized; call initCorrelationTracker first');
    }
    return this.correlationTracker.revise(windowEvents, changes, options);
  }

  propagation(snapshot, linkId) {
    const analysis = analyzeTopology(snapshot, {
      includeBridges: true,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });
    return propagationFor(snapshot, analysis, linkId);
  }

  invalidateForChanges(changeSet) {
    if (!changeSet) {
      this.cache.clear();
      return;
    }
    this.cache.invalidateComponents(
      changeSet.affectedComponentIds || [],
      changeSet.affectedNodeIds || [],
      []
    );
  }

  cacheStats() {
    return this.cache.stats();
  }
}

module.exports = { TopologyGraph, buildSnapshot, canonicalSnapshot };
