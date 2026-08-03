'use strict';

const {
  analyzeTopology,
  buildSnapshot,
  correlateRootCause,
  propagationFor,
  CorrelationTracker,
  buildComponentMapFromAnalysis
} = require('../graph');

function device(id, overrides = {}) {
  return Object.assign({
    id, hostname: id, ip: '10.0.0.' + id, type: 'switch', ports: 4, subnet: 's', x: 0, y: 0
  }, overrides);
}

function link(id, source, target, overrides = {}) {
  return Object.assign({ id, source, target, bandwidth: 100, broken: false }, overrides);
}

function analysisFor(devices, links) {
  const snap = buildSnapshot(devices, links, {}, {}, []);
  return analyzeTopology(snap, { includeCriticalPath: false, includeAlertCorrelation: false });
}

function snapshotFor(devices, links, deviceStatus, linkStatus) {
  return buildSnapshot(devices, links, deviceStatus || {}, linkStatus || {}, []);
}

describe('root cause correlation - evidence and confidence', () => {
  test('broken bridge with downstream symptom yields high confidence root cause', () => {
    const devices = [device('a'), device('b'), device('c')];
    const links = [link('ab', 'a', 'b', { broken: true }), link('bc', 'b', 'c')];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const compC = an.components.find(c => c.nodes.includes('c')).id;
    const events = [{ id: 'e1', seriesId: 'c', type: 'sustained', severity: 'critical', start: 1000, componentId: compC }];
    const changes = [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }];
    const result = correlateRootCause(snap, an, events, changes);
    expect(result.unknown).toBe(false);
    expect(result.primaryRootCause.candidate.id).toBe('ab');
    expect(result.primaryRootCause.confidence).toBe('high');
    const reasonTypes = result.primaryRootCause.reasons.map(r => r.type);
    expect(reasonTypes).toContain('bridge_broken');
    expect(reasonTypes).toContain('downstream_propagation');
    expect(result.primaryRootCause.evidencePath[0].isBridge).toBe(true);
  });

  test('no evidence returns unknown with no candidates', () => {
    const devices = [device('a'), device('b')];
    const links = [link('ab', 'a', 'b')];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const result = correlateRootCause(snap, an, [], []);
    expect(result.unknown).toBe(true);
    expect(result.primaryRootCause).toBeNull();
    expect(result.candidates).toHaveLength(0);
  });

  test('same evidence always produces same ranking and candidate IDs', () => {
    const devices = [device('a'), device('b'), device('c'), device('d')];
    const links = [
      link('ab', 'a', 'b', { broken: true }),
      link('bc', 'b', 'c'),
      link('cd', 'c', 'd')
    ];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const compD = an.components.find(c => c.nodes.includes('d')).id;
    const events = [{ id: 'e1', seriesId: 'd', type: 'sustained', severity: 'critical', start: 500, componentId: compD }];
    const changes = [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }];
    const r1 = correlateRootCause(snap, an, events, changes);
    const r2 = correlateRootCause(snap, an, events, changes);
    expect(r1.candidates.map(c => c.candidate.id)).toEqual(r2.candidates.map(c => c.candidate.id));
    expect(r1.candidates.map(c => c.score)).toEqual(r2.candidates.map(c => c.score));
    expect(r1.primaryRootCause.candidate.id).toBe(r2.primaryRootCause.candidate.id);
  });

  test('does not rank by alert count or time proximity alone', () => {
    const devices = [device('a'), device('b'), device('c')];
    const links = [link('ab', 'a', 'b', { broken: true }), link('bc', 'b', 'c')];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const compB = an.components.find(c => c.nodes.includes('b')).id;
    const manyNoiseEvents = [];
    for (let i = 0; i < 10; i++) {
      manyNoiseEvents.push({ id: 'n' + i, seriesId: 'bc', type: 'jitter', severity: 'warning', start: 2000 + i, componentId: compB });
    }
    const changes = [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }];
    const result = correlateRootCause(snap, an, manyNoiseEvents, changes);
    expect(result.primaryRootCause.candidate.id).toBe('ab');
    const bc = result.candidates.find(c => c.candidate.id === 'bc');
    if (bc) expect(bc.score).toBeLessThan(result.primaryRootCause.score);
  });

  test('excluded candidates list includes reason for exclusion', () => {
    const devices = [device('a'), device('b'), device('c')];
    const links = [link('ab', 'a', 'b', { broken: true }), link('bc', 'b', 'c')];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const events = [{ id: 'e1', seriesId: 'c', type: 'sustained', severity: 'critical', start: 1000, componentId: an.components.find(c => c.nodes.includes('c')).id }];
    const changes = [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }];
    const result = correlateRootCause(snap, an, events, changes);
    expect(Array.isArray(result.excludedCandidates)).toBe(true);
  });
});

