'use strict';

const {
  analyzeWindows,
  IncrementalWindowAnalyzer,
  compareWindowResults,
  eventId,
  windowStart,
  normalizeParams,
  buildComponentMapFromAnalysis
} = require('../graph');

const PARAMS = Object.freeze({
  windowMs: 60000,
  origin: 0,
  persistenceWindows: 2,
  gapToleranceWindows: 2,
  warningThreshold: 80,
  criticalThreshold: 90
});

const BASE = Date.parse('2026-01-01T00:00:00Z');
const MIN = 60000;

function t(offsetMinutes) {
  return new Date(BASE + offsetMinutes * MIN).toISOString();
}

function analysisWithLinks(linkIds, componentId) {
  const id = componentId || 'cc-' + linkIds.slice().sort().join('-');
  return { components: [{ id, nodes: ['d1', 'd2'], links: linkIds.slice() }] };
}

function sample(id, minute, utilization, broken) {
  return { id, t: t(minute), utilization, broken: broken === true };
}

describe('window analysis - event classification', () => {
  test('detects sustained threshold after persistence windows', () => {
    const compMap = new Map([['l1', 'cc-1'], ['d1', 'cc-1'], ['d2', 'cc-1']]);
    const samples = [sample('l1', 0, 90), sample('l1', 1, 95)];
    const result = analyzeWindows(samples, compMap, PARAMS);
    const sustained = result.events.filter(e => e.type === 'sustained');
    expect(sustained).toHaveLength(1);
    expect(sustained[0].severity).toBe('critical');
    expect(sustained[0].seriesId).toBe('l1');
    expect(sustained[0].durationWindows).toBe(2);
  });

  test('detects jitter when threshold crossing does not persist', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [sample('l1', 0, 85), sample('l1', 1, 50)];
    const result = analyzeWindows(samples, compMap, PARAMS);
    const jitter = result.events.filter(e => e.type === 'jitter');
    expect(jitter).toHaveLength(1);
    expect(jitter[0].severity).toBe('warning');
    expect(result.events.some(e => e.type === 'sustained')).toBe(false);
  });

  test('detects recovery after sustained breach returns to normal', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [sample('l1', 0, 90), sample('l1', 1, 95), sample('l1', 2, 50)];
    const result = analyzeWindows(samples, compMap, PARAMS);
    const types = result.events.map(e => e.type);
    expect(types).toContain('sustained');
    expect(types).toContain('recovery');
    const recovery = result.events.find(e => e.type === 'recovery');
    expect(recovery.fromLevel).toBe('critical');
  });

  test('detects data gap exceeding tolerance', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [sample('l1', 0, 50), sample('l1', 5, 50)];
    const result = analyzeWindows(samples, compMap, PARAMS);
    const gaps = result.events.filter(e => e.type === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0].missingWindows).toBeGreaterThanOrEqual(PARAMS.gapToleranceWindows);
  });

  test('does not emit gap for short absence below tolerance', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [sample('l1', 0, 50), sample('l1', 2, 50)];
    const result = analyzeWindows(samples, compMap, PARAMS);
    expect(result.events.some(e => e.type === 'gap')).toBe(false);
  });

  test('broken link emits down level and recovery semantics', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [
      sample('l1', 0, 90),
      sample('l1', 1, 0, true),
      sample('l1', 2, 0, true),
      sample('l1', 3, 50)
    ];
    const result = analyzeWindows(samples, compMap, PARAMS);
    expect(result.events.some(e => e.type === 'jitter')).toBe(true);
    expect(result.windows.l1.some(w => w.level === 'down')).toBe(true);
  });
});

describe('window analysis - deterministic IDs and ordering', () => {
  test('identical sequence and params produce identical event IDs', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [sample('l1', 0, 90), sample('l1', 1, 95), sample('l1', 2, 50)];
    const r1 = analyzeWindows(samples, compMap, PARAMS);
    const r2 = analyzeWindows(samples, compMap, PARAMS);
    expect(r1.events.map(e => e.id)).toEqual(r2.events.map(e => e.id));
    expect(JSON.stringify(r1.events)).toBe(JSON.stringify(r2.events));
  });

  test('event ID is a pure function of component, series, type, window start', () => {
    const id = eventId('cc-1', 'l1', 'sustained', windowStart(BASE, normalizeParams(PARAMS)));
    expect(id).toMatch(/^we-[0-9a-f]{16}$/);
    const id2 = eventId('cc-1', 'l1', 'sustained', windowStart(BASE, normalizeParams(PARAMS)));
    expect(id).toBe(id2);
    const id3 = eventId('cc-2', 'l1', 'sustained', windowStart(BASE, normalizeParams(PARAMS)));
    expect(id).not.toBe(id3);
  });

  test('does not depend on system current time or sample insertion order', () => {
    const compMap = new Map([['l1', 'cc-1'], ['l2', 'cc-1']]);
    const samplesA = [
      sample('l1', 0, 90), sample('l1', 1, 95), sample('l1', 2, 50),
      sample('l2', 0, 85), sample('l2', 1, 50)
    ];
    const samplesB = samplesA.slice().reverse();
    const r1 = analyzeWindows(samplesA, compMap, PARAMS);
    const r2 = analyzeWindows(samplesB, compMap, PARAMS);
    expect(JSON.stringify(r1.events)).toBe(JSON.stringify(r2.events));
    expect(JSON.stringify(r1.componentSummaries)).toBe(JSON.stringify(r2.componentSummaries));
  });

  test('events sorted by start time then type then component then series', () => {
    const compMap = new Map([['l1', 'cc-1'], ['l2', 'cc-1']]);
    const samples = [
      sample('l1', 0, 90), sample('l1', 1, 95), sample('l1', 2, 50),
      sample('l2', 0, 85), sample('l2', 1, 50)
    ];
    const result = analyzeWindows(samples, compMap, PARAMS);
    for (let i = 1; i < result.events.length; i++) {
      const a = result.events[i - 1];
      const b = result.events[i];
      const cmp = (a.start - b.start) || a.type.localeCompare(b.type) ||
        a.componentId.localeCompare(b.componentId) || a.seriesId.localeCompare(b.seriesId);
      expect(cmp).toBeLessThanOrEqual(0);
    }
  });
});

