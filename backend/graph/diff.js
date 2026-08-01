'use strict';

/**
 * Deterministic change set between two topology snapshots.
 *
 * Given a "before" and "after" snapshot, produce a stable, fully sorted list of
 * changes classifying each into one of:
 *   - device-added / device-removed / device-attr-changed / device-status-changed
 *   - link-added   / link-removed   / link-attr-changed   / link-status-changed
 *   - metric-threshold-crossed (utilization crossed the configured threshold in
 *     either direction)
 *
 * Rules that make the result deterministic and noise-free:
 *   - Output is sorted by (kind, id) using the natural id comparator.
 *   - Volatile timestamps are never compared, so advancing the sample clock
 *     without changing values yields NO change (no structural churn).
 *   - A metric value change that does not cross the threshold is reported ONLY
 *     as informational movement is suppressed: we emit metric-threshold-crossed
 *     exclusively when the crossing state flips. Pure jitter under the threshold
 *     therefore does not affect connectivity/bridge analysis.
 *
 * The set of affected connected-component ids is derived from the changes so
 * the analyzer can recompute only what changed.
 */

const { compareIds, sortIds } = require('./ordering');
const { DEVICE_ATTRS, LINK_ATTRS, normalizeMetric } = require('./version');
const { connectedComponents } = require('./model');

const DEFAULT_THRESHOLD = 80;

function indexById(items) {
  const map = new Map();
  for (const it of items || []) map.set(it.id, it);
  return map;
}

function attrDiff(before, after, attrs) {
  const changed = {};
  let any = false;
  for (const k of attrs) {
    const a = before[k] ?? null;
    const b = after[k] ?? null;
    if (a !== b) {
      changed[k] = { from: a, to: b };
      any = true;
    }
  }
  return any ? changed : null;
}

/**
 * @param {import('./version').NormalizedSnapshot} before
 * @param {import('./version').NormalizedSnapshot} after
 * @param {{utilizationThreshold?: number}} [params]
 */
function diffSnapshots(before, after, params = {}) {
  const threshold = params.utilizationThreshold ?? DEFAULT_THRESHOLD;
  const changes = [];
  const affectedDeviceIds = new Set();

  const beforeDevices = indexById(before.devices);
  const afterDevices = indexById(after.devices);
  const beforeLinks = indexById(before.links);
  const afterLinks = indexById(after.links);

  // ---- devices -------------------------------------------------------------
  for (const [id, dev] of afterDevices) {
    if (!beforeDevices.has(id)) {
      changes.push({ kind: 'device-added', id });
      affectedDeviceIds.add(id);
    } else {
      const prev = beforeDevices.get(id);
      const ad = attrDiff(prev, dev, DEVICE_ATTRS);
      if (ad) {
        changes.push({ kind: 'device-attr-changed', id, attrs: ad });
        affectedDeviceIds.add(id);
      }
      const prevStatus = before.deviceStatus?.[id]?.status ?? 'online';
      const nextStatus = after.deviceStatus?.[id]?.status ?? 'online';
      if (prevStatus !== nextStatus) {
        changes.push({ kind: 'device-status-changed', id, from: prevStatus, to: nextStatus });
        affectedDeviceIds.add(id);
      }
    }
  }
  for (const [id] of beforeDevices) {
    if (!afterDevices.has(id)) {
      changes.push({ kind: 'device-removed', id });
      affectedDeviceIds.add(id);
    }
  }

  // ---- links ---------------------------------------------------------------
  const attrOnly = LINK_ATTRS.filter((k) => k !== 'broken');
  for (const [id, link] of afterLinks) {
    if (!beforeLinks.has(id)) {
      changes.push({ kind: 'link-added', id });
      affectedDeviceIds.add(link.source);
      affectedDeviceIds.add(link.target);
    } else {
      const prev = beforeLinks.get(id);
      const ad = attrDiff(prev, link, attrOnly);
      if (ad) {
        changes.push({ kind: 'link-attr-changed', id, attrs: ad });
        affectedDeviceIds.add(link.source);
        affectedDeviceIds.add(link.target);
      }
      if (!!prev.broken !== !!link.broken) {
        changes.push({ kind: 'link-status-changed', id, from: !!prev.broken, to: !!link.broken });
        affectedDeviceIds.add(link.source);
        affectedDeviceIds.add(link.target);
      }
      // metric threshold crossing (value-based, timestamp-independent)
      const prevUtil = normalizeMetric(before.linkMetrics?.[id]?.utilization);
      const nextUtil = normalizeMetric(after.linkMetrics?.[id]?.utilization);
      const wasCrossed = prevUtil >= threshold;
      const nowCrossed = nextUtil >= threshold;
      if (wasCrossed !== nowCrossed) {
        changes.push({
          kind: 'metric-threshold-crossed',
          id,
          from: prevUtil,
          to: nextUtil,
          crossed: nowCrossed
        });
        // Overload correlation lives in the link's component.
        affectedDeviceIds.add(link.source);
        affectedDeviceIds.add(link.target);
      }
    }
  }
  for (const [id, link] of beforeLinks) {
    if (!afterLinks.has(id)) {
      changes.push({ kind: 'link-removed', id });
      affectedDeviceIds.add(link.source);
      affectedDeviceIds.add(link.target);
    }
  }

  // Order: primarily by kind (stable enum), then by id. This keeps the change
  // set byte-identical for identical logical transitions.
  const kindOrder = {
    'device-added': 0,
    'device-removed': 1,
    'device-attr-changed': 2,
    'device-status-changed': 3,
    'link-added': 4,
    'link-removed': 5,
    'link-attr-changed': 6,
    'link-status-changed': 7,
    'metric-threshold-crossed': 8
  };
  changes.sort((a, b) => {
    const ka = kindOrder[a.kind];
    const kb = kindOrder[b.kind];
    if (ka !== kb) return ka - kb;
    return compareIds(a.id, b.id);
  });

  // Map affected devices to the component ids they belong to, considering BOTH
  // snapshots: a device that moved between components must invalidate the old
  // and the new component. Removed devices only exist in `before`.
  const affectedComponents = affectedComponentIds(before, after, affectedDeviceIds);

  return {
    changes,
    affectedDeviceIds: sortIds([...affectedDeviceIds]),
    affectedComponentIds: affectedComponents,
    isEmpty: changes.length === 0
  };
}

/**
 * Resolve the union of component ids touched by the affected devices across the
 * two snapshots. Sorted by natural id.
 */
function affectedComponentIds(before, after, affectedDeviceIds) {
  const result = new Set();
  const beforeCC = connectedComponents(before).componentOf;
  const afterCC = connectedComponents(after).componentOf;
  for (const devId of affectedDeviceIds) {
    if (beforeCC.has(devId)) result.add(beforeCC.get(devId));
    if (afterCC.has(devId)) result.add(afterCC.get(devId));
  }
  return sortIds([...result]);
}

module.exports = {
  diffSnapshots,
  affectedComponentIds
};
