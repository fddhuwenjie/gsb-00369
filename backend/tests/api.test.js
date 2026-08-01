'use strict';

// API 集成测试：真实 HTTP + 独立临时 SQLite 数据库。
// 验证路由行为不变、输出确定性、缓存合并、增量分析与重启重建一致性。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topo-test-'));
process.env.TOPOLOGY_DB_PATH = path.join(tmpDir, 'test.db');

const { app, store, ready } = require('../server');
const db = require('../database');
const { stableStringify } = require('../graph');

let server;
let base;

async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  await ready;
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// 剥离缓存元数据（命中统计随调用次数合法变化），只比较数据内容。
function dataOf(body) {
  return stableStringify({ ...body, cache: undefined });
}

test('GET /api/topology：连续读取 JSON 完全一致且按稳定 ID 排序', async () => {
  const r1 = await api('GET', '/api/topology');
  const r2 = await api('GET', '/api/topology');
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(stableStringify(r1.body), stableStringify(r2.body));
  const ids = r1.body.devices.map(d => d.id);
  assert.deepStrictEqual(ids, ids.slice().sort());
  const linkIds = r1.body.links.map(l => l.id);
  assert.deepStrictEqual(linkIds, linkIds.slice().sort());
  // 字段含义不变
  assert.ok('status' in r1.body.devices[0]);
  assert.ok('utilization' in r1.body.links[0].status);
});

test('GET /api/topology/analysis：版本稳定、同版本缓存命中、输出排序稳定', async () => {
  const r1 = await api('GET', '/api/topology/analysis');
  const r2 = await api('GET', '/api/topology/analysis');
  assert.strictEqual(r1.body.version, r2.body.version, '相同数据库状态必须产生相同版本');
  assert.strictEqual(r2.body.cache.hit, true, '同版本第二次读取必须命中缓存');
  assert.strictEqual(dataOf(r1.body), dataOf(r2.body), 'JSON 顺序必须一致');
  assert.ok(Array.isArray(r1.body.components));
  assert.ok(Array.isArray(r1.body.bridges));
  assert.ok(Array.isArray(r1.body.criticalPaths));
  assert.ok(Array.isArray(r1.body.alerts));
  const nodeIds = r1.body.nodes.map(n => n.id);
  assert.deepStrictEqual(nodeIds, nodeIds.slice().sort());
});

test('同一版本并发请求合并为一次计算', async () => {
  // 制造一个新版本（仅带内指标抖动，无结构变化）
  store.linkStatus['link-1'] = { utilization: 42, lastUpdate: new Date().toISOString() };
  const before = store._analysisCache.stats();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => api('GET', '/api/topology/analysis'))
  );
  const versions = new Set(results.map(r => r.body.version));
  assert.strictEqual(versions.size, 1, '并发读取同一状态必须得到同一版本');
  const jsons = new Set(results.map(r => dataOf(r.body)));
  assert.strictEqual(jsons.size, 1, '并发响应数据内容必须一致');
  const after = store._analysisCache.stats();
  assert.strictEqual(after.misses - before.misses, 1, '同一版本只真正计算一次');
  assert.ok(
    after.hits + after.merged - (before.hits + before.merged) >= 4,
    '其余并发请求必须由缓存或在途合并服务'
  );
});

test('断链分区：break link-14 后 dev-12 孤立成独立分区，restore 后恢复', async () => {
  await api('POST', '/api/links/link-14/break');
  let res = await api('GET', '/api/topology/partitions');
  assert.strictEqual(res.body.length, 2);
  const iso = res.body.find(p => p.devices.includes('dev-12'));
  assert.strictEqual(iso.size, 1);
  assert.deepStrictEqual(iso.deviceDetails.map(d => d.id), ['dev-12']);

  // 断链后路径不可达
  const trace = await api('POST', '/api/path/trace', { source: 'dev-12', target: 'dev-1' });
  assert.strictEqual(trace.body.found, false);

  await api('POST', '/api/links/link-14/restore');
  res = await api('GET', '/api/topology/partitions');
  assert.strictEqual(res.body.length, 1);

  const trace2 = await api('POST', '/api/path/trace', { source: 'dev-12', target: 'dev-1' });
  assert.strictEqual(trace2.body.found, true);
  assert.strictEqual(trace2.body.devices[0], 'dev-12');
  assert.strictEqual(trace2.body.devices[trace2.body.devices.length - 1], 'dev-1');
});

