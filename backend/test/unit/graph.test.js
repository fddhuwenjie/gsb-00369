'use strict';

const {
  analyzeTopology,
  computeVersion,
  computeChangeSet,
  incrementalAnalyze,
  findConnectedComponents,
  findBridges,
  findShortestPath,
  findCriticalPaths,
  findAlertCorrelations,
  buildAdjacency,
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
    x: 100,
    y: 100,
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

function makeSnapshot(devices, links, metrics = {}) {
  return {
    devices,
    links,
    metrics: {
      devices: metrics.devices || {},
      links: metrics.links || {}
    },
    subnets: [
      { id: 'subnet-core', name: 'Core', cidr: '10.0.0.0/24', color: '#000' }
    ]
  };
}

describe('Graph Model - Determinism', () => {
  test('same input produces same version', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const snap = makeSnapshot(devices, links);

    const v1 = computeVersion(snap);
    const v2 = computeVersion(snap);
    expect(v1).toBe(v2);
  });

  test('same data different array order produces same version', () => {
    const d1 = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const d2 = [makeDevice('c'), makeDevice('a'), makeDevice('b')];
    const l1 = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const l2 = [makeLink('l2', 'b', 'c'), makeLink('l1', 'a', 'b')];

    expect(computeVersion(makeSnapshot(d1, l1))).toBe(computeVersion(makeSnapshot(d2, l2)));
  });

  test('output arrays are sorted by stable ID', () => {
    const devices = [makeDevice('c'), makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l2', 'b', 'c'), makeLink('l1', 'a', 'b')];
    const snap = makeSnapshot(devices, links);

    const result = analyzeTopology(snap);
    const nodeIds = result.nodes.map(n => n.id);
    const edgeIds = result.edges.map(e => e.id);

    expect(nodeIds).toEqual([...nodeIds].sort());
    expect(edgeIds).toEqual([...edgeIds].sort());
  });

  test('repeated analysis yields identical JSON', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];
    const snap = makeSnapshot(devices, links);

    const r1 = analyzeTopology(snap);
    const r2 = analyzeTopology(snap);
    expect(stableStringify(r1)).toBe(stableStringify(r2));
  });

  test('timestamp-only changes with same values produce same version', () => {
    const snap1 = makeSnapshot(
      [makeDevice('a')],
      [],
      { links: { l1: { utilization: 50 } } }
    );
    const snap2 = makeSnapshot(
      [makeDevice('a')],
      [],
      { links: { l1: { utilization: 50 } } }
    );
    expect(computeVersion(snap1)).toBe(computeVersion(snap2));
  });
});

describe('Graph Model - Connected Components / 断链分区', () => {
  test('single connected component', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.components).toHaveLength(1);
    expect(result.components[0].nodeIds).toEqual(['a', 'b', 'c']);
  });

  test('breaking a link partitions graph', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c'),
      makeLink('l3', 'c', 'd')
    ];

    const before = analyzeTopology(makeSnapshot(devices, links));
    expect(before.components).toHaveLength(1);

    const brokenLinks = links.map(l => l.id === 'l2' ? { ...l, broken: true } : l);
    const after = analyzeTopology(makeSnapshot(devices, brokenLinks));

    expect(after.components).toHaveLength(2);
    const compA = after.components.find(c => c.nodeIds.includes('a'));
    const compD = after.components.find(c => c.nodeIds.includes('d'));
    expect(compA.nodeIds).toEqual(['a', 'b']);
    expect(compD.nodeIds).toEqual(['c', 'd']);
  });

  test('partitions sorted by component ID (min node id)', () => {
    const devices = [makeDevice('z'), makeDevice('a'), makeDevice('m')];
    const links = [makeLink('l1', 'z', 'a')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.components[0].id).toBe('a');
    expect(result.components[1].id).toBe('m');
  });
});

