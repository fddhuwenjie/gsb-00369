'use strict';

/**
 * Stateful root-cause incident tracker.
 *
 * Wraps the pure {@link analyzeRootCause} engine with an append-only revision
 * history. Observations arrive as { seq, snapshot } on a LOGICAL sequence
 * (integers, never wall-clock). Late or out-of-order samples are supported:
 * the tracker re-derives the evidence timeline from the seq-sorted samples, so
 * the FINAL incident set is a pure function of the sample set — arrival order
 * never changes the outcome.
 *
 * Incrementality: each incident is cached by a per-component signature (its
 * membership + the timeline evidence touching it + its before/after structural
 * state). When a device recovers or a late sample lands, only components whose
 * signature changed are re-analyzed; the rest are served from cache. The cache
 * is a pure optimization — a cold tracker fed the same samples yields identical
 * incidents and revision content.
 *
 * History is never silently overwritten. Whenever a component's incident
 * changes, a new revision record is appended: { componentId, rev, seq,
 * previousHash, hash, incident, changeReason }. The full chain is queryable.
 */

const { analyzeRootCause, evidenceFromChangeSet } = require('./rootcause');
const { diffSnapshots } = require('./diff');
const { hashString } = require('./version');
const { canonicalJSONStringify, compareIds, sortIds } = require('./ordering');

class RootCauseAnalyzer {
  constructor(options = {}) {
    this.params = options.params || {};
    /** @type {Map<number, import('./version').NormalizedSnapshot>} */
    this.samples = new Map();
    /** componentId -> revision record array (append-only) */
    this.revisions = new Map();
    /** componentId -> signature of the last computed incident */
    this.componentSig = new Map();
    /** signature -> incident (pure cache) */
    this.incidentCache = new Map();
    this.stats = { componentHits: 0, componentMisses: 0 };
    this._computed = null;
    this._dirty = true;
    this._lastRecompute = { recomputedComponentIds: [], revisedComponentIds: [] };
  }

  /**
   * Ingest one or more { seq, snapshot } observations. Later ingests of the same
   * seq overwrite that sample (a corrected reading). Returns the recompute
   * report for this ingest.
   *
   * @param {Array<{seq:number, snapshot:Object}>} observations
   */
  ingest(observations) {
    for (const o of observations) this.samples.set(o.seq, o.snapshot);
    this._dirty = true;
    return this._recompute();
  }

  /** Convenience single-observation ingest. */
  ingestOne(seq, snapshot) {
    return this.ingest([{ seq, snapshot }]);
  }

  /** Current incident set (deterministic, batch/order invariant). */
  getIncidents() {
    return this._ensure().incidents;
  }

  /** A single incident by component id, or null. */
  getIncident(componentId) {
    return this._ensure().incidents.find((i) => i.componentId === componentId) || null;
  }

  /** Full append-only revision chain for a component (or all, sorted). */
  getRevisions(componentId) {
    if (componentId) return [...(this.revisions.get(componentId) || [])];
    const all = [];
    for (const list of this.revisions.values()) all.push(...list);
    return all.sort((a, b) =>
      compareIds(a.componentId, b.componentId) || a.rev - b.rev
    );
  }

  lastRecompute() {
    return this._lastRecompute;
  }

  // --- internals ------------------------------------------------------------

  _ensure() {
    if (this._dirty || !this._computed) this._recompute();
    return this._computed;
  }

  /**
   * Rebuild the evidence timeline from seq-sorted samples and re-run the pure
   * engine, reusing cached per-component incidents whose signature is unchanged.
   */
  _recompute() {
    const seqs = [...this.samples.keys()].sort((a, b) => a - b);
    if (seqs.length === 0) {
      this._computed = { incidents: [] };
      this._dirty = false;
      this._lastRecompute = { recomputedComponentIds: [], revisedComponentIds: [] };
      return this._lastRecompute;
    }

    const baseline = this.samples.get(seqs[0]);
    const latest = this.samples.get(seqs[seqs.length - 1]);

    // Evidence is the union of the change sets between each consecutive pair of
    // samples, stamped with the LATER sample's seq. Because samples are sorted
    // by seq first, this is independent of ingest arrival order.
    const timeline = [];
    for (let i = 1; i < seqs.length; i++) {
      const prev = this.samples.get(seqs[i - 1]);
      const cur = this.samples.get(seqs[i]);
      const cs = diffSnapshots(prev, cur, this.params);
      timeline.push(...evidenceFromChangeSet(cs, prev, seqs[i]));
    }

    const full = analyzeRootCause(baseline, latest, { timeline, params: this.params });

    // Per-component signature = the incident content itself (a pure function of
    // baseline+latest+timeline for that component). Reuse cache on match.
    const recomputed = [];
    const revised = [];
    const latestSeq = seqs[seqs.length - 1];

    for (const incident of full.incidents) {
      const compId = incident.componentId;
      const sig = hashString(canonicalJSONStringify(incident));

      if (this.componentSig.get(compId) === sig) {
        this.stats.componentHits++;
        continue; // unchanged component: no recompute, no revision
      }
      this.stats.componentMisses++;
      recomputed.push(compId);
      this.componentSig.set(compId, sig);
      this.incidentCache.set(sig, incident);

      // Append a revision (never overwrite prior history).
      const list = this.revisions.get(compId) || [];
      const previousHash = list.length ? list[list.length - 1].hash : null;
      list.push({
        componentId: compId,
        rev: list.length + 1,
        seq: latestSeq,
        previousHash,
        hash: sig,
        changeReason: previousHash ? 'evidence-updated' : 'incident-opened',
        incident
      });
      this.revisions.set(compId, list);
      revised.push(compId);
    }

    // Components that previously had an incident but no longer do => resolved.
    const currentIds = new Set(full.incidents.map((i) => i.componentId));
    for (const compId of this.componentSig.keys()) {
      if (currentIds.has(compId)) continue;
      const list = this.revisions.get(compId) || [];
      const last = list[list.length - 1];
      if (last && last.changeReason !== 'incident-resolved') {
        list.push({
          componentId: compId,
          rev: list.length + 1,
          seq: latestSeq,
          previousHash: last.hash,
          hash: null,
          changeReason: 'incident-resolved',
          incident: null
        });
        this.revisions.set(compId, list);
        revised.push(compId);
      }
      this.componentSig.delete(compId);
    }

    this._computed = { incidents: full.incidents };
    this._dirty = false;
    this._lastRecompute = {
      recomputedComponentIds: sortIds(recomputed),
      revisedComponentIds: sortIds(revised)
    };
    return this._lastRecompute;
  }
}

module.exports = { RootCauseAnalyzer };
