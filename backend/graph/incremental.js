'use strict';

const { compareIds, sortStringArray } = require('./sort');
const {
  buildAdjacency,
  findConnectedComponents,
  findBridges,
  findCriticalPaths,
  findAlertCorrelations
} = require('./algorithms');
const { normalizeSnapshot, DEFAULT_PARAMS } = require('./analyzer');
const { computeVersion, computeParamsKey } = require('./version');

function diffDevices(oldDevices, newDevices) {
  const oldMap = new Map(oldDevices.map(d => [d.id, d]));
  const newMap = new Map(newDevices.map(d => [d.id, d]));

  const added = [];
  const removed = [];
  const attributeChanged = [];
  const statusChanged = [];

  for (const [id, newDev] of newMap) {
    if (!oldMap.has(id)) {
      added.push(newDev);
      continue;
    }
    const oldDev = oldMap.get(id);
    const attrChanges = {};
    let hasAttrChange = false;
    let hasStatusChange = false;

    const attrFields = ['hostname', 'ip', 'type', 'ports', 'subnet', 'x', 'y'];
    for (const field of attrFields) {
      if (oldDev[field] !== newDev[field]) {
        attrChanges[field] = { old: oldDev[field], new: newDev[field] };
        hasAttrChange = true;
      }
    }

    if ((oldDev.status || 'online') !== (newDev.status || 'online')) {
      hasStatusChange = true;
      statusChanged.push({
        id,
        oldStatus: oldDev.status || 'online',
        newStatus: newDev.status || 'online'
      });
    }

    if (hasAttrChange) {
      attributeChanged.push({ id, changes: attrChanges });
    }
  }

  for (const [id] of oldMap) {
    if (!newMap.has(id)) {
      removed.push(oldMap.get(id));
    }
  }

  added.sort((a, b) => compareIds(a.id, b.id));
  removed.sort((a, b) => compareIds(a.id, b.id));
  attributeChanged.sort((a, b) => compareIds(a.id, b.id));
  statusChanged.sort((a, b) => compareIds(a.id, b.id));

  return { added, removed, attributeChanged, statusChanged };
}

function diffLinks(oldLinks, newLinks) {
  const oldMap = new Map(oldLinks.map(l => [l.id, l]));
  const newMap = new Map(newLinks.map(l => [l.id, l]));

  const added = [];
  const removed = [];
  const attributeChanged = [];
  const statusChanged = [];

  for (const [id, newLink] of newMap) {
    if (!oldMap.has(id)) {
      added.push(newLink);
      continue;
    }
    const oldLink = oldMap.get(id);
    const attrChanges = {};
    let hasAttrChange = false;
    let hasStatusChange = false;

    const attrFields = ['source', 'target', 'bandwidth'];
    for (const field of attrFields) {
      if (oldLink[field] !== newLink[field]) {
        attrChanges[field] = { old: oldLink[field], new: newLink[field] };
        hasAttrChange = true;
      }
    }

    if (!!oldLink.broken !== !!newLink.broken) {
      hasStatusChange = true;
      statusChanged.push({
        id,
        oldBroken: !!oldLink.broken,
        newBroken: !!newLink.broken
      });
    }

    if (hasAttrChange) {
      attributeChanged.push({ id, changes: attrChanges });
    }
  }

  for (const [id] of oldMap) {
    if (!newMap.has(id)) {
      removed.push(oldMap.get(id));
    }
  }

  added.sort((a, b) => compareIds(a.id, b.id));
  removed.sort((a, b) => compareIds(a.id, b.id));
  attributeChanged.sort((a, b) => compareIds(a.id, b.id));
  statusChanged.sort((a, b) => compareIds(a.id, b.id));

  return { added, removed, attributeChanged, statusChanged };
}

