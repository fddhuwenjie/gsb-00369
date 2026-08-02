'use strict';

const { compareIds, sortStringArray } = require('./sort');

function buildAdjacency(nodes, edges) {
  const adj = new Map();
  for (const node of nodes) {
    adj.set(node.id, []);
  }
  for (const edge of edges) {
    if (edge.broken) continue;
    if (!adj.has(edge.source)) adj.set(edge.source, []);
    if (!adj.has(edge.target)) adj.set(edge.target, []);
    adj.get(edge.source).push({ nodeId: edge.target, edgeId: edge.id });
    adj.get(edge.target).push({ nodeId: edge.source, edgeId: edge.id });
  }
  for (const [, neighbors] of adj) {
    neighbors.sort((a, b) => compareIds(a.nodeId, b.nodeId) || compareIds(a.edgeId, b.edgeId));
  }
  return adj;
}

function findConnectedComponents(nodes, edges, adj) {
  if (!adj) adj = buildAdjacency(nodes, edges);
  const visited = new Set();
  const components = [];

  const sortedNodeIds = nodes.map(n => n.id).sort(compareIds);

  for (const startId of sortedNodeIds) {
    if (visited.has(startId)) continue;
    const componentNodes = [];
    const componentEdges = new Set();
    const queue = [startId];
    visited.add(startId);

    while (queue.length > 0) {
      const nodeId = queue.shift();
      componentNodes.push(nodeId);
      const neighbors = adj.get(nodeId) || [];
      for (const { nodeId: neighborId, edgeId } of neighbors) {
        componentEdges.add(edgeId);
        if (!visited.has(neighborId)) {
          visited.add(neighborId);
          queue.push(neighborId);
        }
      }
    }

    componentNodes.sort(compareIds);
    const componentId = componentNodes[0];
    components.push({
      id: componentId,
      nodeIds: componentNodes,
      edgeIds: Array.from(componentEdges).sort(compareIds),
      size: componentNodes.length
    });
  }

  components.sort((a, b) => compareIds(a.id, b.id));
  return components;
}

function findBridges(nodes, edges, adj) {
  if (!adj) adj = buildAdjacency(nodes, edges);
  const disc = new Map();
  const low = new Map();
  const parentEdge = new Map();
  const bridges = [];
  let timer = 0;

  const sortedNodeIds = nodes.map(n => n.id).sort(compareIds);

  for (const startId of sortedNodeIds) {
    if (disc.has(startId)) continue;

    const stack = [{ node: startId, neighborIndex: 0 }];
    disc.set(startId, timer);
    low.set(startId, timer);
    timer++;

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const u = frame.node;
      const neighbors = adj.get(u) || [];

      if (frame.neighborIndex < neighbors.length) {
        const { nodeId: v, edgeId } = neighbors[frame.neighborIndex];
        frame.neighborIndex++;

        if (!disc.has(v)) {
          parentEdge.set(v, edgeId);
          disc.set(v, timer);
          low.set(v, timer);
          timer++;
          stack.push({ node: v, neighborIndex: 0 });
        } else if (parentEdge.get(u) !== edgeId) {
          low.set(u, Math.min(low.get(u), disc.get(v)));
        }
      } else {
        stack.pop();
        if (stack.length > 0) {
          const parentFrame = stack[stack.length - 1];
          const p = parentFrame.node;
          const pe = parentEdge.get(u);
          low.set(p, Math.min(low.get(p), low.get(u)));
          if (low.get(u) > disc.get(p)) {
            bridges.push(pe);
          }
        }
      }
    }
  }

  bridges.sort(compareIds);
  return bridges;
}

function bfsPath(sourceId, targetId, adj) {
  if (!adj.has(sourceId) || !adj.has(targetId)) {
    return { devices: [], links: [], found: false };
  }

  const visited = new Set();
  const queue = [{ nodeId: sourceId, path: [], links: [] }];
  visited.add(sourceId);

  while (queue.length > 0) {
    const { nodeId, path, links } = queue.shift();
    if (nodeId === targetId) {
      return {
        devices: [...path, nodeId],
        links: [...links],
        found: true
      };
    }

    const neighbors = adj.get(nodeId) || [];
    for (const { nodeId: neighborId, edgeId } of neighbors) {
      if (!visited.has(neighborId)) {
        visited.add(neighborId);
        queue.push({
          nodeId: neighborId,
          path: [...path, nodeId],
          links: [...links, edgeId]
        });
      }
    }
  }

  return { devices: [], links: [], found: false };
}

