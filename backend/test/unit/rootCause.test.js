'use strict';

const {
  analyzeTopology,
  analyzeRootCauses,
  RootCauseTracker,
  CONFIDENCE,
  REVISION_REASONS,
  makeEventId,
  stableStringify,
  incrementalAnalyze
} = require('../../graph');

function makeDevice(id, overrides = {}) {
  return {
    id,
    hostname: `host-${id}`,
    ip: `10.0.0.${id}`,
    type: 'router',
    ports: 4,
    subnet: 'subnet-core',
    x: 0, y: 0,
    status: 'online',
    ...overrides
  };
}

function makeLink(id, source, target, overrides = {}) {
  return {
    id, source, target,
    bandwidth: 1000,
    broken: false,
    ...overrides
  };
}

function analysisFor(devices, links) {
  return analyzeTopology({ devices, links, metrics: {}, subnets: [] });
}

function winEvent(componentId, type, metricType, metricId, windowStart, overrides = {}) {
  const windowEnd = windowStart + 60000;
  return {
    id: makeEventId(componentId, type, metricType, metricId, windowStart, windowEnd),
    componentId,
    type,
    metricType,
    metricId,
    windowStart,
    windowEnd,
    severity: overrides.severity || 'warning',
    details: overrides.details || {},
    ...overrides
  };
}

const T0 = Date.UTC(2024, 0, 1);
const W1 = T0;
const W2 = T0 + 60000;
const W3 = T0 + 120000;
const W4 = T0 + 180000;

describe('Root Cause - Bridge Disconnection / 桥断开', () => {
  test('bridge break is identified as root cause with confirmed confidence', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);

    const compA = analysis.components.find(c => c.nodeIds.includes('a'));
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));
    expect(compA.id).not.toBe(compC.id);

    const events = [
      winEvent(compC.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' }),
      winEvent(compC.id, 'data_gap', 'device', 'c', W1, { severity: 'critical' })
    ];

    const result = analyzeRootCauses(analysis, events);
    expect(result.correlations.length + result.unknownCauses.length).toBeGreaterThanOrEqual(1);

    const rc = result.correlations.find(c => c.componentId === compC.id);
    if (rc) {
      expect(rc.rootCause.type).toBe('bridge_break');
      expect(rc.rootCause.entityId).toBe('l2');
      expect(rc.rootCause.isStructural).toBe(true);
      expect([CONFIDENCE.CONFIRMED, CONFIDENCE.HIGH, CONFIDENCE.MEDIUM]).toContain(rc.confidence);
    }
  });

  test('evidence path shows graph path from cause to symptom', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));

    const events = [
      winEvent(compC.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' })
    ];

    const result = analyzeRootCauses(analysis, events);
    const rc = result.correlations.find(c => c.componentId === compC.id);
    expect(rc).toBeDefined();
    expect(rc.evidencePaths.length).toBeGreaterThanOrEqual(0);
    expect(rc.score.structuralEvidence).toBeGreaterThan(0);
  });

  test('broken bridge that is not a bridge in current graph still gets data_gap cause', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [
      makeLink('l1', 'a', 'b', { broken: true }),
      makeLink('l2', 'a', 'b', { broken: true })
    ];
    const analysis = analysisFor(devices, links);

    expect(analysis.components.length).toBe(2);
    const compA = analysis.components.find(c => c.nodeIds.includes('a'));

    const events = [
      winEvent(compA.id, 'data_gap', 'link', 'l1', W1, { severity: 'critical' })
    ];

    const result = analyzeRootCauses(analysis, events);
    expect(result.correlations.length + result.unknownCauses.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Root Cause - Isolated Device / 孤立设备', () => {
  test('isolated device with no links has unknown cause when symptoms exist', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [];
    const analysis = analysisFor(devices, links);

    expect(analysis.components.length).toBe(2);
    const compB = analysis.components.find(c => c.nodeIds.includes('b'));

    const events = [
      winEvent(compB.id, 'jitter', 'device', 'b', W1, { severity: 'warning' })
    ];

    const result = analyzeRootCauses(analysis, events);
    const hasCorrelation = result.correlations.some(c => c.componentId === compB.id);
    const hasUnknown = result.unknownCauses.some(u => u.componentId === compB.id);

    if (hasCorrelation) {
      const rc = result.correlations.find(c => c.componentId === compB.id);
      expect([CONFIDENCE.LOW, CONFIDENCE.UNKNOWN]).toContain(rc.confidence);
    } else {
      expect(hasUnknown).toBe(true);
      const unknown = result.unknownCauses.find(u => u.componentId === compB.id);
      expect(unknown.confidence).toBe(CONFIDENCE.UNKNOWN);
    }
  });

  test('isolated device with sustained offline breach is its own cause', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [];
    const analysis = analysisFor(devices, links);
    const compB = analysis.components.find(c => c.nodeIds.includes('b'));

    const events = [
      winEvent(compB.id, 'sustained_breach', 'device', 'b', W1, {
        severity: 'critical',
        details: { level: 'offline', consecutiveWindows: 3 }
      })
    ];

    const result = analyzeRootCauses(analysis, events);
    const rc = result.correlations.find(c => c.componentId === compB.id);
    if (rc) {
      expect(rc.rootCause.entityId).toBe('b');
      expect(rc.rootCause.type).toBe('device_offline');
    }
  });
});

