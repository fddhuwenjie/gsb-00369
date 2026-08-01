'use strict';

// 确定性增量分析：先生成稳定 change set，再只重算受影响的连通分量。
// 分量结构未变（指纹命中缓存）时直接复用桥与关键路径结果；
// 结果与全量重算逐字节一致。

const { compareIds, normalizeParams, canonicalizeSnapshot, computeVersion } = require('./canonical');
const {
  buildGraph,
  connectedComponents,
  componentDetails,
  correlateAlerts
} = require('./model');
const { diffSnapshots } = require('./diff');
const { ComponentCache } = require('./cache');

function analyzeIncremental(prevSnapshotInput, nextSnapshotInput, paramsInput, componentCache) {
  const params = normalizeParams(paramsInput);
  const cache = componentCache || new ComponentCache();
  const changeSet = diffSnapshots(prevSnapshotInput, nextSnapshotInput, params);

  const snapshot = canonicalizeSnapshot(nextSnapshotInput);
  const graph = buildGraph(snapshot);
  const { components, nodeComponent } = connectedComponents(graph);

  const affectedSet = new Set(changeSet.affectedNodeIds);
  const affectedComponentIds = new Set();
  for (const nodeId of affectedSet) {
    const cid = nodeComponent.get(nodeId);
    if (cid) affectedComponentIds.add(cid);
  }

  const edgeComponent = new Map();
  const bridges = [];
  const criticalPaths = [];
  let reused = 0;
  let recomputed = 0;

  for (const component of components) {
    for (const eid of component.edgeIds) edgeComponent.set(eid, component.id);

    // 结构指纹命中 = 分量成员与边集合完全未变 => 安全复用。
    // 只有受影响（指纹未命中）的分量才真正重算。
    let details = cache.get(component);
    if (details) {
      reused++;
    } else {
      details = cache.set(component, componentDetails(graph, component));
      recomputed++;
    }
    for (const bid of details.bridges) bridges.push(bid);
    criticalPaths.push(details.criticalPath);
  }

  bridges.sort(compareIds);

  const nodes = snapshot.devices.map(d => ({
    ...d,
    degree: (graph.adj.get(d.id) || []).length,
    componentId: nodeComponent.get(d.id) ?? null
  }));
  const bridgeSet = new Set(bridges);
  const edges = snapshot.links.map(l => ({
    ...l,
    componentId: l.broken ? null : edgeComponent.get(l.id) ?? null,
    isBridge: bridgeSet.has(l.id)
  }));

  const analysis = {
    version: computeVersion(snapshot),
    params,
    nodes,
    edges,
    components: components.map(c => ({ id: c.id, size: c.size, nodeIds: c.nodeIds, edgeIds: c.edgeIds })),
    bridges,
    criticalPaths,
    alerts: correlateAlerts(snapshot, nodeComponent, graph.edges)
  };

  return {
    analysis,
    changeSet,
    stats: {
      mode: 'incremental',
      totalComponents: components.length,
      reusedComponents: reused,
      recomputedComponents: recomputed,
      affectedComponentIds: Array.from(affectedComponentIds).sort(compareIds)
    }
  };
}

module.exports = { analyzeIncremental };
