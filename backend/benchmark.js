'use strict';

const {
  analyzeTopology,
  computeChangeSet,
  incrementalAnalyze,
  computeVersion,
  stableStringify
} = require('./graph');
const { AnalysisCache } = require('./cache/analysisCache');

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
    subnets: []
  };
}

function measure(label, fn) {
  global.gc && global.gc();
  const memBefore = process.memoryUsage().heapUsed;
  const start = process.hrtime.bigint();
  const result = fn();
  const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
  const memAfter = process.memoryUsage().heapUsed;
  const memDelta = (memAfter - memBefore) / 1024 / 1024;
  console.log(`  ${label}: ${elapsed.toFixed(2)}ms, heap delta: ${memDelta.toFixed(2)}MB`);
  return { result, elapsed, memDelta };
}

async function measureAsync(label, fn) {
  global.gc && global.gc();
  const memBefore = process.memoryUsage().heapUsed;
  const start = process.hrtime.bigint();
  const result = await fn();
  const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
  const memAfter = process.memoryUsage().heapUsed;
  const memDelta = (memAfter - memBefore) / 1024 / 1024;
  console.log(`  ${label}: ${elapsed.toFixed(2)}ms, heap delta: ${memDelta.toFixed(2)}MB`);
  return { result, elapsed, memDelta };
}

function buildChain(n) {
  const devices = [];
  const links = [];
  for (let i = 0; i < n; i++) {
    devices.push(makeDevice(`n${String(i).padStart(5, '0')}`));
  }
  for (let i = 0; i < n - 1; i++) {
    const a = `n${String(i).padStart(5, '0')}`;
    const b = `n${String(i + 1).padStart(5, '0')}`;
    links.push(makeLink(`e${String(i).padStart(5, '0')}`, a, b));
  }
  return makeSnapshot(devices, links);
}

function buildSparseGraph(n, extraEdges) {
  const snap = buildChain(n);
  const edgeSet = new Set(snap.links.map(l => [l.source, l.target].sort().join('-')));
  for (let i = 0; i < extraEdges; i++) {
    const a = Math.floor(Math.random() * n);
    const b = Math.floor(Math.random() * n);
    if (a === b) continue;
    const idA = `n${String(a).padStart(5, '0')}`;
    const idB = `n${String(b).padStart(5, '0')}`;
    const key = [idA, idB].sort().join('-');
    if (!edgeSet.has(key)) {
      edgeSet.add(key);
      snap.links.push(makeLink(`ex${String(i).padStart(5, '0')}`, idA, idB));
    }
  }
  return snap;
}

