'use strict';

/**
 * Deterministic time-window analysis built on top of the pure graph model and
 * the round-1 change-set primitives.
 *
 * A "sample" is one metric snapshot tagged with an explicit LOGICAL sequence
 * index (`seq`, a non-negative integer). Windows aggregate consecutive samples
 * by a fixed `windowSize` of seq units: window `w` covers seq in
 * `[w*windowSize, (w+1)*windowSize)`. Nothing here reads the system clock and
 * nothing depends on SQLite row order — the whole analysis is a pure function
 * of (sample sequence, params).
 *
 * Per link, across a window, metric behaviour is classified into:
 *   - jitter          : utilization crossed the threshold transiently
 *   - sustained-breach: utilization stayed at/above threshold for >= minSustain
 *                       consecutive samples (or the link was already in breach)
 *   - recovery        : a link that was in breach ended the window below threshold
 * Per component, a window may also raise:
 *   - data-gap        : one or more expected snapshots are missing in the window
 *
 * Determinism guarantees:
 *   - Event ids are content-derived: `evt:w<windowIndex>:<type>:<subjectId>`.
 *   - Every list is sorted with the natural id comparator.
 *   - Component membership uses the window's END snapshot via the pure model.
 *   - Ingesting the same sequence in one batch or many yields identical windows,
 *     events and component summaries (proven by tests). This holds because the
 *     window key is the seq (not arrival order) and the cross-window "breach"
 *     carry-state is a pure function of the seq-ordered prefix.
 *
 * Incrementality:
 *   - Per-window and per-component signature caches mean advancing the stream
 *     recomputes only the components whose window data actually changed;
 *     unchanged windows/components are served from cache. The cache is a pure
 *     optimization: a cold analyzer over the same samples yields identical
 *     output.
 */

const model = require('./model');
const { hashString, normalizeMetric } = require('./version');
const { canonicalJSONStringify, compareIds, sortIds } = require('./ordering');

const DEFAULT_WINDOW_PARAMS = Object.freeze({
  windowSize: 5,            // number of seq units per window
  utilizationThreshold: 80, // percentage at/above which a link is "over"
  minSustain: 3             // consecutive over-threshold samples => sustained
});

// Stable ordering of event kinds within a window.
const EVENT_TYPE_RANK = Object.freeze({
  'sustained-breach': 0,
  jitter: 1,
  recovery: 2,
  'data-gap': 3
});

/**
 * @typedef {import('./version').NormalizedSnapshot} NormalizedSnapshot
 * @typedef {{ seq: number, snapshot: NormalizedSnapshot }} Sample
 */

class WindowAnalyzer {
  constructor(options = {}) {
    this.params = { ...DEFAULT_WINDOW_PARAMS, ...(options.params || {}) };
    /** @type {Map<number, NormalizedSnapshot>} seq -> snapshot */
    this.samples = new Map();
    /** window signature -> computed window result */
    this.windowCache = new Map();
    /** component-window signature -> component summary */
    this.componentCache = new Map();
    this.stats = {
      windowHits: 0, windowMisses: 0,
      componentHits: 0, componentMisses: 0
    };
    // Memoized last computation (invalidated whenever samples change).
    this._dirty = true;
    this._computed = null;
    this._lastRecompute = { windowIndices: [], componentKeys: [] };
  }

  /**
   * Ingest one or more samples. `samples` is an array of { seq, snapshot }.
   * Later ingests of the same seq overwrite (a different sequence). Returns the
   * recompute report for this ingest: which windows / components were
   * recomputed (cache misses) versus reused.
   *
   * @param {Sample[]} samples
   */
  ingest(samples) {
    for (const s of samples) {
      this.samples.set(s.seq, normalizeSnapshot(s.snapshot));
    }
    this._dirty = true;
    return this._recompute();
  }

  /** Convenience: ingest a single { seq, snapshot }. */
  ingestOne(seq, snapshot) {
    return this.ingest([{ seq, snapshot }]);
  }

  /** All finalized windows, ordered by windowIndex. */
  getWindows() {
    return this._ensure().windows;
  }

  /** A single window by index, or null. */
  getWindow(windowIndex) {
    return this._ensure().windows.find((w) => w.windowIndex === windowIndex) || null;
  }

