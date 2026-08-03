'use strict';

const { compareId, stableHashString, stableStringify } = require('./util');
const {
  analyzeWindows,
  normalizeParams,
  parseTime,
  eventId,
  buildComponentMapFromAnalysis,
  canonicalizeSamples,
  aggregateWindowBuckets,
  analyzeSeriesWindows
} = require('./windows');

class IncrementalWindowAnalyzer {
  constructor(analysis, params) {
    this.params = normalizeParams(params);
    this.componentMap = buildComponentMapFromAnalysis(analysis);
    this.samplesBySeries = new Map();
    this.events = [];
    this.componentSummaries = new Map();
    this.windowStatesBySeries = new Map();
    this.lastRecomputedComponents = new Set();
  }

  addSamples(samples) {
    const bySeries = canonicalizeSamples(samples);
    const touchedComponents = new Set();
    const touchedSeries = new Set();

    for (const [seriesId, newSamples] of bySeries) {
      if (!this.samplesBySeries.has(seriesId)) this.samplesBySeries.set(seriesId, []);
      const existing = this.samplesBySeries.get(seriesId);
      const existingTimes = new Set(existing.map(s => s.t + ':' + s.value + ':' + s.broken));
      for (const s of newSamples) {
        const key = s.t + ':' + s.value + ':' + s.broken;
        if (!existingTimes.has(key)) {
          existing.push(s);
          existingTimes.add(key);
        }
      }
      existing.sort((a, b) => (a.t - b.t) || compareId(a.id, b.id));
      touchedSeries.add(seriesId);
      touchedComponents.add(this.componentMap.get(seriesId) || 'cc-unassigned');
    }

    this._recomputeComponents(touchedComponents);
    this.lastRecomputedComponents = touchedComponents;
    return {
      recomputedComponents: Array.from(touchedComponents).sort(compareId),
      touchedSeries: Array.from(touchedSeries).sort(compareId)
    };
  }

  _recomputeComponents(componentIds) {
    const oldEvents = this.events.filter(e => !componentIds.has(e.componentId));
    const newEvents = [];

    const componentToSeries = new Map();
    for (const [seriesId] of this.samplesBySeries) {
      const compId = this.componentMap.get(seriesId) || 'cc-unassigned';
      if (!componentToSeries.has(compId)) componentToSeries.set(compId, []);
      componentToSeries.get(compId).push(seriesId);
    }

    for (const componentId of componentIds) {
      this.componentSummaries.delete(componentId);
      const seriesIds = (componentToSeries.get(componentId) || []).slice().sort(compareId);

      const seriesResults = new Map();
      let totalWindows = 0;
      let sustained = 0, jitter = 0, recovery = 0, gap = 0;
      let maxSeverity = 'info';
      const severityRank = { info: 0, warning: 1, critical: 2 };
      const seriesSummaries = [];

      for (const seriesId of seriesIds) {
        const samples = this.samplesBySeries.get(seriesId) || [];
        if (samples.length === 0) continue;
        const buckets = aggregateWindowBuckets(samples, this.params);
        const result = analyzeSeriesWindows(componentId, seriesId, buckets, this.params);
        seriesResults.set(seriesId, result);
        this.windowStatesBySeries.set(seriesId, result.windowStates);

        let seriesMax = null;
        let seriesSum = 0;
        let seriesCount = 0;
        let sSus = 0, sJit = 0, sRec = 0, sGap = 0;
        for (const e of result.events) {
          newEvents.push(e);
          if (e.type === 'sustained') { sustained++; sSus++; }
          if (e.type === 'jitter') { jitter++; sJit++; }
          if (e.type === 'recovery') { recovery++; sRec++; }
          if (e.type === 'gap') { gap++; sGap++; }
          if (severityRank[e.severity] > severityRank[maxSeverity]) maxSeverity = e.severity;
        }
        for (const w of result.windowStates) {
          if (w.avg !== null) {
            seriesSum += w.avg;
            seriesCount++;
            if (seriesMax === null || w.max > seriesMax) seriesMax = w.max;
          }
        }
        totalWindows = Math.max(totalWindows, result.windowStates.length);
        seriesSummaries.push({
          seriesId,
          windows: result.windowStates.length,
          sustained: sSus,
          jitter: sJit,
          recovery: sRec,
          gap: sGap,
          averageUtilization: seriesCount === 0 ? null : Math.round((seriesSum / seriesCount) * 1000) / 1000,
          maxUtilization: seriesMax
        });
      }

      seriesSummaries.sort((a, b) => compareId(a.seriesId, b.seriesId));
      this.componentSummaries.set(componentId, {
        componentId,
        totalWindows,
        sustained,
        jitter,
        recovery,
        gap,
        maxSeverity,
        series: seriesSummaries
      });
    }

    this.events = oldEvents.concat(newEvents);
    this.events.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      if (a.type !== b.type) return compareId(a.type, b.type);
      if (a.componentId !== b.componentId) return compareId(a.componentId, b.componentId);
      return compareId(a.seriesId, b.seriesId);
    });
  }

  getResult() {
    const componentSummaries = Array.from(this.componentSummaries.values())
      .sort((a, b) => compareId(a.componentId, b.componentId));
    const windows = {};
    for (const [seriesId, states] of this.windowStatesBySeries) {
      windows[seriesId] = states;
    }
    return {
      params: this.params,
      events: this.events,
      componentSummaries,
      windows,
      recomputedComponents: Array.from(this.lastRecomputedComponents).sort(compareId)
    };
  }

  getEvents(filter = {}) {
    let filtered = this.events;
    if (filter.componentId) filtered = filtered.filter(e => e.componentId === filter.componentId);
    if (filter.type) filtered = filtered.filter(e => e.type === filter.type);
    if (filter.severity) filtered = filtered.filter(e => e.severity === filter.severity);
    if (filter.seriesId) filtered = filtered.filter(e => e.seriesId === filter.seriesId);
    return filtered;
  }

  getWindows(componentId) {
    if (!componentId) return this.windowStatesBySeries;
    const result = {};
    for (const [seriesId, compId] of this.componentMap) {
      if (compId === componentId && this.windowStatesBySeries.has(seriesId)) {
        result[seriesId] = this.windowStatesBySeries.get(seriesId);
      }
    }
    return result;
  }
}

function analyzeWindowsIncremental(analysis, samples, params) {
  const analyzer = new IncrementalWindowAnalyzer(analysis, params);
  analyzer.addSamples(samples);
  return analyzer.getResult();
}

function compareResults(a, b) {
  return stableStringify(omitMeta(a)) === stableStringify(omitMeta(b));
}

function omitMeta(result) {
  return {
    params: result.params,
    events: result.events,
    componentSummaries: result.componentSummaries,
    windows: result.windows
  };
}

module.exports = {
  IncrementalWindowAnalyzer,
  analyzeWindowsIncremental,
  compareResults
};