describe('window analysis - component isolation and incremental', () => {
  test('samples for different components produce separate summaries', () => {
    const compMap = new Map([['l1', 'cc-A'], ['l2', 'cc-B']]);
    const samples = [sample('l1', 0, 90), sample('l1', 1, 95), sample('l2', 0, 10)];
    const result = analyzeWindows(samples, compMap, PARAMS);
    const ids = result.componentSummaries.map(c => c.componentId).sort();
    expect(ids).toEqual(['cc-A', 'cc-B']);
    const a = result.componentSummaries.find(c => c.componentId === 'cc-A');
    expect(a.sustained).toBe(1);
    const b = result.componentSummaries.find(c => c.componentId === 'cc-B');
    expect(b.sustained).toBe(0);
  });

  test('window advancement recomputes only touched components', () => {
    const analysis = { components: [{ id: 'cc-A', nodes: ['d1'], links: ['l1'] }, { id: 'cc-B', nodes: ['d2'], links: ['l2'] }] };
    const inc = new IncrementalWindowAnalyzer(analysis, PARAMS);
    const r1 = inc.addSamples([sample('l1', 0, 90), sample('l1', 1, 95)]);
    expect(r1.recomputedComponents).toEqual(['cc-A']);
    const r2 = inc.addSamples([sample('l2', 0, 10)]);
    expect(r2.recomputedComponents).toEqual(['cc-B']);
    const result = inc.getResult();
    expect(result.events.some(e => e.componentId === 'cc-A' && e.type === 'sustained')).toBe(true);
  });

  test('same sequence fed in batches or all at once yields identical final result', () => {
    const analysis = analysisWithLinks(['l1', 'l2', 'l3']);
    const allSamples = [
      sample('l1', 0, 90), sample('l1', 1, 95), sample('l1', 2, 50),
      sample('l2', 0, 85), sample('l2', 1, 50),
      sample('l3', 0, 50), sample('l3', 5, 50)
    ];

    const compMap = buildComponentMapFromAnalysis(analysis);
    const oneShot = analyzeWindows(allSamples, compMap, PARAMS);

    const batchSplits = [
      [allSamples.slice(0, 2), allSamples.slice(2, 5), allSamples.slice(5)],
      [allSamples.slice(0, 4), allSamples.slice(4)],
      [allSamples.slice(0, 1), allSamples.slice(1, 3), allSamples.slice(3, 6), allSamples.slice(6)],
      [allSamples]
    ];

    for (const batches of batchSplits) {
      const inc = new IncrementalWindowAnalyzer(analysis, PARAMS);
      for (const batch of batches) inc.addSamples(batch);
      const incremental = inc.getResult();
      expect(compareWindowResults(incremental, oneShot)).toBe(true);
    }
  });

  test('re-feeding same samples is idempotent', () => {
    const analysis = analysisWithLinks(['l1']);
    const inc = new IncrementalWindowAnalyzer(analysis, PARAMS);
    const samples = [sample('l1', 0, 90), sample('l1', 1, 95)];
    inc.addSamples(samples);
    const first = inc.getResult();
    inc.addSamples(samples);
    const second = inc.getResult();
    expect(second.events.length).toBe(first.events.length);
    expect(compareWindowResults(second, first)).toBe(true);
  });

  test('event filtering by type/severity/component', () => {
    const analysis = { components: [{ id: 'cc-A', nodes: ['d1'], links: ['l1', 'l2'] }] };
    const inc = new IncrementalWindowAnalyzer(analysis, PARAMS);
    inc.addSamples([sample('l1', 0, 90), sample('l1', 1, 95), sample('l2', 0, 85), sample('l2', 1, 50)]);
    expect(inc.getEvents({ type: 'sustained' }).every(e => e.type === 'sustained')).toBe(true);
    expect(inc.getEvents({ severity: 'critical' }).every(e => e.severity === 'critical')).toBe(true);
    expect(inc.getEvents({ seriesId: 'l2' }).every(e => e.seriesId === 'l2')).toBe(true);
    expect(inc.getEvents({ componentId: 'cc-A' }).length).toBeGreaterThan(0);
  });
});

describe('window analysis - aggregation', () => {
  test('multiple samples within a window are aggregated (avg/max/min)', () => {
    const compMap = new Map([['l1', 'cc-1']]);
    const samples = [
      { id: 'l1', t: t(0), utilization: 50 },
      { id: 'l1', t: new Date(BASE + 10000).toISOString(), utilization: 70 },
      { id: 'l1', t: new Date(BASE + 20000).toISOString(), utilization: 90 }
    ];
    const result = analyzeWindows(samples, compMap, PARAMS);
    const w = result.windows.l1[0];
    expect(w.max).toBe(90);
    expect(w.min).toBe(50);
    expect(w.avg).toBeCloseTo(70, 3);
    expect(w.level).toBe('critical');
    expect(w.sampleCount).toBe(3);
  });
});