test('分析包含桥与关键路径：预置拓扑中 link-14 是桥', async () => {
  const res = await api('GET', '/api/topology/analysis');
  assert.ok(res.body.bridges.includes('link-14'));
  const edge = res.body.edges.find(e => e.id === 'link-14');
  assert.strictEqual(edge.isBridge, true);
  assert.strictEqual(res.body.criticalPaths.length, res.body.components.length);
});

test('增量 change set：break/restore 产生链路状态变化而非增删', async () => {
  await api('GET', '/api/topology/analysis'); // 建立基线
  await api('POST', '/api/links/link-13/break');
  const res = await api('GET', '/api/topology/analysis');
  assert.deepStrictEqual(
    res.body.changeSet.linkStateChanged.map(c => c.id),
    ['link-13']
  );
  assert.deepStrictEqual(res.body.changeSet.linksAdded, []);
  assert.deepStrictEqual(res.body.changeSet.linksRemoved, []);
  assert.strictEqual(res.body.stats.mode, 'incremental');
  await api('POST', '/api/links/link-13/restore');
});

test('指标抖动：带内波动不产生结构变化，越阈才记录', async () => {
  await api('GET', '/api/topology/analysis'); // 基线

  store.linkStatus['link-2'] = { utilization: 81, lastUpdate: new Date().toISOString() };
  const r1 = await api('GET', '/api/topology/analysis');
  assert.strictEqual(r1.body.changeSet.hasStructuralChanges, false);

  store.linkStatus['link-2'] = { utilization: 85, lastUpdate: new Date().toISOString() };
  const r2 = await api('GET', '/api/topology/analysis');
  assert.strictEqual(r2.body.changeSet.hasStructuralChanges, false, '带内抖动不得制造结构变化');
  assert.strictEqual(r2.body.changeSet.metricsCrossed.length, 0, '带内抖动不得记为越阈');

  store.linkStatus['link-2'] = { utilization: 95, lastUpdate: new Date().toISOString() };
  const r3 = await api('GET', '/api/topology/analysis');
  const crossed = r3.body.changeSet.metricsCrossed.filter(m => m.id === 'link-2');
  assert.strictEqual(crossed.length, 1);
  assert.strictEqual(crossed[0].direction, 'up');
  assert.deepStrictEqual(crossed[0].crossed, [90]);
});

test('删除再新增设备：删除后孤立，恢复后拓扑与分析结构一致', async () => {
  const before = await api('GET', '/api/topology/analysis');
  const beforeNodeIds = before.body.nodes.map(n => n.id);

  const victim = (await api('GET', '/api/devices')).body.find(d => d.id === 'dev-15');
  await api('DELETE', '/api/devices/dev-15');
  let res = await api('GET', '/api/topology');
  assert.ok(!res.body.devices.some(d => d.id === 'dev-15'));
  assert.ok(!res.body.links.some(l => l.source === 'dev-15' || l.target === 'dev-15'));

  const created = await api('POST', '/api/devices', {
    hostname: victim.hostname,
    ip: victim.ip,
    type: victim.type,
    ports: victim.ports,
    subnet: victim.subnet,
    x: victim.x,
    y: victim.y
  });
  assert.strictEqual(created.status, 200);
  await api('POST', '/api/links', { source: 'dev-5', target: created.body.id, bandwidth: 100 });

  res = await api('GET', '/api/topology');
  assert.strictEqual(res.body.devices.length, beforeNodeIds.length);
  const after = await api('GET', '/api/topology/analysis');
  assert.strictEqual(after.body.components.length, 1, '重新接入后应恢复为单一分区');
});

