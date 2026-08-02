'use strict';

const { fnv1aHash } = require('./version');
const { compareIds, sortStringArray } = require('./sort');

const DEFAULT_WINDOW_PARAMS = {
  windowSizeMs: 60000,
  jitterMinCrossings: 2,
  sustainedWindows: 3,
  expectedIntervalMs: 10000,
  gapThresholdMs: 30000,
  thresholds: {
    warning: 80,
    critical: 90
  }
};

function toMs(timestamp) {
  if (typeof timestamp === 'number') return timestamp;
  return new Date(timestamp).getTime();
}

function toIso(ms) {
  return new Date(ms).toISOString();
}

function alignWindowStart(timestampMs, windowSizeMs) {
  return Math.floor(timestampMs / windowSizeMs) * windowSizeMs;
}

function makeEventId(componentId, type, metricType, metricId, windowStart, windowEnd) {
  const key = `${componentId}|${type}|${metricType}|${metricId}|${windowStart}|${windowEnd}`;
  return `evt-${fnv1aHash(key)}`;
}

function bucketSamples(samples, windowSizeMs) {
  const buckets = new Map();
  for (const sample of samples) {
    const ts = toMs(sample.timestamp);
    const windowStart = alignWindowStart(ts, windowSizeMs);
    if (!buckets.has(windowStart)) {
      buckets.set(windowStart, []);
    }
    buckets.get(windowStart).push(sample);
  }
  for (const [, arr] of buckets) {
    arr.sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
  }
  return buckets;
}

function aggregateWindow(windowStart, windowEnd, samples, component, params) {
  const threshold = params.thresholds;
  const nodeSet = new Set(component.nodeIds);
  const edgeSet = new Set(component.edgeIds);

  const linkAgg = {};
  const deviceAgg = {};
  let totalGapMs = 0;
  let maxGapMs = 0;

  for (const linkId of component.edgeIds) {
    linkAgg[linkId] = {
      samples: [],
      min: null,
      max: null,
      sum: 0,
      count: 0,
      first: null,
      last: null,
      firstTs: null,
      lastTs: null,
      warningCrossings: 0,
      criticalCrossings: 0,
      aboveWarningSamples: 0,
      aboveCriticalSamples: 0,
      prevAboveWarning: false,
      prevAboveCritical: false
    };
  }

  for (const deviceId of component.nodeIds) {
    deviceAgg[deviceId] = {
      statusDistribution: { online: 0, alert: 0, offline: 0 },
      first: null,
      last: null,
      transitions: 0,
      prevStatus: null
    };
  }

  let prevSampleTs = null;

  for (const sample of samples) {
    const ts = toMs(sample.timestamp);

    if (prevSampleTs !== null) {
      const gap = ts - prevSampleTs;
      if (gap > maxGapMs) maxGapMs = gap;
      if (gap > params.gapThresholdMs) {
        totalGapMs += gap - params.expectedIntervalMs;
      }
    }
    prevSampleTs = ts;

    if (sample.links) {
      for (const linkId of Object.keys(sample.links)) {
        if (!edgeSet.has(linkId)) continue;
        const agg = linkAgg[linkId];
        if (!agg) continue;
        const util = sample.links[linkId].utilization;
        if (typeof util !== 'number') continue;

        agg.samples.push({ ts, value: util });
        agg.count++;
        agg.sum += util;
        if (agg.min === null || util < agg.min) agg.min = util;
        if (agg.max === null || util > agg.max) agg.max = util;
        if (agg.first === null) { agg.first = util; agg.firstTs = ts; }
        agg.last = util;
        agg.lastTs = ts;

        const isWarning = util >= threshold.warning;
        const isCritical = util >= threshold.critical;
        if (isWarning) agg.aboveWarningSamples++;
        if (isCritical) agg.aboveCriticalSamples++;
        if (isWarning && !agg.prevAboveWarning) agg.warningCrossings++;
        if (isCritical && !agg.prevAboveCritical) agg.criticalCrossings++;
        agg.prevAboveWarning = isWarning;
        agg.prevAboveCritical = isCritical;
      }
    }

    if (sample.devices) {
      for (const deviceId of Object.keys(sample.devices)) {
        if (!nodeSet.has(deviceId)) continue;
        const agg = deviceAgg[deviceId];
        if (!agg) continue;
        const status = sample.devices[deviceId].status || 'online';
        if (agg.statusDistribution[status] !== undefined) {
          agg.statusDistribution[status]++;
        }
        if (agg.first === null) agg.first = status;
        if (agg.prevStatus !== null && agg.prevStatus !== status) {
          agg.transitions++;
        }
        agg.prevStatus = status;
        agg.last = status;
      }
    }
  }

  const linkMetrics = {};
  for (const linkId of component.edgeIds) {
    const agg = linkAgg[linkId];
    if (agg.count === 0) {
      linkMetrics[linkId] = {
        min: null, max: null, avg: null,
        first: null, last: null,
        sampleCount: 0,
        warningCrossings: 0,
        criticalCrossings: 0,
        aboveWarningRatio: 0,
        aboveCriticalRatio: 0,
        hadData: false
      };
    } else {
      linkMetrics[linkId] = {
        min: agg.min,
        max: agg.max,
        avg: Math.round((agg.sum / agg.count) * 100) / 100,
        first: agg.first,
        last: agg.last,
        firstTs: agg.firstTs,
        lastTs: agg.lastTs,
        sampleCount: agg.count,
        warningCrossings: agg.warningCrossings,
        criticalCrossings: agg.criticalCrossings,
        aboveWarningRatio: Math.round((agg.aboveWarningSamples / agg.count) * 1000) / 1000,
        aboveCriticalRatio: Math.round((agg.aboveCriticalSamples / agg.count) * 1000) / 1000,
        hadData: true
      };
    }
  }

  const deviceMetrics = {};
  for (const deviceId of component.nodeIds) {
    const agg = deviceAgg[deviceId];
    deviceMetrics[deviceId] = {
      firstStatus: agg.first,
      lastStatus: agg.last,
      transitions: agg.transitions,
      statusDistribution: { ...agg.statusDistribution },
      sampleCount: agg.statusDistribution.online + agg.statusDistribution.alert + agg.statusDistribution.offline,
      hadData: agg.first !== null
    };
  }

  return {
    componentId: component.id,
    windowStart,
    windowEnd,
    sampleCount: samples.length,
    linkMetrics,
    deviceMetrics,
    dataGapMs: totalGapMs > 0 ? totalGapMs : 0,
    maxGapMs,
    hasDataGap: totalGapMs > 0 || maxGapMs > params.gapThresholdMs
  };
}