  /**
   * Query events with optional filters. All filters are ANDed. Result is sorted
   * by (windowIndex, type-rank, subjectId) — the same total order regardless of
   * ingestion batching.
   *
   * @param {{type?: string, componentId?: string, linkId?: string, windowIndex?: number}} [filter]
   */
  getEvents(filter = {}) {
    let events = this._ensure().events;
    if (filter.type) events = events.filter((e) => e.type === filter.type);
    if (filter.componentId) events = events.filter((e) => e.componentId === filter.componentId);
    if (filter.linkId) events = events.filter((e) => e.linkId === filter.linkId);
    if (filter.windowIndex !== undefined) {
      events = events.filter((e) => e.windowIndex === filter.windowIndex);
    }
    return events;
  }

  /** Per-component summary aggregated across every window. */
  getComponentSummaries() {
    return this._ensure().componentSummaries;
  }

  /**
   * Final aggregated analysis over the full ingested sequence. Combines the
   * window/event view with a structural graph analysis of the latest snapshot
   * (reusing the pure model). Deterministic and batch-invariant.
   */
  getAnalysis() {
    const c = this._ensure();
    return {
      params: { ...this.params },
      sampleCount: this.samples.size,
      windowCount: c.windows.length,
      windows: c.windows,
      events: c.events,
      componentSummaries: c.componentSummaries,
      latestGraph: c.latestGraph
    };
  }

  /** The recompute report from the most recent ingest. */
  lastRecompute() {
    return this._lastRecompute;
  }

  // --- internals ------------------------------------------------------------

  _ensure() {
    if (this._dirty || !this._computed) this._recompute();
    return this._computed;
  }

  _recompute() {
    const p = this.params;
    const seqs = [...this.samples.keys()].sort((a, b) => a - b);
    const recomputeWindows = [];
    const recomputeComponents = [];

    if (seqs.length === 0) {
      this._computed = { windows: [], events: [], componentSummaries: [], latestGraph: null };
      this._dirty = false;
      this._lastRecompute = { windowIndices: [], componentKeys: [] };
      return this._lastRecompute;
    }

    const globalMaxSeq = seqs[seqs.length - 1];
    const windowSize = p.windowSize;
    const firstWindow = Math.floor(seqs[0] / windowSize);
    const lastWindow = Math.floor(globalMaxSeq / windowSize);

    // Cross-window carry: per link, whether it is currently "in breach" entering
    // a window, plus the trailing consecutive over-threshold run and the last
    // observed seq. Threading this in strict window order makes the carry a pure
    // function of the seq-ordered prefix, so a breach that spans a window
    // boundary is detected identically regardless of ingest batching.
    let breachCarry = new Map(); // linkId -> {inBreach, streak, lastSeq}

    const windows = [];
    const allEvents = [];

    for (let w = firstWindow; w <= lastWindow; w++) {
      const startSeq = w * windowSize;
      const endSeq = startSeq + windowSize; // exclusive

      // Present samples in this window, ordered by seq.
      const windowSeqs = seqs.filter((s) => s >= startSeq && s < endSeq);
      if (windowSeqs.length === 0) {
        // Entire window missing but bracketed by data on both sides => still a
        // gap window. Emit a synthetic gap-only window if it lies strictly
        // between observed data.
        // (Handled implicitly: with no samples we cannot attribute components,
        // so we skip empty windows; missing seqs inside a populated window are
        // reported below.)
        continue;
      }

      // Missing seqs inside the window's covered span (only up to globalMaxSeq).
      const covered = Math.min(endSeq, globalMaxSeq + 1);
      const missingSeqs = [];
      for (let s = startSeq; s < covered; s++) {
        if (!this.samples.has(s)) missingSeqs.push(s);
      }

      const relevantCarry = restrictCarry(breachCarry, windowSeqs, this.samples);
      const windowSignature = this._windowSignature(w, windowSeqs, missingSeqs, relevantCarry);

      let windowResult = this.windowCache.get(windowSignature);
      if (windowResult) {
        this.stats.windowHits++;
      } else {
        this.stats.windowMisses++;
        recomputeWindows.push(w);
        windowResult = this._computeWindow(w, windowSeqs, missingSeqs, breachCarry, recomputeComponents);
        this.windowCache.set(windowSignature, windowResult);
      }

      windows.push(windowResult.window);
      allEvents.push(...windowResult.window.events);
      breachCarry = windowResult.outgoingBreach;
    }

    const events = allEvents.sort(compareEvents);
    const componentSummaries = aggregateComponentSummaries(windows);
    const latestGraph = model.analyze(this.samples.get(globalMaxSeq), {
      utilizationThreshold: p.utilizationThreshold
    });

    this._computed = { windows, events, componentSummaries, latestGraph };
    this._dirty = false;
    this._lastRecompute = {
      windowIndices: recomputeWindows,
      componentKeys: sortIds(recomputeComponents)
    };
    return this._lastRecompute;
  }

