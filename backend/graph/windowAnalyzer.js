'use strict';

const { compareIds, sortStringArray } = require('./sort');
const { stableStringify, fnv1aHash, computeParamsKey } = require('./version');
const {
  DEFAULT_WINDOW_PARAMS,
  toMs,
  alignWindowStart,
  bucketSamples,
  aggregateWindow,
  detectWindowEvents,
  createInitialStreakState,
  cloneStreakState
} = require('./timeWindow');

function compareEvents(a, b) {
  if (a.windowStart !== b.windowStart) return a.windowStart - b.windowStart;
  if (a.componentId !== b.componentId) return compareIds(a.componentId, b.componentId);
  if (a.metricType !== b.metricType) return compareIds(a.metricType, b.metricType);
  if (a.metricId !== b.metricId) return compareIds(a.metricId, b.metricId);
  return compareIds(a.type, b.type);
}

function snapshotStreakStateForComponent(streakState, component) {
  const snapshot = {
    links: {},
    devices: {}
  };
  for (const eid of component.edgeIds) {
    snapshot.links[eid] = {
      breachStreak: streakState.linkBreachStreak[eid] || 0,
      breachLevel: streakState.linkBreachLevel[eid] || null,
      breachStart: streakState.linkBreachStart[eid] || null,
      sustained: streakState.linkSustained[eid] || false,
      hadData: streakState.linkHadData[eid] !== false
    };
  }
  for (const nid of component.nodeIds) {
    snapshot.devices[nid] = {
      offlineStreak: streakState.deviceOfflineStreak[nid] || 0,
      alertStreak: streakState.deviceAlertStreak[nid] || 0,
      sustainedOffline: streakState.deviceSustainedOffline[nid] || false,
      sustainedAlert: streakState.deviceSustainedAlert[nid] || false,
      offlineStart: streakState.deviceOfflineStart[nid] || null,
      alertStart: streakState.deviceAlertStart[nid] || null,
      hadData: streakState.deviceHadData[nid] !== false
    };
  }
  return snapshot;
}

function restoreStreakStateForComponent(streakState, component, snapshot) {
  for (const eid of component.edgeIds) {
    const s = snapshot.links[eid];
    if (s) {
      streakState.linkBreachStreak[eid] = s.breachStreak;
      streakState.linkBreachLevel[eid] = s.breachLevel;
      streakState.linkBreachStart[eid] = s.breachStart;
      streakState.linkSustained[eid] = s.sustained;
      streakState.linkHadData[eid] = s.hadData;
    }
  }
  for (const nid of component.nodeIds) {
    const s = snapshot.devices[nid];
    if (s) {
      streakState.deviceOfflineStreak[nid] = s.offlineStreak;
      streakState.deviceAlertStreak[nid] = s.alertStreak;
      streakState.deviceSustainedOffline[nid] = s.sustainedOffline;
      streakState.deviceSustainedAlert[nid] = s.sustainedAlert;
      streakState.deviceOfflineStart[nid] = s.offlineStart;
      streakState.deviceAlertStart[nid] = s.offlineStart;
      streakState.deviceHadData[nid] = s.hadData;
    }
  }
}

class WindowAnalyzer {
  constructor(analysis, rawParams) {
    this.analysis = analysis;
    this.components = analysis.components;
    this.componentMap = new Map();
    for (const c of this.components) {
      this.componentMap.set(c.id, c);
    }

    this.params = { ...DEFAULT_WINDOW_PARAMS, ...(rawParams || {}) };
    this.params.thresholds = {
      ...DEFAULT_WINDOW_PARAMS.thresholds,
      ...((rawParams && rawParams.thresholds) || {})
    };
    this.paramsKey = computeParamsKey(this.params);

    this.allSamples = [];
    this.windowStates = new Map();
    this.events = [];
    this.streakState = createInitialStreakState(this.components);

    this.componentStreakSnapshots = new Map();
    for (const c of this.components) {
      this.componentStreakSnapshots.set(c.id, new Map());
    }

    this.windowVersion = 0;
    this.dataVersion = analysis.dataVersion || '0';
  }

  _version() {
    const sampleKey = this.allSamples
      .map(s => `${s.timestamp}:${JSON.stringify(s.links || {})}:${JSON.stringify(s.devices || {})}`)
      .join('|');
    return `win-${fnv1aHash(sampleKey + '|' + this.dataVersion + '|' + this.paramsKey)}`;
  }