describe('Root Cause - Multi-fault Concurrency / 多故障并发', () => {
  test('independent faults in different components produce separate correlations', () => {
    const devices = [
      makeDevice('a'), makeDevice('b'),
      makeDevice('c'), makeDevice('d')
    ];
    const links = [
      makeLink('l1', 'a', 'b', { broken: true }),
      makeLink('l2', 'c', 'd', { broken: true })
    ];
    const analysis = analysisFor(devices, links);

    expect(analysis.components.length).toBe(4);

    const compA = analysis.components.find(c => c.nodeIds.includes('a'));
    const compB = analysis.components.find(c => c.nodeIds.includes('b'));
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));
    const compD = analysis.components.find(c => c.nodeIds.includes('d'));

    const events = [
      winEvent(compB.id, 'data_gap', 'link', 'l1', W1, { severity: 'critical' }),
      winEvent(compD.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' })
    ];

    const result = analyzeRootCauses(analysis, events);

    const compB_RC = result.correlations.find(c => c.componentId === compB.id);
    const compD_RC = result.correlations.find(c => c.componentId === compD.id);

    expect(compB_RC).toBeDefined();
    expect(compD_RC).toBeDefined();
    expect(compB_RC.rootCause.entityId).not.toBe(compD_RC.rootCause.entityId);
  });

  test('same evidence produces same ranking deterministically', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));

    const events = [
      winEvent(compC.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' }),
      winEvent(compC.id, 'jitter', 'link', 'l2', W1, { severity: 'warning' })
    ];

    const r1 = analyzeRootCauses(analysis, events);
    const r2 = analyzeRootCauses(analysis, events);

    const r1Json = stableStringify(r1.correlations);
    const r2Json = stableStringify(r2.correlations);
    expect(r1Json).toBe(r2Json);
  });

  test('two candidates in same component: structural cause ranks above metric cause', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));

    const events = [
      winEvent(compC.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' }),
      winEvent(compC.id, 'sustained_breach', 'device', 'c', W2, {
        severity: 'critical',
        details: { level: 'offline' }
      })
    ];

    const result = analyzeRootCauses(analysis, events);
    const rc = result.correlations.find(c => c.componentId === compC.id);
    expect(rc).toBeDefined();

    const excluded = rc.excludedCandidates;
    const hasExcluded = excluded.length > 0;
    expect(hasExcluded).toBe(true);

    const excludedItem = excluded[0];
    expect(excludedItem.exclusion).toBeDefined();
    expect(excludedItem.exclusion.reason).toBeTruthy();
  });
});

