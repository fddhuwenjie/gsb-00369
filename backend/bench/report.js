'use strict';

/**
 * Refactor benchmark / consistency report.
 *
 * Measures:
 *   - full analysis time & memory across graph sizes
 *   - incremental analysis time for a single-component change
 *   - cache==full-rebuild consistency (the correctness invariant)
 *
 * Run: node bench/report.js
 */

const graph = require('../graph');

function buildSparse(n, clusterSize = 100) {
  const devices = [];
  const links = [];
  for (let i = 1; i <= n; i++) devices.push({ id: `dev-${i}`, hostname: `h${i}`, ip: `${i}`, type: 'switch', ports: 1, subnet: 'x' });
  for (let i = 1; i < n; i++) {
    if (i % clusterSize !== 0) links.push({ id: `link-${i}`, source: `dev-${i}`, target: `dev-${i + 1}`, bandwidth: 100, broken: false });
  }
  return { devices, links, deviceStatus: {}, linkMetrics: {} };
}

function mb(bytes) { return (bytes / 1048576).toFixed(1); }

function timeIt(fn, iters = 1) {
  const t0 = process.hrtime.bigint();
  let r;
  for (let i = 0; i < iters; i++) r = fn();
  const t1 = process.hrtime.bigint();
  return { ms: Number(t1 - t0) / 1e6 / iters, result: r };
}

function measureMemory(fn) {
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  const r = fn();
  const after = process.memoryUsage().heapUsed;
  return { deltaMb: mb(Math.max(0, after - before)), result: r };
}

console.log('# Topology Graph Refactor — Benchmark Report\n');
console.log(`Node ${process.version}  |  ${new Date().toISOString()}\n`);

console.log('## Full analysis: time & memory by size\n');
console.log('| nodes | edges | components | full analyze (ms) | heap delta (MB) |');
console.log('|------:|------:|-----------:|------------------:|----------------:|');
for (const n of [100, 1000, 5000, 10000]) {
  const snap = buildSparse(n);
  const { ms } = timeIt(() => graph.analyze(snap), 3);
  const { deltaMb, result } = measureMemory(() => graph.analyze(snap));
  console.log(`| ${n} | ${snap.links.length} | ${result.components.length} | ${ms.toFixed(1)} | ${deltaMb} |`);
}

console.log('\n## Full vs incremental (10,000-node graph, single-component change)\n');
{
  const base = buildSparse(10000);
  // Cold full analysis of the changed snapshot (baseline the incremental must match).
  const next = JSON.parse(JSON.stringify(base));
  next.devices[0].hostname = 'renamed';
  const full = timeIt(() => new graph.TopologyAnalyzer().analyze(next), 3);

  // Warm an analyzer on the base snapshot OUTSIDE the timed region, then time
  // only the incremental step (diff + recompute of affected components).
  const analyzer = new graph.TopologyAnalyzer();
  analyzer.analyze(base);
  const inc = timeIt(() => analyzer.analyzeIncremental(base, next), 3);

  console.log('| operation | time (ms) | components recomputed |');
  console.log('|-----------|----------:|----------------------:|');
  console.log(`| full analyze (cold) | ${full.ms.toFixed(1)} | 100 |`);
  console.log(`| incremental (warm) | ${inc.ms.toFixed(1)} | ${inc.result.recomputedComponentIds.length} |`);
  console.log(`| speedup | ${(full.ms / inc.ms).toFixed(2)}× | |`);
  console.log(`\nIncremental recomputed only: ${JSON.stringify(inc.result.recomputedComponentIds)}`);
}

console.log('\n## Consistency: cache == cold rebuild\n');
{
  const results = [];
  for (const n of [100, 1000, 10000]) {
    const snap = buildSparse(n);
    const cold = new graph.TopologyAnalyzer().analyze(snap);
    const warmA = new graph.TopologyAnalyzer();
    warmA.analyze(snap);
    const warm = warmA.analyze(snap);
    const model = graph.analyze(snap);
    const strip = (o) => { const { version, ...rest } = o; return rest; };
    const equal =
      JSON.stringify(strip(cold)) === JSON.stringify(model) &&
      JSON.stringify(warm) === JSON.stringify(cold);
    results.push([n, equal]);
  }
  console.log('| nodes | cache == cold rebuild == pure model |');
  console.log('|------:|:-----------------------------------:|');
  for (const [n, eq] of results) console.log(`| ${n} | ${eq ? '✅' : '❌'} |`);
}

console.log('\n## Determinism: repeated analysis is byte-identical\n');
{
  const snap = buildSparse(1000);
  const a = graph.canonicalJSONStringify(graph.analyze(snap));
  const b = graph.canonicalJSONStringify(graph.analyze(JSON.parse(JSON.stringify(snap))));
  console.log(`Same DB state => identical JSON: ${a === b ? '✅' : '❌'}`);
  const withTs = JSON.parse(JSON.stringify(snap));
  withTs.linkMetrics['link-1'] = { utilization: 0, lastUpdate: '2026-01-01T00:00:00Z' };
  console.log(`Sample-time-only change => same version: ${graph.computeVersion(snap) === graph.computeVersion(withTs) ? '✅' : '❌'}`);
}
