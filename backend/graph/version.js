'use strict';

const crypto = require('crypto');
const { canonicalJSONStringify, sortById } = require('./ordering');

/**
 * Versioning of a topology snapshot.
 *
 * A "version" is a content hash that is invariant under everything the graph
 * analysis does NOT care about. In particular it deliberately ignores volatile
 * timestamps (metric sample time, status lastChange, etc.): if only the sample
 * clock advances but every value is unchanged, the version must stay the same
 * so we never manufacture a structural change or a new cache generation.
 *
 * Two reads of the same database state therefore always produce the same
 * version string and, downstream, the same JSON ordering.
 */

/**
 * @typedef {Object} NormalizedSnapshot
 * @property {Array<Object>} devices     Device attribute records.
 * @property {Array<Object>} links       Link records (source/target/bandwidth/broken).
 * @property {Object<string,{status:string}>} deviceStatus  Device operational status by id.
 * @property {Object<string,{utilization:number}>} linkMetrics Link metric values by id.
 * @property {Object} thresholds         Metric thresholds that affect analysis.
 */

// Device attributes that are part of the identity of the topology. Coordinates
// (x/y) are layout hints only and never change analysis, but the frontend
// treats them as data, so they participate in the structural attribute hash of
// the topology payload but NOT in the analysis version (see below).
const DEVICE_ATTRS = ['hostname', 'ip', 'type', 'ports', 'subnet'];
const DEVICE_LAYOUT_ATTRS = ['x', 'y'];
const LINK_ATTRS = ['source', 'target', 'bandwidth', 'broken'];

function hashString(str) {
  return crypto.createHash('sha1').update(str).digest('hex');
}

/**
 * Build the canonical, timestamp-free structural view used for versioning and
 * per-node signatures. Everything here is sorted by stable ID and stripped of
 * volatile fields.
 *
 * @param {NormalizedSnapshot} snapshot
 * @param {{includeLayout?: boolean}} [opts]
 */
function structuralView(snapshot, opts = {}) {
  const includeLayout = opts.includeLayout !== false;
  const devices = sortById(snapshot.devices || []).map((d) => {
    const rec = { id: d.id };
    for (const k of DEVICE_ATTRS) rec[k] = d[k] ?? null;
    if (includeLayout) for (const k of DEVICE_LAYOUT_ATTRS) rec[k] = d[k] ?? null;
    rec.status = snapshot.deviceStatus?.[d.id]?.status ?? 'online';
    return rec;
  });

  const links = sortById(snapshot.links || []).map((l) => {
    const rec = { id: l.id };
    for (const k of LINK_ATTRS) rec[k] = l[k] ?? null;
    rec.broken = !!l.broken;
    // Metric VALUE participates (utilization), sample time does not.
    rec.utilization = normalizeMetric(snapshot.linkMetrics?.[l.id]?.utilization);
    return rec;
  });

  return {
    devices,
    links,
    thresholds: snapshot.thresholds || {}
  };
}

/**
 * Normalize a metric value so that meaningless float noise or missing values do
 * not create spurious version changes. Utilization is an integer percentage in
 * this system; we round defensively and coerce missing values to 0.
 */
function normalizeMetric(v) {
  if (v === undefined || v === null || Number.isNaN(v)) return 0;
  return Math.round(v);
}

/**
 * Compute the analysis version of a snapshot. Layout coordinates are excluded
 * because they never influence graph analysis, keeping the version stable when
 * only a node is dragged around the canvas.
 *
 * @param {NormalizedSnapshot} snapshot
 * @returns {string} hex digest
 */
function computeVersion(snapshot) {
  const view = structuralView(snapshot, { includeLayout: false });
  return hashString(canonicalJSONStringify(view));
}

/**
 * Per-node structural signature keyed by device id. Two snapshots whose node
 * signatures match for a given connected component are analysis-equivalent for
 * that component, which is what lets the analyzer reuse cached per-component
 * results. The signature covers the node's own analysis-relevant attributes,
 * its status, and every incident (non-timestamp) link fact.
 *
 * @param {NormalizedSnapshot} snapshot
 * @returns {Map<string,string>} deviceId -> signature hash
 */
function computeNodeSignatures(snapshot) {
  const incident = new Map();
  for (const d of snapshot.devices || []) incident.set(d.id, []);

  const links = sortById(snapshot.links || []);
  for (const l of links) {
    const rec = {
      id: l.id,
      source: l.source,
      target: l.target,
      bandwidth: l.bandwidth ?? null,
      broken: !!l.broken,
      utilization: normalizeMetric(snapshot.linkMetrics?.[l.id]?.utilization)
    };
    if (incident.has(l.source)) incident.get(l.source).push(rec);
    if (incident.has(l.target)) incident.get(l.target).push(rec);
  }

  const sigs = new Map();
  for (const d of sortById(snapshot.devices || [])) {
    const node = { id: d.id, status: snapshot.deviceStatus?.[d.id]?.status ?? 'online' };
    for (const k of DEVICE_ATTRS) node[k] = d[k] ?? null;
    const edges = incident.get(d.id) || [];
    // edges already appended in link-id order because links were pre-sorted.
    sigs.set(d.id, hashString(canonicalJSONStringify({ node, edges })));
  }
  return sigs;
}

module.exports = {
  computeVersion,
  computeNodeSignatures,
  structuralView,
  normalizeMetric,
  hashString,
  DEVICE_ATTRS,
  LINK_ATTRS
};