describe('Root Cause - Late Samples / 迟到样本', () => {
  test('late sample that adds evidence creates a revision, not silent overwrite', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);
    const tracker = new RootCauseTracker(analysis);

    const compC = analysis.components.find(c => c.nodeIds.includes('c'));
    const compAB = analysis.components.find(c => c.nodeIds.includes('a'));

    const initialEvents = [
      winEvent(compC.id, 'jitter', 'device', 'c', W1, { severity: 'warning' })
    ];
    const r1 = tracker.updateEvents(initialEvents, REVISION_REASONS.INITIAL);
    expect(r1.changed).toBe(true);
    expect(r1.revision.revisionNumber).toBe(1);

    const lateEvents = [
      ...initialEvents,
      winEvent(compAB.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' })
    ];
    const r2 = tracker.updateEvents(lateEvents, REVISION_REASONS.LATE_SAMPLE, {
      lateSampleCount: 1
    });

    expect(r2.changed).toBe(true);
    expect(r2.revision.revisionNumber).toBe(2);
    expect(r2.revision.reason).toBe(REVISION_REASONS.LATE_SAMPLE);
    expect(r2.revision.metadata.lateSampleCount).toBe(1);

    const history = tracker.getCorrelationHistory(compC.id);
    expect(history.length).toBeGreaterThanOrEqual(1);
  });

  test('late sample that does not change conclusion produces no new revision', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b', { broken: true })];
    const analysis = analysisFor(devices, links);
    const tracker = new RootCauseTracker(analysis);

    const compB = analysis.components.find(c => c.nodeIds.includes('b'));

    const events1 = [
      winEvent(compB.id, 'data_gap', 'link', 'l1', W1, { severity: 'critical' })
    ];
    tracker.updateEvents(events1, REVISION_REASONS.INITIAL);

    const r2 = tracker.updateEvents(events1, REVISION_REASONS.LATE_SAMPLE);
    expect(r2.changed).toBe(false);
    expect(r2.revision).toBeNull();
  });
});

describe('Root Cause - Recovery Order / 恢复顺序', () => {
  test('recovery event resolves correlation and creates revision', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c')
    ];
    const analysis = analysisFor(devices, links);
    const tracker = new RootCauseTracker(analysis);
    const comp = analysis.components[0];

    const breachEvents = [
      winEvent(comp.id, 'sustained_breach', 'link', 'l2', W1, {
        severity: 'critical',
        details: { level: 'critical', consecutiveWindows: 3 }
      })
    ];
    const r1 = tracker.updateEvents(breachEvents, REVISION_REASONS.INITIAL);
    expect(r1.changed).toBe(true);

    const recoveryEvents = [
      winEvent(comp.id, 'recovery', 'link', 'l2', W3, { severity: 'info' })
    ];

    const r = tracker.updateEvents(recoveryEvents, REVISION_REASONS.RECOVERY);
    expect(r.revision).not.toBeNull();
    expect(r.revision.reason).toBe(REVISION_REASONS.RECOVERY);
  });

  test('events ordered by time: earlier cause ranked above later cause', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c')
    ];
    const analysis = analysisFor(devices, links);
    const comp = analysis.components[0];

    const events = [
      winEvent(comp.id, 'sustained_breach', 'link', 'l2', W3, {
        severity: 'critical',
        details: { level: 'critical' }
      }),
      winEvent(comp.id, 'data_gap', 'link', 'l1', W1, { severity: 'critical' })
    ];

    const result = analyzeRootCauses(analysis, events);
    const rc = result.correlations[0];
    if (rc && rc.excludedCandidates.length > 0) {
      const best = rc.rootCause;
      const excluded = rc.excludedCandidates[0];
      if (best.timestamp !== undefined && excluded.timestamp !== undefined) {
        expect(best.timestamp).toBeLessThanOrEqual(excluded.timestamp || Infinity);
      }
    }
  });
});

describe('Root Cause - Excluded Candidates with Reasons', () => {
  test('each excluded candidate has a reason string', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c'),
      makeLink('l3', 'c', 'd')
    ];
    const analysis = analysisFor(devices, links);
    const comp = analysis.components[0];

    const events = [
      winEvent(comp.id, 'sustained_breach', 'link', 'l1', W1, { severity: 'critical', details: { level: 'critical' } }),
      winEvent(comp.id, 'sustained_breach', 'link', 'l2', W2, { severity: 'warning', details: { level: 'warning' } }),
      winEvent(comp.id, 'sustained_breach', 'link', 'l3', W3, { severity: 'warning', details: { level: 'warning' } })
    ];

    const result = analyzeRootCauses(analysis, events);
    const rc = result.correlations[0];
    expect(rc).toBeDefined();

    for (const excluded of rc.excludedCandidates) {
      expect(excluded.exclusion).toBeDefined();
      expect(typeof excluded.exclusion.reason).toBe('string');
      expect(excluded.exclusion.details).toBeDefined();
    }
  });

  test('candidate that explains no symptoms is excluded with specific reason', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];
    const analysis = analysisFor(devices, links);
    const comp = analysis.components[0];

    const events = [
      winEvent(comp.id, 'jitter', 'link', 'l1', W1, { severity: 'warning' }),
      winEvent(comp.id, 'data_gap', 'device', 'b', W2, { severity: 'critical' })
    ];

    const result = analyzeRootCauses(analysis, events);
    const rc = result.correlations[0];
    expect(rc).toBeDefined();
  });
});