function diffMetrics(oldMetrics, newMetrics, thresholds) {
  const threshold = thresholds || DEFAULT_PARAMS.thresholds;
  const thresholdCrossings = [];

  const allLinkIds = new Set([
    ...Object.keys(oldMetrics?.links || {}),
    ...Object.keys(newMetrics?.links || {})
  ]);

  for (const linkId of Array.from(allLinkIds).sort(compareIds)) {
    const oldM = oldMetrics?.links?.[linkId];
    const newM = newMetrics?.links?.[linkId];
    const oldUtil = oldM?.utilization;
    const newUtil = newM?.utilization;

    if (oldUtil === newUtil) continue;

    const oldBand = getThresholdBand(oldUtil, threshold);
    const newBand = getThresholdBand(newUtil, threshold);

    if (oldBand !== newBand) {
      thresholdCrossings.push({
        id: linkId,
        type: 'link',
        oldUtilization: oldUtil,
        newUtilization: newUtil,
        oldBand,
        newBand,
        crossed: oldBand < newBand ? 'up' : 'down'
      });
    }
  }

  const allDeviceIds = new Set([
    ...Object.keys(oldMetrics?.devices || {}),
    ...Object.keys(newMetrics?.devices || {})
  ]);

  for (const deviceId of Array.from(allDeviceIds).sort(compareIds)) {
    const oldM = oldMetrics?.devices?.[deviceId];
    const newM = newMetrics?.devices?.[deviceId];
    const oldStatus = oldM?.status || 'online';
    const newStatus = newM?.status || 'online';

    if (oldStatus !== newStatus) {
      thresholdCrossings.push({
        id: deviceId,
        type: 'device',
        oldStatus,
        newStatus,
        crossed: newStatus === 'offline' ? 'up' : 'down'
      });
    }
  }

  return thresholdCrossings;
}

function getThresholdBand(utilization, threshold) {
  if (utilization === undefined || utilization === null) return 0;
  if (utilization >= threshold.critical) return 3;
  if (utilization >= threshold.warning) return 2;
  if (utilization > 0) return 1;
  return 0;
}

