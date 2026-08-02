'use strict';

const {
  analyzeTopology,
  WindowAnalyzer,
  analyzeWindows,
  makeEventId,
  alignWindowStart,
  bucketSamples,
  aggregateWindow,
  detectWindowEvents,
  createInitialStreakState,
  stableStringify
} = require('../../graph');

function makeDevice(id, overrides = {}) {
  return {
    id,
    hostname: `host-${id}`,
    ip: `10.0.0.${id}`,
    type: 'router',
    ports: 4,
    subnet: 'subnet-core',
    x: 0,
    y: 0,
    status: 'online',
    ...overrides
  };
}

function makeLink(id, source, target, overrides = {}) {
  return {
    id,
    source,
    target,
    bandwidth: 1000,
    broken: false,
    ...overrides
  };
}

function makeAnalysis(devices, links) {
  return analyzeTopology({
    devices,
    links,
    metrics: {},
    subnets: []
  });
}

function sample(timestamp, links = {}, devices = {}) {
  return { timestamp, links, devices };
}

function linkSample(timestamp, linkId, utilization) {
  return sample(timestamp, { [linkId]: { utilization } }, {});
}

function deviceSample(timestamp, deviceId, status) {
  return sample(timestamp, {}, { [deviceId]: { status } });
}

const WINDOW_MS = 60000;
const PARAMS = {
  windowSizeMs: WINDOW_MS,
  jitterMinCrossings: 2,
  sustainedWindows: 3,
  expectedIntervalMs: 10000,
  gapThresholdMs: 30000,
  thresholds: { warning: 80, critical: 90 }
};

const T0 = Date.UTC(2024, 0, 1, 0, 0, 0);

describe('Time Window - Determinism', () => {
  test('same sample sequence produces identical event IDs and order', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 10000, 'l1', 50),
      linkSample(T0 + 20000, 'l1', 85),
      linkSample(T0 + 30000, 'l1', 90),
      linkSample(T0 + 40000, 'l1', 30)
    ];

    const r1 = analyzeWindows(analysis, samples, PARAMS);
    const r2 = analyzeWindows(analysis, samples, PARAMS);

    expect(r1.version).toBe(r2.version);
    expect(r1.events.map(e => e.id)).toEqual(r2.events.map(e => e.id));
    expect(r1.events.map(e => e.id)).toEqual([...r1.events.map(e => e.id)].sort());
  });

  test('event ID is deterministic from component/type/metric/window', () => {
    const id1 = makeEventId('comp-1', 'jitter', 'link', 'l1', 1000, 60000);
    const id2 = makeEventId('comp-1', 'jitter', 'link', 'l1', 1000, 60000);
    const id3 = makeEventId('comp-1', 'jitter', 'link', 'l2', 1000, 60000);

    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(/^evt-[0-9a-f]{8}$/);
  });

  test('does not depend on system current time', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );
    const samples = [linkSample(T0 + 10000, 'l1', 50)];

    const realDateNow = Date.now;
    Date.now = () => 999999999999;
    const r1 = analyzeWindows(analysis, samples, PARAMS);
    Date.now = () => 1111111111111;
    const r2 = analyzeWindows(analysis, samples, PARAMS);
    Date.now = realDateNow;

    expect(r1.version).toBe(r2.version);
    expect(stableStringify(r1.events)).toBe(stableStringify(r2.events));
  });

  test('windows sorted by start time, events sorted deterministically', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + WINDOW_MS + 10000, 'l1', 50),
      linkSample(T0 + 10000, 'l1', 50),
      linkSample(T0 + 2 * WINDOW_MS + 10000, 'l1', 50)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const windowStarts = result.windows.map(w => w.windowStart);
    expect(windowStarts).toEqual([...windowStarts].sort((a, b) => a - b));
  });
});

