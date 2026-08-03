'use strict';

const { compareId, sortById, stableHashString, stableStringify } = require('./util');
const {
  buildAdjacency,
  buildActiveAdjacency,
  shortestPath,
  connectedComponents,
  findBridges
} = require('./algorithms');

const CONFIDENCE = Object.freeze({
  high: 'high',
  medium: 'medium',
  low: 'low',
  unknown: 'unknown'
});

const EVIDENCE_WEIGHTS = Object.freeze({
  bridgeBroken: 0.45,
  structuralPartition: 0.25,
  earliestSustained: 0.15,
  downstreamPropagation: 0.15,
  directDeviceOffline: 0.35,
  gapCoLocated: 0.1
});

function buildIndex(snapshot, analysis) {
  const devices = sortById(snapshot.devices || [], 'id');
  const links = sortById(snapshot.links || [], 'id');
  const deviceMap = new Map(devices.map(d => [d.id, d]));
  const linkMap = new Map(links.map(l => [l.id, l]));
  const adj = buildAdjacency(devices.map(d => d.id), links);
  const activeAdj = buildActiveAdjacency(adj);

  const componentByNode = new Map();
  const componentByLink = new Map();
  const components = (analysis && analysis.components) || [];
  for (const component of components) {
    for (const nodeId of component.nodes || []) componentByNode.set(nodeId, component.id);
    for (const linkId of component.links || []) componentByLink.set(linkId, component.id);
  }

  const activeBridgeSet = new Set((analysis && analysis.bridges) || []);
  const fullAdj = buildAdjacency(devices.map(d => d.id), links.map(l => ({ ...l, broken: false })));
  const fullComponentLists = connectedComponents(devices.map(d => d.id), fullAdj, true);
  const fullBridgeSet = new Set();
  for (const nodes of fullComponentLists) {
    for (const b of findBridges(nodes, fullAdj)) fullBridgeSet.add(b);
  }

  return {
    devices,
    links,
    deviceMap,
    linkMap,
    adj,
    activeAdj,
    componentByNode,
    componentByLink,
    bridgeSet: fullBridgeSet,
    activeBridgeSet,
    components
  };
}

function eventTimeMs(event) {
  if (event.start !== undefined && event.start !== null) return Number(event.start);
  if (event.windowStart !== undefined && event.windowStart !== null) return Number(event.windowStart);
  if (event.time) return Date.parse(event.time);
  return null;
}

function collectEvidenceEvents(events) {
  const list = [];
  for (const e of events || []) {
    if (!e || !e.seriesId) continue;
    const t = eventTimeMs(e);
    if (t === null) continue;
    if (e.type === 'sustained' || e.type === 'gap' || e.type === 'jitter' || e.type === 'recovery') {
      list.push({
        id: e.id,
        seriesId: e.seriesId,
        type: e.type,
        severity: e.severity,
        start: t,
        componentId: e.componentId
      });
    }
  }
  list.sort((a, b) => (a.start - b.start) || compareId(a.seriesId, b.seriesId) || compareId(a.type, b.type));
  return list;
}

function collectStructuralChanges(changes) {
  const brokenLinks = new Set();
  const restoredLinks = new Set();
  const offlineDevices = new Set();
  const onlineDevices = new Set();
  for (const c of changes || []) {
    if (c.kind === 'link' && c.type === 'state_changed') {
      if (c.after && c.after.broken) brokenLinks.add(c.id);
      if (c.before && c.before.broken) restoredLinks.add(c.id);
    }
    if (c.kind === 'device' && c.type === 'metric_changed' && c.metric === 'status') {
      if (c.after === 'offline') offlineDevices.add(c.id);
      if (c.after === 'online' && c.before === 'offline') onlineDevices.add(c.id);
    }
  }
  return { brokenLinks, restoredLinks, offlineDevices, onlineDevices };
}

function reachableFrom(activeAdj, start) {
  const visited = new Set([start]);
  const queue = [start];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head++];
    for (const edge of activeAdj.get(node) || []) {
      if (!visited.has(edge.nodeId)) {
        visited.add(edge.nodeId);
        queue.push(edge.nodeId);
      }
    }
  }
  return visited;
}

function findDownstreamImpacted(index, candidateLink, evidenceEvents) {
  if (!candidateLink || !candidateLink.broken) return { nodes: [], links: [], events: [] };
  const source = candidateLink.source;
  const activeWithoutLink = new Map();
  for (const [node, neighbors] of index.activeAdj) {
    activeWithoutLink.set(node, neighbors.filter(e => e.linkId !== candidateLink.id));
  }
  const reachable = reachableFrom(activeWithoutLink, source);
  const impactedNodes = new Set();
  for (const node of index.deviceMap.keys()) {
    if (!reachable.has(node)) impactedNodes.add(node);
  }
  impactedNodes.delete(source);
  const impactedEvents = [];
  for (const e of evidenceEvents) {
    if (impactedNodes.has(e.seriesId)) impactedEvents.push(e);
  }
  return {
    nodes: sortById(Array.from(impactedNodes)),
    links: [],
    events: impactedEvents
  };
}

