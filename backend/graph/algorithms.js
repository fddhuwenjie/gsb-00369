'use strict';

const { compareId, sortById, sortInPlaceById, stableStringify, stableHashString } = require('./util');

const METRIC_THRESHOLDS = Object.freeze({
  utilization: { warning: 80, critical: 90 }
});

function buildAdjacency(deviceIds, links) {
  const sortedDevices = sortById(deviceIds);
  const adj = new Map();
  for (const id of sortedDevices) adj.set(id, []);
  for (const link of links) {
    if (!adj.has(link.source) || !adj.has(link.target)) continue;
    const active = link.broken !== true;
    adj.get(link.source).push({ nodeId: link.target, linkId: link.id, active, bandwidth: link.bandwidth });
    adj.get(link.target).push({ nodeId: link.source, linkId: link.id, active, bandwidth: link.bandwidth });
  }
  for (const list of adj.values()) {
    list.sort((a, b) => compareId(a.linkId, b.linkId));
  }
  return adj;
}

function buildActiveAdjacency(adj) {
  const active = new Map();
  for (const [node, neighbors] of adj) {
    active.set(node, neighbors.filter(n => n.active));
  }
  return active;
}

function connectedComponents(deviceIds, adj, activeOnly) {
  const graph = activeOnly ? buildActiveAdjacency(adj) : adj;
  const sortedDevices = sortById(deviceIds);
  const visited = new Set();
  const components = [];

  for (const start of sortedDevices) {
    if (visited.has(start)) continue;
    const queue = [start];
    visited.add(start);
    const nodes = [];
    let head = 0;
    while (head < queue.length) {
      const node = queue[head++];
      nodes.push(node);
      for (const neighbor of graph.get(node) || []) {
        if (!visited.has(neighbor.nodeId)) {
          visited.add(neighbor.nodeId);
          queue.push(neighbor.nodeId);
        }
      }
    }
    components.push(sortById(nodes));
  }

  return components;
}

function findBridges(nodes, activeAdj) {
  const nodeSet = new Set(nodes);
  const disc = new Map();
  const low = new Map();
  const bridges = [];
  let timer = 0;

  const sorted = sortById(nodes);

  function dfs(start) {
    disc.set(start, timer);
    low.set(start, timer);
    timer++;
    const stack = [{ node: start, parentEdgeId: null, neighborIndex: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const u = frame.node;
      const neighbors = (activeAdj.get(u) || []).filter(n => nodeSet.has(n.nodeId));
      if (frame.neighborIndex < neighbors.length) {
        const edge = neighbors[frame.neighborIndex];
        const v = edge.nodeId;
        frame.neighborIndex++;
        if (!disc.has(v)) {
          disc.set(v, timer);
          low.set(v, timer);
          timer++;
          stack.push({ node: v, parentEdgeId: edge.linkId, neighborIndex: 0 });
        } else if (edge.linkId !== frame.parentEdgeId) {
          low.set(u, Math.min(low.get(u), disc.get(v)));
        }
      } else {
        stack.pop();
        if (stack.length > 0) {
          const parentFrame = stack[stack.length - 1];
          const p = parentFrame.node;
          low.set(p, Math.min(low.get(p), low.get(u)));
          if (low.get(u) > disc.get(p)) {
            bridges.push(frame.parentEdgeId);
          }
        }
      }
    }
  }

  for (const node of sorted) {
    if (!disc.has(node)) dfs(node);
  }
  return sortById(bridges);
}

function shortestPath(activeAdj, sourceId, targetId) {
  if (!activeAdj.has(sourceId) || !activeAdj.has(targetId)) {
    return { found: false, devices: [], links: [] };
  }
  if (sourceId === targetId) {
    return { found: true, devices: [sourceId], links: [] };
  }
  const prev = new Map();
  const prevLink = new Map();
  const visited = new Set([sourceId]);
  const queue = [sourceId];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head++];
    for (const edge of activeAdj.get(node) || []) {
      if (visited.has(edge.nodeId)) continue;
      visited.add(edge.nodeId);
      prev.set(edge.nodeId, node);
      prevLink.set(edge.nodeId, edge.linkId);
      if (edge.nodeId === targetId) {
        const devices = [];
        const links = [];
        let cur = targetId;
        while (cur !== undefined) {
          devices.push(cur);
          const link = prevLink.get(cur);
          if (link) links.push(link);
          cur = prev.get(cur);
        }
        devices.reverse();
        links.reverse();
        return { found: true, devices, links };
      }
      queue.push(edge.nodeId);
    }
  }
  return { found: false, devices: [], links: [] };
}