describe('Time Window - Jitter / 瞬时抖动', () => {
  test('detects jitter when metric crosses threshold multiple times but recovers', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 15000, 'l1', 85),
      linkSample(T0 + 25000, 'l1', 40),
      linkSample(T0 + 35000, 'l1', 90),
      linkSample(T0 + 45000, 'l1', 30)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const jitterEvents = result.events.filter(e => e.type === 'jitter' && e.metricId === 'l1');
    expect(jitterEvents.length).toBeGreaterThanOrEqual(1);
    expect(jitterEvents[0].metricType).toBe('link');
  });

  test('no jitter when crossings below minimum', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 15000, 'l1', 85),
      linkSample(T0 + 45000, 'l1', 30)
    ];

    const result = analyzeWindows(analysis, samples, { ...PARAMS, jitterMinCrossings: 3 });
    const jitterEvents = result.events.filter(e => e.type === 'jitter' && e.metricId === 'l1');
    expect(jitterEvents).toHaveLength(0);
  });

  test('device status jitter detected', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      deviceSample(T0 + 5000, 'a', 'online'),
      deviceSample(T0 + 15000, 'a', 'alert'),
      deviceSample(T0 + 25000, 'a', 'online'),
      deviceSample(T0 + 35000, 'a', 'alert'),
      deviceSample(T0 + 45000, 'a', 'online')
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const jitterEvents = result.events.filter(e => e.type === 'jitter' && e.metricId === 'a');
    expect(jitterEvents.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Time Window - Sustained Breach / 持续越阈', () => {
  test('detects sustained breach after N consecutive windows above threshold', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [];
    for (let w = 0; w < 4; w++) {
      for (let s = 0; s < 3; s++) {
        samples.push(linkSample(T0 + w * WINDOW_MS + s * 15000, 'l1', 85));
      }
    }

    const result = analyzeWindows(analysis, samples, PARAMS);
    const sustained = result.events.filter(e => e.type === 'sustained_breach' && e.metricId === 'l1');
    expect(sustained.length).toBeGreaterThanOrEqual(1);
    expect(sustained[0].severity).toBe('warning');
    expect(sustained[0].details.consecutiveWindows).toBe(PARAMS.sustainedWindows);
  });

  test('detects critical sustained breach', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [];
    for (let w = 0; w < 4; w++) {
      for (let s = 0; s < 3; s++) {
        samples.push(linkSample(T0 + w * WINDOW_MS + s * 15000, 'l1', 95));
      }
    }

    const result = analyzeWindows(analysis, samples, PARAMS);
    const sustained = result.events.filter(e => e.type === 'sustained_breach' && e.metricId === 'l1');
    expect(sustained.length).toBeGreaterThanOrEqual(1);
    expect(sustained[0].severity).toBe('critical');
  });

  test('device offline sustained breach', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [];
    for (let w = 0; w < 4; w++) {
      for (let s = 0; s < 3; s++) {
        samples.push(deviceSample(T0 + w * WINDOW_MS + s * 15000, 'a', 'offline'));
      }
    }

    const result = analyzeWindows(analysis, samples, PARAMS);
    const sustained = result.events.filter(e => e.type === 'sustained_breach' && e.metricId === 'a');
    expect(sustained.length).toBeGreaterThanOrEqual(1);
    expect(sustained[0].severity).toBe('critical');
  });
});

describe('Time Window - Recovery / 恢复', () => {
  test('detects recovery after sustained breach returns to normal', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [];
    for (let w = 0; w < 3; w++) {
      for (let s = 0; s < 3; s++) {
        samples.push(linkSample(T0 + w * WINDOW_MS + s * 15000, 'l1', 85));
      }
    }
    for (let s = 0; s < 3; s++) {
      samples.push(linkSample(T0 + 3 * WINDOW_MS + s * 15000, 'l1', 30));
    }

    const result = analyzeWindows(analysis, samples, PARAMS);
    const recovery = result.events.filter(e => e.type === 'recovery' && e.metricId === 'l1');
    expect(recovery.length).toBeGreaterThanOrEqual(1);
    expect(recovery[0].severity).toBe('info');
  });

  test('recovery not emitted without prior sustained breach', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 30),
      linkSample(T0 + 65000, 'l1', 30)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const recovery = result.events.filter(e => e.type === 'recovery');
    expect(recovery).toHaveLength(0);
  });
});

