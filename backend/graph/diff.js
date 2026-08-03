'use strict';

const { compareId, sortById, stableHashString } = require('./util');
const { connectedComponents, buildAdjacency, computeVersion } = require('./algorithms');

function diffDevices(prev, next) {
  const changes = [];
  const prevMap = new Map(prev.map(d => [d.id, d]));
  const nextMap = new Map(next.map(d => [d.id, d]));

  for (const d of next) {
    if (!prevMap.has(d.id)) {
      changes.push({ kind: 'device', type: 'added', id: d.id, after: d });
    } else {
      const old = prevMap.get(d.id);
      const props = ['hostname', 'ip', 'type', 'ports', 'subnet', 'x', 'y'];
      const propertyChanges = [];
      for (const p of props) {
        if (JSON.stringify(old[p]) !== JSON.stringify(d[p])) {
          propertyChanges.push({ property: p, before: old[p], after: d[p] });
        }
      }
      if (propertyChanges.length > 0) {
        changes.push({ kind: 'device', type: 'property_changed', id: d.id, changes: propertyChanges });
      }
    }
  }
  for (const d of prev) {
    if (!nextMap.has(d.id)) {
      changes.push({ kind: 'device', type: 'removed', id: d.id, before: d });
    }
  }
  return changes;
}

function diffLinks(prev, next) {
  const changes = [];
  const prevMap = new Map(prev.map(l => [l.id, l]));
  const nextMap = new Map(next.map(l => [l.id, l]));

  for (const l of next) {
    if (!prevMap.has(l.id)) {
      changes.push({ kind: 'link', type: 'added', id: l.id, after: l });
      continue;
    }
    const old = prevMap.get(l.id);
    const propertyChanges = [];
    for (const p of ['source', 'target', 'bandwidth']) {
      if (JSON.stringify(old[p]) !== JSON.stringify(l[p])) {
        propertyChanges.push({ property: p, before: old[p], after: l[p] });
      }
    }
    if (propertyChanges.length > 0) {
      changes.push({ kind: 'link', type: 'property_changed', id: l.id, changes: propertyChanges });
    }
    if (!!old.broken !== !!l.broken) {
      changes.push({
        kind: 'link',
        type: 'state_changed',
        id: l.id,
        before: { broken: !!old.broken },
        after: { broken: !!l.broken }
      });
    }
  }
  for (const l of prev) {
    if (!nextMap.has(l.id)) {
      changes.push({ kind: 'link', type: 'removed', id: l.id, before: l });
    }
  }
  return changes;
}

function diffMetrics(prev, next) {
  const changes = [];
  const thresholds = { utilization: { warning: 80, critical: 90 } };

  function levelOf(v) {
    if (v === undefined || v === null) return 'unknown';
    if (v >= thresholds.utilization.critical) return 'critical';
    if (v >= thresholds.utilization.warning) return 'warning';
    return 'normal';
  }

  function compareSection(section, kind, valueKey) {
    const prevSection = (prev && prev[section]) || {};
    const nextSection = (next && next[section]) || {};
    const keys = new Set([...Object.keys(prevSection), ...Object.keys(nextSection)]);
    for (const id of keys) {
      const before = prevSection[id];
      const after = nextSection[id];
      const beforeStatus = before ? before[valueKey] : undefined;
      const afterStatus = after ? after[valueKey] : undefined;

      if (!before && after) {
        changes.push({ kind, type: 'metric_added', id, metric: valueKey, after: afterStatus });
      } else if (before && !after) {
        changes.push({ kind, type: 'metric_removed', id, metric: valueKey, before: beforeStatus });
      } else if (beforeStatus !== afterStatus) {
        const beforeLevel = kind === 'link' ? levelOf(beforeStatus) : beforeStatus;
        const afterLevel = kind === 'link' ? levelOf(afterStatus) : afterStatus;
        const thresholdCrossed = kind === 'link' && beforeLevel !== afterLevel &&
          (afterLevel === 'warning' || afterLevel === 'critical');
        changes.push({
          kind,
          type: thresholdCrossed ? 'metric_threshold' : 'metric_changed',
          id,
          metric: valueKey,
          before: beforeStatus,
          after: afterStatus,
          beforeLevel,
          afterLevel
        });
      }
    }
  }

  compareSection('devices', 'device', 'status');
  compareSection('links', 'link', 'utilization');
  return changes;
}

