'use strict';

const { computeVersion, computeParamsKey, stableStringify } = require('./version');
const { sortNodes, sortEdges, sortComponents, sortStringArray, compareIds } = require('./sort');
const {
  buildAdjacency,
  findConnectedComponents,
  findBridges,
  findShortestPath,
  findCriticalPaths,
  findAlertCorrelations
} = require('./algorithms');

const DEFAULT_PARAMS = {
  thresholds: {
    warning: 80,
    critical: 90
  }
};

function normalizeSnapshot(raw) {
  const devices = (raw.devices || []).map(d => ({
    id: d.id,
    hostname: d.hostname || '',
    ip: d.ip || '',
    type: d.type || 'terminal',
    ports: d.ports || 1,
    subnet: d.subnet || '',
    x: d.x || 0,
    y: d.y || 0,
    status: d.status || 'online'
  }));

  const links = (raw.links || []).map(l => ({
    id: l.id,
    source: l.source,
    target: l.target,
    bandwidth: l.bandwidth || 100,
    broken: !!l.broken
  }));

  const metrics = {
    devices: {},
    links: {}
  };

  if (raw.metrics) {
    if (raw.metrics.devices) {
      for (const [id, m] of Object.entries(raw.metrics.devices)) {
        metrics.devices[id] = {
          status: m.status || 'online'
        };
      }
    }
    if (raw.metrics.links) {
      for (const [id, m] of Object.entries(raw.metrics.links)) {
        metrics.links[id] = {
          utilization: typeof m.utilization === 'number' ? m.utilization : 0
        };
      }
    }
  }

  return { devices, links, metrics };
}

function analyzeTopology(rawSnapshot, rawParams) {
  const snapshot = normalizeSnapshot(rawSnapshot);
  const params = { ...DEFAULT_PARAMS, ...(rawParams || {}) };
  params.thresholds = { ...DEFAULT_PARAMS.thresholds, ...((rawParams && rawParams.thresholds) || {}) };

  const dataVersion = computeVersion(snapshot);
  const paramsKey = computeParamsKey(params);

  const sortedDevices = sortNodes(snapshot.devices);
  const sortedLinks = sortEdges(snapshot.links);

  const adj = buildAdjacency(sortedDevices, sortedLinks);
  const components = findConnectedComponents(sortedDevices, sortedLinks, adj);
  const bridgeIds = findBridges(sortedDevices, sortedLinks, adj);
  const criticalPaths = findCriticalPaths(sortedDevices, sortedLinks, components, adj, bridgeIds);
  const alertCorrelations = findAlertCorrelations(
    sortedDevices, sortedLinks, components, snapshot.metrics, params.thresholds
  );

  const bridgeSet = new Set(bridgeIds);
  const edges = sortedLinks.map(l => ({
    ...l,
    isBridge: bridgeSet.has(l.id)
  }));

  const componentMap = new Map();
  for (const c of components) {
    componentMap.set(c.id, c);
  }

  const nodeComponentMap = new Map();
  for (const c of components) {
    for (const nid of c.nodeIds) {
      nodeComponentMap.set(nid, c.id);
    }
  }

  const nodes = sortedDevices.map(d => ({
    ...d,
    componentId: nodeComponentMap.get(d.id) || d.id,
    degree: (adj.get(d.id) || []).length
  }));

  const result = {
    version: `${dataVersion}-${paramsKey}`,
    dataVersion,
    paramsKey,
    params,
    nodes,
    edges,
    components: components.map(c => ({
      ...c,
      nodeIds: sortStringArray(c.nodeIds),
      edgeIds: sortStringArray(c.edgeIds)
    })),
    bridges: bridgeIds,
    criticalPaths,
    alertCorrelations,
    subnets: rawSnapshot.subnets || []
  };

  return result;
}

function tracePath(analysis, sourceId, targetId) {
  const path = findShortestPath(analysis.nodes, analysis.edges, sourceId, targetId);
  return path;
}

function getPartitions(analysis) {
  return analysis.components.map(c => ({
    id: c.id,
    devices: c.nodeIds,
    size: c.size,
    edgeIds: c.edgeIds
  }));
}

function toTopologyResponse(analysis) {
  return {
    version: analysis.version,
    devices: analysis.nodes.map(n => ({
      id: n.id,
      hostname: n.hostname,
      ip: n.ip,
      type: n.type,
      ports: n.ports,
      subnet: n.subnet,
      x: n.x,
      y: n.y,
      status: { status: n.status }
    })),
    links: analysis.edges.map(e => ({
      id: e.id,
      source: e.source,
      target: e.target,
      bandwidth: e.bandwidth,
      broken: e.broken,
      status: {
        utilization: analysis?.params?._linkMetrics?.[e.id]?.utilization ?? 0
      },
      isBridge: e.isBridge
    })),
    subnets: analysis.subnets,
    components: analysis.components,
    bridges: analysis.bridges,
    criticalPaths: analysis.criticalPaths,
    alertCorrelations: analysis.alertCorrelations
  };
}

module.exports = {
  DEFAULT_PARAMS,
  normalizeSnapshot,
  analyzeTopology,
  tracePath,
  getPartitions,
  toTopologyResponse
};