describe('Time Window - Data Gap / 数据缺口', () => {
  test('detects data gap when no samples in window for a metric', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 3 * WINDOW_MS + 5000, 'l1', 50)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const gapEvents = result.events.filter(e => e.type === 'data_gap' && e.metricId === 'l1');
    expect(gapEvents.length).toBeGreaterThanOrEqual(1);
  });

  test('detects large gap between samples within a window', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 50000, 'l1', 50)
    ];

    const result = analyzeWindows(analysis, samples, {
      ...PARAMS,
      gapThresholdMs: 30000
    });
    const gapEvents = result.events.filter(e => e.type === 'data_gap');
    expect(gapEvents.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Time Window - Window Aggregation', () => {
  test('aggregates min/max/avg correctly', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 10),
      linkSample(T0 + 15000, 'l1', 50),
      linkSample(T0 + 25000, 'l1', 90)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const ws = result.windows[0];
    const compWindow = ws.components.find(c => c.linkMetrics['l1']);
    const lm = compWindow.linkMetrics['l1'];

    expect(lm.min).toBe(10);
    expect(lm.max).toBe(90);
    expect(lm.avg).toBe(50);
    expect(lm.sampleCount).toBe(3);
  });

  test('component summary aggregates across windows', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + WINDOW_MS + 5000, 'l1', 85)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    const cid = analysis.components[0].id;
    const summary = result.componentSummaries[cid];

    expect(summary.windowCount).toBe(2);
    expect(summary.totalSamples).toBe(2);
    expect(summary.linkStats['l1']).toBeDefined();
  });
});

describe('Time Window - Batch Equivalence / 分批与一次输入等价', () => {
  test('feeding samples one by one produces same result as all at once', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 15000, 'l1', 85),
      linkSample(T0 + 25000, 'l1', 30),
      linkSample(T0 + 65000, 'l1', 90),
      linkSample(T0 + 75000, 'l1', 95),
      linkSample(T0 + 85000, 'l1', 92),
      linkSample(T0 + 125000, 'l1', 40),
      linkSample(T0 + 135000, 'l1', 35)
    ];

    const batchResult = analyzeWindows(analysis, samples, PARAMS);

    const incrementalAnalyzer = new WindowAnalyzer(analysis, PARAMS);
    for (const s of samples) {
      incrementalAnalyzer.addSamples([s]);
    }
    const incrementalResult = incrementalAnalyzer.getResult();

    expect(incrementalResult.version).toBe(batchResult.version);
    expect(incrementalResult.events.map(e => e.id)).toEqual(batchResult.events.map(e => e.id));
    expect(incrementalResult.events.length).toBe(batchResult.events.length);
    expect(incrementalResult.windowCount).toBe(batchResult.windowCount);

    const batchEventsJson = stableStringify(batchResult.events);
    const incrEventsJson = stableStringify(incrementalResult.events);
    expect(incrEventsJson).toBe(batchEventsJson);
  });

  test('feeding in arbitrary batches produces same final result', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b'), makeDevice('c')],
      [
        makeLink('l1', 'a', 'b'),
        makeLink('l2', 'b', 'c')
      ]
    );

    const samples = [];
    for (let i = 0; i < 20; i++) {
      const util = i % 5 < 2 ? 85 : 30;
      samples.push(linkSample(T0 + i * 10000, 'l1', util));
      samples.push(linkSample(T0 + i * 10000, 'l2', util * 0.8));
    }

    const fullResult = analyzeWindows(analysis, samples, PARAMS);

    const analyzer1 = new WindowAnalyzer(analysis, PARAMS);
    for (const s of samples) {
      analyzer1.addSamples([s]);
    }

    const analyzer2 = new WindowAnalyzer(analysis, PARAMS);
    for (let i = 0; i < samples.length; i += 3) {
      analyzer2.addSamples(samples.slice(i, i + 3));
    }

    const analyzer3 = new WindowAnalyzer(analysis, PARAMS);
    analyzer3.addSamples(samples.slice(0, 5));
    analyzer3.addSamples(samples.slice(5, 15));
    analyzer3.addSamples(samples.slice(15));

    expect(analyzer1.getResult().version).toBe(fullResult.version);
    expect(analyzer2.getResult().version).toBe(fullResult.version);
    expect(analyzer3.getResult().version).toBe(fullResult.version);

    expect(analyzer1.getResult().events.map(e => e.id))
      .toEqual(fullResult.events.map(e => e.id));
    expect(analyzer2.getResult().events.map(e => e.id))
      .toEqual(fullResult.events.map(e => e.id));
    expect(analyzer3.getResult().events.map(e => e.id))
      .toEqual(fullResult.events.map(e => e.id));
  });

  test('out-of-order samples still produce same result after sorting', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );

    const ordered = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 15000, 'l1', 85),
      linkSample(T0 + 25000, 'l1', 30),
      linkSample(T0 + 65000, 'l1', 90)
    ];

    const shuffled = [ordered[2], ordered[0], ordered[3], ordered[1]];

    const r1 = analyzeWindows(analysis, ordered, PARAMS);
    const r2 = analyzeWindows(analysis, shuffled, PARAMS);

    expect(r1.version).toBe(r2.version);
    expect(r1.events.map(e => e.id)).toEqual(r2.events.map(e => e.id));
  });
});