function evidencePathFor(index, candidate, evidenceEvents) {
  const path = [];
  if (candidate.kind === 'link') {
    const link = index.linkMap.get(candidate.id);
    if (!link) return path;
    path.push({
      linkId: link.id,
      source: link.source,
      target: link.target,
      isBridge: index.bridgeSet.has(link.id),
      broken: link.broken === true
    });
  }
  return path;
}

function scoreCandidate(index, candidate, evidenceEvents, structural) {
  const reasons = [];
  const evidencePath = [];
  let score = 0;
  let severityRank = 0;

  if (candidate.kind === 'link') {
    const link = index.linkMap.get(candidate.id);
    if (!link) return null;
    evidencePath.push(...evidencePathFor(index, candidate, evidenceEvents));

    if (index.bridgeSet.has(link.id)) {
      if (link.broken || structural.brokenLinks.has(link.id)) {
        score += EVIDENCE_WEIGHTS.bridgeBroken;
        reasons.push({ type: 'bridge_broken', weight: EVIDENCE_WEIGHTS.bridgeBroken, detail: 'bridge link is broken, removing connectivity' });
      }
    }

    const compBefore = index.componentByLink.get(link.id);
    if (link.broken && compBefore) {
      score += EVIDENCE_WEIGHTS.structuralPartition;
      reasons.push({ type: 'structural_partition', weight: EVIDENCE_WEIGHTS.structuralPartition, detail: 'broken link partitions component ' + compBefore });
    }

    const linkEvents = evidenceEvents.filter(e => e.seriesId === link.id);
    const sustained = linkEvents.find(e => e.type === 'sustained');
    if (sustained) {
      const allStarts = evidenceEvents.map(e => e.start).filter(t => t !== null);
      const earliest = allStarts.length ? Math.min(...allStarts) : sustained.start;
      if (sustained.start <= earliest) {
        score += EVIDENCE_WEIGHTS.earliestSustained;
        reasons.push({ type: 'earliest_sustained', weight: EVIDENCE_WEIGHTS.earliestSustained, detail: 'sustained threshold event is among the earliest evidence', time: sustained.start });
      }
      severityRank = Math.max(severityRank, sustained.severity === 'critical' ? 2 : sustained.severity === 'warning' ? 1 : 0);
    }
    const gap = linkEvents.find(e => e.type === 'gap');
    if (gap) {
      score += EVIDENCE_WEIGHTS.gapCoLocated;
      reasons.push({ type: 'gap_colocated', weight: EVIDENCE_WEIGHTS.gapCoLocated, detail: 'metric gap co-located on candidate link' });
    }

    const propagation = findDownstreamImpacted(index, link, evidenceEvents);
    if (propagation.events.length > 0) {
      score += EVIDENCE_WEIGHTS.downstreamPropagation;
      reasons.push({
        type: 'downstream_propagation',
        weight: EVIDENCE_WEIGHTS.downstreamPropagation,
        detail: 'broken bridge isolates downstream nodes showing symptoms',
        impactedNodeCount: propagation.nodes.length,
        impactedEventCount: propagation.events.length,
        impactedNodes: propagation.nodes
      });
    }

    return {
      candidate: { kind: 'link', id: link.id, source: link.source, target: link.target },
      score: Math.round(score * 1000) / 1000,
      confidence: scoreToConfidence(score),
      severity: rankToSeverity(severityRank),
      evidencePath,
      reasons,
      propagation,
      excluded: false
    };
  }

  if (candidate.kind === 'device') {
    const device = index.deviceMap.get(candidate.id);
    if (!device) return null;
    if (structural.offlineDevices.has(device.id)) {
      score += EVIDENCE_WEIGHTS.directDeviceOffline;
      reasons.push({ type: 'device_offline', weight: EVIDENCE_WEIGHTS.directDeviceOffline, detail: 'device directly reported offline' });
      severityRank = Math.max(severityRank, 2);
    }
    const deviceEvents = evidenceEvents.filter(e => e.seriesId === device.id);
    const sustained = deviceEvents.find(e => e.type === 'sustained');
    if (sustained) {
      score += EVIDENCE_WEIGHTS.earliestSustained;
      reasons.push({ type: 'earliest_sustained', weight: EVIDENCE_WEIGHTS.earliestSustained, detail: 'device shows sustained metric anomaly', time: sustained.start });
    }
    return {
      candidate: { kind: 'device', id: device.id, hostname: device.hostname },
      score: Math.round(score * 1000) / 1000,
      confidence: scoreToConfidence(score),
      severity: rankToSeverity(severityRank),
      evidencePath: [],
      reasons,
      propagation: { nodes: [], links: [], events: [] },
      excluded: false
    };
  }
  return null;
}