function findShortestPath(nodes, edges, sourceId, targetId) {
  const adj = buildAdjacency(nodes, edges);
  return bfsPath(sourceId, targetId, adj);
}

function findCriticalPaths(nodes, edges, components, adj, bridgeIds) {
  if (!adj) adj = buildAdjacency(nodes, edges);
  if (!bridgeIds) bridgeIds = findBridges(nodes, edges, adj);
  const edgeMap = new Map(edges.map(e => [e.id, e]));
  const bridgeSet = new Set(bridgeIds);
  const criticalPaths = [];

  for (const component of components) {
    if (component.size <= 1) continue;

    for (const edgeId of component.edgeIds) {
      if (!bridgeSet.has(edgeId)) continue;
      const edge = edgeMap.get(edgeId);
      if (!edge || edge.broken) continue;

      criticalPaths.push({
        id: `cp-${edgeId}`,
        bridgeId: edgeId,
        source: edge.source,
        target: edge.target,
        devices: [edge.source, edge.target],
        links: [edgeId],
        componentId: component.id
      });
    }
  }

  criticalPaths.sort((a, b) => compareIds(a.id, b.id));
  return criticalPaths;
}

function findAlertCorrelations(nodes, edges, components, metrics, thresholds) {
  const threshold = thresholds || { warning: 80, critical: 90 };
  const correlations = [];
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const edgeMap = new Map(edges.map(e => [e.id, e]));

  for (const component of components) {
    const alertsInComponent = [];

    for (const nodeId of component.nodeIds) {
      const nodeMetrics = metrics?.devices?.[nodeId];
      if (nodeMetrics && nodeMetrics.status && nodeMetrics.status !== 'online') {
        const node = nodeMap.get(nodeId);
        alertsInComponent.push({
          type: 'device',
          id: nodeId,
          severity: nodeMetrics.status === 'offline' ? 'critical' : 'warning',
          label: node ? node.hostname : nodeId
        });
      }
    }

    for (const edgeId of component.edgeIds) {
      const edge = edgeMap.get(edgeId);
      if (!edge) continue;
      const linkMetrics = metrics?.links?.[edgeId];
      if (edge.broken) {
        alertsInComponent.push({
          type: 'link',
          id: edgeId,
          severity: 'critical',
          label: `${edge.source}↔${edge.target}`
        });
      } else if (linkMetrics && typeof linkMetrics.utilization === 'number') {
        if (linkMetrics.utilization >= threshold.critical) {
          alertsInComponent.push({
            type: 'link',
            id: edgeId,
            severity: 'critical',
            label: `${edge.source}↔${edge.target}`
          });
        } else if (linkMetrics.utilization >= threshold.warning) {
          alertsInComponent.push({
            type: 'link',
            id: edgeId,
            severity: 'warning',
            label: `${edge.source}↔${edge.target}`
          });
        }
      }
    }

    if (alertsInComponent.length > 0) {
      alertsInComponent.sort((a, b) =>
        compareIds(a.type, b.type) || compareIds(a.id, b.id)
      );

      const severityOrder = { critical: 0, warning: 1, info: 2 };
      const maxSeverity = alertsInComponent.reduce((max, a) =>
        severityOrder[a.severity] < severityOrder[max] ? a.severity : max
      , 'info');

      correlations.push({
        componentId: component.id,
        alertCount: alertsInComponent.length,
        severity: maxSeverity,
        alerts: alertsInComponent,
        affectedDevices: component.nodeIds,
        affectedLinks: component.edgeIds
      });
    }
  }

  correlations.sort((a, b) => compareIds(a.componentId, b.componentId));
  return correlations;
}

function getNodeDegree(nodes, edges, adj) {
  if (!adj) adj = buildAdjacency(nodes, edges);
  const degrees = new Map();
  for (const node of nodes) {
    degrees.set(node.id, (adj.get(node.id) || []).length);
  }
  return degrees;
}

module.exports = {
  buildAdjacency,
  findConnectedComponents,
  findBridges,
  findShortestPath,
  findCriticalPaths,
  findAlertCorrelations,
  getNodeDegree,
  bfsPath
};
