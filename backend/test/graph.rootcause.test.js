'use strict';

/**
 * Root-cause correlation + impact-propagation tests.
 *
 * Scenarios required by the task:
 *   - multi-fault concurrency
 *   - bridge disconnect
 *   - isolated device
 *   - late-arriving samples
 *   - recovery ordering
 *
 * Invariants proven:
 *   - same evidence => same root-cause ranking (deterministic, order-invariant)
 *   - missing evidence => explicit `unknown`
 *   - ranking is NOT by time-proximity or alert count (structural role wins)
 *   - device recovery / late samples recompute only affected components and
 *     append stable revisions instead of overwriting history
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const graph = require('../graph');

// Fixture builder. `links` = [id, source, target, broken?]. `status` maps
// deviceId -> status. Metrics map linkId -> utilization.
function snap(devices, links, status = {}, metrics = {}) {
  return {
    devices: devices.map((id) => ({ id, hostname: id, ip: id, type: 'switch', ports: 1, subnet: 'x' })),
    links: links.map(([id, s, t, broken = false]) => ({ id, source: s, target: t, bandwidth: 100, broken })),
    deviceStatus: Object.fromEntries(Object.entries(status).map(([k, v]) => [k, { status: v }])),
    linkMetrics: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, { utilization: v }]))
  };
}

function timelineBetween(before, after, seq) {
  const cs = graph.diffSnapshots(before, after);
  return graph.evidenceFromChangeSet(cs, before, seq);
}

// --- bridge disconnect ------------------------------------------------------

test('bridge disconnect: root cause is the bridge with high confidence + evidence path', () => {
  const before = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const after = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]);
  const timeline = timelineBetween(before, after, 5);

  const { incidents } = graph.analyzeRootCause(before, after, { timeline });
  assert.equal(incidents.length, 1);
  const inc = incidents[0];
  assert.equal(inc.confidence, 'high');
  assert.equal(inc.rootCause.subjectId, 'link-2');
  assert.deepEqual(inc.rootCause.impactedDeviceIds, ['dev-3']);
  // Evidence path must be explainable and cite the bridge + direction + split.
  const facts = inc.rootCause.evidencePath.map((f) => f.fact);
  assert.ok(facts.includes('link-was-bridge'));
  assert.ok(facts.includes('component-split'));
  assert.ok(facts.includes('direction'));
});

// --- isolated device --------------------------------------------------------

test('isolated device: device-cut is chosen and impacts the isolated leaf', () => {
  // dev-2 is an articulation point; taking it offline isolates dev-3.
  const before = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const after = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']], { 'dev-2': 'offline' });
  const timeline = timelineBetween(before, after, 3);

  const { incidents } = graph.analyzeRootCause(before, after, { timeline });
  const inc = incidents.find((i) => i.rootCause && i.rootCause.subjectId === 'dev-2');
  assert.ok(inc, 'device dev-2 should be the root cause');
  assert.equal(inc.rootCause.type, 'device');
  assert.ok(inc.rootCause.impactedDeviceIds.includes('dev-3'));
});

// --- multi-fault concurrency ------------------------------------------------

test('multi-fault concurrency: independent faults become separate incidents', () => {
  const before = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-3', 'dev-4']]);
  const after = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2', true], ['link-2', 'dev-3', 'dev-4', true]]);
  const timeline = [
    { seq: 3, kind: 'link-down', subjectId: 'link-1', source: 'dev-1', target: 'dev-2' },
    { seq: 7, kind: 'link-down', subjectId: 'link-2', source: 'dev-3', target: 'dev-4' }
  ];
  const { incidents } = graph.analyzeRootCause(before, after, { timeline });
  assert.equal(incidents.length, 2);
  assert.deepEqual(incidents.map((i) => i.rootCause.subjectId).sort(), ['link-1', 'link-2']);
});

test('multi-fault in one component: strongest structural cause wins, others excluded with reasons', () => {
  // Chain dev-1..dev-4. link-1 (bridge to whole tail) breaks at seq 2; link-3
  // (deeper) breaks at seq 9. link-1 is the stronger/earlier structural cause.
  const before = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3'], ['link-3', 'dev-3', 'dev-4']]);
  const after = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2', true], ['link-2', 'dev-2', 'dev-3'], ['link-3', 'dev-3', 'dev-4', true]]);
  const timeline = [
    { seq: 2, kind: 'link-down', subjectId: 'link-1', source: 'dev-1', target: 'dev-2' },
    { seq: 9, kind: 'link-down', subjectId: 'link-3', source: 'dev-3', target: 'dev-4' }
  ];
  const inc = graph.analyzeRootCause(before, after, { timeline }).incidents
    .find((i) => i.componentId === 'dev-1');
  assert.equal(inc.rootCause.subjectId, 'link-1');
  // link-3 must appear as an excluded candidate with a machine-readable reason.
  const ex = inc.excluded.find((e) => e.candidateId === 'cand:link:link-3');
  assert.ok(ex);
  assert.ok(['downstream-effect-of-root', 'weaker-structural-evidence'].includes(ex.reason));
});

test('ranking is structural, not by earliest time nor alert count', () => {
  // A non-splitting overload happens EARLIER (seq 1) than a splitting bridge
  // break (seq 8). A time-proximity/earliest ranker would pick the overload;
  // the structural ranker must pick the bridge break.
  const before = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const after = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]);
  const timeline = [
    { seq: 1, kind: 'overload', subjectId: 'link-1', source: 'dev-1', target: 'dev-2' },
    { seq: 8, kind: 'link-down', subjectId: 'link-2', source: 'dev-2', target: 'dev-3' }
  ];
  const inc = graph.analyzeRootCause(before, after, { timeline }).incidents[0];
  assert.equal(inc.rootCause.subjectId, 'link-2', 'structural split must outrank earlier overload');
});

// --- missing evidence => unknown -------------------------------------------

test('missing evidence: symptom without causal timeline returns explicit unknown', () => {
  const before = snap(['dev-1', 'dev-2'], [['link-1', 'dev-1', 'dev-2']]);
  const after = snap(['dev-1', 'dev-2'], [['link-1', 'dev-1', 'dev-2']], { 'dev-1': 'offline' });
  // Empty timeline: we see the symptom (offline) but have no cause evidence.
  const { incidents } = graph.analyzeRootCause(before, after, { timeline: [] });
  const inc = incidents.find((i) => i.symptoms.offlineDevices.includes('dev-1'));
  assert.equal(inc.confidence, 'unknown');
  assert.equal(inc.rootCause, null);
  assert.equal(inc.reason, 'no-causal-evidence');
});

test('no symptom: healthy topology yields no incidents', () => {
  const s = snap(['dev-1', 'dev-2'], [['link-1', 'dev-1', 'dev-2']]);
  const { incidents } = graph.analyzeRootCause(s, s, { timeline: [] });
  assert.deepEqual(incidents, []);
});

// --- determinism ------------------------------------------------------------

test('same evidence => same root-cause ranking regardless of evidence order', () => {
  const before = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3'], ['link-3', 'dev-3', 'dev-4']]);
  const after = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2', true], ['link-2', 'dev-2', 'dev-3'], ['link-3', 'dev-3', 'dev-4', true]]);
  const tl = [
    { seq: 2, kind: 'link-down', subjectId: 'link-1', source: 'dev-1', target: 'dev-2' },
    { seq: 9, kind: 'link-down', subjectId: 'link-3', source: 'dev-3', target: 'dev-4' }
  ];
  const a = graph.analyzeRootCause(before, after, { timeline: tl });
  const b = graph.analyzeRootCause(before, after, { timeline: [...tl].reverse() });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

// --- stateful tracker: late samples, recovery, revisions --------------------

test('late-arriving sample: final incidents identical to in-order ingest', () => {
  const s0 = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const s1 = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]);
  const s2 = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);

  const inOrder = new graph.RootCauseAnalyzer();
  inOrder.ingest([{ seq: 0, snapshot: s0 }, { seq: 1, snapshot: s1 }, { seq: 2, snapshot: s2 }]);

  const late = new graph.RootCauseAnalyzer();
  late.ingestOne(0, s0);
  late.ingestOne(2, s2);   // future sample first
  late.ingestOne(1, s1);   // late sample lands out of order

  assert.equal(JSON.stringify(late.getIncidents()), JSON.stringify(inOrder.getIncidents()));
});

test('recovery ordering: break then restore closes the incident with a resolution revision', () => {
  const healthy = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const broken = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]);

  const t = new graph.RootCauseAnalyzer();
  t.ingestOne(0, healthy);
  t.ingestOne(1, broken);
  assert.equal(t.getIncidents().length, 1);
  t.ingestOne(2, healthy); // recovery
  assert.equal(t.getIncidents().length, 0, 'incident resolves on recovery');

  const revs = t.getRevisions('dev-1');
  assert.deepEqual(revs.map((r) => r.changeReason), ['incident-opened', 'incident-resolved']);
  // Revisions form a hash chain and are never overwritten in place.
  assert.equal(revs[0].previousHash, null);
  assert.equal(revs[1].previousHash, revs[0].hash);
});

test('revisions are appended, never overwritten, as evidence evolves', () => {
  const healthy = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const break2 = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]);
  const break2AndDev = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]], { 'dev-3': 'offline' });

  const t = new graph.RootCauseAnalyzer();
  t.ingestOne(0, healthy);
  t.ingestOne(1, break2);
  t.ingestOne(2, break2AndDev); // evidence changes within the same open incident

  const revs = t.getRevisions('dev-1');
  assert.ok(revs.length >= 2);
  // Each successive revision references the previous hash (immutable chain).
  for (let i = 1; i < revs.length; i++) {
    assert.equal(revs[i].previousHash, revs[i - 1].hash);
  }
});

test('recompute is scoped: an unaffected component is not revised on unrelated change', () => {
  // Two independent components A{dev-1,dev-2} and B{dev-3,dev-4}.
  const base = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-3', 'dev-4']]);
  const breakB = snap(['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-3', 'dev-4', true]]);

  const t = new graph.RootCauseAnalyzer();
  t.ingestOne(0, base);
  const rep = t.ingestOne(1, breakB);
  // Only component B (anchor dev-3) is revised; A is untouched.
  assert.deepEqual(rep.revisedComponentIds, ['dev-3']);
  assert.equal(t.getRevisions('dev-1').length, 0);
});

test('cache is a pure optimization: cold tracker matches a heavily-incremented one', () => {
  const s0 = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]);
  const s1 = snap(['dev-1', 'dev-2', 'dev-3'], [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]);
  const s2 = snap(['dev-1', 'dev-2', 'dev-3'],
    [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]], { 'dev-3': 'offline' });

  const warm = new graph.RootCauseAnalyzer();
  warm.ingestOne(0, s0); warm.ingestOne(1, s1); warm.ingestOne(2, s2);

  const cold = new graph.RootCauseAnalyzer();
  cold.ingest([{ seq: 0, snapshot: s0 }, { seq: 1, snapshot: s1 }, { seq: 2, snapshot: s2 }]);

  assert.equal(JSON.stringify(warm.getIncidents()), JSON.stringify(cold.getIncidents()));
});