function computeChangeSet(oldSnapshot, newSnapshot, params) {
  const oldNorm = normalizeSnapshot(oldSnapshot);
  const newNorm = normalizeSnapshot(newSnapshot);
  const thresholds = (params && params.thresholds) || DEFAULT_PARAMS.thresholds;

  const deviceDiffs = diffDevices(oldNorm.devices, newNorm.devices);
  const linkDiffs = diffLinks(oldNorm.links, newNorm.links);
  const metricCrossings = diffMetrics(oldNorm.metrics, newNorm.metrics, thresholds);

  const affectedNodeIds = new Set();

  for (const d of deviceDiffs.added) affectedNodeIds.add(d.id);
  for (const d of deviceDiffs.removed) affectedNodeIds.add(d.id);
  for (const d of deviceDiffs.attributeChanged) affectedNodeIds.add(d.id);
  for (const d of deviceDiffs.statusChanged) affectedNodeIds.add(d.id);

  const affectedEdgeIds = new Set();

  for (const l of linkDiffs.added) {
    affectedEdgeIds.add(l.id);
    affectedNodeIds.add(l.source);
    affectedNodeIds.add(l.target);
  }
  for (const l of linkDiffs.removed) {
    affectedEdgeIds.add(l.id);
    affectedNodeIds.add(l.source);
    affectedNodeIds.add(l.target);
  }
  for (const l of linkDiffs.attributeChanged) {
    affectedEdgeIds.add(l.id);
    const link = newNorm.links.find(x => x.id === l.id) || oldNorm.links.find(x => x.id === l.id);
    if (link) {
      affectedNodeIds.add(link.source);
      affectedNodeIds.add(link.target);
    }
  }
  for (const l of linkDiffs.statusChanged) {
    affectedEdgeIds.add(l.id);
    const link = newNorm.links.find(x => x.id === l.id) || oldNorm.links.find(x => x.id === l.id);
    if (link) {
      affectedNodeIds.add(link.source);
      affectedNodeIds.add(link.target);
    }
  }

  for (const mc of metricCrossings) {
    if (mc.type === 'link') {
      affectedEdgeIds.add(mc.id);
      const link = newNorm.links.find(l => l.id === mc.id) || oldNorm.links.find(l => l.id === mc.id);
      if (link) {
        affectedNodeIds.add(link.source);
        affectedNodeIds.add(link.target);
      }
    } else {
      affectedNodeIds.add(mc.id);
    }
  }

  const oldAdj = buildAdjacency(oldNorm.devices, oldNorm.links);
  const newAdj = buildAdjacency(newNorm.devices, newNorm.links);

  const oldComponents = findConnectedComponents(oldNorm.devices, oldNorm.links, oldAdj);
  const newComponents = findConnectedComponents(newNorm.devices, newNorm.links, newAdj);

  const oldCompByNode = new Map();
  for (const c of oldComponents) {
    for (const nid of c.nodeIds) oldCompByNode.set(nid, c.id);
  }
  const newCompByNode = new Map();
  for (const c of newComponents) {
    for (const nid of c.nodeIds) newCompByNode.set(nid, c.id);
  }

  const affectedComponentIds = new Set();
  for (const nid of affectedNodeIds) {
    if (oldCompByNode.has(nid)) affectedComponentIds.add(oldCompByNode.get(nid));
    if (newCompByNode.has(nid)) affectedComponentIds.add(newCompByNode.get(nid));
  }

  const oldCompMap = new Map(oldComponents.map(c => [c.id, c]));
  const newCompMap = new Map(newComponents.map(c => [c.id, c]));

  for (const nid of affectedNodeIds) {
    const oldC = oldCompByNode.get(nid);
    const newC = newCompByNode.get(nid);
    if (oldC && newCompMap.has(oldC) && oldC !== newCompByNode.get(nid)) {
      affectedComponentIds.add(oldC);
    }
  }

  for (const c of oldComponents) {
    if (!newCompMap.has(c.id)) {
      affectedComponentIds.add(c.id);
    }
  }
  for (const c of newComponents) {
    if (!oldCompMap.has(c.id)) {
      affectedComponentIds.add(c.id);
    }
  }

  for (const cid of affectedComponentIds) {
    const oldC = oldCompMap.get(cid);
    const newC = newCompMap.get(cid);
    if (oldC) for (const nid of oldC.nodeIds) affectedNodeIds.add(nid);
    if (newC) for (const nid of newC.nodeIds) affectedNodeIds.add(nid);
  }

  const hasStructuralChange =
    deviceDiffs.added.length > 0 ||
    deviceDiffs.removed.length > 0 ||
    deviceDiffs.attributeChanged.length > 0 ||
    deviceDiffs.statusChanged.length > 0 ||
    linkDiffs.added.length > 0 ||
    linkDiffs.removed.length > 0 ||
    linkDiffs.attributeChanged.length > 0 ||
    linkDiffs.statusChanged.length > 0;

  const hasMetricChange = metricCrossings.length > 0;

  return {
    devices: deviceDiffs,
    links: linkDiffs,
    metricCrossings,
    affectedNodeIds: sortStringArray(Array.from(affectedNodeIds)),
    affectedEdgeIds: sortStringArray(Array.from(affectedEdgeIds)),
    affectedComponentIds: sortStringArray(Array.from(affectedComponentIds)),
    hasStructuralChange,
    hasMetricChange,
    isEmpty: !hasStructuralChange && !hasMetricChange
  };
}