  _windowSignature(windowIndex, windowSeqs, missingSeqs, relevantCarry) {
    const payload = {
      windowIndex,
      params: this.params,
      missingSeqs,
      // Carry includes streak/lastSeq so a boundary-spanning breach re-computes
      // when the incoming run changes, not merely when membership changes.
      carry: [...relevantCarry.entries()]
        .map(([id, c]) => ({ id, inBreach: !!c.inBreach, streak: c.streak, lastSeq: c.lastSeq }))
        .sort((a, b) => compareIds(a.id, b.id)),
      samples: windowSeqs.map((s) => structuralSampleView(this.samples.get(s), s))
    };
    return hashString(canonicalJSONStringify(payload));
  }

  /**
   * Compute a single window: bucket links into components using the window's end
   * snapshot, classify each link's series, emit events, and build per-component
   * summaries. Per-component work is cached by a component-window signature so
   * unchanged components are reused even inside a recomputed window.
   */
  _computeWindow(windowIndex, windowSeqs, missingSeqs, breachCarry, recomputeComponents) {
    const p = this.params;
    const endSnapshot = this.samples.get(windowSeqs[windowSeqs.length - 1]);
    const { componentOf } = model.connectedComponents(endSnapshot);

    // Gather, per link, its ordered series across the window.
    const linkSeries = new Map(); // linkId -> [{seq, util, present}]
    const linkComponent = new Map();
    for (const l of endSnapshot.links) {
      linkSeries.set(l.id, []);
      linkComponent.set(l.id, componentOf.get(l.source) || componentOf.get(l.target) || `orphan:${l.id}`);
    }
    // Walk full covered span so missing samples become present:false entries.
    const startSeq = windowIndex * p.windowSize;
    const endSpan = startSeq + p.windowSize;
    for (let s = startSeq; s < endSpan; s++) {
      const snap = this.samples.get(s);
      for (const [linkId, series] of linkSeries) {
        if (!snap) {
          // Only record a gap slot within the observed range.
          if (s <= windowSeqs[windowSeqs.length - 1]) series.push({ seq: s, util: 0, present: false });
          continue;
        }
        const link = snap.links.find((x) => x.id === linkId);
        if (!link || link.broken) {
          series.push({ seq: s, util: 0, present: false });
        } else {
          series.push({ seq: s, util: normalizeMetric(snap.linkMetrics?.[linkId]?.utilization), present: true });
        }
      }
    }

    // Group links by component (sorted).
    const componentLinks = new Map();
    for (const l of endSnapshot.links) {
      const comp = linkComponent.get(l.id);
      if (!componentLinks.has(comp)) componentLinks.set(comp, []);
      componentLinks.get(comp).push(l.id);
    }

    const outgoingBreach = new Map(breachCarry);
    const componentSummaries = [];
    const windowEvents = [];
    const hasGap = missingSeqs.length > 0;

    for (const compId of [...componentLinks.keys()].sort(compareIds)) {
      const linkIds = sortIds(componentLinks.get(compId));
      const compSigPayload = {
        windowIndex,
        params: p,
        componentId: compId,
        gap: hasGap,
        links: linkIds.map((id) => ({
          id,
          carry: carryFor(breachCarry, id),
          series: linkSeries.get(id)
        }))
      };
      const compSig = hashString(canonicalJSONStringify(compSigPayload));
      const compKey = `${windowIndex}:${compId}`;

      let compResult = this.componentCache.get(compSig);
      if (compResult) {
        this.stats.componentHits++;
      } else {
        this.stats.componentMisses++;
        recomputeComponents.push(compKey);
        compResult = computeComponentWindow(
          windowIndex, compId, linkIds, linkSeries, breachCarry, hasGap, p
        );
        this.componentCache.set(compSig, compResult);
      }

      // Apply the component's outgoing carry transitions.
      for (const [linkId, carry] of compResult.outgoingBreach) {
        if (carry && (carry.inBreach || carry.streak > 0)) outgoingBreach.set(linkId, carry);
        else outgoingBreach.delete(linkId);
      }
      componentSummaries.push(compResult.summary);
      windowEvents.push(...compResult.events);
    }

    const window = {
      windowIndex,
      startSeq,
      endSeq: endSpan,
      sampleSeqs: [...windowSeqs],
      missingSeqs,
      dataGap: hasGap,
      components: componentSummaries.sort((a, b) => compareIds(a.componentId, b.componentId)),
      events: windowEvents.sort(compareEvents)
    };

    return { window, outgoingBreach };
  }
}

/**
 * Classify a single component within a single window. Pure function of its
 * inputs — this is the unit the component cache stores.
 */