function bfsFarthest(activeAdj, start) {
  const dist = new Map();
  dist.set(start, 0);
  const queue = [start];
  let head = 0;
  let farthest = start;
  let maxDist = 0;
  while (head < queue.length) {
    const node = queue[head++];
    for (const edge of activeAdj.get(node) || []) {
      if (!dist.has(edge.nodeId)) {
        const d = dist.get(node) + 1;
        dist.set(edge.nodeId, d);
        queue.push(edge.nodeId);
        if (d > maxDist || (d === maxDist && compareId(edge.nodeId, farthest) < 0)) {
          maxDist = d;
          farthest = edge.nodeId;
        }
      }
    }
  }
  return { farthest, distance: maxDist, dist };
}

function componentDiameter(nodes, activeAdj) {
  if (nodes.length <= 1) {
    return { length: nodes.length - 1, endpoints: nodes, devices: nodes.slice(), links: [] };
  }

  const sorted = sortById(nodes);
  const edgeCount = countComponentEdges(sorted, activeAdj);
  const isTree = edgeCount === sorted.length - 1;

  if (isTree || sorted.length > 200) {
    return diameterTwoBfs(sorted, activeAdj);
  }
  return diameterExact(sorted, activeAdj);
}

function countComponentEdges(nodes, activeAdj) {
  const nodeSet = new Set(nodes);
  let count = 0;
  const seen = new Set();
  for (const node of nodes) {
    for (const edge of activeAdj.get(node) || []) {
      if (!nodeSet.has(edge.nodeId)) continue;
      const key = compareId(node, edge.nodeId) < 0 ? node + '\u0000' + edge.nodeId : edge.nodeId + '\u0000' + node;
      if (!seen.has(key)) {
        seen.add(key);
        count++;
      }
    }
  }
  return count;
}

function diameterTwoBfs(sortedNodes, activeAdj) {
  const start = sortedNodes[0];
  const { farthest: a } = bfsFarthest(activeAdj, start);
  const { farthest: b, dist } = bfsFarthest(activeAdj, a);
  const length = dist.get(b);
  const path = reconstructPath(activeAdj, a, b);
  return { length, endpoints: [a, b], devices: path.devices, links: path.links };
}

function diameterExact(sortedNodes, activeAdj) {
  let bestLength = -1;
  let bestPair = null;
  for (const source of sortedNodes) {
    const { dist } = bfsFarthest(activeAdj, source);
    for (const target of sortedNodes) {
      const d = dist.get(target);
      if (d === undefined) continue;
      if (d > bestLength || (d === bestLength && (bestPair === null || compareId(source, bestPair[0]) < 0 || (compareId(source, bestPair[0]) === 0 && compareId(target, bestPair[1]) < 0)))) {
        bestLength = d;
        bestPair = [source, target];
      }
    }
  }
  const path = reconstructPath(activeAdj, bestPair[0], bestPair[1]);
  return { length: bestLength, endpoints: bestPair, devices: path.devices, links: path.links };
}

function reconstructPath(activeAdj, source, target) {
  const result = shortestPath(activeAdj, source, target);
  return { devices: result.devices, links: result.links };
}

function classifyMetric(linkId, metrics) {
  const m = metrics && metrics.links ? metrics.links[linkId] : undefined;
  if (!m) return 'unknown';
  const util = m.utilization;
  if (util === undefined || util === null) return 'unknown';
  if (util >= METRIC_THRESHOLDS.utilization.critical) return 'critical';
  if (util >= METRIC_THRESHOLDS.utilization.warning) return 'warning';
  return 'normal';
}

