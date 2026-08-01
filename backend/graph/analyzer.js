'use strict';

/**
 * Topology analyzer: the single entry point the application uses for graph
 * analysis. It layers three deterministic caches on top of the pure model:
 *
 *   1. Per-connected-component cache, keyed by a content SIGNATURE.
 *      This is what makes "only recompute affected components" true: an
 *      unaffected component keeps the same signature across a write and its
 *      analysis is reused verbatim. A changed component gets a new signature and
 *      is recomputed. Correctness never depends on the cache — a cold cache and
 *      a warm cache produce byte-identical results.
 *
 *   2. Per-version result cache, keyed by (dataVersion + analysisParams).
 *      Repeated analysis of the same database state returns the same object and
 *      therefore the same JSON ordering.
 *
 *   3. In-flight coalescing, keyed by the same version+params: concurrent
 *      computations of one version share a single Promise.
 *
 * Because every layer is content-addressed, the cache is a pure performance
 * optimization: dropping it and rebuilding from the database yields identical
 * output. That invariant is asserted directly by the test-suite.
 */

const model = require('./model');
const { diffSnapshots } = require('./diff');
const { computeVersion, computeNodeSignatures, hashString } = require('./version');
const { canonicalJSONStringify, compareIds, sortIds, sortById } = require('./ordering');

const DEFAULT_LIMITS = Object.freeze({
  maxComponentEntries: 20000,
  maxResultEntries: 64
});

class TopologyAnalyzer {
  constructor(options = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    /** @type {Map<string, Object>} signature -> per-component analysis */
    this.componentCache = new Map();
    /** @type {Map<string, Object>} version|params -> full result */
    this.resultCache = new Map();
    /** @type {Map<string, Promise<Object>>} in-flight computations */
    this.inflight = new Map();
    this.stats = { componentHits: 0, componentMisses: 0, resultHits: 0, coalesced: 0 };
  }

  _paramsKey(params) {
    const p = { ...model.DEFAULT_PARAMS, ...(params || {}) };
    return canonicalJSONStringify(p);
  }

  _cacheKey(version, params) {
    return `${version}::${this._paramsKey(params)}`;
  }

  /**
   * Synchronous full analysis with per-component reuse. Deterministic and pure
   * with respect to the snapshot content.
   *
   * @param {import('./version').NormalizedSnapshot} snapshot
   * @param {Object} [params]
   * @returns {Object} analysis result with a `version` field.
   */
  analyze(snapshot, params) {
    const p = { ...model.DEFAULT_PARAMS, ...(params || {}) };
    const version = computeVersion(snapshot);
    const key = this._cacheKey(version, p);

    const cached = this.resultCache.get(key);
    if (cached) {
      this.stats.resultHits++;
      return cached;
    }

    const result = this._computeCombined(snapshot, p, version);
    this._storeResult(key, result);
    return result;
  }

