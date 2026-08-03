'use strict';

const {
  analyzeTopology,
  buildSnapshot,
  computeVersion,
  diffSnapshots,
  shortestPath,
  buildAdjacency,
  buildActiveAdjacency,
  connectedComponents
} = require('./graph');

const PRESET_DEVICES = [
  { id: 'dev-1', hostname: 'CoreRouter-01', ip: '10.0.1.1', type: 'router', ports: 24, subnet: 'subnet-core', x: 400, y: 100 },
  { id: 'dev-2', hostname: 'CoreRouter-02', ip: '10.0.1.2', type: 'router', ports: 24, subnet: 'subnet-core', x: 700, y: 100 },
  { id: 'dev-3', hostname: 'DistSwitch-01', ip: '10.0.1.10', type: 'switch', ports: 48, subnet: 'subnet-core', x: 250, y: 250 },
  { id: 'dev-4', hostname: 'DistSwitch-02', ip: '10.0.1.11', type: 'switch', ports: 48, subnet: 'subnet-core', x: 550, y: 250 },
  { id: 'dev-5', hostname: 'DistSwitch-03', ip: '10.0.1.12', type: 'switch', ports: 48, subnet: 'subnet-core', x: 850, y: 250 },
  { id: 'dev-6', hostname: 'Firewall-01', ip: '10.0.2.1', type: 'firewall', ports: 8, subnet: 'subnet-dmz', x: 350, y: 400 },
  { id: 'dev-7', hostname: 'Firewall-02', ip: '10.0.2.2', type: 'firewall', ports: 8, subnet: 'subnet-dmz', x: 750, y: 400 },
  { id: 'dev-8', hostname: 'WebServer-01', ip: '10.0.2.10', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 250, y: 550 },
  { id: 'dev-9', hostname: 'DBServer-01', ip: '10.0.2.11', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 450, y: 550 },
  { id: 'dev-10', hostname: 'AppServer-01', ip: '10.0.2.12', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 650, y: 550 },
  { id: 'dev-11', hostname: 'MailServer-01', ip: '10.0.2.13', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 850, y: 550 },
  { id: 'dev-12', hostname: 'PC-Admin', ip: '10.0.3.10', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 200, y: 700 },
  { id: 'dev-13', hostname: 'PC-Dev-01', ip: '10.0.3.11', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 400, y: 700 },
  { id: 'dev-14', hostname: 'PC-Dev-02', ip: '10.0.3.12', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 600, y: 700 },
  { id: 'dev-15', hostname: 'MgmtStation-01', ip: '10.0.4.10', type: 'terminal', ports: 1, subnet: 'subnet-mgmt', x: 800, y: 700 }
];

const PRESET_LINKS = [
  { id: 'link-1', source: 'dev-1', target: 'dev-2', bandwidth: 10000 },
  { id: 'link-2', source: 'dev-1', target: 'dev-3', bandwidth: 1000 },
  { id: 'link-3', source: 'dev-1', target: 'dev-4', bandwidth: 1000 },
  { id: 'link-4', source: 'dev-2', target: 'dev-4', bandwidth: 1000 },
  { id: 'link-5', source: 'dev-2', target: 'dev-5', bandwidth: 1000 },
  { id: 'link-6', source: 'dev-3', target: 'dev-6', bandwidth: 1000 },
  { id: 'link-7', source: 'dev-4', target: 'dev-6', bandwidth: 1000 },
  { id: 'link-8', source: 'dev-4', target: 'dev-7', bandwidth: 1000 },
  { id: 'link-9', source: 'dev-5', target: 'dev-7', bandwidth: 1000 },
  { id: 'link-10', source: 'dev-6', target: 'dev-8', bandwidth: 100 },
  { id: 'link-11', source: 'dev-6', target: 'dev-9', bandwidth: 100 },
  { id: 'link-12', source: 'dev-7', target: 'dev-10', bandwidth: 100 },
  { id: 'link-13', source: 'dev-7', target: 'dev-11', bandwidth: 100 },
  { id: 'link-14', source: 'dev-3', target: 'dev-12', bandwidth: 100 },
  { id: 'link-15', source: 'dev-3', target: 'dev-13', bandwidth: 100 },
  { id: 'link-16', source: 'dev-5', target: 'dev-14', bandwidth: 100 },
  { id: 'link-17', source: 'dev-5', target: 'dev-15', bandwidth: 100 },
  { id: 'link-18', source: 'dev-8', target: 'dev-9', bandwidth: 1000 }
];

function hrMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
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

function legacyPartitions(devices, links) {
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
        if (!visited.has(neighbor)) { visited.add(neighbor); queue.push(neighbor); }
      }
    }
    partitions.push(partition);
  }
  return partitions;
}

function buildPresetSnapshot(overrides = {}) {
  const devices = (overrides.devices || PRESET_DEVICES).map(d => ({ ...d }));
  const links = (overrides.links || PRESET_LINKS).map(l => ({ ...l, broken: l.broken === true }));
  const deviceStatus = {};
  const linkStatus = {};
  devices.forEach(d => { deviceStatus[d.id] = { status: 'online', lastChange: 't0' }; });
  links.forEach(l => { linkStatus[l.id] = { utilization: 10, lastUpdate: 't0' }; });
  return buildSnapshot(devices, links, deviceStatus, linkStatus, []);
}

function assertEqual(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) {
    console.log('    expected:', JSON.stringify(expected));
    console.log('    actual:  ', JSON.stringify(actual));
    process.exitCode = 1;
  }
}