test('进程重启等价：新 Store 从同一数据库重建，分析结果一致', async () => {
  const { TopologyStore } = require('../data');
  const rebuilt = new TopologyStore();
  await rebuilt.init();
  // 指标/状态属于运行时采样，对齐后验证纯数据库可重建部分完全一致
  rebuilt.deviceStatus = JSON.parse(JSON.stringify(store.deviceStatus));
  rebuilt.linkStatus = JSON.parse(JSON.stringify(store.linkStatus));

  const a = await store.getAnalysis();
  const b = await rebuilt.getAnalysis();
  assert.strictEqual(a.version, b.version, '从同一数据库状态重建必须得到相同版本');
  assert.strictEqual(
    stableStringify({ ...a, cache: undefined, changeSet: undefined, stats: undefined }),
    stableStringify({ ...b, cache: undefined, changeSet: undefined, stats: undefined }),
    '重建后的分析 JSON 必须一致（缓存只是性能优化）'
  );
});

test('缓存清空后重算结果不变：缓存只是性能优化', async () => {
  const a = await store.getAnalysis();
  store._analysisCache.clear();
  store._componentCache.clear();
  const b = await store.getAnalysis();
  assert.strictEqual(a.version, b.version);
  assert.strictEqual(
    stableStringify({ ...a, cache: undefined, changeSet: undefined, stats: undefined }),
    stableStringify({ ...b, cache: undefined, changeSet: undefined, stats: undefined })
  );
});

test('旧路由行为不变：设备/链路 CRUD 与状态接口', async () => {
  const dev = await api('POST', '/api/devices', { hostname: 'IT-Temp', ip: '10.9.9.9', type: 'terminal' });
  assert.strictEqual(dev.status, 200);
  assert.ok(dev.body.id.startsWith('dev-'));

  const upd = await api('PUT', `/api/devices/${dev.body.id}`, { hostname: 'IT-Temp-2' });
  assert.strictEqual(upd.body.hostname, 'IT-Temp-2');

  const nf = await api('PUT', '/api/devices/no-such', { hostname: 'x' });
  assert.strictEqual(nf.status, 404);

  const dup1 = await api('POST', '/api/links', { source: dev.body.id, target: 'dev-1', bandwidth: 100 });
  assert.strictEqual(dup1.status, 200);
  const dup2 = await api('POST', '/api/links', { source: 'dev-1', target: dev.body.id, bandwidth: 100 });
  assert.strictEqual(dup2.status, 400, '重复链路必须拒绝');

  const status = await api('GET', '/api/status');
  assert.ok(status.body.devices[dev.body.id]);
  assert.ok(status.body.links[dup1.body.id]);

  await api('DELETE', `/api/links/${dup1.body.id}`);
  await api('DELETE', `/api/devices/${dev.body.id}`);
  const after = await api('GET', '/api/devices');
  assert.ok(!after.body.some(d => d.id === dev.body.id));
});

// ---- 时间窗口分析 API ----

const WIN_T0 = Date.parse('2026-08-01T00:00:00.000Z');
function winTs(offsetMs) {
  return new Date(WIN_T0 + offsetMs).toISOString();
}
function winSnap(offsetMs, links = {}, devices = {}) {
  return { timestamp: winTs(offsetMs), metrics: { links, devices } };
}
// 覆盖 4 个窗口的固定序列：link-1 持续越阈 -> 恢复 -> 缺口；dev-1 抖动
function buildWindowSeq() {
  const seq = [];
  for (let i = 0; i < 24; i++) {
    const w = Math.floor(i / 6);
    seq.push(winSnap(
      w * 60000 + (i % 6) * 8000,
      { 'link-1': w === 0 ? 92 : w === 1 ? 50 : w === 3 ? 70 : undefined },
      { 'dev-1': w === 2 ? 'offline' : 'online' }
    ));
  }
  // 剔除 undefined 指标（制造 link-1 在窗口 2 的数据缺口）
  return seq.map(s => ({
    timestamp: s.timestamp,
    metrics: {
      links: Object.fromEntries(Object.entries(s.metrics.links).filter(([, v]) => v !== undefined)),
      devices: s.metrics.devices
    }
  }));
}