function computeComponentWindow(windowIndex, componentId, linkIds, linkSeries, breachCarry, hasGap, params) {
  const events = [];
  const outgoingBreach = new Map();
  const breachLinks = [];
  const jitterLinks = [];
  const recoveryLinks = [];

  for (const linkId of linkIds) {
    const series = linkSeries.get(linkId) || [];
    const cls = classifyLinkSeries(series, {
      threshold: params.utilizationThreshold,
      minSustain: params.minSustain,
      carry: carryFor(breachCarry, linkId)
    });
    outgoingBreach.set(linkId, cls.outgoingCarry);

    for (const type of cls.events) {
      events.push(makeEvent(windowIndex, type, componentId, linkId, {
        overStreak: cls.overStreak,
        endedOver: cls.endedOver
      }));
      if (type === 'sustained-breach') breachLinks.push(linkId);
      else if (type === 'jitter') jitterLinks.push(linkId);
      else if (type === 'recovery') recoveryLinks.push(linkId);
    }
  }

  if (hasGap) {
    events.push(makeEvent(windowIndex, 'data-gap', componentId, null, {}));
  }

  const state = deriveComponentState({
    breach: breachLinks.length > 0,
    recovering: recoveryLinks.length > 0,
    jitter: jitterLinks.length > 0,
    gap: hasGap
  });

  const summary = {
    componentId,
    windowIndex,
    state,
    dataGap: hasGap,
    breachLinks: sortIds(breachLinks),
    jitterLinks: sortIds(jitterLinks),
    recoveryLinks: sortIds(recoveryLinks),
    eventIds: events.map((e) => e.id).sort(compareIds)
  };

  return { summary, events: events.sort(compareEvents), outgoingBreach };
}

/**
 * Classify one link's utilization series within a window, threading the
 * cross-window carry so a breach that spans a window boundary is detected as a
 * single sustained breach regardless of where the boundary falls (and thus
 * regardless of ingest batching).
 *
 * @param {Array<{seq:number,util:number,present:boolean}>} series ordered by seq
 * @param {{threshold:number, minSustain:number, carry:{inBreach:boolean,streak:number,lastSeq:number|null}}} opts
 * @returns {{events:string[], outgoingCarry:{inBreach:boolean,streak:number,lastSeq:number|null}, overStreak:number, endedOver:boolean}}
 */
function classifyLinkSeries(series, opts) {
  const { threshold, minSustain } = opts;
  const carry = opts.carry || { inBreach: false, streak: 0, lastSeq: null };

  // Seed the running over-streak / breach state from the incoming carry so a
  // contiguous run continues across the boundary.
  let run = carry.streak || 0;
  let breachActive = !!carry.inBreach;
  let prevSeq = carry.lastSeq; // last PRESENT seq (null if none yet)
  let maxStreak = run;
  let anyOver = false;
  let breachDuringWindow = false; // breach was active for >=1 present sample here
  let sawRecovery = false;        // a breach ended (drop or gap) within the window
  let lastPresent = null;

  for (const s of series) {
    if (!s.present) {
      // A missing sample is a gap: it does not advance prevSeq, so the next
      // present sample will be non-contiguous and break the run below.
      continue;
    }
    // Non-contiguous seq (gap between present samples) breaks the run/breach.
    if (prevSeq !== null && s.seq !== prevSeq + 1) {
      if (breachActive) sawRecovery = true; // an ongoing breach interrupted by a gap ends it
      run = 0;
      breachActive = false;
    }
    const over = s.util >= threshold;
    if (over) {
      anyOver = true;
      run += 1;
      if (run > maxStreak) maxStreak = run;
      if (run >= minSustain) breachActive = true;
    } else {
      if (breachActive) sawRecovery = true; // breach ended by a below-threshold sample
      run = 0;
      breachActive = false;
    }
    if (breachActive) breachDuringWindow = true;
    prevSeq = s.seq;
    lastPresent = s;
  }

  const endedPresent = lastPresent !== null;
  const endedOver = endedPresent ? lastPresent.util >= threshold : false;

  const events = [];
  if (breachDuringWindow) events.push('sustained-breach');
  if (sawRecovery) events.push('recovery');
  // Jitter only when there was over-threshold activity but never a sustained
  // breach in this window (and none carried in that stayed active).
  if (!breachDuringWindow && !sawRecovery && anyOver) events.push('jitter');

  return {
    events,
    outgoingCarry: { inBreach: breachActive, streak: run, lastSeq: prevSeq },
    overStreak: maxStreak,
    endedOver
  };
}

