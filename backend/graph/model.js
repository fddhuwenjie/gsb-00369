'use strict';

/**
 * Pure network-topology graph model.
 *
 * Every function here is a pure transformation of an in-memory snapshot into an
 * analysis result. There is NO database access, NO reliance on SQLite row
 * order, and NO wall-clock time in the output. All lists are sorted by stable
 * ID via ./ordering so the same logical input always yields byte-identical
 * output. Algorithms are iterative to stay safe on large (10k+ node) graphs.
 *
 * Connectivity is computed over ACTIVE links only: a link with `broken === true`
 * is treated as absent, matching the pre-refactor behaviour of findPath and
 * getPartitions in data.js.
 */

const { compareIds, sortIds, sortById } = require('./ordering');
const { normalizeMetric } = require('./version');

const DEFAULT_PARAMS = Object.freeze({
  // Utilization percentage at/above which a link is considered threshold-crossing.
  utilizationThreshold: 80
});

/**
 * @typedef {import('./version').NormalizedSnapshot} NormalizedSnapshot
 */

/**
 * Build a deterministic adjacency structure over active (non-broken) links.
 * Neighbours of each node are ordered by link id so any traversal is stable.
 *
 * @param {NormalizedSnapshot} snapshot
 * @returns {{
 *   nodeIds: string[],
 *   adjacency: Map<string, Array<{to: string, edgeId: string}>>,
 *   activeLinks: Array<Object>,
 *   degree: Map<string, number>
 * }}
 */
function buildAdjacency(snapshot) {
  const nodeIds = sortById(snapshot.devices || []).map((d) => d.id);
  const adjacency = new Map();
  const degree = new Map();
  for (const id of nodeIds) {
    adjacency.set(id, []);
    degree.set(id, 0);
  }

  const activeLinks = sortById(snapshot.links || []).filter((l) => !l.broken);
  for (const l of activeLinks) {
    if (adjacency.has(l.source)) {
      adjacency.get(l.source).push({ to: l.target, edgeId: l.id });
      degree.set(l.source, degree.get(l.source) + 1);
    }
    if (adjacency.has(l.target)) {
      adjacency.get(l.target).push({ to: l.source, edgeId: l.id });
      degree.set(l.target, degree.get(l.target) + 1);
    }
  }
  // Neighbours already appended in link-id order because activeLinks is sorted.
  return { nodeIds, adjacency, activeLinks, degree };
}

/**
 * Connected components over active links, using iterative BFS in stable order.
 * A component's id is the smallest device id it contains (natural order), which
 * is invariant to input ordering and to which node we happen to start from.
 *
 * @param {NormalizedSnapshot} snapshot
 * @returns {{
 *   components: Array<{id: string, deviceIds: string[], size: number}>,
 *   componentOf: Map<string, string>
 * }}
 */
function connectedComponents(snapshot) {
  const { nodeIds, adjacency } = buildAdjacency(snapshot);
  const visited = new Set();
  const rawComponents = [];

  for (const start of nodeIds) {
    if (visited.has(start)) continue;
    const members = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const u = queue.shift();
      members.push(u);
      for (const { to } of adjacency.get(u) || []) {
        if (!visited.has(to)) {
          visited.add(to);
          queue.push(to);
        }
      }
    }
    rawComponents.push(members);
  }

  const componentOf = new Map();
  const components = rawComponents
    .map((members) => {
      const deviceIds = sortIds(members);
      const id = deviceIds[0];
      return { id, deviceIds, size: deviceIds.length };
    })
    .sort((a, b) => compareIds(a.id, b.id));

  for (const comp of components) {
    for (const id of comp.deviceIds) componentOf.set(id, comp.id);
  }
  return { components, componentOf };
}

/**
 * Find bridges and articulation points with an iterative Tarjan pass over the
 * active graph. Multigraphs (parallel links) are handled by skipping the exact
 * edge used to arrive at a node rather than the parent node, so a pair of
 * parallel links correctly yields NO bridge between them.
 *
 * @param {NormalizedSnapshot} snapshot
 * @returns {{ bridgeEdgeIds: Set<string>, articulationIds: Set<string> }}
 */