  /**
   * Async wrapper that coalesces concurrent computations of the same
   * version+params into one shared Promise. Multiple callers racing on an
   * identical database version do the work exactly once.
   */
  async analyzeAsync(snapshot, params) {
    const p = { ...model.DEFAULT_PARAMS, ...(params || {}) };
    const version = computeVersion(snapshot);
    const key = this._cacheKey(version, p);

    const cached = this.resultCache.get(key);
    if (cached) {
      this.stats.resultHits++;
      return cached;
    }
    if (this.inflight.has(key)) {
      this.stats.coalesced++;
      return this.inflight.get(key);
    }

    const promise = Promise.resolve().then(() => {
      const result = this._computeCombined(snapshot, p, version);
      this._storeResult(key, result);
      return result;
    }).finally(() => {
      this.inflight.delete(key);
    });

    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * Deterministic incremental analysis. Computes the change set relative to a
   * previous snapshot, recomputes only the affected connected components (all
   * unaffected components are served from the per-component cache), and returns
   * the full result alongside the change set and the ids that were recomputed.
   *
   * The returned `result` is identical to a from-scratch analyze() of the new
   * snapshot; incrementality is a performance property only.
   *
   * @param {import('./version').NormalizedSnapshot} prevSnapshot
   * @param {import('./version').NormalizedSnapshot} nextSnapshot
   * @param {Object} [params]
   */
  analyzeIncremental(prevSnapshot, nextSnapshot, params) {
    const p = { ...model.DEFAULT_PARAMS, ...(params || {}) };
    const changeSet = diffSnapshots(prevSnapshot, nextSnapshot, p);

    if (changeSet.isEmpty) {
      // Nothing changed (including sample-time-only metric updates): reuse the
      // previous version's result. Recompute if it was never cached.
      const version = computeVersion(nextSnapshot);
      const key = this._cacheKey(version, p);
      const prior = this.resultCache.get(key) || this.analyze(nextSnapshot, p);
      return { result: prior, changeSet, recomputedComponentIds: [] };
    }

    const before = this._componentSignatureSet(prevSnapshot);
    const result = this.analyze(nextSnapshot, p);
    const after = this._componentSignatureSet(nextSnapshot);

    // Components whose signature is new in `after` are exactly those recomputed.
    const recomputed = [];
    for (const [compId, sig] of after.byId) {
      if (before.signatures.get(compId) !== sig) recomputed.push(compId);
    }
    return {
      result,
      changeSet,
      recomputedComponentIds: sortIds(recomputed)
    };
  }

  /**
   * Explicitly evict the cached analyses of the given components (computed from
   * the supplied snapshot) plus any per-version result entries. Used on device/
   * link writes so that only the affected components lose their cached state;
   * unaffected component signatures remain warm.
   *
   * @param {import('./version').NormalizedSnapshot} snapshot snapshot the
   *   affected ids refer to (typically the pre-write state).
   * @param {string[]} componentIds
   */
  invalidateComponents(snapshot, componentIds) {
    if (componentIds && componentIds.length) {
      const { bySignature } = this._componentSignatureSet(snapshot);
      for (const compId of componentIds) {
        const sig = bySignature.get(compId);
        if (sig) this.componentCache.delete(sig);
      }
    }
    // Result entries are version-scoped; a write changes the version, so prior
    // entries can never be reused and are cleared to bound memory.
    this.resultCache.clear();
  }

  clear() {
    this.componentCache.clear();
    this.resultCache.clear();
    this.inflight.clear();
  }

  // --- internals ------------------------------------------------------------

  /**
   * Compute the full result by analyzing each connected component (with caching)
   * and combining the pieces. Combining re-sorts every list so the output is
   * byte-identical to model.analyze() over the whole snapshot.
   */
  _computeCombined(snapshot, params, version) {
    const { components } = model.connectedComponents(snapshot);
    const sigs = computeNodeSignatures(snapshot);

    const perComponent = components.map((comp) => {
      const signature = this._componentSignature(comp, sigs, params);
      const hit = this.componentCache.get(signature);
      if (hit) {
        this.stats.componentHits++;
        return hit;
      }
      this.stats.componentMisses++;
      const sub = sliceSnapshot(snapshot, comp.deviceIds);
      const analysis = model.analyze(sub, params);
      const entry = { componentId: comp.id, signature, analysis };
      this._storeComponent(signature, entry);
      return entry;
    });

    return combine(snapshot, components, perComponent, params, version);
  }

  _componentSignature(comp, nodeSigs, params) {
    const parts = comp.deviceIds.map((id) => nodeSigs.get(id));
    return hashString(canonicalJSONStringify({ params, members: comp.deviceIds, parts }));
  }

  /** Map componentId -> signature and signature-set for a snapshot. */
  _componentSignatureSet(snapshot) {
    const { components } = model.connectedComponents(snapshot);
    const sigs = computeNodeSignatures(snapshot);
    const p = model.DEFAULT_PARAMS;
    const byId = new Map();
    const bySignature = new Map();
    const signatures = new Map();
    for (const comp of components) {
      const sig = this._componentSignature(comp, sigs, p);
      byId.set(comp.id, sig);
      bySignature.set(comp.id, sig);
      signatures.set(comp.id, sig);
    }
    return { byId, bySignature, signatures };
  }

  _storeComponent(signature, entry) {
    this.componentCache.set(signature, entry);
    if (this.componentCache.size > this.limits.maxComponentEntries) {
      const oldest = this.componentCache.keys().next().value;
      this.componentCache.delete(oldest);
    }
  }

  _storeResult(key, result) {
    this.resultCache.set(key, result);
    if (this.resultCache.size > this.limits.maxResultEntries) {
      const oldest = this.resultCache.keys().next().value;
      this.resultCache.delete(oldest);
    }
  }
}

/**
 * Slice a snapshot down to the given device ids and every link whose endpoints
 * are both inside the set. For a connected component that is exactly the set of
 * active + broken links incident to the members (broken links never cross into
 * another active component; a broken link to an outside node is dropped, which
 * is correct because it carries no connectivity).
 */
function sliceSnapshot(snapshot, deviceIds) {
  const idSet = new Set(deviceIds);
  const devices = (snapshot.devices || []).filter((d) => idSet.has(d.id));
  const links = (snapshot.links || []).filter(
    (l) => idSet.has(l.source) && idSet.has(l.target)
  );
  const deviceStatus = {};
  for (const id of deviceIds) {
    if (snapshot.deviceStatus && snapshot.deviceStatus[id]) {
      deviceStatus[id] = snapshot.deviceStatus[id];
    }
  }
  const linkMetrics = {};
  for (const l of links) {
    if (snapshot.linkMetrics && snapshot.linkMetrics[l.id]) {
      linkMetrics[l.id] = snapshot.linkMetrics[l.id];
    }
  }
  return { devices, links, deviceStatus, linkMetrics, thresholds: snapshot.thresholds };
}

/**
 * Combine per-component analyses into the global result. Partition correlations
 * are (re)derived here because they depend on the global set of components, not
 * on any single component.
 */
function combine(snapshot, components, perComponent, params, version) {
  const nodes = [];
  const edges = [];
  const bridges = [];
  const articulationPoints = [];
  const criticalPaths = [];
  const isolatedDevices = [];
  const perComponentCorrelations = [];

  for (const { analysis } of perComponent) {
    nodes.push(...analysis.nodes);
    edges.push(...analysis.edges);
    bridges.push(...analysis.bridges);
    articulationPoints.push(...analysis.articulationPoints);
    criticalPaths.push(...analysis.criticalPaths);
    isolatedDevices.push(...analysis.isolatedDevices);
    // Per-component sub-analysis never emits partitions (single component); it
    // only emits device-down / link-overload, which we keep.
    for (const c of analysis.alertCorrelations) {
      if (c.type !== 'partition') perComponentCorrelations.push(c);
    }
  }

  // Global partition correlations from the whole component set.
  const partitionCorrelations = model.correlateAlerts(
    snapshot,
    components,
    componentOfFrom(components),
    params.utilizationThreshold
  ).filter((c) => c.type === 'partition');

  const alertCorrelations = [...partitionCorrelations, ...perComponentCorrelations]
    .sort((a, b) => compareIds(a.id, b.id));

  return {
    version,
    params: { ...params },
    nodes: sortById(nodes),
    edges: sortById(edges),
    components,
    bridges: sortIds(bridges),
    articulationPoints: sortIds(articulationPoints),
    criticalPaths: criticalPaths.sort((a, b) => compareIds(a.id, b.id)),
    isolatedDevices: sortIds(isolatedDevices),
    alertCorrelations
  };
}

function componentOfFrom(components) {
  const map = new Map();
  for (const comp of components) {
    for (const id of comp.deviceIds) map.set(id, comp.id);
  }
  return map;
}

module.exports = {
  TopologyAnalyzer,
  sliceSnapshot
};