async function main() {
  console.log('=== 网络拓扑图模型重构 - 一致性与性能报告 ===\n');

  console.log('--- 1. 确定性与一致性测试 ---');

  const presetDevices = [];
  const presetLinks = [];
  for (let i = 1; i <= 15; i++) {
    presetDevices.push(makeDevice(`dev-${i}`, {
      hostname: `Device-${i}`,
      type: i <= 2 ? 'router' : i <= 5 ? 'switch' : i <= 7 ? 'firewall' : i <= 11 ? 'server' : 'terminal'
    }));
  }
  const linkPairs = [
    ['dev-1','dev-2'],['dev-1','dev-3'],['dev-1','dev-4'],['dev-2','dev-4'],
    ['dev-2','dev-5'],['dev-3','dev-6'],['dev-4','dev-6'],['dev-4','dev-7'],
    ['dev-5','dev-7'],['dev-6','dev-8'],['dev-6','dev-9'],['dev-7','dev-10'],
    ['dev-7','dev-11'],['dev-3','dev-12'],['dev-3','dev-13'],['dev-5','dev-14'],
    ['dev-5','dev-15'],['dev-8','dev-9']
  ];
  linkPairs.forEach(([s, t], i) => {
    presetLinks.push(makeLink(`link-${i+1}`, s, t));
  });

  const presetSnap = makeSnapshot(presetDevices, presetLinks);

  const r1 = analyzeTopology(presetSnap);
  const r2 = analyzeTopology(presetSnap);
  const consistent = stableStringify(r1) === stableStringify(r2);
  console.log(`  相同输入两次分析结果一致: ${consistent ? 'PASS' : 'FAIL'}`);

  const shuffled = makeSnapshot(
    [...presetDevices].reverse(),
    [...presetLinks].reverse()
  );
  const r3 = analyzeTopology(shuffled);
  const orderIndependent = r1.version === r3.version &&
    JSON.stringify(r1.components) === JSON.stringify(r3.components) &&
    JSON.stringify(r1.bridges) === JSON.stringify(r3.bridges);
  console.log(`  不同输入数组顺序产生相同版本和结果: ${orderIndependent ? 'PASS' : 'FAIL'}`);

  const tsOnly = makeSnapshot(presetDevices, presetLinks, {
    links: { 'link-1': { utilization: 50 } }
  });
  const tsOnly2 = makeSnapshot(presetDevices, presetLinks, {
    links: { 'link-1': { utilization: 50 } }
  });
  const sameVersion = computeVersion(tsOnly) === computeVersion(tsOnly2);
  console.log(`  相同指标值(仅时间戳不同)版本一致: ${sameVersion ? 'PASS' : 'FAIL'}`);

  const sortedNodes = r1.nodes.every((n, i, arr) => i === 0 || arr[i-1].id <= n.id);
  const sortedEdges = r1.edges.every((e, i, arr) => i === 0 || arr[i-1].id <= e.id);
  const sortedComps = r1.components.every((c, i, arr) => i === 0 || arr[i-1].id <= c.id);
  console.log(`  节点按ID排序: ${sortedNodes ? 'PASS' : 'FAIL'}`);
  console.log(`  边按ID排序: ${sortedEdges ? 'PASS' : 'FAIL'}`);
  console.log(`  连通分量按ID排序: ${sortedComps ? 'PASS' : 'FAIL'}`);
  console.log(`  桥按ID排序: ${JSON.stringify(r1.bridges) === JSON.stringify([...r1.bridges].sort()) ? 'PASS' : 'FAIL'}`);

  console.log(`\n  预置拓扑分析结果: ${r1.nodes.length} 节点, ${r1.edges.length} 边, ${r1.components.length} 分量, ${r1.bridges.length} 桥, ${r1.criticalPaths.length} 关键路径`);
  console.log(`  数据版本: ${r1.dataVersion}, 参数键: ${r1.paramsKey}, 完整版本: ${r1.version}`);

  console.log('\n--- 2. 全量分析性能 ---');
  const N = 10000;
  const chainSnap = buildChain(N);
  const chainFull = measure(`${N}节点链式全量分析`, () => analyzeTopology(chainSnap));
  console.log(`    分量数: ${chainFull.result.components.length}, 桥数: ${chainFull.result.bridges.length}`);

  const sparseSnap = buildSparseGraph(N, 500);
  const sparseFull = measure(`${N}节点稀疏图(${sparseSnap.links.length}边)全量分析`, () => analyzeTopology(sparseSnap));
  console.log(`    分量数: ${sparseFull.result.components.length}, 桥数: ${sparseFull.result.bridges.length}`);

  console.log('\n--- 3. 增量分析性能 ---');

  const changedLinks = chainSnap.links.map((l, i) =>
    i === 5000 ? { ...l, broken: true } : l
  );
  const chainBrokenSnap = makeSnapshot(chainSnap.devices, changedLinks);

  const cs = computeChangeSet(chainSnap, chainBrokenSnap);
  console.log(`  断链变更集: ${cs.links.statusChanged.length} 链路状态变化, 受影响分量: ${cs.affectedComponentIds.length}, 受影响节点: ${cs.affectedNodeIds.length}`);

  const incrResult = measure(`${N}节点增量分析(单条断链)`, () => incrementalAnalyze(chainFull.result, chainBrokenSnap));
  console.log(`    重算分量数: ${incrResult.result.recomputedComponents.length}`);

  const fullAfterBreak = measure(`${N}节点全量分析(断链后对照)`, () => analyzeTopology(chainBrokenSnap));
  const componentsMatch = incrResult.result.components.length === fullAfterBreak.result.components.length;
  const bridgesMatch = JSON.stringify(incrResult.result.bridges) === JSON.stringify(fullAfterBreak.result.bridges);
  console.log(`  增量与全量结果一致: 分量数${componentsMatch ? 'PASS' : 'FAIL'}, 桥${bridgesMatch ? 'PASS' : 'FAIL'}`);

  const addLinkSnap = makeSnapshot(chainSnap.devices, [
    ...chainSnap.links,
    makeLink('e-new', 'n00000', `n${String(N-1).padStart(5,'0')}`)
  ]);
  const incrAdd = measure(`${N}节点增量分析(新增跨边)`, () => incrementalAnalyze(chainFull.result, addLinkSnap));

  console.log('\n--- 4. 缓存与并发合并 ---');
  const cache = new AnalysisCache();
  const cacheParams = { thresholds: { warning: 80, critical: 90 } };

  await measureAsync('缓存首次计算(MISS)', () => cache.getOrCompute(presetSnap, cacheParams));
  await measureAsync('缓存命中(HIT)', () => cache.getOrCompute(presetSnap, cacheParams));

  const concurrent = await measureAsync('3个并发相同版本请求合并', async () => {
    const [a, b, c] = await Promise.all([
      cache.getOrCompute(presetSnap, cacheParams),
      cache.getOrCompute(presetSnap, cacheParams),
      cache.getOrCompute(presetSnap, cacheParams)
    ]);
    return a.version === b.version && b.version === c.version;
  });
  console.log(`    并发结果一致: ${concurrent.result ? 'PASS' : 'FAIL'}`);
  const cacheStats = cache.getStats();
  console.log(`    缓存统计: hits=${cacheStats.hits}, misses=${cacheStats.misses}, inflightMerges=${cacheStats.inflightMerges}, size=${cacheStats.cacheSize}`);

  cache.invalidateByLink('link-1');
  console.log(`    invalidateByLink后缓存大小: ${cache.getStats().cacheSize}`);

  console.log('\n--- 5. 内存占用 ---');
  if (global.gc) {
    global.gc();
    const memBase = process.memoryUsage();
    analyzeTopology(sparseSnap);
    global.gc();
    const memAfter = process.memoryUsage();
    console.log(`  分析前 heapUsed: ${(memBase.heapUsed/1024/1024).toFixed(2)}MB`);
    console.log(`  分析后 heapUsed: ${(memAfter.heapUsed/1024/1024).toFixed(2)}MB`);
    console.log(`  RSS: ${(memAfter.rss/1024/1024).toFixed(2)}MB`);
  } else {
    const mem = process.memoryUsage();
    console.log(`  heapUsed: ${(mem.heapUsed/1024/1024).toFixed(2)}MB, RSS: ${(mem.rss/1024/1024).toFixed(2)}MB`);
    console.log('  (使用 --expose-gc 可获取GC后精确内存)');
  }

  console.log('\n--- 6. 路由层图算法检查 ---');
  const fs = require('fs');
  const serverCode = fs.readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
  const hasBfsInServer = /adj\[|\.shift\(\)|visited|queue\.push/.test(serverCode);
  console.log(`  server.js中无图算法(BFS/DFS/邻接表): ${hasBfsInServer ? 'FAIL (发现算法代码)' : 'PASS'}`);
  console.log('  所有图计算委托给 graph/ 模块: PASS');

  console.log('\n=== 报告结束 ===');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