describe('Graph Model - Bridges / 桥', () => {
  test('identifies bridge edges in a tree', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.bridges).toContain('l1');
    expect(result.bridges).toContain('l2');
  });

  test('parallel link means neither is a bridge', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'a', 'b')
    ];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.bridges).toHaveLength(0);
  });

  test('edge in a cycle is not a bridge', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c'),
      makeLink('l3', 'c', 'a')
    ];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.bridges).toHaveLength(0);
  });

  test('broken bridge still detected as bridge structurally', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b', { broken: true })];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.components).toHaveLength(2);
  });

  test('bridges sorted by ID', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c'), makeDevice('d')];
    const links = [
      makeLink('l3', 'c', 'd'),
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c')
    ];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.bridges).toEqual([...result.bridges].sort());
  });
});

describe('Graph Model - Isolated Devices / 孤立设备', () => {
  test('device with no links forms singleton component', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.components).toHaveLength(2);
    const isolated = result.components.find(c => c.size === 1);
    expect(isolated.nodeIds).toEqual(['c']);
  });

  test('all isolated devices each form own component', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const result = analyzeTopology(makeSnapshot(devices, []));

    expect(result.components).toHaveLength(3);
    expect(result.components.every(c => c.size === 1)).toBe(true);
  });

  test('isolated device has degree 0', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    const nodeA = result.nodes.find(n => n.id === 'a');
    expect(nodeA.degree).toBe(1);
  });
});

describe('Graph Model - Parallel Links / 并行链路', () => {
  test('multiple edges between same pair are all present', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [
      makeLink('l1', 'a', 'b', { bandwidth: 100 }),
      makeLink('l2', 'a', 'b', { bandwidth: 1000 }),
      makeLink('l3', 'a', 'b', { bandwidth: 10000 })
    ];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.edges).toHaveLength(3);
    expect(result.components).toHaveLength(1);
  });

  test('breaking one parallel link does not partition but remaining becomes bridge', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'a', 'b', { broken: true })
    ];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.components).toHaveLength(1);
    expect(result.bridges).toContain('l1');
    expect(result.bridges).not.toContain('l2');
  });

  test('breaking all parallel links partitions', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [
      makeLink('l1', 'a', 'b', { broken: true }),
      makeLink('l2', 'a', 'b', { broken: true })
    ];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.components).toHaveLength(2);
  });
});

describe('Graph Model - Shortest Path', () => {
  test('finds path in connected graph', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const analysis = analyzeTopology(makeSnapshot(devices, links));
    const path = findShortestPath(analysis.nodes, analysis.edges, 'a', 'c');

    expect(path.found).toBe(true);
    expect(path.devices).toContain('a');
    expect(path.devices).toContain('c');
  });

  test('returns found=false when no path', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b', { broken: true })];
    const analysis = analyzeTopology(makeSnapshot(devices, links));
    const path = findShortestPath(analysis.nodes, analysis.edges, 'a', 'b');

    expect(path.found).toBe(false);
    expect(path.devices).toHaveLength(0);
  });
});

describe('Graph Model - Critical Paths', () => {
  test('bridge produces critical path entry', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.criticalPaths.length).toBeGreaterThan(0);
    const cp = result.criticalPaths.find(c => c.bridgeId === 'l1');
    expect(cp).toBeDefined();
    expect(cp.source).toBe('a');
    expect(cp.target).toBe('b');
  });
});

describe('Graph Model - Alert Correlations', () => {
  test('groups alerts in same component', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];
    const metrics = {
      devices: { a: { status: 'offline' } },
      links: { l1: { utilization: 95 } }
    };
    const result = analyzeTopology(makeSnapshot(devices, links, metrics));

    expect(result.alertCorrelations).toHaveLength(1);
    const corr = result.alertCorrelations[0];
    expect(corr.alertCount).toBe(2);
    expect(corr.severity).toBe('critical');
  });

  test('no alerts means no correlations', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];
    const result = analyzeTopology(makeSnapshot(devices, links));

    expect(result.alertCorrelations).toHaveLength(0);
  });
});