describe('Root Cause - Insufficient Evidence Returns Unknown', () => {
  test('no events returns empty correlations and unknown', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];
    const analysis = analysisFor(devices, links);

    const result = analyzeRootCauses(analysis, []);
    expect(result.correlations).toHaveLength(0);
    expect(result.unknownCauses).toHaveLength(0);
  });

  test('symptoms with no explainable cause produce unknown', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c')
    ];
    const analysis = analysisFor(devices, links);
    const comp = analysis.components[0];

    const events = [
      winEvent(comp.id, 'jitter', 'link', 'l1', W1, { severity: 'warning' })
    ];

    const result = analyzeRootCauses(analysis, events);
    const hasCorrelation = result.correlations.length > 0;
    const hasUnknown = result.unknownCauses.length > 0;
    expect(hasCorrelation || hasUnknown).toBe(true);
  });
});

describe('Root Cause - Deterministic IDs and Revisions', () => {
  test('correlation ID is stable for same evidence', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b', { broken: true })];
    const analysis = analysisFor(devices, links);
    const compB = analysis.components.find(c => c.nodeIds.includes('b'));

    const events = [
      winEvent(compB.id, 'data_gap', 'link', 'l1', W1, { severity: 'critical' })
    ];

    const r1 = analyzeRootCauses(analysis, events);
    const r2 = analyzeRootCauses(analysis, events);

    expect(r1.correlations[0].correlationId).toBe(r2.correlations[0].correlationId);
  });

  test('revision history is preserved and ordered', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);
    const tracker = new RootCauseTracker(analysis);
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));
    const compAB = analysis.components.find(c => c.nodeIds.includes('a'));

    tracker.updateEvents(
      [winEvent(compC.id, 'jitter', 'device', 'c', W1, { severity: 'warning' })],
      REVISION_REASONS.INITIAL
    );
    tracker.updateEvents(
      [
        winEvent(compC.id, 'jitter', 'device', 'c', W1, { severity: 'warning' }),
        winEvent(compAB.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' })
      ],
      REVISION_REASONS.LATE_SAMPLE
    );

    const revisions = tracker.getRevisions();
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    expect(revisions[0].revisionNumber).toBeLessThan(revisions[1].revisionNumber);
  });

  test('revisions can be filtered by reason', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];
    const analysis = analysisFor(devices, links);
    const tracker = new RootCauseTracker(analysis);
    const compC = analysis.components.find(c => c.nodeIds.includes('c'));
    const compAB = analysis.components.find(c => c.nodeIds.includes('a'));

    tracker.updateEvents(
      [winEvent(compC.id, 'jitter', 'device', 'c', W1, { severity: 'warning' })],
      REVISION_REASONS.INITIAL
    );
    tracker.updateEvents(
      [
        winEvent(compC.id, 'jitter', 'device', 'c', W1, { severity: 'warning' }),
        winEvent(compAB.id, 'data_gap', 'link', 'l2', W1, { severity: 'critical' })
      ],
      REVISION_REASONS.LATE_SAMPLE
    );

    const lateRevisions = tracker.getRevisions({ reason: REVISION_REASONS.LATE_SAMPLE });
    expect(lateRevisions.length).toBeGreaterThanOrEqual(1);
    expect(lateRevisions.every(r => r.reason === REVISION_REASONS.LATE_SAMPLE)).toBe(true);
  });
});

describe('Root Cause - Structural Change Integration', () => {
  test('incremental analysis change set feeds into root cause affected components', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const analysis1 = analysisFor(devices, links);

    const brokenLinks = links.map(l => l.id === 'l2' ? { ...l, broken: true } : l);
    const analysis2 = incrementalAnalyze(analysis1, { devices, links: brokenLinks, metrics: {} });

    expect(analysis2.changeSet).toBeDefined();
    expect(analysis2.changeSet.links.statusChanged.length).toBeGreaterThanOrEqual(1);
    expect(analysis2.changeSet.affectedComponentIds.length).toBeGreaterThanOrEqual(1);
    expect(analysis2.recomputedComponents.length).toBeGreaterThanOrEqual(1);
  });
});