function detectWindowEvents(windowState, component, params, streakState) {
  const events = [];
  const threshold = params.thresholds;

  for (const linkId of component.edgeIds) {
    const lm = windowState.linkMetrics[linkId];
    if (!lm || !lm.hadData) {
      if (streakState.linkHadData[linkId]) {
        events.push({
          type: 'data_gap',
          metricType: 'link',
          metricId: linkId,
          severity: 'warning',
          details: {
            reason: 'no_samples_in_window',
            windowStart: windowState.windowStart,
            windowEnd: windowState.windowEnd
          }
        });
        streakState.linkHadData[linkId] = false;
      }
      continue;
    }
    streakState.linkHadData[linkId] = true;

    const isJitter = lm.warningCrossings >= params.jitterMinCrossings &&
      lm.last < threshold.warning;

    const breachLevel = lm.last >= threshold.critical ? 'critical' :
                        lm.last >= threshold.warning ? 'warning' : null;
    const prevBreach = streakState.linkBreachStreak[linkId] || 0;

    if (isJitter) {
      events.push({
        type: 'jitter',
        metricType: 'link',
        metricId: linkId,
        severity: lm.max >= threshold.critical ? 'critical' : 'warning',
        details: {
          crossings: lm.warningCrossings,
          criticalCrossings: lm.criticalCrossings,
          min: lm.min,
          max: lm.max,
          avg: lm.avg,
          first: lm.first,
          last: lm.last
        }
      });
    }

    if (breachLevel) {
      const newStreak = prevBreach + 1;
      streakState.linkBreachStreak[linkId] = newStreak;

      if (newStreak === 1) {
        streakState.linkBreachLevel[linkId] = breachLevel;
      }

      if (newStreak >= params.sustainedWindows && !streakState.linkSustained[linkId]) {
        streakState.linkSustained[linkId] = true;
        events.push({
          type: 'sustained_breach',
          metricType: 'link',
          metricId: linkId,
          severity: streakState.linkBreachLevel[linkId] || breachLevel,
          details: {
            consecutiveWindows: newStreak,
            level: streakState.linkBreachLevel[linkId] || breachLevel,
            lastValue: lm.last,
            avg: lm.avg,
            max: lm.max,
            breachStartWindow: streakState.linkBreachStart[linkId] || windowState.windowStart
          }
        });
      }

      if (newStreak === 1) {
        streakState.linkBreachStart[linkId] = windowState.windowStart;
      }
    } else {
      if (streakState.linkSustained[linkId]) {
        events.push({
          type: 'recovery',
          metricType: 'link',
          metricId: linkId,
          severity: 'info',
          details: {
            sustainedWindows: prevBreach,
            recoveredAt: windowState.windowStart,
            lastValue: lm.last
          }
        });
        streakState.linkSustained[linkId] = false;
        streakState.linkBreachLevel[linkId] = null;
        streakState.linkBreachStart[linkId] = null;
      }
      streakState.linkBreachStreak[linkId] = 0;
    }
  }

  for (const deviceId of component.nodeIds) {
    const dm = windowState.deviceMetrics[deviceId];
    if (!dm || !dm.hadData) {
      if (streakState.deviceHadData[deviceId]) {
        events.push({
          type: 'data_gap',
          metricType: 'device',
          metricId: deviceId,
          severity: 'warning',
          details: {
            reason: 'no_samples_in_window',
            windowStart: windowState.windowStart,
            windowEnd: windowState.windowEnd
          }
        });
        streakState.deviceHadData[deviceId] = false;
      }
      continue;
    }
    streakState.deviceHadData[deviceId] = true;

    const isOffline = dm.lastStatus === 'offline';
    const isAlert = dm.lastStatus === 'alert';
    const prevOfflineStreak = streakState.deviceOfflineStreak[deviceId] || 0;
    const prevAlertStreak = streakState.deviceAlertStreak[deviceId] || 0;

    if (dm.transitions >= params.jitterMinCrossings && dm.lastStatus === 'online') {
      events.push({
        type: 'jitter',
        metricType: 'device',
        metricId: deviceId,
        severity: 'warning',
        details: {
          transitions: dm.transitions,
          statusDistribution: dm.statusDistribution,
          firstStatus: dm.firstStatus,
          lastStatus: dm.lastStatus
        }
      });
    }

    if (isOffline) {
      const newStreak = prevOfflineStreak + 1;
      streakState.deviceOfflineStreak[deviceId] = newStreak;
      if (newStreak >= params.sustainedWindows && !streakState.deviceSustainedOffline[deviceId]) {
        streakState.deviceSustainedOffline[deviceId] = true;
        if (!streakState.deviceOfflineStart[deviceId]) {
          streakState.deviceOfflineStart[deviceId] = windowState.windowStart;
        }
        events.push({
          type: 'sustained_breach',
          metricType: 'device',
          metricId: deviceId,
          severity: 'critical',
          details: {
            consecutiveWindows: newStreak,
            level: 'offline',
            lastStatus: dm.lastStatus,
            breachStartWindow: streakState.deviceOfflineStart[deviceId]
          }
        });
      }
    } else {
      if (streakState.deviceSustainedOffline[deviceId]) {
        events.push({
          type: 'recovery',
          metricType: 'device',
          metricId: deviceId,
          severity: 'info',
          details: {
            sustainedWindows: prevOfflineStreak,
            recoveredAt: windowState.windowStart,
            lastStatus: dm.lastStatus
          }
        });
        streakState.deviceSustainedOffline[deviceId] = false;
        streakState.deviceOfflineStart[deviceId] = null;
      }
      streakState.deviceOfflineStreak[deviceId] = 0;
    }

    if (isAlert) {
      const newStreak = prevAlertStreak + 1;
      streakState.deviceAlertStreak[deviceId] = newStreak;
      if (newStreak >= params.sustainedWindows && !streakState.deviceSustainedAlert[deviceId]) {
        streakState.deviceSustainedAlert[deviceId] = true;
        if (!streakState.deviceAlertStart[deviceId]) {
          streakState.deviceAlertStart[deviceId] = windowState.windowStart;
        }
        events.push({
          type: 'sustained_breach',
          metricType: 'device',
          metricId: deviceId,
          severity: 'warning',
          details: {
            consecutiveWindows: newStreak,
            level: 'alert',
            lastStatus: dm.lastStatus,
            breachStartWindow: streakState.deviceAlertStart[deviceId]
          }
        });
      }
    } else {
      if (streakState.deviceSustainedAlert[deviceId]) {
        events.push({
          type: 'recovery',
          metricType: 'device',
          metricId: deviceId,
          severity: 'info',
          details: {
            sustainedWindows: prevAlertStreak,
            recoveredAt: windowState.windowStart,
            lastStatus: dm.lastStatus
          }
        });
        streakState.deviceSustainedAlert[deviceId] = false;
        streakState.deviceAlertStart[deviceId] = null;
      }
      streakState.deviceAlertStreak[deviceId] = 0;
    }
  }

  if (windowState.hasDataGap) {
    const existingGap = events.find(e => e.type === 'data_gap');
    if (!existingGap && windowState.maxGapMs > params.gapThresholdMs) {
      events.push({
        type: 'data_gap',
        metricType: 'component',
        metricId: component.id,
        severity: 'warning',
        details: {
          maxGapMs: windowState.maxGapMs,
          totalGapMs: windowState.dataGapMs,
          windowStart: windowState.windowStart,
          windowEnd: windowState.windowEnd
        }
      });
    }
  }

  return events.map(e => ({
    id: makeEventId(
      component.id,
      e.type,
      e.metricType,
      e.metricId,
      windowState.windowStart,
      windowState.windowEnd
    ),
    componentId: component.id,
    windowStart: windowState.windowStart,
    windowEnd: windowState.windowEnd,
    ...e
  }));
}