function findBridgesAndArticulation(snapshot) {
  const { nodeIds, adjacency } = buildAdjacency(snapshot);
  const disc = new Map();
  const low = new Map();
  const bridgeEdgeIds = new Set();
  const articulationIds = new Set();
  let timer = 0;

  for (const root of nodeIds) {
    if (disc.has(root)) continue;

    // Iterative DFS. Each frame tracks the node, the edge we entered through,
    // the neighbour cursor, and how many DFS-tree children the node has.
    const stack = [{ u: root, parentEdge: null, idx: 0, children: 0 }];
    disc.set(root, timer);
    low.set(root, timer);
    timer++;

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbours = adjacency.get(frame.u) || [];

      if (frame.idx < neighbours.length) {
        const { to, edgeId } = neighbours[frame.idx];
        frame.idx++;
        if (edgeId === frame.parentEdge) continue; // don't traverse the entry edge back

        if (!disc.has(to)) {
          disc.set(to, timer);
          low.set(to, timer);
          timer++;
          frame.children++;
          stack.push({ u: to, parentEdge: edgeId, idx: 0, children: 0, from: frame.u });
        } else {
          // Back edge (including a parallel edge to the parent): relax low-link.
          low.set(frame.u, Math.min(low.get(frame.u), disc.get(to)));
        }
      } else {
        // Done with frame.u: propagate its low-link to its DFS parent and test
        // the parent for bridge / articulation conditions.
        stack.pop();
        if (stack.length > 0) {
          const parent = stack[stack.length - 1];
          low.set(parent.u, Math.min(low.get(parent.u), low.get(frame.u)));
          if (low.get(frame.u) > disc.get(parent.u)) {
            bridgeEdgeIds.add(frame.parentEdge);
          }
          // Non-root articulation: a child cannot reach above its parent.
          if (stack.length > 1 && low.get(frame.u) >= disc.get(parent.u)) {
            articulationIds.add(parent.u);
          }
        }
      }
    }

    // Root is an articulation point iff it has more than one DFS-tree child.
    const rootFrameChildren = childCountForRoot(adjacency, disc, root);
    if (rootFrameChildren > 1) articulationIds.add(root);
  }

  return { bridgeEdgeIds, articulationIds };
}

/**
 * Recompute the DFS-tree child count of a root. We recompute rather than thread
 * it out of the loop because the root frame is popped inside the traversal; the
 * cost is one extra light pass and keeps the main loop readable.
 */
function childCountForRoot(adjacency, disc, root) {
  // A neighbour is a DFS child of the root when it was discovered strictly
  // after the root and the root was the first to reach it. We approximate the
  // classic root test by counting neighbours whose discovery immediately
  // followed entering the root's subtree; to stay exact and simple we instead
  // reconstruct children via a dedicated small DFS below.
  const visited = new Set([root]);
  let children = 0;
  for (const { to } of adjacency.get(root) || []) {
    if (visited.has(to)) continue;
    // Each unvisited neighbour that starts a new subtree is one root child.
    children++;
    const stack = [to];
    visited.add(to);
    while (stack.length > 0) {
      const u = stack.pop();
      for (const nb of adjacency.get(u) || []) {
        if (nb.to === root) continue;
        if (!visited.has(nb.to)) {
          visited.add(nb.to);
          stack.push(nb.to);
        }
      }
    }
  }
  return children;
}

/**
 * Group bridge edges into critical path segments. Bridges form a forest; each
 * connected group of bridge edges is a single-point-of-failure segment whose
 * removal fragments the network. Each segment is returned with its devices,
 * links and degree-1 endpoints, all sorted by stable id.
 *
 * @param {NormalizedSnapshot} snapshot
 * @param {Set<string>} bridgeEdgeIds
 * @param {Map<string,string>} componentOf
 * @returns {Array<Object>}
 */