test('窗口 API：摄入/查询/事件过滤/重置', async () => {
  await api('POST', '/api/topology/windows/reset');
  const bad = await api('POST', '/api/topology/windows/ingest', { snapshots: 'nope' });
  assert.strictEqual(bad.status, 400);

  const ingest = await api('POST', '/api/topology/windows/ingest', { snapshots: buildWindowSeq() });
  assert.strictEqual(ingest.status, 200);
  assert.strictEqual(ingest.body.ingested, 24);

  const state = await api('GET', '/api/topology/windows');
  assert.strictEqual(state.body.windows.length, 4);
  const wIds = state.body.windows.map(w => w.index);
  assert.deepStrictEqual(wIds, wIds.slice().sort((a, b) => a - b), '窗口必须按下标排序');

  const link1 = state.body.entities.find(e => e.id === 'link-1');
  assert.deepStrictEqual(link1.windows.map(w => w.state), ['violated', 'recovered', 'gap', 'normal']);
  assert.strictEqual(link1.componentId, 'dev-1', '实体必须沿用稳定分量 ID');

  const events = await api('GET', '/api/topology/windows/events?type=sustained_violation');
  assert.ok(events.body.every(e => e.type === 'sustained_violation'));
  assert.ok(events.body.some(e => e.entityId === 'link-1'));

  const byEntity = await api('GET', '/api/topology/windows/events?entityId=dev-1');
  assert.ok(byEntity.body.length > 0);
  assert.ok(byEntity.body.every(e => e.entityId === 'dev-1'));

  const gapEvents = await api('GET', '/api/topology/windows/events?type=gap&entityId=link-1');
  assert.strictEqual(gapEvents.body.length, 1, 'link-1 窗口 2 应有一次数据缺口事件');

  const comp = state.body.components.find(c => c.componentId === 'dev-1');
  assert.ok(comp && comp.total > 0, '分量摘要必须按稳定分量 ID 归类');
});

test('窗口 API 差分：分批摄入与一次摄入得到相同最终分析结果', async () => {
  const seq = buildWindowSeq();

  await api('POST', '/api/topology/windows/reset');
  await api('POST', '/api/topology/windows/ingest', { snapshots: seq.slice(0, 5) });
  await api('POST', '/api/topology/windows/ingest', { snapshots: seq.slice(5, 17) });
  await api('POST', '/api/topology/windows/ingest', { snapshots: seq.slice(17) });
  const batchedState = (await api('GET', '/api/topology/windows')).body;
  const batchedEvents = (await api('GET', '/api/topology/windows/events')).body;

  await api('POST', '/api/topology/windows/reset');
  await api('POST', '/api/topology/windows/ingest', { snapshots: seq });
  const onceState = (await api('GET', '/api/topology/windows')).body;
  const onceEvents = (await api('GET', '/api/topology/windows/events')).body;

  assert.strictEqual(stableStringify(batchedState), stableStringify(onceState), '分批与一次摄入的窗口状态必须一致');
  assert.deepStrictEqual(
    batchedEvents.map(e => e.id),
    onceEvents.map(e => e.id),
    '事件 ID 与顺序必须与批次无关'
  );

  // 窗口推进只重算受影响分量摘要：追加一个只含 link-2 的新窗口
  const stats = (await api('POST', '/api/topology/windows/ingest', {
    snapshots: [winSnap(4 * 60000, { 'link-2': 88 })]
  })).body;
  assert.deepStrictEqual(stats.touchedEntities, ['link-2']);
  assert.strictEqual(stats.touchedWindows.length, 1);
  const after = (await api('GET', '/api/topology/windows')).body;
  assert.strictEqual(after.windows.length, 5);
  // 旧窗口摘要保持不变
  const key = s => `${s.windowId}|${s.componentId}`;
  const beforeMap = new Map(onceState.components.map(s => [key(s), s]));
  for (const s of after.components) {
    if (beforeMap.has(key(s))) assert.deepStrictEqual(s, beforeMap.get(key(s)));
  }
});

// ---- 根因关联 API ----