function correlateAlerts(nodes, bridges, alerts) {
  const bridgeSet = new Set(bridges);
  const nodeSet = new Set(nodes);
  const matched = [];
  for (const alert of alerts) {
    const onDevice = alert.deviceId !== undefined && alert.deviceId !== null && nodeSet.has(alert.deviceId);
    const onLink = alert.linkId !== undefined && alert.linkId !== null;
    if (onDevice || onLink) {
      const enriched = Object.assign({}, alert);
      if (onLink) {
        enriched.onBridge = bridgeSet.has(alert.linkId);
      } else {
        enriched.onBridge = false;
      }
      matched.push(enriched);
    }
  }
  matched.sort((a, b) => {
    if (a.severity !== b.severity) {
      const order = { critical: 0, warning: 1, info: 2 };
      return (order[a.severity] ?? 3) - (order[b.severity] ?? 3);
    }
    if (a.time !== b.time) return a.time < b.time ? 1 : -1;
    return compareId(a.id, b.id);
  });
  return matched;
}

function analyzeTopology(snapshot, params) {
  const options = Object.assign({ includeBridges: true, includeCriticalPath: true, includeAlertCorrelation: true }, params);
  const devices = sortById(snapshot.devices, 'id');
  const links = sortById(snapshot.links, 'id');
  const metrics = snapshot.metrics || { devices: {}, links: {} };
  const alerts = sortById(snapshot.alerts || [], 'id');

  const deviceIds = devices.map(d => d.id);
  const adj = buildAdjacency(deviceIds, links);
  const activeAdj = buildActiveAdjacency(adj);

  const componentNodeLists = connectedComponents(deviceIds, adj, true);
  const bridgeSet = new Set();
  const components = componentNodeLists.map((nodes, index) => {
    let bridges = [];
    let criticalPath = null;
    if (options.includeBridges) {
      bridges = findBridges(nodes, activeAdj);
      for (const b of bridges) bridgeSet.add(b);
    }
    if (options.includeCriticalPath) {
      criticalPath = componentDiameter(nodes, activeAdj);
    }
    const componentAlerts = options.includeAlertCorrelation
      ? correlateAlerts(nodes, bridges, alerts)
      : [];
    const nodeSet = new Set(nodes);
    const componentLinks = sortById(
      links.filter(l => nodeSet.has(l.source) && nodeSet.has(l.target)),
      'id'
    );
    return {
      id: 'cc-' + stableHashString(nodes.join('\u0000')),
      index,
      nodes,
      links: componentLinks.map(l => l.id),
      size: nodes.length,
      bridges,
      criticalPath,
      alerts: componentAlerts.map(a => a.id),
      isolated: nodes.length === 1 && componentLinks.filter(l => !l.broken).length === 0
    };
  });

  components.sort((a, b) => {
    if (a.size !== b.size) return b.size - a.size;
    return compareId(a.id, b.id);
  });
  components.forEach((c, i) => { c.index = i; });

  const nodesOut = devices.map(d => {
    const status = (metrics.devices && metrics.devices[d.id]) || { status: 'online' };
    return {
      id: d.id,
      label: d.hostname,
      deviceType: d.type,
      componentId: componentIdFor(d.id, components),
      status: status.status || 'online'
    };
  });

  const linksOut = links.map(l => {
    const linkMetrics = (metrics.links && metrics.links[l.id]) || { utilization: 0 };
    const broken = l.broken === true;
    const metricLevel = broken ? 'down' : classifyMetric(l.id, metrics);
    return {
      id: l.id,
      source: l.source,
      target: l.target,
      componentId: componentIdFor(l.source, components),
      broken,
      bandwidth: l.bandwidth,
      utilization: linkMetrics.utilization === undefined ? 0 : linkMetrics.utilization,
      metricLevel,
      isBridge: bridgeSet.has(l.id)
    };
  });

  const alertCorrelation = options.includeAlertCorrelation
    ? alerts.map(a => {
      const affectedComponent = componentIdFor(a.deviceId, components) || componentIdForLink(a.linkId, components);
      const onBridge = a.linkId ? bridgeSet.has(a.linkId) : false;
      return {
        id: a.id,
        type: a.type,
        severity: a.severity,
        deviceId: a.deviceId || null,
        linkId: a.linkId || null,
        componentId: affectedComponent,
        onBridge,
        relatedAlerts: relatedAlertsFor(a, alerts, bridgeSet)
      };
    })
    : [];

  sortInPlaceById(alertCorrelation, 'id');

  return {
    nodes: sortById(nodesOut, 'id'),
    edges: sortById(linksOut, 'id'),
    components,
    bridges: sortById(Array.from(bridgeSet)),
    criticalPaths: components.map(c => ({ componentId: c.id, path: c.criticalPath })),
    alertCorrelation
  };
}

