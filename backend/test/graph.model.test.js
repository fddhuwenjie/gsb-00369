'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const graph = require('../graph');

/**
 * Helper to build a normalized snapshot from compact arrays.
 */
function snap({ devices, links, status = {}, metrics = {} }) {
  return {
    devices: devices.map((id) => ({ id, hostname: id, ip: id, type: 'switch', ports: 1, subnet: 'x' })),
    links: links.map(([id, s, t, broken = false, bw = 100]) => ({ id, source: s, target: t, bandwidth: bw, broken })),
    deviceStatus: Object.fromEntries(Object.entries(status).map(([k, v]) => [k, { status: v }])),
    linkMetrics: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, { utilization: v }]))
  };
}

test('ordering: natural id comparison sorts numeric suffixes', () => {
  const ids = ['dev-10', 'dev-2', 'dev-1', 'dev-20', 'dev-3'];
  assert.deepEqual(graph.sortIds(ids), ['dev-1', 'dev-2', 'dev-3', 'dev-10', 'dev-20']);
});

test('canonical JSON is key-order independent', () => {
  const a = graph.canonicalJSONStringify({ b: 1, a: 2, c: { y: 1, x: 2 } });
  const b = graph.canonicalJSONStringify({ c: { x: 2, y: 1 }, a: 2, b: 1 });
  assert.equal(a, b);
});

test('connected components: broken link creates a partition', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]
  });
  const { components } = graph.connectedComponents(s);
  assert.equal(components.length, 2);
  assert.deepEqual(components[0].deviceIds, ['dev-1', 'dev-2']);
  assert.deepEqual(components[1].deviceIds, ['dev-3']);
});

test('bridges: a chain edge is a bridge, a cycle edge is not', () => {
  const chain = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]
  });
  assert.deepEqual(graph.analyze(chain).bridges, ['link-1', 'link-2']);

  const triangle = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3'], ['link-3', 'dev-3', 'dev-1']]
  });
  assert.deepEqual(graph.analyze(triangle).bridges, []);
});

test('parallel links: two links between same pair yield no bridge', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-1', 'dev-2']]
  });
  const r = graph.analyze(s);
  assert.deepEqual(r.bridges, []);
  assert.equal(r.components.length, 1);
});

test('isolated devices: node with no active link is isolated', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-1', 'dev-3', true]]
  });
  const r = graph.analyze(s);
  assert.deepEqual(r.isolatedDevices, ['dev-3']);
});

test('articulation points: middle node of a chain', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]
  });
  assert.deepEqual(graph.analyze(s).articulationPoints, ['dev-2']);
});

test('critical paths: bridge chain reported with degree-1 endpoints', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3', 'dev-4'],
    links: [
      ['link-1', 'dev-1', 'dev-2'],
      ['link-2', 'dev-2', 'dev-3'],
      ['link-3', 'dev-3', 'dev-4'],
      ['link-4', 'dev-4', 'dev-2'] // makes 2-3-4 a cycle; only link-1 is a bridge
    ]
  });
  const r = graph.analyze(s);
  assert.deepEqual(r.bridges, ['link-1']);
  assert.equal(r.criticalPaths.length, 1);
  assert.deepEqual(r.criticalPaths[0].linkIds, ['link-1']);
  assert.deepEqual(r.criticalPaths[0].endpoints, ['dev-1', 'dev-2']);
});

test('findPath: deterministic and honors broken links', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]
  });
  const p = graph.findPath(s, 'dev-1', 'dev-3');
  assert.deepEqual(p, { devices: ['dev-1', 'dev-2', 'dev-3'], links: ['link-1', 'link-2'], found: true });

  const broken = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]]
  });
  assert.equal(graph.findPath(broken, 'dev-1', 'dev-3').found, false);
});

test('alert correlations: partition, device-down and link-overload sorted', () => {
  const s = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3', true]],
    status: { 'dev-2': 'offline' },
    metrics: { 'link-1': 95 }
  });
  const r = graph.analyze(s);
  const ids = r.alertCorrelations.map((c) => c.id);
  assert.deepEqual(ids, ['device-down:dev-2', 'link-overload:link-1', 'partition:dev-3']);
});