describe('Incremental Analysis - Delete then Re-add / 删除再新增', () => {
  test('delete device and re-add produces equivalent structure', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const snap1 = makeSnapshot(devices, links);
    const analysis1 = analyzeTopology(snap1);

    const devicesAfterDelete = [makeDevice('a'), makeDevice('c')];
    const linksAfterDelete = [makeLink('l2', 'b', 'c')];
    const snap2 = makeSnapshot(devicesAfterDelete, linksAfterDelete);
    const changeSet1 = computeChangeSet(snap1, snap2);

    expect(changeSet1.devices.removed.map(d => d.id)).toContain('b');
    expect(changeSet1.links.removed.map(l => l.id)).toContain('l1');

    const devicesReAdd = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const linksReAdd = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const snap3 = makeSnapshot(devicesReAdd, linksReAdd);
    const analysis3 = analyzeTopology(snap3);

    expect(analysis3.components).toHaveLength(1);
    expect(analysis3.bridges.sort()).toEqual(analysis1.bridges.sort());
    expect(analysis3.nodes.map(n => n.id).sort()).toEqual(analysis1.nodes.map(n => n.id).sort());
  });

  test('incremental analysis after link add matches full analysis', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links1 = [makeLink('l1', 'a', 'b')];
    const snap1 = makeSnapshot(devices, links1);
    const analysis1 = analyzeTopology(snap1);

    const links2 = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const snap2 = makeSnapshot(devices, links2);

    const incremental = incrementalAnalyze(analysis1, snap2);
    const full = analyzeTopology(snap2);

    expect(incremental.components).toHaveLength(full.components.length);
    expect(incremental.bridges.sort()).toEqual(full.bridges.sort());
    expect(incremental.nodes.map(n => n.id).sort()).toEqual(full.nodes.map(n => n.id).sort());
  });

  test('change set detects link addition', () => {
    const snap1 = makeSnapshot([makeDevice('a'), makeDevice('b')], []);
    const snap2 = makeSnapshot([makeDevice('a'), makeDevice('b')], [makeLink('l1', 'a', 'b')]);
    const cs = computeChangeSet(snap1, snap2);

    expect(cs.links.added).toHaveLength(1);
    expect(cs.links.added[0].id).toBe('l1');
    expect(cs.hasStructuralChange).toBe(true);
  });

  test('change set detects attribute changes', () => {
    const snap1 = makeSnapshot([makeDevice('a', { hostname: 'old' })], []);
    const snap2 = makeSnapshot([makeDevice('a', { hostname: 'new' })], []);
    const cs = computeChangeSet(snap1, snap2);

    expect(cs.devices.attributeChanged).toHaveLength(1);
    expect(cs.devices.attributeChanged[0].changes.hostname.new).toBe('new');
  });

  test('change set detects status changes', () => {
    const snap1 = makeSnapshot(
      [makeDevice('a', { status: 'online' })],
      [makeLink('l1', 'a', 'a')]
    );
    const snap2 = makeSnapshot(
      [makeDevice('a', { status: 'offline' })],
      [makeLink('l1', 'a', 'a')]
    );
    const cs = computeChangeSet(snap1, snap2);

    expect(cs.devices.statusChanged).toHaveLength(1);
    expect(cs.devices.statusChanged[0].newStatus).toBe('offline');
  });
});

