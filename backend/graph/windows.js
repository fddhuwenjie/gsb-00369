'use strict';

const { compareId, sortById, stableHashString, stableStringify } = require('./util');

const DEFAULT_PARAMS = Object.freeze({
  windowMs: 60000,
  origin: 0,
  persistenceWindows: 2,
  gapToleranceWindows: 3,
  warningThreshold: 80,
  criticalThreshold: 90
});

function normalizeParams(params) {
  const defaults = {
    windowMs: 60000,
    origin: 0,
    persistenceWindows: 2,
    gapToleranceWindows: 3,
    warningThreshold: 80,
    criticalThreshold: 90
  };
  const provided = {};
  const source = params || {};
  for (const key of Object.keys(defaults)) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== '') {
      defaults[key] = Number(source[key]);
    }
  }
  return Object.freeze(defaults);
}

function windowStart(timestampMs, params) {
  const offset = timestampMs - params.origin;
  return params.origin + Math.floor(offset / params.windowMs) * params.windowMs;
}

function parseTime(t) {
  if (typeof t === 'number') return t;
  const n = Date.parse(t);
  if (Number.isNaN(n)) throw new Error('invalid timestamp: ' + t);
  return n;
}

function canonicalizeSamples(samples) {
  const bySeries = new Map();
  for (const s of samples || []) {
    if (!s || s.id === undefined || s.id === null || s.t === undefined || s.t === null) continue;
    const id = String(s.id);
    const value = s.utilization === undefined || s.utilization === null ? null : Number(s.utilization);
    const broken = s.broken === true;
    const t = parseTime(s.t);
    if (!bySeries.has(id)) bySeries.set(id, []);
    bySeries.get(id).push({ id, t, value, broken });
  }
  for (const list of bySeries.values()) {
    list.sort((a, b) => (a.t - b.t) || compareId(a.id, b.id));
  }
  return bySeries;
}

function aggregateWindowBuckets(seriesSamples, params) {
  const buckets = new Map();
  for (const sample of seriesSamples) {
    const ws = windowStart(sample.t, params);
    if (!buckets.has(ws)) {
      buckets.set(ws, { start: ws, values: [], broken: false, sampleCount: 0, lastSampleT: 0 });
    }
    const bucket = buckets.get(ws);
    if (sample.broken) {
      bucket.broken = true;
    } else if (sample.value !== null) {
      bucket.values.push(sample.value);
    }
    bucket.sampleCount++;
    if (sample.t > bucket.lastSampleT) bucket.lastSampleT = sample.t;
  }
  const result = [];
  for (const [start, b] of buckets) {
    let avg = null;
    let max = null;
    let min = null;
    if (b.values.length > 0) {
      let sum = 0;
      max = -Infinity;
      min = Infinity;
      for (const v of b.values) {
        sum += v;
        if (v > max) max = v;
        if (v < min) min = v;
      }
      avg = sum / b.values.length;
    }
    result.push({
      start,
      end: start + params.windowMs,
      avg: avg === null ? null : Math.round(avg * 1000) / 1000,
      max: max === null ? null : max,
      min: min === null ? null : min,
      broken: b.broken,
      sampleCount: b.sampleCount
    });
  }
  result.sort((a, b) => a.start - b.start);
  return result;
}

function levelFor(value, broken, params) {
  if (broken) return 'down';
  if (value === null || value === undefined) return 'unknown';
  if (value >= params.criticalThreshold) return 'critical';
  if (value >= params.warningThreshold) return 'warning';
  return 'normal';
}

function eventId(componentId, seriesId, type, windowStartMs) {
  const key = [componentId, seriesId, type, String(windowStartMs)].join('|');
  return 'we-' + stableHashString(key);
}

function analyzeSeriesWindows(componentId, seriesId, buckets, params) {
  const events = [];
  const windowStates = [];
  let breachStreak = 0;
  let breachLevel = null;
  let breachStart = null;
  let sustainedFiredFor = null;
  let lastSeenWindow = null;

  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    const peakValue = bucket.broken ? null : (bucket.max === null || bucket.max === undefined ? bucket.avg : bucket.max);
    const level = levelFor(peakValue, bucket.broken, params);
    const state = {
      start: bucket.start,
      end: bucket.end,
      level,
      avg: bucket.avg,
      max: bucket.max,
      min: bucket.min,
      sampleCount: bucket.sampleCount,
      gap: false
    };

    if (lastSeenWindow !== null) {
      const gapWindows = Math.round((bucket.start - lastSeenWindow) / params.windowMs) - 1;
      if (gapWindows >= params.gapToleranceWindows) {
        const gapStart = lastSeenWindow + params.windowMs;
        state.gap = true;
        events.push({
          id: eventId(componentId, seriesId, 'gap', gapStart),
          componentId,
          seriesId,
          type: 'gap',
          severity: 'warning',
          start: gapStart,
          end: bucket.start,
          missingWindows: gapWindows,
          windowStart: gapStart
        });
        if (breachStreak > 0) {
          breachStreak = 0;
          breachLevel = null;
          breachStart = null;
          sustainedFiredFor = null;
        }
      }
    }

    if (level === 'warning' || level === 'critical') {
      if (breachStreak === 0) {
        breachStreak = 1;
        breachLevel = level;
        breachStart = bucket.start;
      } else {
        if (level === 'critical') breachLevel = 'critical';
        breachStreak++;
      }
      if (breachStreak >= params.persistenceWindows && sustainedFiredFor !== bucket.start) {
        events.push({
          id: eventId(componentId, seriesId, 'sustained', breachStart),
          componentId,
          seriesId,
          type: 'sustained',
          severity: breachLevel,
          start: breachStart,
          end: bucket.end,
          durationWindows: breachStreak,
          level: breachLevel,
          windowStart: breachStart
        });
        sustainedFiredFor = bucket.start;
      }
    } else {
      if (breachStreak > 0) {
        if (breachStreak < params.persistenceWindows && (level === 'normal' || level === 'down')) {
          events.push({
            id: eventId(componentId, seriesId, 'jitter', breachStart),
            componentId,
            seriesId,
            type: 'jitter',
            severity: breachLevel,
            start: breachStart,
            end: bucket.start,
            durationWindows: breachStreak,
            level: breachLevel,
            windowStart: breachStart
          });
        } else if (level === 'normal' && breachStreak >= params.persistenceWindows) {
          events.push({
            id: eventId(componentId, seriesId, 'recovery', bucket.start),
            componentId,
            seriesId,
            type: 'recovery',
            severity: 'info',
            start: bucket.start,
            end: bucket.end,
            fromLevel: breachLevel,
            windowStart: bucket.start
          });
        }
        breachStreak = 0;
        breachLevel = null;
        breachStart = null;
        sustainedFiredFor = null;
      }
    }

    lastSeenWindow = bucket.start;
    windowStates.push(state);
  }

  return { windowStates, events };
}

