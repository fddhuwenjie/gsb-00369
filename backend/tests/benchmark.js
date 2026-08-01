'use strict';

// 基准与一致性报告：
// 1) 重构前（旧内联 BFS 实现）vs 重构后（纯图模型层）结果一致性
// 2) 10,000 节点稀疏图：全量 vs 增量的耗时与内存占用
// 3) 增量结果与全量重算逐字节一致
// 运行：npm run bench

const assert = require('node:assert');
const {
  analyzeGraph,
  analyzeIncremental,
  findPath,
  stableStringify,
  ComponentCache,
  AnalysisCache
} = require('../graph');

const PARAMS = { thresholds: { warning: 80, critical: 90 } };

// ---------- 重构前的旧实现（从 data.js 原样拷贝，仅用于对照） ----------
function legacyGetPartitions(devices, links) {
  const adj = {};
  devices.forEach(d => { adj[d.id] = []; });
  links.forEach(l => {
    if (l.broken) return;
    if (adj[l.source]) adj[l.source].push(l.target);
    if (adj[l.target]) adj[l.target].push(l.source);
  });
  const visited = new Set();
  const partitions = [];
  for (const device of devices) {
    if (visited.has(device.id)) continue;
    const queue = [device.id];
    visited.add(device.id);
    const partition = [];
    while (queue.length > 0) {
      const nodeId = queue.shift();
      partition.push(nodeId);
      for (const neighbor of (adj[nodeId] || [])) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          queue.push(neighbor);
        }
      }
    }
    partitions.push(partition);
  }
  return partitions;
}

function legacyFindPath(devices, links, sourceId, targetId) {
  const adj = {};
  devices.forEach(d => { adj[d.id] = []; });
  links.forEach(l => {
    if (l.broken) return;
    if (adj[l.source]) adj[l.source].push({ nodeId: l.target, linkId: l.id });
    if (adj[l.target]) adj[l.target].push({ nodeId: l.source, linkId: l.id });
  });
  const visited = new Set();
  const queue = [{ nodeId: sourceId, path: [], links: [] }];
  visited.add(sourceId);
  while (queue.length > 0) {
    const { nodeId, path, links } = queue.shift();
    if (nodeId === targetId) return { devices: [...path, nodeId], links, found: true };
    for (const neighbor of (adj[nodeId] || [])) {
      if (!visited.has(neighbor.nodeId)) {
        visited.add(neighbor.nodeId);
        queue.push({ nodeId: neighbor.nodeId, path: [...path, nodeId], links: [...links, neighbor.linkId] });
      }
    }
  }
  return { devices: [], links: [], found: false };
}
// ---------- 旧实现结束 ----------

function mem() {
  if (global.gc) global.gc();
  return process.memoryUsage().heapUsed / 1048576;
}

function timed(fn) {
  const before = mem();
  const t0 = process.hrtime.bigint();
  const result = fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const after = mem();
  return { result, ms, heapMB: Math.max(0, after - before) };
}

// 10 个相互隔离的稀疏分量（每个 1000 节点），更接近真实多分区网络，
// 也体现增量分析“只重算受影响分量”的收益。
function buildSparse(n) {
  const perComp = 1000;
  const compCount = Math.ceil(n / perComp);
  const devices = [];
  const links = [];
  for (let c = 0; c < compCount; c++) {
    const base = c * perComp;
    const size = Math.min(perComp, n - base);
    const ids = [];
    for (let i = 0; i < size; i++) {
      const id = 'n' + String(base + i).padStart(5, '0');
      ids.push(id);
      devices.push({ id, hostname: 'h' + (base + i), ip: '10.0.0.1', type: 'router', ports: 1, subnet: null, x: 0, y: 0, status: 'online' });
    }
    for (let i = 0; i < size - 1; i++) links.push({ id: `e${base + i}`, source: ids[i], target: ids[i + 1], bandwidth: 100, broken: false, utilization: 30 });
    for (let i = 0; i < size; i += 200) links.push({ id: `x${base + i}`, source: ids[i], target: ids[Math.min(i + 100, size - 1)], bandwidth: 100, broken: false, utilization: 30 });
  }
  return { devices, links, alerts: [] };
}

// 分区集合比较（与顺序无关）
function partitionSets(partitions) {
  return stableStringify(partitions.map(p => p.slice().sort()).sort());
}