  addSamples(newSamples) {
    if (!newSamples || newSamples.length === 0) return this.getResult();

    const sorted = newSamples.slice().sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
    this.allSamples = this.allSamples.concat(sorted).sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));

    const earliestNew = toMs(sorted[0].timestamp);
    const affectedWindowStart = alignWindowStart(earliestNew, this.params.windowSizeMs);

    const affectedComponentIds = new Set();
    for (const sample of sorted) {
      if (sample.links) {
        for (const linkId of Object.keys(sample.links)) {
          for (const c of this.components) {
            if (c.edgeIds.includes(linkId)) {
              affectedComponentIds.add(c.id);
              break;
            }
          }
        }
      }
      if (sample.devices) {
        for (const deviceId of Object.keys(sample.devices)) {
          for (const c of this.components) {
            if (c.nodeIds.includes(deviceId)) {
              affectedComponentIds.add(c.id);
              break;
            }
          }
        }
      }
    }

    const allSampleWindowStarts = new Set();
    let maxWindowStart = affectedWindowStart;
    for (const sample of this.allSamples) {
      const ws = alignWindowStart(toMs(sample.timestamp), this.params.windowSizeMs);
      if (ws >= affectedWindowStart) {
        allSampleWindowStarts.add(ws);
        if (ws > maxWindowStart) maxWindowStart = ws;
      }
    }

    const sortedWindowStarts = [];
    for (let ws = affectedWindowStart; ws <= maxWindowStart; ws += this.params.windowSizeMs) {
      sortedWindowStarts.push(ws);
    }

    for (const cid of affectedComponentIds) {
      const snapMap = this.componentStreakSnapshots.get(cid);
      let restored = false;

      const candidateKeys = Array.from(snapMap.keys())
        .filter(ws => ws <= affectedWindowStart)
        .sort((a, b) => b - a);

      if (candidateKeys.length > 0) {
        const snapshot = snapMap.get(candidateKeys[0]);
        restoreStreakStateForComponent(this.streakState, this.componentMap.get(cid), snapshot);
        restored = true;
      }

      if (!restored) {
        const component = this.componentMap.get(cid);
        const fresh = createInitialStreakState([component]);
        restoreStreakStateForComponent(this.streakState, component, snapshotStreakStateForComponent(fresh, component));
      }
    }

    for (const ws of sortedWindowStarts) {
      const windowEnd = ws + this.params.windowSizeMs;
      const windowSamples = this.allSamples.filter(s => {
        const ts = toMs(s.timestamp);
        return ts >= ws && ts < windowEnd;
      });

      for (const cid of affectedComponentIds) {
        const component = this.componentMap.get(cid);

        if (!this.windowStates.has(ws)) {
          this.windowStates.set(ws, new Map());
        }
        const compStates = this.windowStates.get(ws);

        const windowState = aggregateWindow(ws, windowEnd, windowSamples, component, this.params);
        compStates.set(cid, windowState);

        const newEvents = detectWindowEvents(windowState, component, this.params, this.streakState);
        this._removeEventsForWindow(ws, cid);
        this.events.push(...newEvents);

        const postSnapshot = snapshotStreakStateForComponent(this.streakState, component);
        this.componentStreakSnapshots.get(cid).set(windowEnd, postSnapshot);
      }
    }

    this.events.sort(compareEvents);
    this.windowVersion++;

    return this.getResult();
  }

  _removeEventsForWindow(windowStart, componentId) {
    this.events = this.events.filter(e =>
      !(e.windowStart === windowStart && e.componentId === componentId)
    );
  }

  getWindows() {
    const result = [];
    const sortedStarts = Array.from(this.windowStates.keys()).sort((a, b) => a - b);

    for (const ws of sortedStarts) {
      const compStates = this.windowStates.get(ws);
      const componentWindows = [];

      for (const cid of Array.from(compStates.keys()).sort(compareIds)) {
        componentWindows.push(compStates.get(cid));
      }

      result.push({
        windowStart: ws,
        windowEnd: ws + this.params.windowSizeMs,
        components: componentWindows
      });
    }

    return result;
  }

  getEvents(filter = {}) {
    let filtered = this.events;
    if (filter.componentId) {
      filtered = filtered.filter(e => e.componentId === filter.componentId);
    }
    if (filter.type) {
      filtered = filtered.filter(e => e.type === filter.type);
    }
    if (filter.severity) {
      filtered = filtered.filter(e => e.severity === filter.severity);
    }
    if (filter.metricType) {
      filtered = filtered.filter(e => e.metricType === filter.metricType);
    }
    if (filter.metricId) {
      filtered = filtered.filter(e => e.metricId === filter.metricId);
    }
    if (filter.windowStart !== undefined) {
      filtered = filtered.filter(e => e.windowStart >= filter.windowStart);
    }
    if (filter.windowEnd !== undefined) {
      filtered = filtered.filter(e => e.windowEnd <= filter.windowEnd);
    }
    return filtered;
  }

  getComponentWindows(componentId) {
    const result = [];
    const sortedStarts = Array.from(this.windowStates.keys()).sort((a, b) => a - b);
    for (const ws of sortedStarts) {
      const compStates = this.windowStates.get(ws);
      if (compStates && compStates.has(componentId)) {
        result.push(compStates.get(componentId));
      }
    }
    return result;
  }

  getComponentSummary(componentId) {
    const windows = this.getComponentWindows(componentId);
    const events = this.getEvents({ componentId });

    let totalSamples = 0;
    let totalGapMs = 0;
    let jitterCount = 0;
    let sustainedCount = 0;
    let recoveryCount = 0;
    let gapCount = 0;

    const linkStats = {};
    const deviceStats = {};

    for (const w of windows) {
      totalSamples += w.sampleCount;
      totalGapMs += w.dataGapMs;

      for (const [linkId, lm] of Object.entries(w.linkMetrics)) {
        if (!linkStats[linkId]) {
          linkStats[linkId] = {
            min: null, max: null, sum: 0, count: 0,
            warningWindows: 0, criticalWindows: 0
          };
        }
        const s = linkStats[linkId];
        if (lm.hadData) {
          if (s.min === null || lm.min < s.min) s.min = lm.min;
          if (s.max === null || lm.max > s.max) s.max = lm.max;
          s.sum += lm.avg * lm.sampleCount;
          s.count += lm.sampleCount;
          if (lm.last >= this.params.thresholds.critical) s.criticalWindows++;
          else if (lm.last >= this.params.thresholds.warning) s.warningWindows++;
        }
      }

      for (const [deviceId, dm] of Object.entries(w.deviceMetrics)) {
        if (!deviceStats[deviceId]) {
          deviceStats[deviceId] = {
            onlineWindows: 0, alertWindows: 0, offlineWindows: 0,
            totalTransitions: 0
          };
        }
        const s = deviceStats[deviceId];
        if (dm.hadData) {
          if (dm.lastStatus === 'online') s.onlineWindows++;
          else if (dm.lastStatus === 'alert') s.alertWindows++;
          else if (dm.lastStatus === 'offline') s.offlineWindows++;
          s.totalTransitions += dm.transitions;
        }
      }
    }

    for (const e of events) {
      if (e.type === 'jitter') jitterCount++;
      else if (e.type === 'sustained_breach') sustainedCount++;
      else if (e.type === 'recovery') recoveryCount++;
      else if (e.type === 'data_gap') gapCount++;
    }

    const linkAverages = {};
    for (const [id, s] of Object.entries(linkStats)) {
      linkAverages[id] = {
        min: s.min,
        max: s.max,
        avg: s.count > 0 ? Math.round((s.sum / s.count) * 100) / 100 : null,
        warningWindows: s.warningWindows,
        criticalWindows: s.criticalWindows
      };
    }

    return {
      componentId,
      windowCount: windows.length,
      totalSamples,
      totalGapMs,
      eventCounts: {
        jitter: jitterCount,
        sustained_breach: sustainedCount,
        recovery: recoveryCount,
        data_gap: gapCount
      },
      linkStats: linkAverages,
      deviceStats
    };
  }

  getResult() {
    const componentSummaries = {};
    for (const c of this.components) {
      componentSummaries[c.id] = this.getComponentSummary(c.id);
    }

    return {
      version: this._version(),
      dataVersion: this.dataVersion,
      paramsKey: this.paramsKey,
      params: this.params,
      windows: this.getWindows(),
      events: this.events,
      componentSummaries,
      totalSamples: this.allSamples.length,
      windowCount: this.windowStates.size,
      eventCount: this.events.length
    };
  }
}

function analyzeWindows(analysis, samples, rawParams) {
  const analyzer = new WindowAnalyzer(analysis, rawParams);
  if (samples && samples.length > 0) {
    analyzer.addSamples(samples);
  }
  return analyzer.getResult();
}

module.exports = {
  WindowAnalyzer,
  analyzeWindows,
  compareEvents
};
