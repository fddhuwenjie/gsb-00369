'use strict';

// 纯图模型：连通分量、桥、关键路径、告警关联、单源路径。
// 所有遍历均按稳定 ID 排序，输出与输入顺序、数据库返回顺序无关。

const { compareIds, normalizeParams, canonicalizeSnapshot, computeVersion } = require('./canonical');

// 分量规模超过该阈值时关键路径使用双 BFS 近似（确定性），否则精确计算。
const EXACT_DIAMETER_LIMIT = 2000;

// 构建邻接结构。broken 链路不参与连通性，但仍作为边输出。
// 支持同一对节点间的并行链路（按 edgeId 区分）。
function buildGraph(snapshot) {
  const nodes = new Map();
  const edges = new Map();
  const adj = new Map();

  for (const d of snapshot.devices) {
    nodes.set(d.id, d);
    if (!adj.has(d.id)) adj.set(d.id, []);
  }
  for (const l of snapshot.links) {
    edges.set(l.id, l);
    if (l.broken) continue;
    if (!nodes.has(l.source) || !nodes.has(l.target)) continue;
    adj.get(l.source).push({ to: l.target, edgeId: l.id });
    adj.get(l.target).push({ to: l.source, edgeId: l.id });
  }
  for (const list of adj.values()) {
    list.sort((a, b) => compareIds(a.to, b.to) || compareIds(a.edgeId, b.edgeId));
  }
  return { nodes, edges, adj };
}

// 迭代 BFS 求连通分量。分量 ID = 分量内最小节点 ID（稳定）。
function connectedComponents(graph) {
  const visited = new Set();
  const components = [];
  const nodeComponent = new Map();
  const sortedIds = Array.from(graph.nodes.keys()).sort(compareIds);

  for (const start of sortedIds) {
    if (visited.has(start)) continue;
    visited.add(start);
    const queue = [start];
    const memberSet = new Set([start]);
    const nodeIds = [];
    while (queue.length > 0) {
      const id = queue.shift();
      nodeIds.push(id);
      for (const e of graph.adj.get(id) || []) {
        if (!visited.has(e.to)) {
          visited.add(e.to);
          memberSet.add(e.to);
          queue.push(e.to);
        }
      }
    }
    nodeIds.sort(compareIds);
    const edgeIds = [];
    for (const l of graph.edges.values()) {
      if (l.broken) continue;
      if (memberSet.has(l.source) && memberSet.has(l.target)) edgeIds.push(l.id);
    }
    edgeIds.sort(compareIds);
    const component = { id: nodeIds[0], size: nodeIds.length, nodeIds, edgeIds };
    components.push(component);
    for (const id of nodeIds) nodeComponent.set(id, component.id);
  }
  components.sort((a, b) => compareIds(a.id, b.id));
  return { components, nodeComponent };
}