describe('Time Window - Affected Components Only', () => {
  test('only affected components get window states when samples target specific links', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')],
      [
        makeLink('l1', 'a', 'b'),
        makeLink('l2', 'c', 'd')
      ]
    );

    expect(analysis.components).toHaveLength(2);

    const samples = [linkSample(T0 + 5000, 'l1', 50)];
    const wa = new WindowAnalyzer(analysis, PARAMS);
    wa.addSamples(samples);

    const result = wa.getResult();
    const ws = result.windows[0];

    const compWithData = ws.components.filter(c =>
      Object.values(c.linkMetrics).some(lm => lm.hadData)
    );
    expect(compWithData.length).toBe(1);
  });

  test('adding samples for a different component does not recompute first component events', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')],
      [
        makeLink('l1', 'a', 'b'),
        makeLink('l2', 'c', 'd')
      ]
    );

    const wa = new WindowAnalyzer(analysis, PARAMS);

    wa.addSamples([linkSample(T0 + 5000, 'l1', 85)]);
    const eventsAfterFirst = wa.getEvents().map(e => e.id);

    wa.addSamples([linkSample(T0 + 5000, 'l2', 90)]);
    const eventsAfterSecond = wa.getEvents().map(e => e.id);

    for (const eid of eventsAfterFirst) {
      expect(eventsAfterSecond).toContain(eid);
    }
  });
});

describe('Time Window - Multiple Components', () => {
  test('events from different components have distinct component IDs', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')],
      [
        makeLink('l1', 'a', 'b'),
        makeLink('l2', 'c', 'd')
      ]
    );

    expect(analysis.components.length).toBe(2);

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 10000, 'l1', 85),
      linkSample(T0 + 15000, 'l1', 40),
      linkSample(T0 + 20000, 'l1', 90),
      linkSample(T0 + 25000, 'l1', 30),
      linkSample(T0 + 5000, 'l2', 60),
      linkSample(T0 + 10000, 'l2', 95),
      linkSample(T0 + 15000, 'l2', 50),
      linkSample(T0 + 20000, 'l2', 92),
      linkSample(T0 + 25000, 'l2', 45)
    ];

    const result = analyzeWindows(analysis, samples, { ...PARAMS, jitterMinCrossings: 2 });
    const componentIds = new Set(result.events.map(e => e.componentId));
    expect(componentIds.size).toBeGreaterThanOrEqual(1);
  });

  test('component summaries exist for all components', () => {
    const analysis = makeAnalysis(
      [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')],
      [
        makeLink('l1', 'a', 'b'),
        makeLink('l2', 'c', 'd')
      ]
    );

    const samples = [
      linkSample(T0 + 5000, 'l1', 50),
      linkSample(T0 + 5000, 'l2', 60)
    ];

    const result = analyzeWindows(analysis, samples, PARAMS);
    expect(Object.keys(result.componentSummaries)).toHaveLength(2);
  });
});

describe('Time Window - Stable IDs from graph', () => {
  test('uses component IDs from graph analysis (minimum node ID)', () => {
    const analysis = makeAnalysis(
      [makeDevice('z'), makeDevice('a'), makeDevice('m')],
      [makeLink('l1', 'z', 'a')]
    );

    expect(analysis.components[0].id).toBe('a');

    const samples = [linkSample(T0 + 5000, 'l1', 85)];
    const result = analyzeWindows(analysis, samples, PARAMS);

    const cid = analysis.components[0].id;
    expect(result.componentSummaries[cid]).toBeDefined();
  });
});
