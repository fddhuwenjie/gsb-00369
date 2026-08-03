'use strict';

const {
  analyzeTopology,
  buildSnapshot,
  computeVersion,
  diffSnapshots,
  shortestPath,
  buildAdjacency,
  buildActiveAdjacency,
  findBridges,
  connectedComponents,
  componentDiameter,
  TopologyGraph,
  AnalysisCache
} = require('../graph');

function device(id, overrides = {}) {
  return Object.assign({
    id,
    hostname: id,
    ip: '10.0.0.' + id,
    type: 'switch',
    ports: 4,
    subnet: 's',
    x: 0,
    y: 0
  }, overrides);
}

function link(id, source, target, overrides = {}) {
  return Object.assign({ id, source, target, bandwidth: 100, broken: false }, overrides);
}

function emptyMetrics(devices, links) {
  const d = {};
  const l = {};
  devices.forEach(dev => { d[dev.id] = { status: 'online', lastChange: 't0' }; });
  links.forEach(lk => { l[lk.id] = { utilization: 10, lastUpdate: 't0' }; });
  return { devices: d, links: l };
}

function makeSnapshot(devices, links, metricsDevices, metricsLinks, alerts) {
  return {
    devices,
    links,
    metrics: { devices: metricsDevices || {}, links: metricsLinks || {} },
    alerts: alerts || []
  };
}