function incrementalAnalyze(previousAnalysis, rawNewSnapshot, rawParams) {
  const newSnapshot = normalizeSnapshot(rawNewSnapshot);
  const params = { ...DEFAULT_PARAMS, ...(rawParams || {}) };
  params.thresholds = { ...DEFAULT_PARAMS.thresholds, ...((rawParams && rawParams.thresholds) || {}) };

  const oldSnapshot = {
    devices: previousAnalysis.nodes,
    links: previousAnalysis.edges,
    metrics: {
      devices: {},
      links: {}
    }
  };

  for (const node of previousAnalysis.nodes) {
    oldSnapshot.metrics.devices[node.id] = { status: node.status };
  }
  if (previousAnalysis.params && previousAnalysis.params._linkMetrics) {
    oldSnapshot.metrics.links = previousAnalysis.params._linkMetrics;
  }

  const changeSet = computeChangeSet(oldSnapshot, rawNewSnapshot, params);

  if (changeSet.isEmpty) {
    return {
      ...previousAnalysis,
      changeSet,
      recomputedComponents: []
    };
  }

  const affectedCompSet = new Set(changeSet.affectedComponentIds);
  const affectedNodeSet = new Set(changeSet.affectedNodeIds);

  const retainedComponents = previousAnalysis.components.filter(c => !affectedCompSet.has(c.id));

  const sortedDevices = newSnapshot.devices.slice().sort((a, b) => compareIds(a.id, b.id));
  const sortedLinks = newSnapshot.links.slice().sort((a, b) => compareIds(a.id, b.id));
  const fullAdj = buildAdjacency(sortedDevices, sortedLinks);

  const affectedNodeList = sortedDevices.filter(d => affectedNodeSet.has(d.id));
  const affectedEdgeSet = new Set();
  for (const nid of affectedNodeSet) {
    const neighbors = fullAdj.get(nid) || [];
    for (const { edgeId } of neighbors) affectedEdgeSet.add(edgeId);
  }
  for (const eid of changeSet.affectedEdgeIds) affectedEdgeSet.add(eid);
  const affectedEdgeList = sortedLinks.filter(l => affectedEdgeSet.has(l.id));

  const affectedAdj = buildAdjacency(affectedNodeList, affectedEdgeList);
  const newAffectedComponents = findConnectedComponents(affectedNodeList, affectedEdgeList, affectedAdj);
  const affectedBridges = findBridges(affectedNodeList, affectedEdgeList, affectedAdj);

  const retainedEdgeIds = new Set();
  for (const c of retainedComponents) {
    for (const eid of c.edgeIds) {
      retainedEdgeIds.add(eid);
    }
  }

  const prevBridgeSet = new Set(previousAnalysis.bridges);
  const allBridges = [];
  for (const eid of prevBridgeSet) {
    if (retainedEdgeIds.has(eid)) allBridges.push(eid);
  }
  for (const bid of affectedBridges) allBridges.push(bid);
  allBridges.sort(compareIds);

  const mergedComponents = [...retainedComponents, ...newAffectedComponents];
  mergedComponents.sort((a, b) => compareIds(a.id, b.id));

  for (const c of mergedComponents) {
    c.nodeIds = sortStringArray(c.nodeIds);
    c.edgeIds = sortStringArray(c.edgeIds);
  }

  const bridgeSet = new Set(allBridges);
  const criticalPaths = findCriticalPaths(sortedDevices, sortedLinks, mergedComponents, fullAdj, allBridges);
  const alertCorrelations = findAlertCorrelations(
    sortedDevices, sortedLinks, mergedComponents, newSnapshot.metrics, params.thresholds
  );

  const nodeComponentMap = new Map();
  for (const c of mergedComponents) {
    for (const nid of c.nodeIds) {
      nodeComponentMap.set(nid, c.id);
    }
  }

  const nodes = sortedDevices.map(d => ({
    ...d,
    componentId: nodeComponentMap.get(d.id) || d.id,
    degree: (fullAdj.get(d.id) || []).length
  }));

  const edges = sortedLinks.map(l => ({
    ...l,
    isBridge: bridgeSet.has(l.id)
  }));

  const dataVersion = computeVersion(newSnapshot);
  const paramsKey = computeParamsKey(params);

  const result = {
    version: `${dataVersion}-${paramsKey}`,
    dataVersion,
    paramsKey,
    params,
    nodes,
    edges,
    components: mergedComponents,
    bridges: allBridges,
    criticalPaths,
    alertCorrelations,
    subnets: rawNewSnapshot.subnets || previousAnalysis.subnets || [],
    changeSet,
    recomputedComponents: newAffectedComponents.map(c => c.id).sort(compareIds)
  };

  return result;
}

module.exports = {
  diffDevices,
  diffLinks,
  diffMetrics,
  computeChangeSet,
  incrementalAnalyze,
  getThresholdBand
};