async function main() {
  const report = [];

  // 1) 重构前后一致性（预置拓扑等价数据）
  const presetDevices = [];
  for (let i = 1; i <= 15; i++) presetDevices.push({ id: 'dev-' + i, hostname: 'd' + i, ip: '10.0.0.' + i, type: 'router', ports: 1, subnet: null, x: 0, y: 0, status: 'online' });
  const presetLinks = [
    ['link-1', 'dev-1', 'dev-2'], ['link-2', 'dev-1', 'dev-3'], ['link-3', 'dev-1', 'dev-4'],
    ['link-4', 'dev-2', 'dev-4'], ['link-5', 'dev-2', 'dev-5'], ['link-6', 'dev-3', 'dev-6'],
    ['link-7', 'dev-4', 'dev-6'], ['link-8', 'dev-4', 'dev-7'], ['link-9', 'dev-5', 'dev-7'],
    ['link-10', 'dev-6', 'dev-8'], ['link-11', 'dev-6', 'dev-9'], ['link-12', 'dev-7', 'dev-10'],
    ['link-13', 'dev-7', 'dev-11'], ['link-14', 'dev-3', 'dev-12'], ['link-15', 'dev-3', 'dev-13'],
    ['link-16', 'dev-5', 'dev-14'], ['link-17', 'dev-5', 'dev-15'], ['link-18', 'dev-8', 'dev-9']
  ].map(([id, s, t]) => ({ id, source: s, target: t, bandwidth: 100, broken: false, utilization: 30 }));

  const snapPreset = { devices: presetDevices, links: presetLinks, alerts: [] };
  const analysisPreset = analyzeGraph(snapPreset, PARAMS);
  const legacyPartitions = legacyGetPartitions(presetDevices, presetLinks);
  assert.strictEqual(
    partitionSets(legacyPartitions),
    partitionSets(analysisPreset.components.map(c => c.nodeIds)),
    '分区结果与旧实现不一致'
  );

  const legacyPath = legacyFindPath(presetDevices, presetLinks, 'dev-12', 'dev-7');
  const newPath = findPath(snapPreset, 'dev-12', 'dev-7');
  assert.strictEqual(newPath.found, legacyPath.found);
  assert.strictEqual(newPath.devices.length, legacyPath.devices.length, '路径跳数与旧实现不一致');
  assert.deepStrictEqual(legacyPath.links.slice().sort(), newPath.links.slice().sort(), '路径链路集合与旧实现不一致');

  const brokenLinks = presetLinks.map(l => (l.id === 'link-14' ? { ...l, broken: true } : l));
  const legacyBroken = legacyGetPartitions(presetDevices, brokenLinks);
  const newBroken = analyzeGraph({ devices: presetDevices, links: brokenLinks, alerts: [] }, PARAMS);
  assert.strictEqual(
    partitionSets(legacyBroken),
    partitionSets(newBroken.components.map(c => c.nodeIds)),
    '断链分区结果与旧实现不一致'
  );
  report.push(['重构前后一致性（分区/路径/断链分区）', '通过', '-', '-']);

  // 2) 10,000 节点稀疏图
  const N = 10000;
  const s1 = buildSparse(N);

  const full1 = timed(() => analyzeGraph(s1, PARAMS));
  report.push([`全量分析（${N} 节点稀疏图）`, '通过', full1.ms.toFixed(1) + ' ms', full1.heapMB.toFixed(1) + ' MB']);

  // 缓存命中（同版本 + 同参数）
  const analysisCache = new AnalysisCache();
  const version = full1.result.version;
  await analysisCache.getOrCompute(version, PARAMS, () => full1.result);
  const tCache = process.hrtime.bigint();
  const hit = await analysisCache.getOrCompute(version, PARAMS, () => { throw new Error('不应重算'); });
  const cacheMs = Number(process.hrtime.bigint() - tCache) / 1e6;
  assert.strictEqual(hit.fromCache, true);
  report.push(['同版本缓存命中', '通过', cacheMs.toFixed(2) + ' ms', '~0 MB']);

  // 增量：带内指标抖动（无结构变化，分量全部复用）
  const s2 = { ...s1, links: s1.links.map((l, i) => (i % 100 === 0 ? { ...l, utilization: 55 } : l)) };
  const compCache = new ComponentCache();
  analyzeIncremental({ devices: [], links: [], alerts: [] }, s1, PARAMS, compCache); // 预热分量缓存
  const incJitter = timed(() => analyzeIncremental(s1, s2, PARAMS, compCache));
  const fullJitter = timed(() => analyzeGraph(s2, PARAMS));
  assert.strictEqual(stableStringify(incJitter.result.analysis), stableStringify(fullJitter.result), '增量(抖动)与全量不一致');
  report.push([
    '增量分析（指标带内抖动）', '通过',
    `${incJitter.ms.toFixed(1)} ms（复用 ${incJitter.result.stats.reusedComponents}/${incJitter.result.stats.totalComponents} 分量）`,
    incJitter.heapMB.toFixed(1) + ' MB'
  ]);
  report.push(['对照：全量重算（同输入）', '-', fullJitter.ms.toFixed(1) + ' ms', fullJitter.heapMB.toFixed(1) + ' MB']);

  // 增量：断开一条桥（e5150 位于长跳边覆盖间隙，无绕行）-> 该分量一分为二
  const s3 = { ...s1, links: s1.links.map(l => (l.id === 'e5150' ? { ...l, broken: true } : l)) };
  const incBreak = timed(() => analyzeIncremental(s2, s3, PARAMS, compCache));
  const fullBreak = timed(() => analyzeGraph(s3, PARAMS));
  assert.strictEqual(stableStringify(incBreak.result.analysis), stableStringify(fullBreak.result), '增量(断链)与全量不一致');
  report.push([
    '增量分析（断链分区）', '通过',
    `${incBreak.ms.toFixed(1)} ms（重算 ${incBreak.result.stats.recomputedComponents}/${incBreak.result.stats.totalComponents} 分量）`,
    incBreak.heapMB.toFixed(1) + ' MB'
  ]);
  report.push(['对照：全量重算（同输入）', '-', fullBreak.ms.toFixed(1) + ' ms', fullBreak.heapMB.toFixed(1) + ' MB']);

  console.log('\n================ 基准报告 ================');
  console.log('| 项目 | 结果 | 耗时 | 堆内存增量 |');
  console.log('|---|---|---|---|');
  for (const row of report) console.log(`| ${row[0]} | ${row[1]} | ${row[2]} | ${row[3]} |`);
  console.log('==========================================');
  console.log('一致性断言全部通过。');
}

main().catch(err => {
  console.error('基准失败:', err);
  process.exit(1);
});
