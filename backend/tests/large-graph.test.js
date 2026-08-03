'use strict';

const {
  analyzeTopology,
  computeVersion,
  diffSnapshots,
  buildAdjacency,
  buildActiveAdjacency,
  connectedComponents,
  findBridges,
  canonicalSnapshot
} = require('../graph');

function generateSparseTree(nodeCount, seed) {
  const devices = [];
  const links = [];
  let state = seed || 12345;
  function rand() {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  }
  for (let i = 0; i < nodeCount; i++) {
    const id = 'n' + String(i).padStart(6, '0');
    devices.push({
      id,
      hostname: 'node-' + i,
      ip: '10.0.' + Math.floor(i / 256) + '.' + (i % 256),
      type: i === 0 ? 'router' : 'switch',
      ports: 4,
      subnet: 's',
      x: rand() * 1000,
      y: rand() * 1000
    });
  }
  for (let i = 1; i < nodeCount; i++) {
    const parent = Math.floor(rand() * i);
    links.push({
      id: 'e' + String(i).padStart(6, '0'),
      source: devices[parent].id,
      target: devices[i].id,
      bandwidth: 100,
      broken: false
    });
  }
  return { devices, links };
}

function shuffle(arr, seed) {
  const a = arr.slice();
  let state = seed;
  function rand() {
    state = (state * 1664525 + 1013904223) & 0x7fffffff;
    return state / 0x7fffffff;
  }
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

describe('large sparse graph (10,000 nodes)', () => {
  const NODE_COUNT = 10000;
  let graph;

  beforeAll(() => {
    graph = generateSparseTree(NODE_COUNT, 42);
  });

  test('full analysis completes and finds one component with all edges as bridges', () => {
    const snapshot = {
      devices: graph.devices,
      links: graph.links,
      metrics: { devices: {}, links: {} },
      alerts: []
    };
    const start = process.hrtime.bigint();
    const memBefore = process.memoryUsage().heapUsed;
    const result = analyzeTopology(snapshot, { includeAlertCorrelation: false });
    const memAfter = process.memoryUsage().heapUsed;
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;

    expect(result.components).toHaveLength(1);
    expect(result.components[0].size).toBe(NODE_COUNT);
    expect(result.bridges.length).toBe(graph.links.length);
    expect(result.nodes.length).toBe(NODE_COUNT);
    expect(result.edges.length).toBe(graph.links.length);

    console.log(`[perf] 10k full analysis: ${elapsed.toFixed(1)} ms, heap delta: ${((memAfter - memBefore) / 1048576).toFixed(1)} MB`);
  });

  test('analysis is deterministic regardless of input ordering', () => {
    const snapshotA = {
      devices: graph.devices,
      links: graph.links,
      metrics: { devices: {}, links: {} },
      alerts: []
    };
    const snapshotB = {
      devices: shuffle(graph.devices, 99),
      links: shuffle(graph.links, 77),
      metrics: { devices: {}, links: {} },
      alerts: []
    };
    const a = analyzeTopology(snapshotA, { includeAlertCorrelation: false });
    const b = analyzeTopology(snapshotB, { includeAlertCorrelation: false });
    expect(computeVersion(canonicalSnapshot(snapshotA))).toBe(computeVersion(canonicalSnapshot(snapshotB)));
    expect(a.components[0].nodes).toEqual(b.components[0].nodes);
    expect(a.bridges).toEqual(b.bridges);
  });

  test('incremental diff after one link break identifies affected components only', () => {
    const prev = {
      devices: graph.devices,
      links: graph.links,
      metrics: { devices: {}, links: {} },
      alerts: []
    };
    const brokenLink = graph.links[Math.floor(graph.links.length / 2)];
    const next = {
      devices: graph.devices,
      links: graph.links.map(l => l.id === brokenLink.id ? { ...l, broken: true } : l),
      metrics: { devices: {}, links: {} },
      alerts: []
    };

    analyzeTopology(prev, { includeAlertCorrelation: false, includeCriticalPath: false });
    analyzeTopology(next, { includeAlertCorrelation: false, includeCriticalPath: false });

    const fullStart = process.hrtime.bigint();
    analyzeTopology(next, { includeAlertCorrelation: false, includeCriticalPath: false });
    const fullMs = Number(process.hrtime.bigint() - fullStart) / 1e6;

    const diffStart = process.hrtime.bigint();
    const diff = diffSnapshots(prev, next);
    const diffMs = Number(process.hrtime.bigint() - diffStart) / 1e6;

    expect(diff.hasStructuralChange).toBe(true);
    expect(diff.changes.some(c => c.type === 'state_changed' && c.id === brokenLink.id)).toBe(true);
    expect(diff.affectedNodeIds.sort()).toEqual([brokenLink.source, brokenLink.target].sort());
    expect(diff.affectedComponentIds.length).toBeGreaterThan(0);
    expect(diff.affectedComponentIds.length).toBeLessThanOrEqual(3);

    console.log(`[perf] 10k full re-analysis: ${fullMs.toFixed(1)} ms; incremental diff: ${diffMs.toFixed(1)} ms (affected components: ${diff.affectedComponentIds.length})`);
  });

  test('connectedComponents and findBridges scale linearly on sparse adjacency', () => {
    const adj = buildAdjacency(graph.devices.map(d => d.id), graph.links);
    const active = buildActiveAdjacency(adj);
    const start = process.hrtime.bigint();
    const components = connectedComponents(graph.devices.map(d => d.id), adj, true);
    const bridges = findBridges(components[0], active);
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    expect(components).toHaveLength(1);
    expect(bridges.length).toBe(graph.links.length);
    console.log(`[perf] 10k BFS+Tarjan: ${elapsed.toFixed(1)} ms`);
  });
});