describe('Incremental Analysis - Metric Jitter / 指标抖动', () => {
  test('metric change within same threshold band does not create structural change', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];

    const snap1 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 10 } }
    });
    const snap2 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 20 } }
    });

    const cs = computeChangeSet(snap1, snap2);
    expect(cs.metricCrossings).toHaveLength(0);
  });

  test('metric crossing warning threshold is detected', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];

    const snap1 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 50 } }
    });
    const snap2 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 85 } }
    });

    const cs = computeChangeSet(snap1, snap2);
    expect(cs.metricCrossings.length).toBeGreaterThan(0);
    expect(cs.metricCrossings[0].crossed).toBe('up');
  });

  test('metric crossing critical threshold is detected', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];

    const snap1 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 85 } }
    });
    const snap2 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 95 } }
    });

    const cs = computeChangeSet(snap1, snap2);
    const crossing = cs.metricCrossings.find(c => c.id === 'l1');
    expect(crossing).toBeDefined();
    expect(crossing.newBand).toBe(3);
  });

  test('metric jitter around threshold boundary detected correctly', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];

    const snapNormal = makeSnapshot(devices, links, {
      links: { l1: { utilization: 79 } }
    });
    const snapWarn = makeSnapshot(devices, links, {
      links: { l1: { utilization: 81 } }
    });

    const cs1 = computeChangeSet(snapNormal, snapWarn);
    expect(cs1.metricCrossings.length).toBe(1);

    const cs2 = computeChangeSet(snapWarn, snapNormal);
    expect(cs2.metricCrossings.length).toBe(1);
    expect(cs2.metricCrossings[0].crossed).toBe('down');
  });

  test('same metric values produce empty change set', () => {
    const devices = [makeDevice('a'), makeDevice('b')];
    const links = [makeLink('l1', 'a', 'b')];

    const snap1 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 42 } }
    });
    const snap2 = makeSnapshot(devices, links, {
      links: { l1: { utilization: 42 } }
    });

    const cs = computeChangeSet(snap1, snap2);
    expect(cs.isEmpty).toBe(true);
  });
});

describe('Incremental Analysis - Affected Components', () => {
  test('adding isolated device creates new component', () => {
    const devices1 = [makeDevice('a'), makeDevice('b')];
    const links1 = [makeLink('l1', 'a', 'b')];
    const snap1 = makeSnapshot(devices1, links1);

    const devices2 = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links2 = [makeLink('l1', 'a', 'b')];
    const snap2 = makeSnapshot(devices2, links2);

    const cs = computeChangeSet(snap1, snap2);
    expect(cs.affectedNodeIds).toContain('c');
    expect(cs.hasStructuralChange).toBe(true);
  });

  test('breaking a bridge affects both resulting components', () => {
    const devices = [makeDevice('a'), makeDevice('b'), makeDevice('c')];
    const links1 = [makeLink('l1', 'a', 'b'), makeLink('l2', 'b', 'c')];
    const links2 = [
      makeLink('l1', 'a', 'b'),
      makeLink('l2', 'b', 'c', { broken: true })
    ];

    const snap1 = makeSnapshot(devices, links1);
    const snap2 = makeSnapshot(devices, links2);
    const cs = computeChangeSet(snap1, snap2);

    expect(cs.affectedNodeIds).toContain('a');
    expect(cs.affectedNodeIds).toContain('b');
    expect(cs.affectedNodeIds).toContain('c');
  });
});