// 迭代 Tarjan 求桥。多重图安全：只跳过来时的那条边（按 edgeId），
// 并行链路中的另一条会被视为回边，从而不会被误判为桥。
// allowed 非空时只在给定节点集合内计算（用于分量级增量重算）。
function findBridges(graph, allowed) {
  const disc = new Map();
  const low = new Map();
  const bridges = new Set();
  let time = 0;
  const sortedIds = (allowed ? Array.from(allowed) : Array.from(graph.nodes.keys())).sort(compareIds);

  for (const start of sortedIds) {
    if (disc.has(start)) continue;
    disc.set(start, time);
    low.set(start, time);
    time++;
    const stack = [{ node: start, parentEdge: null, childIdx: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbors = graph.adj.get(frame.node) || [];
      if (frame.childIdx < neighbors.length) {
        const e = neighbors[frame.childIdx++];
        if (e.edgeId === frame.parentEdge) continue;
        if (allowed && !allowed.has(e.to)) continue;
        if (!disc.has(e.to)) {
          disc.set(e.to, time);
          low.set(e.to, time);
          time++;
          stack.push({ node: e.to, parentEdge: e.edgeId, childIdx: 0 });
        } else {
          low.set(frame.node, Math.min(low.get(frame.node), disc.get(e.to)));
        }
      } else {
        stack.pop();
        if (frame.parentEdge !== null && stack.length > 0) {
          const parent = stack[stack.length - 1].node;
          low.set(parent, Math.min(low.get(parent), low.get(frame.node)));
          if (low.get(frame.node) > disc.get(parent)) bridges.add(frame.parentEdge);
        }
      }
    }
  }
  return bridges;
}

// BFS（确定性：邻接已按 ID 排序），返回 { dist, parent, parentEdge }。
function bfs(graph, start, allowed) {
  const dist = new Map([[start, 0]]);
  const parent = new Map();
  const parentEdge = new Map();
  const queue = [start];
  while (queue.length > 0) {
    const id = queue.shift();
    for (const e of graph.adj.get(id) || []) {
      if (allowed && !allowed.has(e.to)) continue;
      if (!dist.has(e.to)) {
        dist.set(e.to, dist.get(id) + 1);
        parent.set(e.to, id);
        parentEdge.set(e.to, e.edgeId);
        queue.push(e.to);
      }
    }
  }
  return { dist, parent, parentEdge };
}

// 最远节点：距离最大，平局取最小 ID，保证确定性。
function farthest(dist) {
  let best = null;
  let bestDist = -1;
  for (const [id, d] of dist) {
    if (d > bestDist || (d === bestDist && best !== null && compareIds(id, best) < 0)) {
      best = id;
      bestDist = d;
    }
  }
  return { id: best, dist: bestDist };
}

function reconstructPath(parent, parentEdge, from, to) {
  const nodes = [to];
  const links = [];
  let cur = to;
  while (cur !== from) {
    links.push(parentEdge.get(cur));
    cur = parent.get(cur);
    nodes.push(cur);
  }
  nodes.reverse();
  links.reverse();
  return { nodes, links };
}

// 关键路径：分量的直径（最长最短路径）。
// 小规模精确（逐点 BFS），大规模双 BFS 近似；两种均确定性。
function criticalPath(graph, component) {
  const allowed = new Set(component.nodeIds);
  let u;
  let v;
  let parents;

  if (component.size <= EXACT_DIAMETER_LIMIT) {
    let bestLen = -1;
    let bestU = null;
    let bestV = null;
    let bestState = null;
    for (const src of component.nodeIds) {
      const state = bfs(graph, src, allowed);
      const f = farthest(state.dist);
      if (
        f.dist > bestLen ||
        (f.dist === bestLen && bestU !== null &&
          (compareIds(src, bestU) < 0 || (src === bestU && compareIds(f.id, bestV) < 0)))
      ) {
        bestLen = f.dist;
        bestU = src;
        bestV = f.id;
        bestState = state;
      }
    }
    u = bestU;
    v = bestV;
    parents = bestState;
  } else {
    const first = bfs(graph, component.nodeIds[0], allowed);
    u = farthest(first.dist).id;
    parents = bfs(graph, u, allowed);
    v = farthest(parents.dist).id;
  }

  const path = reconstructPath(parents.parent, parents.parentEdge, u, v);
  return { componentId: component.id, nodes: path.nodes, links: path.links, length: path.links.length };
}

// 告警关联：把每条告警映射到其设备/链路所在的连通分量。
// 断链不属于任何活动分量，componentId 为 null。
function correlateAlerts(snapshot, nodeComponent, edges) {
  const alerts = (snapshot.alerts || []).map(a => {
    const refId = a.deviceId || a.linkId || null;
    let componentId = null;
    if (a.deviceId) {
      componentId = nodeComponent.get(a.deviceId) ?? null;
    } else if (a.linkId) {
      const link = edges.get(a.linkId);
      if (link && !link.broken) componentId = nodeComponent.get(link.source) ?? null;
    }
    return { ...a, refId, componentId };
  });
  alerts.sort((a, b) => compareIds(a.id, b.id));
  return alerts;
}

// 计算单个分量的结构细节（桥 + 关键路径）。增量分析按分量复用此结果。
function componentDetails(graph, component) {
  const allowed = new Set(component.nodeIds);
  const bridgeSet = findBridges(graph, allowed);
  const inComponent = component.edgeIds.filter(id => bridgeSet.has(id));
  const path = criticalPath(graph, component);
  return { bridges: inComponent, criticalPath: path };
}

// 全量分析：输入快照 + 参数，输出完整、按稳定 ID 排序的分析结果。
function analyzeGraph(snapshotInput, paramsInput) {
  const params = normalizeParams(paramsInput);
  const snapshot = canonicalizeSnapshot(snapshotInput);
  const graph = buildGraph(snapshot);
  const { components, nodeComponent } = connectedComponents(graph);
  const bridges = findBridges(graph);

  const edgeComponent = new Map();
  for (const c of components) {
    for (const eid of c.edgeIds) edgeComponent.set(eid, c.id);
  }

  const nodes = snapshot.devices.map(d => ({
    ...d,
    degree: (graph.adj.get(d.id) || []).length,
    componentId: nodeComponent.get(d.id) ?? null
  }));
  const edges = snapshot.links.map(l => ({
    ...l,
    componentId: l.broken ? null : edgeComponent.get(l.id) ?? null,
    isBridge: bridges.has(l.id)
  }));
  const criticalPaths = components.map(c => criticalPath(graph, c));

  return {
    version: computeVersion(snapshot),
    params,
    nodes,
    edges,
    components: components.map(c => ({ id: c.id, size: c.size, nodeIds: c.nodeIds, edgeIds: c.edgeIds })),
    bridges: Array.from(bridges).sort(compareIds),
    criticalPaths,
    alerts: correlateAlerts(snapshot, nodeComponent, graph.edges)
  };
}

// 单源最短路径（确定性 BFS），保持原 findPath 的响应形状。
function findPath(snapshotInput, sourceId, targetId) {
  const snapshot = canonicalizeSnapshot(snapshotInput);
  const graph = buildGraph(snapshot);
  if (!graph.nodes.has(sourceId) || !graph.nodes.has(targetId)) {
    return { devices: [], links: [], found: false };
  }
  const state = bfs(graph, sourceId, null);
  if (!state.dist.has(targetId)) return { devices: [], links: [], found: false };
  const path = reconstructPath(state.parent, state.parentEdge, sourceId, targetId);
  return { devices: path.nodes, links: path.links, found: true };
}

module.exports = {
  EXACT_DIAMETER_LIMIT,
  buildGraph,
  connectedComponents,
  findBridges,
  criticalPath,
  componentDetails,
  correlateAlerts,
  analyzeGraph,
  findPath
};