function createInitialStreakState(components) {
  const state = {
    linkBreachStreak: {},
    linkBreachLevel: {},
    linkBreachStart: {},
    linkSustained: {},
    linkHadData: {},
    deviceOfflineStreak: {},
    deviceAlertStreak: {},
    deviceSustainedOffline: {},
    deviceSustainedAlert: {},
    deviceOfflineStart: {},
    deviceAlertStart: {},
    deviceHadData: {}
  };
  for (const c of components) {
    for (const eid of c.edgeIds) {
      state.linkBreachStreak[eid] = 0;
      state.linkBreachLevel[eid] = null;
      state.linkBreachStart[eid] = null;
      state.linkSustained[eid] = false;
      state.linkHadData[eid] = false;
    }
    for (const nid of c.nodeIds) {
      state.deviceOfflineStreak[nid] = 0;
      state.deviceAlertStreak[nid] = 0;
      state.deviceSustainedOffline[nid] = false;
      state.deviceSustainedAlert[nid] = false;
      state.deviceOfflineStart[nid] = null;
      state.deviceAlertStart[nid] = null;
      state.deviceHadData[nid] = false;
    }
  }
  return state;
}

function cloneStreakState(state) {
  return {
    linkBreachStreak: { ...state.linkBreachStreak },
    linkBreachLevel: { ...state.linkBreachLevel },
    linkBreachStart: { ...state.linkBreachStart },
    linkSustained: { ...state.linkSustained },
    linkHadData: { ...state.linkHadData },
    deviceOfflineStreak: { ...state.deviceOfflineStreak },
    deviceAlertStreak: { ...state.deviceAlertStreak },
    deviceSustainedOffline: { ...state.deviceSustainedOffline },
    deviceSustainedAlert: { ...state.deviceSustainedAlert },
    deviceOfflineStart: { ...state.deviceOfflineStart },
    deviceAlertStart: { ...state.deviceAlertStart },
    deviceHadData: { ...state.deviceHadData }
  };
}

module.exports = {
  DEFAULT_WINDOW_PARAMS,
  toMs,
  toIso,
  alignWindowStart,
  makeEventId,
  bucketSamples,
  aggregateWindow,
  detectWindowEvents,
  createInitialStreakState,
  cloneStreakState
};