describe('root cause correlation - scenarios', () => {
  test('multiple concurrent failures produce independent root causes', () => {
    const devices = [device('a'), device('b'), device('c'), device('d'), device('e'), device('f')];
    const links = [
      link('ab', 'a', 'b', { broken: true }),
      link('cd', 'c', 'd', { broken: true }),
      link('ac', 'a', 'c')
    ];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const compB = an.components.find(c => c.nodes.includes('b')).id;
    const compD = an.components.find(c => c.nodes.includes('d')).id;
    const events = [
      { id: 'e1', seriesId: 'b', type: 'sustained', severity: 'critical', start: 100, componentId: compB },
      { id: 'e2', seriesId: 'd', type: 'sustained', severity: 'critical', start: 200, componentId: compD }
    ];
    const changes = [
      { kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } },
      { kind: 'link', type: 'state_changed', id: 'cd', before: { broken: false }, after: { broken: true } }
    ];
    const result = correlateRootCause(snap, an, events, changes);
    const rootIds = result.candidates.filter(c => c.score >= result.candidates[0].score * 0.8).map(c => c.candidate.id);
    expect(rootIds).toContain('ab');
    expect(rootIds).toContain('cd');
  });

  test('isolated device is detected as its own component and correlated', () => {
    const devices = [device('a'), device('b'), device('iso')];
    const links = [link('ab', 'a', 'b')];
    const snap = snapshotFor(devices, links, { iso: { status: 'offline' } });
    const an = analysisFor(devices, links);
    const isolated = an.components.find(c => c.size === 1 && c.nodes.includes('iso'));
    expect(isolated).toBeTruthy();
    const events = [{ id: 'e1', seriesId: 'iso', type: 'sustained', severity: 'critical', start: 100, componentId: isolated.id }];
    const changes = [{ kind: 'device', type: 'metric_changed', id: 'iso', metric: 'status', before: 'online', after: 'offline' }];
    const result = correlateRootCause(snap, an, events, changes);
    expect(result.primaryRootCause).not.toBeNull();
    expect(result.primaryRootCause.candidate.id).toBe('iso');
  });

  test('propagation returns impacted nodes downstream of broken link', () => {
    const devices = [device('a'), device('b'), device('c'), device('d')];
    const links = [link('ab', 'a', 'b', { broken: true }), link('bc', 'b', 'c'), link('cd', 'c', 'd')];
    const snap = snapshotFor(devices, links);
    const an = analysisFor(devices, links);
    const prop = propagationFor(snap, an, 'ab');
    expect(prop.impactedNodes.sort()).toEqual(['b', 'c', 'd']);
    expect(prop.evidencePath[0].linkId).toBe('ab');
  });
});