function diffSnapshots(prevSnapshot, nextSnapshot) {
  const prev = {
    devices: sortById(prevSnapshot.devices || [], 'id'),
    links: sortById(prevSnapshot.links || [], 'id'),
    metrics: prevSnapshot.metrics || { devices: {}, links: {} },
    alerts: prevSnapshot.alerts || []
  };
  const next = {
    devices: sortById(nextSnapshot.devices || [], 'id'),
    links: sortById(nextSnapshot.links || [], 'id'),
    metrics: nextSnapshot.metrics || { devices: {}, links: {} },
    alerts: nextSnapshot.alerts || []
  };

  const changes = [
    ...diffDevices(prev.devices, next.devices),
    ...diffLinks(prev.links, next.links),
    ...diffMetrics(prev.metrics, next.metrics)
  ];

  const typeOrder = {
    added: 0,
    removed: 1,
    property_changed: 2,
    state_changed: 3,
    metric_added: 4,
    metric_removed: 5,
    metric_changed: 6,
    metric_threshold: 7
  };
  changes.sort((a, b) => {
    if (a.kind !== b.kind) return compareId(a.kind, b.kind);
    if (a.type !== b.type) return (typeOrder[a.type] ?? 99) - (typeOrder[b.type] ?? 99);
    return compareId(a.id, b.id);
  });

  const affectedNodeIds = collectAffectedNodes(changes, prev, next);
  const affectedComponentIds = identifyAffectedComponents(prev, next, changes, affectedNodeIds);

  return {
    previousVersion: computeVersion(prevSnapshot),
    nextVersion: computeVersion(nextSnapshot),
    changes,
    affectedNodeIds: sortById(Array.from(affectedNodeIds)),
    affectedComponentIds: sortById(Array.from(affectedComponentIds)),
    hasStructuralChange: changes.some(c =>
      c.kind === 'device' ||
      (c.kind === 'link' && (c.type === 'added' || c.type === 'removed' || c.type === 'state_changed'))
    )
  };
}

function collectAffectedNodes(changes, prev, next) {
  const nodeIds = new Set();
  const prevLinkMap = new Map(prev.links.map(l => [l.id, l]));
  const nextLinkMap = new Map(next.links.map(l => [l.id, l]));

  for (const change of changes) {
    if (change.kind === 'device') {
      nodeIds.add(change.id);
    } else if (change.kind === 'link') {
      const before = prevLinkMap.get(change.id) || (change.before && change.before.source ? change.before : null);
      const after = nextLinkMap.get(change.id) || (change.after && change.after.source ? change.after : null);
      if (before) {
        nodeIds.add(before.source);
        nodeIds.add(before.target);
      }
      if (after) {
        nodeIds.add(after.source);
        nodeIds.add(after.target);
      }
    }
  }
  return nodeIds;
}

function componentIdFor(nodes) {
  return 'cc-' + stableHashString(nodes.join('\u0000'));
}

function computeComponentIndex(snapshot) {
  const nodeIds = (snapshot.devices || []).map(d => d.id);
  const adj = buildAdjacency(nodeIds, snapshot.links || []);
  const components = connectedComponents(nodeIds, adj, true);
  const nodeToComponent = new Map();
  const componentIds = new Set();
  for (const nodes of components) {
    const id = componentIdFor(nodes);
    componentIds.add(id);
    for (const n of nodes) nodeToComponent.set(n, id);
  }
  return { nodeToComponent, componentIds };
}

function identifyAffectedComponents(prev, next, changes, seedNodes) {
  const affected = new Set();
  const structural = changes.some(c =>
    c.kind === 'device' ||
    (c.kind === 'link' && (c.type === 'added' || c.type === 'removed' || c.type === 'state_changed'))
  );

  if (!structural) {
    for (const change of changes) {
      if (change.kind === 'device') affected.add('metric:device:' + change.id);
      if (change.kind === 'link') affected.add('metric:link:' + change.id);
    }
    return affected;
  }

  const prevIndex = computeComponentIndex(prev);
  const nextIndex = computeComponentIndex(next);

  for (const nodeId of seedNodes) {
    if (prevIndex.nodeToComponent.has(nodeId)) affected.add(prevIndex.nodeToComponent.get(nodeId));
    if (nextIndex.nodeToComponent.has(nodeId)) affected.add(nextIndex.nodeToComponent.get(nodeId));
  }

  for (const change of changes) {
    if (change.kind === 'link') {
      const linkId = change.id;
      const prevLink = (prev.links || []).find(l => l.id === linkId);
      const nextLink = (next.links || []).find(l => l.id === linkId);
      for (const lk of [prevLink, nextLink]) {
        if (!lk) continue;
        if (prevIndex.nodeToComponent.has(lk.source)) affected.add(prevIndex.nodeToComponent.get(lk.source));
        if (nextIndex.nodeToComponent.has(lk.source)) affected.add(nextIndex.nodeToComponent.get(lk.source));
      }
    }
  }
  return affected;
}

function incrementalAnalyze(prevAnalysis, prevSnapshot, nextSnapshot) {
  const diff = diffSnapshots(prevSnapshot, nextSnapshot);
  const nextAnalysis = require('./algorithms').analyzeTopology(nextSnapshot, {});
  return {
    analysis: nextAnalysis,
    diff,
    recomputedComponentIds: diff.affectedComponentIds,
    reusedComponentCount: Math.max(0, nextAnalysis.components.length - diff.affectedComponentIds.length),
    isIncremental: diff.hasStructuralChange
  };
}

module.exports = {
  diffSnapshots,
  incrementalAnalyze,
  collectAffectedNodes,
  identifyAffectedComponents
};