function scoreToConfidence(score) {
  if (score >= 0.6) return CONFIDENCE.high;
  if (score >= 0.3) return CONFIDENCE.medium;
  if (score > 0) return CONFIDENCE.low;
  return CONFIDENCE.unknown;
}

function rankToSeverity(rank) {
  if (rank >= 2) return 'critical';
  if (rank === 1) return 'warning';
  return 'info';
}

function generateCandidates(index, evidenceEvents, structural) {
  const candidateIds = new Set();
  for (const linkId of structural.brokenLinks) {
    if (index.linkMap.has(linkId)) candidateIds.add('link:' + linkId);
  }
  for (const event of evidenceEvents) {
    if (index.linkMap.has(event.seriesId)) candidateIds.add('link:' + event.seriesId);
    if (index.deviceMap.has(event.seriesId)) candidateIds.add('device:' + event.seriesId);
  }
  for (const deviceId of structural.offlineDevices) {
    if (index.deviceMap.has(deviceId)) candidateIds.add('device:' + deviceId);
  }

  const scored = [];
  const excluded = [];
  for (const key of candidateIds) {
    const [kind, id] = key.split(':');
    const result = scoreCandidate(index, { kind, id }, evidenceEvents, structural);
    if (!result) continue;
    if (result.confidence === CONFIDENCE.unknown) {
      excluded.push({
        candidate: result.candidate,
        reason: 'no_supporting_evidence',
        detail: 'candidate had no structural or metric evidence'
      });
    } else {
      scored.push(result);
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.severity !== b.severity) {
      const rank = { critical: 0, warning: 1, info: 2 };
      return rank[a.severity] - rank[b.severity];
    }
    return compareId(a.candidate.id, b.candidate.id);
  });

  excluded.sort((a, b) => compareId(a.candidate.id, b.candidate.id));
  return { candidates: scored, excluded };
}

function correlateRootCause(snapshot, analysis, windowEvents, changes) {
  const index = buildIndex(snapshot, analysis);
  const evidenceEvents = collectEvidenceEvents(windowEvents);
  const structural = collectStructuralChanges(changes);

  const { candidates, excluded } = generateCandidates(index, evidenceEvents, structural);

  let primaryRootCause = null;
  if (candidates.length > 0) {
    primaryRootCause = candidates[0];
  }

  const grouped = groupByRootCause(candidates, evidenceEvents);

  return {
    primaryRootCause,
    candidates,
    excludedCandidates: excluded,
    concurrentRootCauses: grouped.filter(g => g.isIndependent),
    impactedGroups: grouped,
    evidenceEventCount: evidenceEvents.length,
    unknown: candidates.length === 0
  };
}

function groupByRootCause(candidates, evidenceEvents) {
  if (candidates.length === 0) return [];
  const threshold = candidates[0].score * 0.8;
  const groups = [];
  for (const c of candidates) {
    groups.push({
      rootCause: c.candidate,
      score: c.score,
      confidence: c.confidence,
      isIndependent: c.score >= threshold,
      impactedEventIds: c.propagation.events.map(e => e.id),
      impactedNodes: c.propagation.nodes
    });
  }
  return groups;
}

function propagationFor(snapshot, analysis, candidateId) {
  const index = buildIndex(snapshot, analysis);
  const link = index.linkMap.get(candidateId);
  if (!link) return { nodes: [], links: [], events: [] };
  const activeWithoutLink = new Map();
  for (const [node, neighbors] of index.activeAdj) {
    activeWithoutLink.set(node, neighbors.filter(e => e.linkId !== candidateId));
  }
  const reachable = reachableFrom(activeWithoutLink, link.source);
  const impacted = [];
  for (const node of index.deviceMap.keys()) {
    if (!reachable.has(node)) impacted.push(node);
  }
  return {
    rootCause: { kind: 'link', id: link.id },
    impactedNodes: sortById(impacted.filter(n => n !== link.source)),
    evidencePath: [{ linkId: link.id, source: link.source, target: link.target }]
  };
}

function correlationId(input) {
  return 'rc-' + stableHashString(stableStringify(input));
}

module.exports = {
  CONFIDENCE,
  EVIDENCE_WEIGHTS,
  correlateRootCause,
  propagationFor,
  correlationId,
  buildIndex,
  collectEvidenceEvents,
  collectStructuralChanges,
  scoreCandidate,
  generateCandidates
};