function summarizeComponent(componentId, seriesResults, params) {
  let totalWindows = 0;
  let sustainedCount = 0;
  let jitterCount = 0;
  let recoveryCount = 0;
  let gapCount = 0;
  let maxSeverity = 'info';
  const severityRank = { info: 0, warning: 1, critical: 2 };
  const seriesSummaries = [];

  for (const [seriesId, result] of seriesResults) {
    totalWindows = Math.max(totalWindows, result.windowStates.length);
    let seriesMax = null;
    let seriesSum = 0;
    let seriesCount = 0;
    let seriesSustained = 0;
    let seriesJitter = 0;
    let seriesRecovery = 0;
    let seriesGap = 0;
    for (const e of result.events) {
      if (e.type === 'sustained') { sustainedCount++; seriesSustained++; }
      if (e.type === 'jitter') { jitterCount++; seriesJitter++; }
      if (e.type === 'recovery') { recoveryCount++; seriesRecovery++; }
      if (e.type === 'gap') { gapCount++; seriesGap++; }
      if (severityRank[e.severity] > severityRank[maxSeverity]) maxSeverity = e.severity;
    }
    for (const w of result.windowStates) {
      if (w.avg !== null) {
        seriesSum += w.avg;
        seriesCount++;
        if (seriesMax === null || w.max > seriesMax) seriesMax = w.max;
      }
    }
    seriesSummaries.push({
      seriesId,
      windows: result.windowStates.length,
      sustained: seriesSustained,
      jitter: seriesJitter,
      recovery: seriesRecovery,
      gap: seriesGap,
      averageUtilization: seriesCount === 0 ? null : Math.round((seriesSum / seriesCount) * 1000) / 1000,
      maxUtilization: seriesMax
    });
  }

  seriesSummaries.sort((a, b) => compareId(a.seriesId, b.seriesId));

  return {
    componentId,
    totalWindows,
    sustained: sustainedCount,
    jitter: jitterCount,
    recovery: recoveryCount,
    gap: gapCount,
    maxSeverity,
    series: seriesSummaries
  };
}

function analyzeWindows(samples, componentMap, params) {
  const p = normalizeParams(params);
  const bySeries = canonicalizeSamples(samples);
  const events = [];
  const componentSeries = new Map();
  const windowStatesBySeries = new Map();

  for (const [seriesId, seriesSamples] of bySeries) {
    const componentId = componentMap.get(seriesId) || 'cc-unassigned';
    const buckets = aggregateWindowBuckets(seriesSamples, p);
    const result = analyzeSeriesWindows(componentId, seriesId, buckets, p);
    if (!componentSeries.has(componentId)) componentSeries.set(componentId, new Map());
    componentSeries.get(componentId).set(seriesId, result);
    for (const e of result.events) events.push(e);
    windowStatesBySeries.set(seriesId, result.windowStates);
  }

  const componentSummaries = [];
  for (const [componentId, seriesResults] of componentSeries) {
    componentSummaries.push(summarizeComponent(componentId, seriesResults, p));
  }
  componentSummaries.sort((a, b) => compareId(a.componentId, b.componentId));

  events.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.type !== b.type) return compareId(a.type, b.type);
    if (a.componentId !== b.componentId) return compareId(a.componentId, b.componentId);
    return compareId(a.seriesId, b.seriesId);
  });

  const windowSeries = {};
  for (const [seriesId, states] of windowStatesBySeries) {
    windowSeries[seriesId] = states;
  }

  return {
    params: p,
    events,
    componentSummaries,
    windows: windowSeries
  };
}

function paramsSignature(params) {
  const p = normalizeParams(params);
  return stableHashString(stableStringify(p));
}

function buildComponentMapFromAnalysis(analysis) {
  const map = new Map();
  for (const component of analysis.components || []) {
    for (const linkId of component.links || []) {
      map.set(linkId, component.id);
    }
    for (const nodeId of component.nodes || []) {
      map.set(nodeId, component.id);
    }
  }
  return map;
}

module.exports = {
  DEFAULT_PARAMS,
  normalizeParams,
  windowStart,
  parseTime,
  canonicalizeSamples,
  aggregateWindowBuckets,
  analyzeSeriesWindows,
  analyzeWindows,
  summarizeComponent,
  eventId,
  paramsSignature,
  buildComponentMapFromAnalysis,
  levelFor
};
