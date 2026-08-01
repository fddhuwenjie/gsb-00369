'use strict';

// 纯图模型层单元测试：不依赖数据库与 HTTP。

const test = require('node:test');
const assert = require('node:assert');
const {
  analyzeGraph,
  analyzeIncremental,
  diffSnapshots,
  computeVersion,
  stableStringify,
  ComponentCache,
  AnalysisCache,
  findPath
} = require('../graph');

const PARAMS = { thresholds: { warning: 80, critical: 90 } };

function dev(id, status = 'online') {
  return { id, hostname: id, ip: '10.0.0.1', type: 'router', ports: 1, subnet: null, x: 0, y: 0, status };
}

function lnk(id, source, target, opts = {}) {
  return {
    id,
    source,
    target,
    bandwidth: opts.bandwidth ?? 100,
    broken: !!opts.broken,
    utilization: opts.utilization ?? 0
  };
}

function snap(devices, links, alerts = []) {
  return { devices, links, alerts };
}

test('断链导致分区：断开后分裂为两个分量，断链不属于任何分量', () => {
  const base = snap(
    [dev('n1'), dev('n2'), dev('n3'), dev('n4')],
    [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3'), lnk('l3', 'n3', 'n4')]
  );
  const before = analyzeGraph(base, PARAMS);
  assert.strictEqual(before.components.length, 1);
  assert.deepStrictEqual(before.bridges, ['l1', 'l2', 'l3']);

  const broken = snap(
    [dev('n1'), dev('n2'), dev('n3'), dev('n4')],
    [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3', { broken: true }), lnk('l3', 'n3', 'n4')]
  );
  const after = analyzeGraph(broken, PARAMS);
  assert.strictEqual(after.components.length, 2);
  assert.deepStrictEqual(after.components.map(c => c.nodeIds), [['n1', 'n2'], ['n3', 'n4']]);
  const l2 = after.edges.find(e => e.id === 'l2');
  assert.strictEqual(l2.componentId, null);
  assert.strictEqual(l2.isBridge, false); // broken 边不参与活动图
});

test('桥检测：环上无桥，链上皆桥，并行链路互不为桥', () => {
  const ring = snap(
    [dev('a'), dev('b'), dev('c'), dev('d')],
    [lnk('e1', 'a', 'b'), lnk('e2', 'b', 'c'), lnk('e3', 'c', 'd'), lnk('e4', 'd', 'a')]
  );
  assert.deepStrictEqual(analyzeGraph(ring, PARAMS).bridges, []);

  const chain = snap(
    [dev('a'), dev('b'), dev('c')],
    [lnk('e1', 'a', 'b'), lnk('e2', 'b', 'c')]
  );
  assert.deepStrictEqual(analyzeGraph(chain, PARAMS).bridges, ['e1', 'e2']);

  // 并行链路：a-b 之间两条边，任何一条都不是桥；b-c 仍是桥
  const parallel = snap(
    [dev('a'), dev('b'), dev('c')],
    [lnk('e1', 'a', 'b'), lnk('e2', 'a', 'b'), lnk('e3', 'b', 'c')]
  );
  const result = analyzeGraph(parallel, PARAMS);
  assert.deepStrictEqual(result.bridges, ['e3']);
  assert.strictEqual(result.components.length, 1);

  // 断开并行链路中的一条：不分区，但剩余的那条成为唯一的桥
  const oneBroken = snap(
    [dev('a'), dev('b'), dev('c')],
    [lnk('e1', 'a', 'b', { broken: true }), lnk('e2', 'a', 'b'), lnk('e3', 'b', 'c')]
  );
  const r2 = analyzeGraph(oneBroken, PARAMS);
  assert.strictEqual(r2.components.length, 1);
  assert.deepStrictEqual(r2.bridges, ['e2', 'e3']);
});

test('孤立设备自成大小为 1 的分量，度为 0', () => {
  const s = snap(
    [dev('a'), dev('b'), dev('iso')],
    [lnk('e1', 'a', 'b')]
  );
  const r = analyzeGraph(s, PARAMS);
  assert.strictEqual(r.components.length, 2);
  const isoComp = r.components.find(c => c.nodeIds.includes('iso'));
  assert.strictEqual(isoComp.size, 1);
  const isoNode = r.nodes.find(n => n.id === 'iso');
  assert.strictEqual(isoNode.degree, 0);
  assert.strictEqual(isoNode.componentId, 'iso');
});

test('关键路径确定性：链式图直径为全链，端点按 ID 序', () => {
  const s = snap(
    [dev('n1'), dev('n2'), dev('n3'), dev('n4'), dev('n5')],
    [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3'), lnk('l3', 'n3', 'n4'), lnk('l4', 'n4', 'n5')]
  );
  const r = analyzeGraph(s, PARAMS);
  assert.strictEqual(r.criticalPaths.length, 1);
  const cp = r.criticalPaths[0];
  assert.strictEqual(cp.length, 4);
  assert.deepStrictEqual(cp.nodes, ['n1', 'n2', 'n3', 'n4', 'n5']);
  assert.deepStrictEqual(cp.links, ['l1', 'l2', 'l3', 'l4']);
});

test('告警关联：设备告警映射到分量，断链告警 componentId 为 null 且按 ID 排序', () => {
  const s = snap(
    [dev('a'), dev('b'), dev('c')],
    [lnk('l1', 'a', 'b'), lnk('l2', 'b', 'c', { broken: true })],
    [
      { id: 'al-2', type: 'device', deviceId: 'c', linkId: null, severity: 'critical', message: 'm', time: 't' },
      { id: 'al-1', type: 'device', deviceId: 'a', linkId: null, severity: 'warning', message: 'm', time: 't' },
      { id: 'al-3', type: 'link', deviceId: null, linkId: 'l2', severity: 'critical', message: 'm', time: 't' }
    ]
  );
  const r = analyzeGraph(s, PARAMS);
  assert.deepStrictEqual(r.alerts.map(a => a.id), ['al-1', 'al-2', 'al-3']);
  const byId = Object.fromEntries(r.alerts.map(a => [a.id, a]));
  assert.strictEqual(byId['al-1'].componentId, 'a');
  assert.strictEqual(byId['al-2'].componentId, 'c');
  assert.strictEqual(byId['al-3'].componentId, null); // 断链
});

test('确定性：输入顺序打乱后版本与 JSON 输出完全一致', () => {
  const s1 = snap(
    [dev('a'), dev('b'), dev('c'), dev('d')],
    [lnk('l1', 'a', 'b'), lnk('l2', 'b', 'c'), lnk('l3', 'c', 'd'), lnk('l4', 'd', 'a')]
  );
  const s2 = snap(
    [dev('d'), dev('c'), dev('b'), dev('a')],
    [lnk('l4', 'd', 'a'), lnk('l3', 'c', 'd'), lnk('l2', 'b', 'c'), lnk('l1', 'a', 'b')]
  );
  assert.strictEqual(computeVersion(s1), computeVersion(s2));
  assert.strictEqual(
    stableStringify(analyzeGraph(s1, PARAMS)),
    stableStringify(analyzeGraph(s2, PARAMS))
  );
});

test('只有采样时间变化而指标值未变：不产生结构变化，版本不变', () => {
  const devices = [dev('a'), dev('b')];
  const links = [{ id: 'l1', source: 'a', target: 'b', bandwidth: 100, broken: false }];
  const s1 = { devices, links, metrics: { links: { l1: { utilization: 50, sampleTime: '2026-08-01T00:00:00Z' } } } };
  const s2 = { devices, links, metrics: { links: { l1: { utilization: 50, sampleTime: '2026-08-01T01:00:00Z' } } } };
  assert.strictEqual(computeVersion(s1), computeVersion(s2));
  const cs = diffSnapshots(s1, s2, PARAMS);
  assert.strictEqual(cs.isEmpty, true);
  assert.strictEqual(cs.hasStructuralChanges, false);
  assert.strictEqual(cs.metricsCrossed.length, 0);
});

test('指标抖动：阈值带内波动不记变化，越阈才记录且方向正确', () => {
  const devices = [dev('a'), dev('b')];
  const at = u => snap(devices, [lnk('l1', 'a', 'b', { utilization: u })]);

  // 带内抖动 81 -> 85 -> 83（warning=80, critical=90 同一带）
  assert.strictEqual(diffSnapshots(at(81), at(85), PARAMS).metricsCrossed.length, 0);
  assert.strictEqual(diffSnapshots(at(85), at(83), PARAMS).metricsCrossed.length, 0);
  assert.strictEqual(diffSnapshots(at(81), at(85), PARAMS).hasStructuralChanges, false);

  // 79 -> 81 越过 warning
  let cs = diffSnapshots(at(79), at(81), PARAMS);
  assert.strictEqual(cs.metricsCrossed.length, 1);
  assert.strictEqual(cs.metricsCrossed[0].direction, 'up');
  assert.deepStrictEqual(cs.metricsCrossed[0].crossed, [80]);

  // 91 -> 85 越过 critical 向下
  cs = diffSnapshots(at(91), at(85), PARAMS);
  assert.strictEqual(cs.metricsCrossed.length, 1);
  assert.strictEqual(cs.metricsCrossed[0].direction, 'down');
  assert.deepStrictEqual(cs.metricsCrossed[0].crossed, [90]);
});

test('change set 分类：新增/删除/属性变化/状态变化各自归位且按 ID 排序', () => {
  const s1 = snap(
    [dev('a'), dev('b', 'online'), dev('c')],
    [lnk('l1', 'a', 'b', { bandwidth: 100 }), lnk('l2', 'b', 'c')]
  );
  const s2 = snap(
    [dev('a'), dev('b', 'offline'), { ...dev('d') }],
    [lnk('l1', 'a', 'b', { bandwidth: 1000 }), lnk('l3', 'a', 'd')]
  );
  const cs = diffSnapshots(s1, s2, PARAMS);
  assert.deepStrictEqual(cs.devicesAdded, ['d']);
  assert.deepStrictEqual(cs.devicesRemoved, ['c']);
  assert.deepStrictEqual(cs.deviceStatusChanged, [{ id: 'b', from: 'online', to: 'offline' }]);
  assert.deepStrictEqual(cs.linksAdded, ['l3']);
  assert.deepStrictEqual(cs.linksRemoved, ['l2']);
  assert.deepStrictEqual(cs.linksChanged, [{ id: 'l1', fields: { bandwidth: { from: 100, to: 1000 } } }]);
  assert.strictEqual(cs.hasStructuralChanges, true);
  // 受影响节点：增删设备 + 增删链路端点（属性/状态变化不影响结构）
  assert.deepStrictEqual(cs.affectedNodeIds, ['a', 'b', 'c', 'd']);
});

test('删除再新增：同 ID 恢复后 change set 为空且版本一致', () => {
  const s1 = snap(
    [dev('a'), dev('b'), dev('c')],
    [lnk('l1', 'a', 'b'), lnk('l2', 'b', 'c')]
  );
  const s2 = snap(
    [dev('a'), dev('b'), dev('c')],
    [lnk('l1', 'a', 'b')]
  );
  const csDel = diffSnapshots(s1, s2, PARAMS);
  assert.deepStrictEqual(csDel.linksRemoved, ['l2']);
  assert.deepStrictEqual(csDel.affectedNodeIds, ['b', 'c']);

  const csReAdd = diffSnapshots(s2, s1, PARAMS);
  assert.deepStrictEqual(csReAdd.linksAdded, ['l2']);

  // 恢复后与原始快照完全相同
  const csRoundTrip = diffSnapshots(s1, s1, PARAMS);
  assert.strictEqual(csRoundTrip.isEmpty, true);
  assert.strictEqual(computeVersion(s2), computeVersion(snap([dev('a'), dev('b'), dev('c')], [lnk('l1', 'a', 'b')])));
  assert.notStrictEqual(computeVersion(s1), computeVersion(s2));
});

test('增量分析与全量分析结果一致，且只重算受影响分量', () => {
  // 三个分量：X(a-b-c), Y(d-e-f), Z(g-h)
  const s1 = snap(
    [dev('a'), dev('b'), dev('c'), dev('d'), dev('e'), dev('f'), dev('g'), dev('h')],
    [
      lnk('x1', 'a', 'b'), lnk('x2', 'b', 'c'), lnk('x3', 'c', 'a'),
      lnk('y1', 'd', 'e'), lnk('y2', 'e', 'f'), lnk('y3', 'f', 'd'),
      lnk('z1', 'g', 'h')
    ]
  );
  // Y 中断开 y2（Y 从环变链），X/Z 不动
  const s2 = snap(
    [dev('a'), dev('b'), dev('c'), dev('d'), dev('e'), dev('f'), dev('g'), dev('h')],
    [
      lnk('x1', 'a', 'b'), lnk('x2', 'b', 'c'), lnk('x3', 'c', 'a'),
      lnk('y1', 'd', 'e'), lnk('y2', 'e', 'f', { broken: true }), lnk('y3', 'f', 'd'),
      lnk('z1', 'g', 'h')
    ]
  );

  const cache = new ComponentCache();
  const first = analyzeIncremental(snap([], []), s1, PARAMS, cache);
  assert.strictEqual(first.stats.reusedComponents, 0);
  assert.strictEqual(first.stats.recomputedComponents, 3);

  const inc = analyzeIncremental(s1, s2, PARAMS, cache);
  const full = analyzeGraph(s2, PARAMS);
  assert.strictEqual(stableStringify(inc.analysis), stableStringify(full), '增量结果必须与全量一致');
  // 只有 Y 分量被重算，X/Z 复用
  assert.strictEqual(inc.stats.recomputedComponents, 1);
  assert.strictEqual(inc.stats.reusedComponents, 2);
  assert.deepStrictEqual(inc.stats.affectedComponentIds, ['d']);
  assert.deepStrictEqual(inc.changeSet.linkStateChanged, [{ id: 'y2', from: false, to: true }]);

  // 纯指标带内抖动：所有分量复用
  const s3 = snap(
    s2.devices,
    s2.links.map(l => (l.id === 'x1' ? { ...l, utilization: 55 } : l))
  );
  const inc2 = analyzeIncremental(s2, s3, PARAMS, cache);
  const full2 = analyzeGraph(s3, PARAMS);
  assert.strictEqual(stableStringify(inc2.analysis), stableStringify(full2));
  assert.strictEqual(inc2.stats.recomputedComponents, 0);
  assert.strictEqual(inc2.stats.reusedComponents, 3);
});

test('AnalysisCache：同版本并发合并，二次读取命中', async () => {
  const cache = new AnalysisCache();
  let calls = 0;
  const compute = async () => {
    calls++;
    await new Promise(r => setTimeout(r, 20));
    return { value: 42 };
  };
  const [r1, r2, r3] = await Promise.all([
    cache.getOrCompute('v1', PARAMS, compute),
    cache.getOrCompute('v1', PARAMS, compute),
    cache.getOrCompute('v1', PARAMS, compute)
  ]);
  assert.strictEqual(calls, 1, '同一版本的并发计算必须合并');
  assert.deepStrictEqual(r1.result, { value: 42 });
  assert.deepStrictEqual(r3.result, { value: 42 });

  const r4 = await cache.getOrCompute('v1', PARAMS, compute);
  assert.strictEqual(r4.fromCache, true);
  assert.strictEqual(calls, 1, '同版本顺序读取必须命中缓存');

  const stats = cache.stats();
  assert.ok(stats.merged >= 2);
  assert.ok(stats.hits >= 1);

  // 参数不同 => 不同缓存键
  await cache.getOrCompute('v1', { thresholds: { warning: 70, critical: 95 } }, compute);
  assert.strictEqual(calls, 2);
});

test('ComponentCache：按节点失效只影响相关分量', () => {
  const cache = new ComponentCache();
  const compA = { nodeIds: ['a', 'b'], edgeIds: ['e1'] };
  const compB = { nodeIds: ['c', 'd'], edgeIds: ['e2'] };
  cache.set(compA, { bridges: ['e1'], criticalPath: null });
  cache.set(compB, { bridges: ['e2'], criticalPath: null });

  cache.invalidateNodes(['b']);
  assert.strictEqual(cache.get(compA), undefined, '包含受影响节点的分量必须失效');
  assert.ok(cache.get(compB), '无关分量必须保留');
});

test('findPath：确定性 BFS，断链后不可达', () => {
  const s = snap(
    [dev('a'), dev('b'), dev('c'), dev('d')],
    [lnk('l1', 'a', 'b'), lnk('l2', 'b', 'd'), lnk('l3', 'a', 'c'), lnk('l4', 'c', 'd')]
  );
  const r = findPath(s, 'a', 'd');
  assert.strictEqual(r.found, true);
  assert.deepStrictEqual(r.devices, ['a', 'b', 'd']); // 邻接按 ID 排序，b 先于 c
  assert.deepStrictEqual(r.links, ['l1', 'l2']);

  const broken = snap(s.devices, s.links.map(l => ({ ...l, broken: true })));
  assert.deepStrictEqual(findPath(broken, 'a', 'd'), { devices: [], links: [], found: false });
});

test('10,000 节点稀疏图：全量/增量一致且只重算受影响分量', () => {
  const N = 10000;
  const devices = [];
  for (let i = 0; i < N; i++) devices.push(dev('n' + String(i).padStart(5, '0')));
  const links = [];
  for (let i = 0; i < N - 1; i++) {
    links.push(lnk('e' + i, devices[i].id, devices[i + 1].id));
  }
  // 稀疏长跳边制造少量环（确定性）
  for (let i = 0; i < N; i += 1000) {
    links.push(lnk('x' + i, devices[i].id, devices[Math.min(i + 500, N - 1)].id));
  }
  const s1 = snap(devices, links);

  const t0 = process.hrtime.bigint();
  const full1 = analyzeGraph(s1, PARAMS);
  const fullMs = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.strictEqual(full1.components.length, 1);
  assert.strictEqual(full1.nodes.length, N);
  assert.ok(full1.bridges.length > 0 && full1.bridges.length < links.length);
  assert.ok(full1.criticalPaths[0].length > 0);

  // 断开链中部的一条桥（e5750 位于两段长跳边之间，无绕行路径）-> 两个分量
  const mid = 'e5750';
  const s2 = snap(devices, links.map(l => (l.id === mid ? { ...l, broken: true } : l)));
  const cache = new ComponentCache();
  analyzeIncremental(snap([], []), s1, PARAMS, cache); // 预热分量缓存

  const t1 = process.hrtime.bigint();
  const inc = analyzeIncremental(s1, s2, PARAMS, cache);
  const incMs = Number(process.hrtime.bigint() - t1) / 1e6;

  const full2 = analyzeGraph(s2, PARAMS);
  assert.strictEqual(stableStringify(inc.analysis), stableStringify(full2), '10k 增量结果必须与全量一致');
  assert.strictEqual(inc.analysis.components.length, 2);
  assert.strictEqual(inc.stats.recomputedComponents, 2, '断链产生的两个分量都需重算');
  assert.strictEqual(inc.stats.reusedComponents, 0);

  console.log(`    [10k] full=${fullMs.toFixed(1)}ms incremental(break)=${incMs.toFixed(1)}ms`);
});
