'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const graph = require('../graph');

function snap({ devices, links, status = {}, metrics = {} }) {
  return {
    devices: devices.map((id) => ({ id, hostname: id, ip: id, type: 'switch', ports: 1, subnet: 'x' })),
    links: links.map(([id, s, t, broken = false, bw = 100]) => ({ id, source: s, target: t, bandwidth: bw, broken })),
    deviceStatus: Object.fromEntries(Object.entries(status).map(([k, v]) => [k, { status: v }])),
    linkMetrics: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, { utilization: v }]))
  };
}

const strip = (r) => { const { version, ...rest } = r; return rest; };

test('cache is a pure optimization: warm == cold == model.analyze', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-5'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3'], ['link-3', 'dev-4', 'dev-5']],
    status: { 'dev-3': 'offline' },
    metrics: { 'link-1': 90 }
  });
  const full = graph.analyze(s);

  const cold = new graph.TopologyAnalyzer().analyze(s);
  assert.deepEqual(strip(cold), full);

  const warmA = new graph.TopologyAnalyzer();
  warmA.analyze(s);            // warm component + result cache
  const warm = warmA.analyze(s);
  assert.deepEqual(strip(warm), full);
});

test('result cache: same version returns identical object reference', () => {
  const a = new graph.TopologyAnalyzer();
  const s = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']] });
  const r1 = a.analyze(s);
  const r2 = a.analyze(JSON.parse(JSON.stringify(s)));
  assert.equal(r1, r2);
  assert.equal(a.stats.resultHits, 1);
});

test('concurrent analyzeAsync of same version coalesces into one compute', async () => {
  const a = new graph.TopologyAnalyzer();
  const s = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']] });
  const [r1, r2, r3] = await Promise.all([
    a.analyzeAsync(s), a.analyzeAsync(s), a.analyzeAsync(s)
  ]);
  assert.equal(r1, r2);
  assert.equal(r2, r3);
  assert.ok(a.stats.coalesced >= 1);
});

test('incremental analysis equals full analysis of the new snapshot', () => {
  const a = new graph.TopologyAnalyzer();
  const before = snap({
    devices: ['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-3', 'dev-4']]
  });
  a.analyze(before);

  // Break the second component only.
  const after = snap({
    devices: ['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-3', 'dev-4', true]]
  });
  const inc = a.analyzeIncremental(before, after);
  const cold = new graph.TopologyAnalyzer().analyze(after);
  assert.deepEqual(inc.result, cold);
  assert.deepEqual(inc.changeSet.changes.map((c) => c.kind), ['link-status-changed']);
});

test('incremental recomputes only affected components', () => {
  const a = new graph.TopologyAnalyzer();
  const before = snap({
    devices: ['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-3', 'dev-4']]
  });
  a.analyze(before); // warms both components

  // Change a device attribute in the first component only.
  const after = JSON.parse(JSON.stringify(before));
  after.devices.find((d) => d.id === 'dev-1').hostname = 'renamed';
  const inc = a.analyzeIncremental(before, after);
  // Only component dev-1 (containing dev-1/dev-2) should be recomputed.
  assert.deepEqual(inc.recomputedComponentIds, ['dev-1']);
});

test('sample-time-only metric change: no structural change, reuses result', () => {
  const a = new graph.TopologyAnalyzer();
  const before = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']], metrics: { 'link-1': 30 } });
  a.analyze(before);
  const after = JSON.parse(JSON.stringify(before));
  after.linkMetrics['link-1'].lastUpdate = '2026-02-02T00:00:00Z'; // only timestamp
  const inc = a.analyzeIncremental(before, after);
  assert.equal(inc.changeSet.isEmpty, true);
  assert.deepEqual(inc.recomputedComponentIds, []);
});

test('delete then re-add returns to identical analysis (id-independent structure)', () => {
  const base = snap({ devices: ['dev-1', 'dev-2', 'dev-3'], links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']] });
  const r0 = strip(new graph.TopologyAnalyzer().analyze(base));

  const deleted = snap({ devices: ['dev-1', 'dev-2', 'dev-3'], links: [['link-2', 'dev-2', 'dev-3']] });
  const readded = snap({ devices: ['dev-1', 'dev-2', 'dev-3'], links: [['link-2', 'dev-2', 'dev-3'], ['link-9', 'dev-1', 'dev-2']] });
  const rReadded = strip(new graph.TopologyAnalyzer().analyze(readded));

  // Structure (components/bridges/isolated) identical; only edge ids differ.
  assert.deepEqual(r0.components, rReadded.components);
  assert.deepEqual(r0.isolatedDevices, rReadded.isolatedDevices);
  assert.notDeepEqual(strip(new graph.TopologyAnalyzer().analyze(deleted)).components, r0.components);
});

test('scale: 10,000-node sparse graph analyzes and is deterministic', () => {
  const N = 10000;
  const devices = [];
  const links = [];
  for (let i = 1; i <= N; i++) devices.push(`dev-${i}`);
  // Chain of 100 clusters of 100 nodes; each cluster is a path (sparse).
  for (let i = 1; i < N; i++) {
    if (i % 100 !== 0) links.push([`link-${i}`, `dev-${i}`, `dev-${i + 1}`]);
  }
  const s = snap({ devices, links });

  const t0 = process.hrtime.bigint();
  const r = graph.analyze(s);
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;

  // 100 disconnected path-clusters => 100 components.
  assert.equal(r.components.length, 100);
  assert.equal(r.nodes.length, N);
  // Every edge in a path is a bridge.
  assert.equal(r.bridges.length, links.length);
  // Determinism check on a second run.
  assert.equal(graph.canonicalJSONStringify(r), graph.canonicalJSONStringify(graph.analyze(s)));
  assert.ok(ms < 15000, `10k-node analyze should finish under 15s (took ${ms.toFixed(0)}ms)`);
});