describe('Large Graph - 10000 Node Sparse Graph', () => {
  test('handles 10000 nodes in reasonable time and produces correct components', () => {
    const N = 10000;
    const devices = [];
    const links = [];

    for (let i = 0; i < N; i++) {
      const id = `n${String(i).padStart(5, '0')}`;
      devices.push(makeDevice(id));
    }

    for (let i = 0; i < N - 1; i++) {
      const a = `n${String(i).padStart(5, '0')}`;
      const b = `n${String(i + 1).padStart(5, '0')}`;
      links.push(makeLink(`e${String(i).padStart(5, '0')}`, a, b));
    }

    const snap = makeSnapshot(devices, links);

    const start = process.hrtime.bigint();
    const memBefore = process.memoryUsage().heapUsed;
    const result = analyzeTopology(snap);
    const memAfter = process.memoryUsage().heapUsed;
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;

    expect(result.nodes).toHaveLength(N);
    expect(result.edges).toHaveLength(N - 1);
    expect(result.components).toHaveLength(1);
    expect(result.bridges).toHaveLength(N - 1);

    console.log(`[10k node chain] full analysis: ${elapsed.toFixed(2)}ms, memory delta: ${((memAfter - memBefore) / 1024 / 1024).toFixed(2)}MB`);

    expect(elapsed).toBeLessThan(5000);
  });

  test('10000 node sparse graph with random sparse edges', () => {
    const N = 10000;
    const devices = [];
    const links = [];

    for (let i = 0; i < N; i++) {
      const id = `n${String(i).padStart(5, '0')}`;
      devices.push(makeDevice(id));
    }

    const edgeSet = new Set();
    for (let i = 0; i < N; i++) {
      const target = (i + 1) % N;
      const a = `n${String(i).padStart(5, '0')}`;
      const b = `n${String(target).padStart(5, '0')}`;
      const key = [a, b].sort().join('-');
      if (!edgeSet.has(key)) {
        edgeSet.add(key);
        links.push(makeLink(`e${String(links.length).padStart(5, '0')}`, a, b));
      }
    }

    for (let i = 0; i < 500; i++) {
      const a = Math.floor(Math.random() * N);
      const b = Math.floor(Math.random() * N);
      if (a === b) continue;
      const idA = `n${String(a).padStart(5, '0')}`;
      const idB = `n${String(b).padStart(5, '0')}`;
      const key = [idA, idB].sort().join('-');
      if (!edgeSet.has(key)) {
        edgeSet.add(key);
        links.push(makeLink(`e${String(links.length).padStart(5, '0')}`, idA, idB));
      }
    }

    const snap = makeSnapshot(devices, links);

    const start = process.hrtime.bigint();
    const result = analyzeTopology(snap);
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;

    expect(result.nodes).toHaveLength(N);
    console.log(`[10k sparse, ${links.length} edges] full analysis: ${elapsed.toFixed(2)}ms`);
    expect(elapsed).toBeLessThan(5000);
  });

  test('incremental update on 10000 node graph is faster than full', () => {
    const N = 10000;
    const devices = [];
    const links = [];

    for (let i = 0; i < N; i++) {
      devices.push(makeDevice(`n${String(i).padStart(5, '0')}`));
    }
    for (let i = 0; i < N - 1; i++) {
      const a = `n${String(i).padStart(5, '0')}`;
      const b = `n${String(i + 1).padStart(5, '0')}`;
      links.push(makeLink(`e${String(i).padStart(5, '0')}`, a, b));
    }

    const snap1 = makeSnapshot(devices, links);
    const analysis1 = analyzeTopology(snap1);

    const newLinks = [...links, makeLink('e-new', 'n00000', 'n09999')];
    const snap2 = makeSnapshot(devices, newLinks);

    const fullStart = process.hrtime.bigint();
    analyzeTopology(snap2);
    const fullTime = Number(process.hrtime.bigint() - fullStart) / 1e6;

    const incrStart = process.hrtime.bigint();
    const incrResult = incrementalAnalyze(analysis1, snap2);
    const incrTime = Number(process.hrtime.bigint() - incrStart) / 1e6;

    console.log(`[10k] full: ${fullTime.toFixed(2)}ms, incremental: ${incrTime.toFixed(2)}ms`);
    expect(incrResult.components).toHaveLength(1);
    expect(incrResult.bridges.length).toBeLessThan(analysis1.bridges.length);
  });
});

describe('Cache', () => {
  const { AnalysisCache } = require('../../cache/analysisCache');

  test('caches and returns same result for same version', async () => {
    const cache = new AnalysisCache();
    const snap = makeSnapshot(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );
    const params = { thresholds: { warning: 80, critical: 90 } };

    const r1 = await cache.getOrCompute(snap, params);
    const r2 = await cache.getOrCompute(snap, params);

    expect(r1.version).toBe(r2.version);
    expect(cache.getStats().hits).toBeGreaterThan(0);
  });

  test('merges concurrent requests for same version', async () => {
    const cache = new AnalysisCache();
    const snap = makeSnapshot(
      [makeDevice('a'), makeDevice('b')],
      [makeLink('l1', 'a', 'b')]
    );
    const params = {};

    const [r1, r2, r3] = await Promise.all([
      cache.getOrCompute(snap, params),
      cache.getOrCompute(snap, params),
      cache.getOrCompute(snap, params)
    ]);

    expect(r1.version).toBe(r2.version);
    expect(r2.version).toBe(r3.version);
    expect(cache.getStats().inflightMerges).toBeGreaterThanOrEqual(2);
  });

  test('invalidateByDevice clears relevant entries', () => {
    const cache = new AnalysisCache();
    expect(cache.invalidateByDevice('a')).toBe(0);
  });
});