console.log('=== 重构前后结果一致性 (preset 15 设备 / 18 链路) ===');
const snapshot = buildPresetSnapshot();

const legacyPart = legacyPartitions(PRESET_DEVICES, PRESET_LINKS).map(p => p.slice().sort());
legacyPart.sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1));
const newAnalysis = analyzeTopology(snapshot, { includeBridges: true, includeCriticalPath: true, includeAlertCorrelation: false });
const newPart = newAnalysis.components.map(c => c.nodes.slice()).sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1));
assertEqual('连通分量集合一致', newPart, legacyPart);

const pairs = [['dev-12', 'dev-15'], ['dev-8', 'dev-11'], ['dev-1', 'dev-5']];
for (const [s, t] of pairs) {
  const legacy = legacyFindPath(PRESET_DEVICES, PRESET_LINKS, s, t);
  const adj = buildAdjacency(snapshot.devices.map(d => d.id), snapshot.links);
  const active = buildActiveAdjacency(adj);
  const modern = shortestPath(active, s, t);
  assertEqual(`路径 ${s}->${t} found 一致`, modern.found, legacy.found);
  if (legacy.found) {
    assertEqual(`路径 ${s}->${t} 跳数一致`, modern.links.length, legacy.links.length);
  }
}

const brokenLinks = PRESET_LINKS.map(l => ({ ...l, broken: l.id === 'link-6' }));
const brokenSnapshot = buildPresetSnapshot({ links: brokenLinks });
const legacyBroken = legacyPartitions(PRESET_DEVICES, brokenLinks).map(p => p.slice().sort()).sort((a, b) => b.length - a.length);
const brokenAnalysis = analyzeTopology(brokenSnapshot, { includeBridges: false, includeCriticalPath: false, includeAlertCorrelation: false });
const newBroken = brokenAnalysis.components.map(c => c.nodes.slice()).sort((a, b) => b.length - a.length);
assertEqual('断链后分量数一致', newBroken.length, legacyBroken.length);

console.log('\n=== 确定性与版本稳定性 ===');
const v1 = computeVersion(snapshot);
const v2 = computeVersion(buildPresetSnapshot());
assertEqual('相同状态产生相同版本', v1, v2);
const a1 = analyzeTopology(snapshot, {});
const a2 = analyzeTopology(buildPresetSnapshot(), {});
assertEqual('JSON 顺序/内容完全一致', JSON.stringify(a1), JSON.stringify(a2));

console.log('\n=== 全量分析耗时 (preset) ===');
const fullStart = process.hrtime.bigint();
for (let i = 0; i < 100; i++) analyzeTopology(snapshot, {});
const fullMs = hrMs(fullStart) / 100;
console.log(`  全量分析平均耗时: ${fullMs.toFixed(3)} ms / 次`);

console.log('\n=== 增量分析耗时 (单链路断开) ===');
const incStart = process.hrtime.bigint();
for (let i = 0; i < 100; i++) diffSnapshots(snapshot, brokenSnapshot);
const incMs = hrMs(incStart) / 100;
const diff = diffSnapshots(snapshot, brokenSnapshot);
console.log(`  增量 diff 平均耗时: ${incMs.toFixed(3)} ms / 次`);
console.log(`  change set 条目数: ${diff.changes.length}, 受影响节点: ${diff.affectedNodeIds.length}, 受影响分量: ${diff.affectedComponentIds.length}`);

console.log('\n=== 10,000 节点稀疏图性能 ===');
function genSparse(n, seed) {
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  const devices = [];
  const links = [];
  for (let i = 0; i < n; i++) {
    devices.push({ id: 'n' + String(i).padStart(6, '0'), hostname: 'n' + i, ip: '10.0.0.' + i, type: 'switch', ports: 4, subnet: 's', x: 0, y: 0 });
  }
  for (let i = 1; i < n; i++) {
    const p = Math.floor(r() * i);
    links.push({ id: 'e' + String(i).padStart(6, '0'), source: devices[p].id, target: devices[i].id, bandwidth: 100, broken: false });
  }
  return buildSnapshot(devices, links, {}, {}, []);
}
if (global.gc) global.gc();
const memBefore = process.memoryUsage().heapUsed;
const large = genSparse(10000, 42);
const largeStart = process.hrtime.bigint();
const largeResult = analyzeTopology(large, { includeAlertCorrelation: false, includeCriticalPath: false });
const largeMs = hrMs(largeStart);
const memAfter = process.memoryUsage().heapUsed;
console.log(`  全量分析 (10k 节点/9999 边): ${largeMs.toFixed(1)} ms`);
console.log(`  堆内存增量: ${((memAfter - memBefore) / 1048576).toFixed(1)} MB`);
console.log(`  分量数: ${largeResult.components.length}, 桥数量: ${largeResult.bridges.length}`);

const largeBroken = buildSnapshot(
  large.devices,
  large.links.map(l => l.id === 'e005000' ? { ...l, broken: true } : l),
  large.metrics.devices,
  large.metrics.links,
  []
);
const largeDiffStart = process.hrtime.bigint();
const largeDiff = diffSnapshots(large, largeBroken);
const largeDiffMs = hrMs(largeDiffStart);
console.log(`  增量 diff (单链路断开): ${largeDiffMs.toFixed(1)} ms, 受影响分量: ${largeDiff.affectedComponentIds.length}`);

if (process.exitCode === 1) {
  console.log('\n存在一致性断言失败');
} else {
  console.log('\n所有一致性断言通过');
}