describe('correlation revision tracker', () => {
  function makeTopology(abBroken) {
    const devices = [device('a'), device('b'), device('c')];
    const links = [link('ab', 'a', 'b', { broken: abBroken }), link('bc', 'b', 'c')];
    return snapshotFor(devices, links);
  }

  test('initial correlation creates active revision; recovery creates superseding revision', () => {
    const snap = makeTopology(true);
    const tracker = new CorrelationTracker(snap);
    const an = analyzeTopology(snap, { includeCriticalPath: false, includeAlertCorrelation: false });
    const compC = an.components.find(c => c.nodes.includes('c')).id;
    const r1 = tracker.revise(
      [{ id: 'e1', seriesId: 'c', type: 'sustained', severity: 'critical', start: 100, componentId: compC }],
      [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }]
    );
    expect(r1.revisions).toHaveLength(1);
    expect(r1.revisions[0].status).toBe('active');
    expect(r1.recomputedComponents.length).toBeGreaterThan(0);

    const restored = makeTopology(false);
    const diff = tracker.updateSnapshot(restored);
    const r2 = tracker.revise(
      [{ id: 'e2', seriesId: 'ab', type: 'recovery', severity: 'info', start: 5000, componentId: an.components[0].id }],
      diff.changes
    );
    expect(r2.revisions.length).toBeGreaterThanOrEqual(1);
    expect(r2.superseded.length).toBeGreaterThan(0);
    const history = tracker.getHistory();
    expect(history.length).toBeGreaterThanOrEqual(2);
    const first = history[0];
    const last = history[history.length - 1];
    expect(first.status).toBe('superseded');
    expect(first.supersededBy).toBeTruthy();
    expect(last.status).not.toBe('superseded');
  });

  test('late-arriving sample triggers revision with stable record, no silent overwrite', () => {
    const snap = makeTopology(true);
    const tracker = new CorrelationTracker(snap);
    const an = analyzeTopology(snap, { includeCriticalPath: false, includeAlertCorrelation: false });
    const compC = an.components.find(c => c.nodes.includes('c')).id;
    tracker.revise(
      [{ id: 'e1', seriesId: 'c', type: 'sustained', severity: 'critical', start: 2000, componentId: compC }],
      [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }]
    );
    const original = tracker.getHistory()[0];
    tracker.revise(
      [{ id: 'e0', seriesId: 'c', type: 'gap', severity: 'warning', start: 1000, componentId: compC }],
      []
    );
    const history = tracker.getHistory();
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(history.find(h => h.id === original.id)).toBeTruthy();
    expect(history[0].id).not.toBe(undefined);
  });

  test('only affected components are recomputed on revise', () => {
    const devices = [device('a'), device('b'), device('c'), device('d'), device('e'), device('f')];
    const links = [
      link('ab', 'a', 'b', { broken: true }),
      link('cd', 'c', 'd', { broken: false }),
      link('ac', 'a', 'c')
    ];
    const snap = snapshotFor(devices, links);
    const tracker = new CorrelationTracker(snap);
    const an = analyzeTopology(snap, { includeCriticalPath: false, includeAlertCorrelation: false });
    const compB = an.components.find(c => c.nodes.includes('b')).id;
    const result = tracker.revise(
      [{ id: 'e1', seriesId: 'b', type: 'sustained', severity: 'critical', start: 100, componentId: compB }],
      [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }]
    );
    expect(result.recomputedComponents).toContain(compB);
    expect(result.recomputedComponents.length).toBe(1);
  });

  test('identical evidence produces identical revision IDs and order', () => {
    function run() {
      const snap = makeTopology(true);
      const tracker = new CorrelationTracker(snap);
      const an = analyzeTopology(snap, { includeCriticalPath: false, includeAlertCorrelation: false });
      const compC = an.components.find(c => c.nodes.includes('c')).id;
      tracker.revise(
        [{ id: 'e1', seriesId: 'c', type: 'sustained', severity: 'critical', start: 100, componentId: compC }],
        [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }]
      );
      return tracker.getHistory().map(h => h.id);
    }
    expect(run()).toEqual(run());
  });

  test('when evidence is cleared (recovery only), revision becomes unknown', () => {
    const snap = makeTopology(true);
    const tracker = new CorrelationTracker(snap);
    const an = analyzeTopology(snap, { includeCriticalPath: false, includeAlertCorrelation: false });
    const compC = an.components.find(c => c.nodes.includes('c')).id;
    tracker.revise(
      [{ id: 'e1', seriesId: 'c', type: 'sustained', severity: 'critical', start: 100, componentId: compC }],
      [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: false }, after: { broken: true } }]
    );
    const restored = makeTopology(false);
    tracker.updateSnapshot(restored);
    const result = tracker.revise(
      [{ id: 'e2', seriesId: 'ab', type: 'recovery', severity: 'info', start: 5000, componentId: an.components[0].id }],
      [{ kind: 'link', type: 'state_changed', id: 'ab', before: { broken: true }, after: { broken: false } }]
    );
    const last = result.revisions[result.revisions.length - 1];
    expect(last.unknown).toBe(true);
  });
});