function componentIdFor(nodeId, components) {
  for (const c of components) {
    if (c.nodes.indexOf(nodeId) !== -1) return c.id;
  }
  return null;
}

function componentIdForLink(linkId, components) {
  for (const c of components) {
    if (c.links.indexOf(linkId) !== -1) return c.id;
  }
  return null;
}

function relatedAlertsFor(alert, allAlerts, bridgeSet) {
  const related = allAlerts.filter(other => {
    if (other.id === alert.id) return false;
    if (alert.deviceId && other.deviceId === alert.deviceId) return true;
    if (alert.linkId && other.linkId === alert.linkId) return true;
    if (alert.linkId && bridgeSet.has(alert.linkId) && other.linkId && bridgeSet.has(other.linkId)) {
      return true;
    }
    return false;
  });
  return sortById(related.map(a => a.id));
}

function canonicalSnapshot(snapshot) {
  return {
    devices: sortById((snapshot.devices || []).map(d => ({
      id: d.id,
      hostname: d.hostname,
      ip: d.ip,
      type: d.type,
      ports: d.ports,
      subnet: d.subnet,
      x: d.x,
      y: d.y
    })), 'id'),
    links: sortById((snapshot.links || []).map(l => ({
      id: l.id,
      source: l.source,
      target: l.target,
      bandwidth: l.bandwidth,
      broken: l.broken === true
    })), 'id'),
    metrics: {
      devices: sortMetricsByKey(snapshot.metrics && snapshot.metrics.devices),
      links: sortMetricsByKey(snapshot.metrics && snapshot.metrics.links)
    },
    alerts: sortById((snapshot.alerts || []).map(a => ({
      id: a.id,
      type: a.type,
      deviceId: a.deviceId || null,
      linkId: a.linkId || null,
      severity: a.severity,
      message: a.message,
      time: a.time,
      acknowledged: !!a.acknowledged,
      closed: !!a.closed
    })), 'id')
  };
}

function sortMetricsByKey(obj) {
  if (!obj) return {};
  const result = {};
  for (const key of Object.keys(obj).sort(compareId)) {
    result[key] = Object.assign({}, obj[key]);
  }
  return result;
}

function computeVersion(snapshot) {
  const canonical = canonicalSnapshot(snapshot);
  const metricsForVersion = {
    devices: mapValues(canonical.metrics.devices, v => ({ status: v.status })),
    links: mapValues(canonical.metrics.links, v => ({ utilization: v.utilization }))
  };
  const payload = {
    devices: canonical.devices,
    links: canonical.links,
    metrics: metricsForVersion
  };
  return stableHashString(stableStringify(payload));
}

function mapValues(obj, fn) {
  const result = {};
  for (const key of Object.keys(obj)) result[key] = fn(obj[key]);
  return result;
}

module.exports = {
  METRIC_THRESHOLDS,
  buildAdjacency,
  buildActiveAdjacency,
  connectedComponents,
  findBridges,
  shortestPath,
  componentDiameter,
  classifyMetric,
  correlateAlerts,
  analyzeTopology,
  canonicalSnapshot,
  computeVersion
};