function deriveComponentState(flags) {
  if (flags.breach) return 'breach';
  if (flags.recovering) return 'recovering';
  if (flags.jitter) return 'jitter';
  if (flags.gap) return 'gap';
  return 'normal';
}

function makeEvent(windowIndex, type, componentId, linkId, extra) {
  const subjectId = linkId || componentId;
  return {
    id: `evt:w${windowIndex}:${type}:${subjectId}`,
    type,
    windowIndex,
    componentId,
    linkId: linkId || null,
    ...extra
  };
}

/** Total order for events: window, then kind, then subject id. */
function compareEvents(a, b) {
  if (a.windowIndex !== b.windowIndex) return a.windowIndex - b.windowIndex;
  const ra = EVENT_TYPE_RANK[a.type];
  const rb = EVENT_TYPE_RANK[b.type];
  if (ra !== rb) return ra - rb;
  return compareIds(a.linkId || a.componentId, b.linkId || b.componentId);
}

/** Aggregate per-component counts across every window. */
function aggregateComponentSummaries(windows) {
  const byComp = new Map();
  for (const w of windows) {
    for (const c of w.components) {
      if (!byComp.has(c.componentId)) {
        byComp.set(c.componentId, {
          componentId: c.componentId,
          windows: 0,
          sustainedBreachWindows: 0,
          jitterWindows: 0,
          recoveryWindows: 0,
          gapWindows: 0,
          eventIds: []
        });
      }
      const agg = byComp.get(c.componentId);
      agg.windows += 1;
      if (c.breachLinks.length) agg.sustainedBreachWindows += 1;
      if (c.jitterLinks.length) agg.jitterWindows += 1;
      if (c.recoveryLinks.length) agg.recoveryWindows += 1;
      if (c.dataGap) agg.gapWindows += 1;
      agg.eventIds.push(...c.eventIds);
    }
  }
  const out = [...byComp.values()];
  for (const agg of out) agg.eventIds = sortIds(agg.eventIds);
  return out.sort((a, b) => compareIds(a.componentId, b.componentId));
}

/** Restrict the breach carry to links that appear in this window. */
function restrictCarry(breachCarry, windowSeqs, samples) {
  const present = new Set();
  for (const s of windowSeqs) {
    const snap = samples.get(s);
    if (!snap) continue;
    for (const l of snap.links) present.add(l.id);
  }
  const out = new Map();
  for (const [linkId, carry] of breachCarry) {
    if (present.has(linkId) && carry && (carry.inBreach || carry.streak > 0)) out.set(linkId, carry);
  }
  return out;
}

/** Normalized carry object for a link, defaulting to a clean state. */
function carryFor(breachCarry, linkId) {
  return breachCarry.get(linkId) || { inBreach: false, streak: 0, lastSeq: null };
}

/** Timestamp-free structural view of a sample for signature hashing. */
function structuralSampleView(snapshot, seq) {
  return {
    seq,
    devices: [...(snapshot.devices || [])]
      .map((d) => ({ id: d.id, status: snapshot.deviceStatus?.[d.id]?.status ?? 'online' }))
      .sort((a, b) => compareIds(a.id, b.id)),
    links: [...(snapshot.links || [])]
      .map((l) => ({
        id: l.id,
        source: l.source,
        target: l.target,
        broken: !!l.broken,
        util: normalizeMetric(snapshot.linkMetrics?.[l.id]?.utilization)
      }))
      .sort((a, b) => compareIds(a.id, b.id))
  };
}

/** Defensive copy that keeps only the analysis-relevant, timestamp-free parts. */
function normalizeSnapshot(snapshot) {
  const deviceStatus = {};
  for (const d of snapshot.devices || []) {
    deviceStatus[d.id] = { status: snapshot.deviceStatus?.[d.id]?.status ?? 'online' };
  }
  const linkMetrics = {};
  for (const l of snapshot.links || []) {
    linkMetrics[l.id] = { utilization: normalizeMetric(snapshot.linkMetrics?.[l.id]?.utilization) };
  }
  return {
    devices: (snapshot.devices || []).map((d) => ({
      id: d.id, hostname: d.hostname, ip: d.ip, type: d.type,
      ports: d.ports, subnet: d.subnet, x: d.x, y: d.y
    })),
    links: (snapshot.links || []).map((l) => ({
      id: l.id, source: l.source, target: l.target,
      bandwidth: l.bandwidth, broken: !!l.broken
    })),
    deviceStatus,
    linkMetrics
  };
}

module.exports = {
  WindowAnalyzer,
  classifyLinkSeries,
  DEFAULT_WINDOW_PARAMS,
  EVENT_TYPE_RANK
};