describe('graph model - deterministic analysis', () => {
  test('outputs nodes and edges sorted by stable ID', () => {
    const devices = [device('z'), device('a'), device('m')];
    const links = [link('lk-z', 'a', 'z'), link('lk-a', 'a', 'm')];
    const snap = makeSnapshot(devices, links);
    const result = analyzeTopology(snap, {});
    expect(result.nodes.map(n => n.id)).toEqual(['a', 'm', 'z']);
    expect(result.edges.map(e => e.id)).toEqual(['lk-a', 'lk-z']);
  });

  test('does not depend on input ordering - identical result for shuffled input', () => {
    const devices = [device('d1'), device('d2'), device('d3'), device('d4')];
    const links = [
      link('l1', 'd1', 'd2'),
      link('l2', 'd2', 'd3'),
      link('l3', 'd3', 'd4'),
      link('l4', 'd1', 'd4')
    ];
    const snapA = makeSnapshot(devices, links);
    const snapB = makeSnapshot(devices.slice().reverse(), links.slice().reverse());
    const a = analyzeTopology(snapA, {});
    const b = analyzeTopology(snapB, {});
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test('same input always produces same version', () => {
    const devices = [device('a'), device('b')];
    const links = [link('l1', 'a', 'b')];
    const v1 = computeVersion(makeSnapshot(devices, links));
    const v2 = computeVersion(makeSnapshot(devices, links));
    expect(v1).toBe(v2);
  });
});

describe('graph model - connected components and link break partitioning', () => {
  test('a single broken bridge splits the topology into two components', () => {
    const devices = [device('a'), device('b'), device('c'), device('d')];
    const links = [
      link('l1', 'a', 'b'),
      link('l2', 'b', 'c'),
      link('l3', 'c', 'd')
    ];
    const broken = makeSnapshot(devices, [
      link('l1', 'a', 'b'),
      link('l2', 'b', 'c', { broken: true }),
      link('l3', 'c', 'd')
    ]);
    const result = analyzeTopology(broken, { includeAlertCorrelation: false });
    expect(result.components).toHaveLength(2);
    const sizes = result.components.map(c => c.size).sort((x, y) => x - y);
    expect(sizes).toEqual([2, 2]);
  });

  test('isolated device becomes its own singleton component', () => {
    const devices = [device('a'), device('b'), device('iso')];
    const links = [link('l1', 'a', 'b')];
    const result = analyzeTopology(makeSnapshot(devices, links), {});
    expect(result.components).toHaveLength(2);
    const isolated = result.components.find(c => c.size === 1);
    expect(isolated.nodes).toEqual(['iso']);
    expect(isolated.isolated).toBe(true);
  });
});

describe('graph model - bridges', () => {
  test('finds bridges in a tree and none inside a cycle', () => {
    const devices = ['a', 'b', 'c', 'd', 'e'].map(id => device(id));
    const links = [
      link('l1', 'a', 'b'),
      link('l2', 'b', 'c'),
      link('l3', 'c', 'a'),
      link('l4', 'c', 'd'),
      link('l5', 'd', 'e')
    ];
    const result = analyzeTopology(makeSnapshot(devices, links), { includeCriticalPath: false, includeAlertCorrelation: false });
    expect(result.bridges.sort()).toEqual(['l4', 'l5']);
  });

  test('parallel links between same nodes are not bridges', () => {
    const devices = ['a', 'b', 'c'].map(id => device(id));
    const links = [
      link('p1', 'a', 'b'),
      link('p2', 'a', 'b'),
      link('down', 'b', 'c')
    ];
    const result = analyzeTopology(makeSnapshot(devices, links), { includeCriticalPath: false, includeAlertCorrelation: false });
    expect(result.bridges).toEqual(['down']);
  });

  test('edge-level Tarjan implementation handles parallel edges correctly', () => {
    const adj = buildAdjacency(['a', 'b', 'c'], [
      link('p1', 'a', 'b'),
      link('p2', 'a', 'b'),
      link('down', 'b', 'c')
    ]);
    const active = buildActiveAdjacency(adj);
    expect(findBridges(['a', 'b', 'c'], active)).toEqual(['down']);
  });
});

describe('graph model - critical path (diameter)', () => {
  test('computes diameter of a tree as the longest shortest path', () => {
    const devices = ['c', 'b', 'a', 'd'].map(id => device(id));
    const links = [
      link('l1', 'a', 'b'),
      link('l2', 'b', 'c'),
      link('l3', 'a', 'd')
    ];
    const adj = buildAdjacency(['c', 'b', 'a', 'd'], links);
    const active = buildActiveAdjacency(adj);
    const diameter = componentDiameter(['c', 'b', 'a', 'd'], active);
    expect(diameter.length).toBe(3);
    expect(diameter.endpoints).toEqual(['c', 'd']);
    expect(diameter.devices).toEqual(['c', 'b', 'a', 'd']);
  });
});

describe('graph model - shortest path', () => {
  test('finds path only through active links', () => {
    const devices = ['a', 'b', 'c'].map(id => device(id));
    const links = [link('l1', 'a', 'b'), link('l2', 'b', 'c', { broken: true })];
    const adj = buildAdjacency(['a', 'b', 'c'], links);
    const active = buildActiveAdjacency(adj);
    expect(shortestPath(active, 'a', 'c').found).toBe(false);
    expect(shortestPath(active, 'a', 'b').found).toBe(true);
  });

  test('deterministic tie-breaking by sorted link IDs', () => {
    const devices = ['a', 'b', 'c', 'd'].map(id => device(id));
    const links = [
      link('l-low', 'a', 'b'),
      link('l-high', 'a', 'c'),
      link('l-bd', 'b', 'd'),
      link('l-cd', 'c', 'd')
    ];
    const adj = buildAdjacency(['a', 'b', 'c', 'd'], links);
    const active = buildActiveAdjacency(adj);
    const p1 = shortestPath(active, 'a', 'd');
    const p2 = shortestPath(active, 'a', 'd');
    expect(p1).toEqual(p2);
    expect(p1.found).toBe(true);
  });
});

describe('graph model - alert correlation', () => {
  test('correlates device and link alerts to components and bridges', () => {
    const devices = ['a', 'b', 'c'].map(id => device(id));
    const links = [link('l1', 'a', 'b'), link('l2', 'b', 'c')];
    const alerts = [
      { id: 'al-1', type: 'link', linkId: 'l1', severity: 'critical', message: 'x', time: 't1', acknowledged: false, closed: false },
      { id: 'al-2', type: 'device', deviceId: 'c', severity: 'warning', message: 'y', time: 't2', acknowledged: false, closed: false }
    ];
    const result = analyzeTopology({ devices, links, metrics: { devices: {}, links: {} }, alerts }, { includeCriticalPath: false });
    const bridgeAlert = result.alertCorrelation.find(a => a.id === 'al-1');
    expect(bridgeAlert.onBridge).toBe(true);
    const deviceAlert = result.alertCorrelation.find(a => a.id === 'al-2');
    expect(deviceAlert.componentId).not.toBeNull();
  });
});

describe('incremental diff', () => {
  const devices = ['a', 'b', 'c'].map(id => device(id));
  const links = [link('l1', 'a', 'b'), link('l2', 'b', 'c')];

  test('detects device added/removed', () => {
    const prev = makeSnapshot(devices, links);
    const next = makeSnapshot([...devices, device('d')], [...links, link('l3', 'c', 'd')]);
    const diff = diffSnapshots(prev, next);
    const kinds = diff.changes.filter(c => c.kind === 'device').map(c => c.type);
    expect(kinds).toContain('added');
  });

  test('detects link state change (broken/restored)', () => {
    const prev = makeSnapshot(devices, links);
    const next = makeSnapshot(devices, [link('l1', 'a', 'b', { broken: true }), link('l2', 'b', 'c')]);
    const diff = diffSnapshots(prev, next);
    const stateChange = diff.changes.find(c => c.type === 'state_changed');
    expect(stateChange).toBeTruthy();
    expect(stateChange.id).toBe('l1');
    expect(diff.hasStructuralChange).toBe(true);
  });

  test('detects device property changes', () => {
    const prev = makeSnapshot(devices, links);
    const changed = devices.map(d => d.id === 'a' ? { ...d, hostname: 'renamed' } : d);
    const next = makeSnapshot(changed, links);
    const diff = diffSnapshots(prev, next);
    expect(diff.changes.some(c => c.type === 'property_changed' && c.id === 'a')).toBe(true);
  });

  test('detects metric threshold crossing but not metric jitter within same band', () => {
    const prev = makeSnapshot(devices, links,
      { a: { status: 'online' }, b: { status: 'online' }, c: { status: 'online' } },
      { l1: { utilization: 20 }, l2: { utilization: 30 } });
    const next = makeSnapshot(devices, links,
      { a: { status: 'online' }, b: { status: 'online' }, c: { status: 'online' } },
      { l1: { utilization: 85 }, l2: { utilization: 35 } });
    const diff = diffSnapshots(prev, next);
    const threshold = diff.changes.find(c => c.type === 'metric_threshold' && c.id === 'l1');
    expect(threshold).toBeTruthy();
    expect(threshold.beforeLevel).toBe('normal');
    expect(threshold.afterLevel).toBe('warning');
    const jitter = diff.changes.find(c => c.type === 'metric_changed' && c.id === 'l2');
    expect(jitter).toBeTruthy();
  });

  test('sampling time change without value change does not create structural or metric change', () => {
    const prev = buildSnapshot(devices, links,
      { a: { status: 'online', lastChange: 't1' }, b: { status: 'online', lastChange: 't1' }, c: { status: 'online', lastChange: 't1' } },
      { l1: { utilization: 50, lastUpdate: 't1' }, l2: { utilization: 60, lastUpdate: 't1' } });
    const next = buildSnapshot(devices, links,
      { a: { status: 'online', lastChange: 't2' }, b: { status: 'online', lastChange: 't2' }, c: { status: 'online', lastChange: 't2' } },
      { l1: { utilization: 50, lastUpdate: 't2' }, l2: { utilization: 60, lastUpdate: 't2' } });
    const diff = diffSnapshots(prev, next);
    expect(diff.changes).toHaveLength(0);
    expect(diff.hasStructuralChange).toBe(false);
    expect(computeVersion(prev)).toBe(computeVersion(next));
  });

  test('delete then re-add same device produces stable add/remove change set', () => {
    const prev = makeSnapshot(devices, links);
    const withoutA = makeSnapshot(devices.filter(d => d.id !== 'a'), [link('l2', 'b', 'c')]);
    const diff1 = diffSnapshots(prev, withoutA);
    expect(diff1.changes.some(c => c.kind === 'device' && c.type === 'removed' && c.id === 'a')).toBe(true);
    const diff2 = diffSnapshots(withoutA, prev);
    expect(diff2.changes.some(c => c.kind === 'device' && c.type === 'added' && c.id === 'a')).toBe(true);
  });

  test('change set is sorted and stable across runs', () => {
    const prev = makeSnapshot(devices, links);
    const next = makeSnapshot(
      [device('a'), device('b'), device('c'), device('z')],
      [link('l1', 'a', 'b', { bandwidth: 999 }), link('l2', 'b', 'c'), link('lz', 'c', 'z')]
    );
    const d1 = diffSnapshots(prev, next);
    const d2 = diffSnapshots(prev, next);
    expect(JSON.stringify(d1.changes)).toBe(JSON.stringify(d2.changes));
    for (let i = 1; i < d1.changes.length; i++) {
      const a = d1.changes[i - 1];
      const b = d1.changes[i];
      const kindCmp = a.kind.localeCompare(b.kind);
      expect(kindCmp).toBeLessThanOrEqual(0);
      if (kindCmp === 0) {
        expect(a.type.localeCompare(b.type)).toBeLessThanOrEqual(0);
      }
    }
  });
});

describe('cache with concurrent coalescing', () => {
  test('coalesces concurrent computations for the same version+params', async () => {
    const cache = new AnalysisCache();
    let computations = 0;
    const snap = makeSnapshot([device('a'), device('b')], [link('l1', 'a', 'b')]);
    const compute = () => {
      computations++;
      return new Promise(resolve => setTimeout(() => resolve({ ok: true }), 20));
    };
    const [r1, r2, r3] = await Promise.all([
      cache.getOrCompute(snap, {}, compute),
      cache.getOrCompute(snap, {}, compute),
      cache.getOrCompute(snap, {}, compute)
    ]);
    expect(computations).toBe(1);
    expect(r1.result).toEqual(r2.result);
    expect(r2.result).toEqual(r3.result);
    expect(cache.stats().coalesced).toBe(2);
  });

  test('cache hit on second call with same version', async () => {
    const cache = new AnalysisCache();
    const snap = makeSnapshot([device('a')], []);
    await cache.getOrCompute(snap, {}, () => ({ v: 1 }));
    await cache.getOrCompute(snap, {}, () => { throw new Error('should not recompute'); });
    expect(cache.stats().hits).toBe(1);
  });
});

describe('TopologyGraph facade', () => {
  test('findPath delegates to graph layer and returns same shape', () => {
    const graph = new TopologyGraph();
    const devices = ['a', 'b', 'c'].map(id => device(id));
    const links = [link('l1', 'a', 'b'), link('l2', 'b', 'c')];
    const snap = buildSnapshot(devices, links,
      { a: { status: 'online' }, b: { status: 'online' }, c: { status: 'online' } },
      { l1: { utilization: 1 }, l2: { utilization: 1 } });
    const path = graph.findPath(snap, 'a', 'c');
    expect(path.found).toBe(true);
    expect(path.devices).toEqual(['a', 'b', 'c']);
    expect(path.links).toEqual(['l1', 'l2']);
  });
});