function criticalPaths(snapshot, bridgeEdgeIds, componentOf) {
  const bridgeLinks = sortById(snapshot.links || []).filter(
    (l) => !l.broken && bridgeEdgeIds.has(l.id)
  );
  if (bridgeLinks.length === 0) return [];

  const adj = new Map();
  const addAdj = (a, edge) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push(edge);
  };
  for (const l of bridgeLinks) {
    addAdj(l.source, l);
    addAdj(l.target, l);
  }

  const visitedEdges = new Set();
  const segments = [];

  for (const startEdge of bridgeLinks) {
    if (visitedEdges.has(startEdge.id)) continue;
    const nodeSet = new Set();
    const edgeSet = new Set();
    const stack = [startEdge];
    visitedEdges.add(startEdge.id);

    while (stack.length > 0) {
      const edge = stack.pop();
      edgeSet.add(edge.id);
      for (const endpoint of [edge.source, edge.target]) {
        nodeSet.add(endpoint);
        for (const next of adj.get(endpoint) || []) {
          if (!visitedEdges.has(next.id)) {
            visitedEdges.add(next.id);
            stack.push(next);
          }
        }
      }
    }

    const deviceIds = sortIds([...nodeSet]);
    const degreeInSeg = new Map();
    for (const id of deviceIds) degreeInSeg.set(id, 0);
    for (const eid of edgeSet) {
      const l = bridgeLinks.find((x) => x.id === eid);
      degreeInSeg.set(l.source, degreeInSeg.get(l.source) + 1);
      degreeInSeg.set(l.target, degreeInSeg.get(l.target) + 1);
    }
    const endpoints = deviceIds.filter((id) => degreeInSeg.get(id) === 1);

    segments.push({
      id: deviceIds[0],
      componentId: componentOf.get(deviceIds[0]) || deviceIds[0],
      deviceIds,
      linkIds: sortIds([...edgeSet]),
      endpoints: sortIds(endpoints)
    });
  }

  return segments.sort((a, b) => compareIds(a.id, b.id));
}

/**
 * Deterministic shortest path (fewest hops) between two devices over active
 * links. Ties are broken by exploring neighbours in link-id order, so the
 * chosen path is stable. Output shape matches the legacy findPath contract:
 * { devices: string[], links: string[], found: boolean }.
 *
 * @param {NormalizedSnapshot} snapshot
 * @param {string} sourceId
 * @param {string} targetId
 */
function findPath(snapshot, sourceId, targetId) {
  const { adjacency } = buildAdjacency(snapshot);
  if (!adjacency.has(sourceId) || !adjacency.has(targetId)) {
    return { devices: [], links: [], found: false };
  }
  if (sourceId === targetId) {
    return { devices: [sourceId], links: [], found: true };
  }

  const visited = new Set([sourceId]);
  const queue = [{ nodeId: sourceId, path: [], links: [] }];
  while (queue.length > 0) {
    const { nodeId, path, links } = queue.shift();
    if (nodeId === targetId) {
      return { devices: [...path, nodeId], links, found: true };
    }
    for (const { to, edgeId } of adjacency.get(nodeId) || []) {
      if (!visited.has(to)) {
        visited.add(to);
        queue.push({ nodeId: to, path: [...path, nodeId], links: [...links, edgeId] });
      }
    }
  }
  return { devices: [], links: [], found: false };
}

/**
 * Correlate alerts derived purely from the snapshot. Three deterministic
 * families are produced and sorted by stable id:
 *   - partition:  every connected component other than the primary one (the
 *                 largest; ties broken by smallest id) — a network split.
 *   - device-down: each device whose status is offline/alert, with incident
 *                 active links as the affected set.
 *   - link-overload: each active link whose utilization crosses the threshold.
 *
 * @param {NormalizedSnapshot} snapshot
 * @param {Array<Object>} components
 * @param {Map<string,string>} componentOf
 * @param {number} threshold
 */