test('version: same DB state => same version; sample-time-only change => same version', () => {
  const base = snap({
    devices: ['dev-1', 'dev-2'],
    links: [['link-1', 'dev-1', 'dev-2']],
    metrics: { 'link-1': 42 }
  });
  const v1 = graph.computeVersion(base);
  const v2 = graph.computeVersion(JSON.parse(JSON.stringify(base)));
  assert.equal(v1, v2);

  // Add volatile timestamps only; values unchanged.
  const withTs = JSON.parse(JSON.stringify(base));
  withTs.linkMetrics['link-1'].lastUpdate = '2026-01-01T00:00:00Z';
  withTs.deviceStatus['dev-1'] = { status: 'online', lastChange: '2026-01-01T00:00:00Z' };
  assert.equal(graph.computeVersion(withTs), v1);

  // Changing the value changes the version.
  const changed = JSON.parse(JSON.stringify(base));
  changed.linkMetrics['link-1'].utilization = 43;
  assert.notEqual(graph.computeVersion(changed), v1);
});

test('diff: metric jitter under threshold produces no threshold-cross change', () => {
  const before = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']], metrics: { 'link-1': 40 } });
  const after = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']], metrics: { 'link-1': 55 } });
  const d = graph.diffSnapshots(before, after);
  assert.equal(d.changes.filter((c) => c.kind === 'metric-threshold-crossed').length, 0);
});

test('diff: crossing the threshold is reported once', () => {
  const before = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']], metrics: { 'link-1': 70 } });
  const after = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']], metrics: { 'link-1': 85 } });
  const d = graph.diffSnapshots(before, after);
  const crosses = d.changes.filter((c) => c.kind === 'metric-threshold-crossed');
  assert.equal(crosses.length, 1);
  assert.equal(crosses[0].crossed, true);
});

test('diff: delete then re-add distinguishes removed and added', () => {
  const before = snap({ devices: ['dev-1', 'dev-2'], links: [['link-1', 'dev-1', 'dev-2']] });
  const afterDelete = snap({ devices: ['dev-1', 'dev-2'], links: [] });
  const d1 = graph.diffSnapshots(before, afterDelete);
  assert.deepEqual(d1.changes.map((c) => c.kind), ['link-removed']);

  const afterReadd = snap({ devices: ['dev-1', 'dev-2'], links: [['link-9', 'dev-1', 'dev-2']] });
  const d2 = graph.diffSnapshots(afterDelete, afterReadd);
  assert.deepEqual(d2.changes.map((c) => c.kind), ['link-added']);
});

test('diff: device attribute vs status changes are distinguished', () => {
  const before = snap({ devices: ['dev-1'], links: [], status: { 'dev-1': 'online' } });
  const attr = snap({ devices: ['dev-1'], links: [], status: { 'dev-1': 'online' } });
  attr.devices[0].hostname = 'renamed';
  const dAttr = graph.diffSnapshots(before, attr);
  assert.deepEqual(dAttr.changes.map((c) => c.kind), ['device-attr-changed']);

  const statusChange = snap({ devices: ['dev-1'], links: [], status: { 'dev-1': 'offline' } });
  const dStatus = graph.diffSnapshots(before, statusChange);
  assert.deepEqual(dStatus.changes.map((c) => c.kind), ['device-status-changed']);
});

test('determinism: analyze output is invariant to input device/link order', () => {
  const forward = snap({
    devices: ['dev-1', 'dev-2', 'dev-3'],
    links: [['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-2', 'dev-3']]
  });
  const reversed = {
    devices: [...forward.devices].reverse(),
    links: [...forward.links].reverse(),
    deviceStatus: forward.deviceStatus,
    linkMetrics: forward.linkMetrics
  };
  assert.equal(
    graph.canonicalJSONStringify(graph.analyze(forward)),
    graph.canonicalJSONStringify(graph.analyze(reversed))
  );
});

module.exports = { snap };