test('根因 API：桥断开定位、恢复修订、迟到样本修订', async () => {
  await api('POST', '/api/topology/windows/reset');
  await api('POST', '/api/links/link-14/break'); // link-14 是 dev-12 的唯一上游桥

  // w0: link-14 越阈；w1: link-14/dev-12 缺口；w2: link-14 越阈 + dev-12 离线
  // dev-1 每个窗口都上报（避免无关缺口症状干扰恢复判定）
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [
      winSnap(1000, { 'link-14': 95, 'link-1': 50 }, { 'dev-12': 'online', 'dev-1': 'online' }),
      winSnap(61000, { 'link-1': 50 }, { 'dev-1': 'online' }),
      winSnap(121000, { 'link-14': 95, 'link-1': 50 }, { 'dev-12': 'offline', 'dev-1': 'online' })
    ]
  });

  const s1 = await api('GET', '/api/topology/rootcause');
  assert.strictEqual(s1.status, 200);
  const inc = s1.body.incidents.find(i => i.incidentId === 'inc:dev-1');
  assert.ok(inc, '必须存在 dev-1 分量的事件');
  assert.strictEqual(inc.status, 'identified');
  const root = inc.rootCauses[0];
  assert.strictEqual(root.entityId, 'link-14');
  assert.strictEqual(root.confidence, 'high');
  for (const ev of ['BRIDGE_BROKEN', 'BRIDGE_GAP', 'DIRECTION', 'ORDERING']) {
    assert.ok(root.evidence.includes(ev), `缺少证据 ${ev}`);
  }
  assert.deepStrictEqual(inc.impacted.nodeIds, ['dev-12']);
  assert.deepStrictEqual(inc.impacted.edgeIds, ['link-14']);
  assert.ok(root.evidencePath.nodes.length > 0, '必须输出证据路径');
  // 下游设备是受害者而非根因
  const victim = inc.excluded.find(e => e.entityId === 'dev-12');
  assert.ok(victim && victim.reasons.includes('EXPLAINED_BY_UPSTREAM'));
  assert.strictEqual(victim.upstream, 'link-14');

  // 恢复：还原链路并摄入 w3 正常样本 => resolved + recovery 修订
  await api('POST', '/api/links/link-14/restore');
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [winSnap(181000, { 'link-14': 30, 'link-1': 50 }, { 'dev-12': 'online', 'dev-1': 'online' })]
  });
  const s2 = await api('GET', '/api/topology/rootcause');
  const inc2 = s2.body.incidents.find(i => i.incidentId === 'inc:dev-1');
  assert.strictEqual(inc2.status, 'resolved');
  const rev1 = s2.body.revisions.find(r => r.incidentId === 'inc:dev-1');
  assert.ok(rev1, '必须产生修订记录而非静默覆盖');
  assert.strictEqual(rev1.reason, 'recovery');
  assert.strictEqual(rev1.statusAfter, 'resolved');

  // 迟到样本：w1 的 link-1 越阈晚到 => late_metrics 修订，历史修订保留
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [winSnap(62000, { 'link-1': 95 })]
  });
  const s3 = await api('GET', '/api/topology/rootcause');
  const revs = s3.body.revisions.filter(r => r.incidentId === 'inc:dev-1');
  assert.strictEqual(revs.length, 2, '修订记录必须追加而非覆盖');
  assert.strictEqual(revs[0].reason, 'recovery');
  assert.strictEqual(revs[1].reason, 'late_metrics');
  assert.strictEqual(revs[1].revision, 2);

  // 相同证据 => 相同根因排序：连续两次读取数据内容完全一致（stats 为运行时元数据）
  const s4 = await api('GET', '/api/topology/rootcause');
  const strip = o => stableStringify({ ...o, stats: undefined });
  assert.strictEqual(strip(s3.body), strip(s4.body));

  await api('POST', '/api/topology/windows/reset');
});

test('根因 API：缺少证据时明确返回未知', async () => {
  await api('POST', '/api/topology/windows/reset');
  // 只有下游缺口症状，无任何因果证据
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [winSnap(1000, {}, { 'dev-12': 'online' }), winSnap(61000, {}, {})]
  });
  // dev-12 在 w1 无样本 => 缺口症状；无桥断、无越阈
  const res = await api('GET', '/api/topology/rootcause');
  const inc = res.body.incidents.find(i => i.incidentId === 'inc:dev-1');
  assert.ok(inc);
  assert.strictEqual(inc.status, 'unknown');
  assert.strictEqual(inc.unknownReason, 'INSUFFICIENT_EVIDENCE');
  assert.strictEqual(inc.rootCauses.length, 0);
  assert.ok(inc.excluded.length > 0, '被排除候选必须给出理由');
  await api('POST', '/api/topology/windows/reset');
});