function correlateAlerts(snapshot, components, componentOf, threshold) {
  const correlations = [];

  // --- partitions -----------------------------------------------------------
  if (components.length > 1) {
    // Primary component: largest by size, ties broken by smallest id.
    const primary = [...components].sort((a, b) =>
      b.size - a.size || compareIds(a.id, b.id)
    )[0];
    for (const comp of components) {
      if (comp.id === primary.id) continue;
      correlations.push({
        id: `partition:${comp.id}`,
        type: 'partition',
        severity: 'critical',
        componentId: comp.id,
        rootIds: [],
        affectedIds: comp.deviceIds
      });
    }
  }

  // --- device-down ----------------------------------------------------------
  const incidentActive = new Map();
  for (const l of sortById(snapshot.links || [])) {
    if (l.broken) continue;
    if (!incidentActive.has(l.source)) incidentActive.set(l.source, []);
    if (!incidentActive.has(l.target)) incidentActive.set(l.target, []);
    incidentActive.get(l.source).push(l.id);
    incidentActive.get(l.target).push(l.id);
  }
  for (const d of sortById(snapshot.devices || [])) {
    const status = snapshot.deviceStatus?.[d.id]?.status ?? 'online';
    if (status === 'offline' || status === 'alert') {
      correlations.push({
        id: `device-down:${d.id}`,
        type: 'device-down',
        severity: status === 'offline' ? 'critical' : 'warning',
        componentId: componentOf.get(d.id) || d.id,
        rootIds: [d.id],
        affectedIds: sortIds(incidentActive.get(d.id) || [])
      });
    }
  }

  // --- link-overload --------------------------------------------------------
  for (const l of sortById(snapshot.links || [])) {
    if (l.broken) continue;
    const util = normalizeMetric(snapshot.linkMetrics?.[l.id]?.utilization);
    if (util >= threshold) {
      correlations.push({
        id: `link-overload:${l.id}`,
        type: 'link-overload',
        severity: util >= 90 ? 'critical' : 'warning',
        componentId: componentOf.get(l.source) || l.source,
        rootIds: [l.id],
        affectedIds: sortIds([l.source, l.target]),
        utilization: util
      });
    }
  }

  return correlations.sort((a, b) => compareIds(a.id, b.id));
}

/**
 * Full deterministic analysis of a snapshot. Combines every graph output into a
 * single, fully sorted result object.
 *
 * @param {NormalizedSnapshot} snapshot
 * @param {Object} [params]
 * @returns {Object}
 */
function analyze(snapshot, params = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const { adjacency, degree } = buildAdjacency(snapshot);
  const { components, componentOf } = connectedComponents(snapshot);
  const { bridgeEdgeIds, articulationIds } = findBridgesAndArticulation(snapshot);
  const paths = criticalPaths(snapshot, bridgeEdgeIds, componentOf);
  const correlations = correlateAlerts(snapshot, components, componentOf, p.utilizationThreshold);

  const nodes = sortById(snapshot.devices || []).map((d) => {
    const status = snapshot.deviceStatus?.[d.id]?.status ?? 'online';
    const deg = degree.get(d.id) || 0;
    return {
      id: d.id,
      componentId: componentOf.get(d.id) || d.id,
      degree: deg,
      status,
      isolated: deg === 0,
      articulation: articulationIds.has(d.id)
    };
  });

  const edges = sortById(snapshot.links || []).map((l) => {
    const util = normalizeMetric(snapshot.linkMetrics?.[l.id]?.utilization);
    return {
      id: l.id,
      source: l.source,
      target: l.target,
      bandwidth: l.bandwidth ?? null,
      broken: !!l.broken,
      utilization: util,
      bridge: !l.broken && bridgeEdgeIds.has(l.id),
      thresholdCrossed: !l.broken && util >= p.utilizationThreshold
    };
  });

  const isolatedDeviceIds = nodes.filter((n) => n.isolated).map((n) => n.id);

  return {
    params: p,
    nodes,
    edges,
    components,
    bridges: sortIds([...bridgeEdgeIds]),
    articulationPoints: sortIds([...articulationIds]),
    criticalPaths: paths,
    isolatedDevices: isolatedDeviceIds,
    alertCorrelations: correlations
  };
}

module.exports = {
  DEFAULT_PARAMS,
  buildAdjacency,
  connectedComponents,
  findBridgesAndArticulation,
  criticalPaths,
  correlateAlerts,
  findPath,
  analyze
};
