'use strict';

/**
 * Deterministic alert root-cause correlation and impact propagation.
 *
 * This builds on the round-1 structural model (bridges, connected components,
 * link direction) and the round-2 change sets + window events. It does NOT rank
 * causes by time-proximity or by how many alerts fired. Instead, each candidate
 * root cause is scored from hard evidence, in this precedence:
 *
 *   1. Structural role   — does the failure split a connected component (bridge
 *                          break) or isolate devices? A cut is a stronger cause
 *                          than a symptom that changes nothing structurally.
 *   2. Causal precedence — which failure was observed FIRST on the logical
 *                          sequence timeline (lower seq). "First" is causal
 *                          ordering (X before Y ⇒ X may cause Y), NOT mere
 *                          temporal closeness.
 *   3. Impact magnitude  — how many downstream devices the failure explains,
 *                          following link direction (source → target).
 *   4. Stable id         — final deterministic tiebreak.
 *
 * Output per incident: a ranked candidate list, the chosen root cause with an
 * explainable evidence path and a confidence level (high | medium | low |
 * unknown), the propagated impact set, and explicitly EXCLUDED candidates each
 * with a machine-readable reason. When there is no causal evidence for observed
 * symptoms, the root cause is an explicit `unknown` (never a guess).
 *
 * Everything here is a pure function of its inputs. No wall-clock, no SQLite
 * order. Identical evidence always yields an identical ranking.
 */

const { compareIds, sortIds } = require('./ordering');
const { connectedComponents, buildAdjacency } = require('./model');

// Structural role ranks (lower = stronger cause).
const ROLE_RANK = Object.freeze({
  'component-split': 0, // a bridge break / removal that fragments a component
  'device-cut': 1,      // a device failure that isolates downstream devices
  'link-down': 2,       // a link down that does not split (a redundant path exists)
  'device-down': 3,     // a device down that isolates nothing
  overload: 4           // sustained utilization breach (soft evidence)
});

const CONFIDENCE = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low', UNKNOWN: 'unknown' });

/**
 * @typedef {import('./version').NormalizedSnapshot} NormalizedSnapshot
 * @typedef {{ seq:number, kind:string, subjectId:string, source?:string, target?:string }} Evidence
 */

/**
 * Build an evidence timeline from a change set (round-1 diff) observed at a
 * given logical `seq`. Only causally meaningful transitions become evidence;
 * attribute/metric-value churn that does not cross a threshold is ignored here.
 *
 * @param {Object} changeSet result of diff.diffSnapshots(before, after)
 * @param {NormalizedSnapshot} before
 * @param {number} seq logical sequence index at which the change was observed
 * @returns {Evidence[]}
 */
function evidenceFromChangeSet(changeSet, before, seq) {
  const linkById = new Map((before.links || []).map((l) => [l.id, l]));
  const out = [];
  for (const c of changeSet.changes) {
    if (c.kind === 'link-status-changed') {
      const l = linkById.get(c.id);
      out.push({
        seq, kind: c.to ? 'link-down' : 'link-up', subjectId: c.id,
        source: l?.source, target: l?.target
      });
    } else if (c.kind === 'link-removed') {
      const l = linkById.get(c.id);
      out.push({ seq, kind: 'link-down', subjectId: c.id, source: l?.source, target: l?.target });
    } else if (c.kind === 'device-status-changed') {
      const down = c.to === 'offline' || c.to === 'alert';
      out.push({ seq, kind: down ? 'device-down' : 'device-up', subjectId: c.id, from: c.from, to: c.to });
    } else if (c.kind === 'device-removed') {
      out.push({ seq, kind: 'device-down', subjectId: c.id, to: 'removed' });
    } else if (c.kind === 'metric-threshold-crossed' && c.crossed) {
      const l = linkById.get(c.id);
      out.push({ seq, kind: 'overload', subjectId: c.id, source: l?.source, target: l?.target });
    }
  }
  return out;
}

/**
 * Convert window events (round-2) into overload / recovery evidence. The window
 * index is used purely as a causal-ordering key (earlier window = earlier).
 *
 * @param {Array<Object>} events window events
 * @returns {Evidence[]}
 */
function evidenceFromWindowEvents(events) {
  const out = [];
  for (const e of events || []) {
    if (e.type === 'sustained-breach' && e.linkId) {
      out.push({ seq: e.windowIndex, kind: 'overload', subjectId: e.linkId });
    } else if (e.type === 'recovery' && e.linkId) {
      out.push({ seq: e.windowIndex, kind: 'link-up', subjectId: e.linkId });
    }
  }
  return out;
}

/**
 * Devices downstream of a link failure, following link direction (source →
 * target). Removing the link from the `before` active graph, the downstream set
 * is the piece that contains `target` but no longer contains `source`. If the
 * link is not a bridge (source and target stay connected), there is no
 * structural downstream cut and the set is empty.
 *
 * @returns {{ splits:boolean, downstream:string[] }}
 */
function downstreamOfLink(before, link) {
  if (!link || !link.source || !link.target) return { splits: false, downstream: [] };
  const reduced = removeLinks(before, [link.id]);
  const { componentOf } = connectedComponents(reduced);
  const srcComp = componentOf.get(link.source);
  const tgtComp = componentOf.get(link.target);
  if (srcComp === undefined || tgtComp === undefined) return { splits: false, downstream: [] };
  if (srcComp === tgtComp) return { splits: false, downstream: [] }; // redundant path exists
  const downstream = [];
  for (const [dev, comp] of componentOf) if (comp === tgtComp) downstream.push(dev);
  return { splits: true, downstream: sortIds(downstream) };
}

/**
 * Devices isolated / cut off by a device failure. Removing the device from the
 * active graph, the downstream impact is every piece EXCEPT the largest
 * remaining one (ties broken by smallest anchor id). This captures both an
 * isolated leaf and an articulation-point cut. Empty if removing the device
 * leaves the rest fully connected.
 *
 * @returns {{ cuts:boolean, downstream:string[] }}
 */
function downstreamOfDevice(before, deviceId) {
  const reduced = removeDevices(before, [deviceId]);
  const { components } = connectedComponents(reduced);
  if (components.length <= 1) return { cuts: false, downstream: [] };
  // Largest remaining component (ties → smallest id) is the surviving "core".
  const core = [...components].sort((a, b) => b.size - a.size || compareIds(a.id, b.id))[0];
  const downstream = [];
  for (const comp of components) {
    if (comp.id === core.id) continue;
    downstream.push(...comp.deviceIds);
  }
  return { cuts: downstream.length > 0, downstream: sortIds(downstream) };
}

function removeLinks(snapshot, linkIds) {
  const drop = new Set(linkIds);
  return { ...snapshot, links: (snapshot.links || []).filter((l) => !drop.has(l.id)) };
}

function removeDevices(snapshot, deviceIds) {
  const drop = new Set(deviceIds);
  return {
    ...snapshot,
    devices: (snapshot.devices || []).filter((d) => !drop.has(d.id)),
    links: (snapshot.links || []).filter((l) => !drop.has(l.source) && !drop.has(l.target))
  };
}

/**
 * Observed symptoms in a component, derived structurally from before/after.
 * Symptoms are EFFECTS (isolation, new partitions, offline devices). They are
 * used to (a) decide whether an incident exists and (b) judge whether a
 * candidate root cause explains them.
 */
function collectSymptoms(before, after, componentId, beforeComponentOf, afterAnalysis) {
  const deviceIds = [];
  for (const [dev, comp] of beforeComponentOf) if (comp === componentId) deviceIds.push(dev);
  const memberSet = new Set(deviceIds);

  const isolatedNow = afterAnalysis.nodes
    .filter((n) => n.isolated && memberSet.has(n.id))
    .map((n) => n.id);
  const offlineNow = afterAnalysis.nodes
    .filter((n) => (n.status === 'offline' || n.status === 'alert') && memberSet.has(n.id))
    .map((n) => n.id);

  // New partitions: the before-component's devices now span >1 after-component.
  const afterComps = new Set();
  for (const n of afterAnalysis.nodes) if (memberSet.has(n.id)) afterComps.add(n.componentId);
  const partitioned = afterComps.size > 1;

  return {
    isolatedDevices: sortIds(isolatedNow),
    offlineDevices: sortIds(offlineNow),
    partitioned,
    afterComponentIds: sortIds([...afterComps])
  };
}

/**
 * Score and rank candidates for one incident, choose a root cause, propagate
 * impact, and explain excluded candidates. Pure.
 */
function analyzeIncident(before, after, componentId, timeline, beforeComponentOf, afterAnalysis) {
  const linkBefore = new Map((before.links || []).map((l) => [l.id, l]));
  const bridgeSet = new Set(); // bridges in the BEFORE graph
  {
    // Recompute bridges on the pre-failure graph so a link that WAS a bridge and
    // then broke is recognized as a component-splitting cause.
    const { findBridgesAndArticulation } = require('./model');
    const { bridgeEdgeIds } = findBridgesAndArticulation(before);
    for (const id of bridgeEdgeIds) bridgeSet.add(id);
  }

  const symptoms = collectSymptoms(before, after, componentId, beforeComponentOf, afterAnalysis);

  // Gather candidate causes from the timeline that touch this component.
  const memberSet = new Set();
  for (const [dev, comp] of beforeComponentOf) if (comp === componentId) memberSet.add(dev);

  const candidates = [];
  for (const ev of timeline) {
    if (ev.kind === 'link-down' || ev.kind === 'overload') {
      const l = linkBefore.get(ev.subjectId);
      if (!l) continue;
      if (!memberSet.has(l.source) && !memberSet.has(l.target)) continue;
      if (ev.kind === 'overload') {
        candidates.push(makeCandidate('overload', ev, l, { splits: false, downstream: [] }, bridgeSet));
      } else {
        const impact = downstreamOfLink(before, l);
        candidates.push(makeCandidate('link', ev, l, impact, bridgeSet));
      }
    } else if (ev.kind === 'device-down') {
      if (!memberSet.has(ev.subjectId)) continue;
      const impact = downstreamOfDevice(before, ev.subjectId);
      candidates.push(makeDeviceCandidate(ev, impact));
    }
  }

  const hasSymptom = symptoms.isolatedDevices.length > 0 || symptoms.offlineDevices.length > 0 || symptoms.partitioned;

  // An incident exists only while there is a CURRENT structural symptom in the
  // `after` snapshot. If the component has fully recovered (no symptom now),
  // there is no open incident regardless of historical timeline evidence — the
  // stateful tracker records this as a resolution, not a silent overwrite.
  if (!hasSymptom) return null;

  if (candidates.length === 0) {
    // Symptoms with no causal evidence => explicit unknown.
    return unknownIncident(componentId, symptoms);
  }

  const ranked = rankCandidates(candidates);
  const root = ranked[0];

  // Excluded: every non-root candidate. A candidate is an EFFECT of the root
  // when its subject lies in the root's downstream impact set; otherwise it is a
  // weaker independent candidate. Both are excluded from being THE root, with a
  // reason. (Concurrent independent faults surface as separate incidents when
  // they affect different components; within one component the strongest wins.)
  const rootImpact = new Set(root.impactedDeviceIds);
  const excluded = ranked.slice(1).map((c) => {
    const subjectDevices = c.type === 'device' ? [c.subjectId] : [c.source, c.target].filter(Boolean);
    const isEffect = subjectDevices.some((d) => rootImpact.has(d));
    return {
      candidateId: c.candidateId,
      reason: isEffect ? 'downstream-effect-of-root' : 'weaker-structural-evidence',
      rootCandidateId: root.candidateId
    };
  });

  const confidence = judgeConfidence(root, ranked, symptoms);
  const evidencePath = buildEvidencePath(root, symptoms, bridgeSet);

  return {
    id: `incident:${componentId}`,
    componentId,
    symptoms,
    confidence,
    rootCause: confidence === CONFIDENCE.UNKNOWN ? null : {
      candidateId: root.candidateId,
      type: root.type,
      subjectId: root.subjectId,
      confidence,
      seq: root.seq,
      impactedDeviceIds: root.impactedDeviceIds,
      evidencePath
    },
    candidates: ranked.map(publicCandidate),
    excluded: excluded.sort((a, b) => compareIds(a.candidateId, b.candidateId))
  };
}

function makeCandidate(kind, ev, link, impact, bridgeSet) {
  const isBridge = bridgeSet.has(link.id);
  const role = kind === 'overload'
    ? 'overload'
    : (impact.splits ? 'component-split' : 'link-down');
  return {
    candidateId: `cand:link:${link.id}`,
    type: 'link',
    subjectId: link.id,
    source: link.source,
    target: link.target,
    seq: ev.seq,
    role,
    isBridge,
    splits: !!impact.splits,
    impactedDeviceIds: impact.downstream
  };
}

function makeDeviceCandidate(ev, impact) {
  return {
    candidateId: `cand:device:${ev.subjectId}`,
    type: 'device',
    subjectId: ev.subjectId,
    seq: ev.seq,
    role: impact.cuts ? 'device-cut' : 'device-down',
    isBridge: false,
    splits: !!impact.cuts,
    impactedDeviceIds: impact.downstream
  };
}

function publicCandidate(c) {
  return {
    candidateId: c.candidateId,
    type: c.type,
    subjectId: c.subjectId,
    role: c.role,
    isBridge: c.isBridge,
    seq: c.seq,
    impactSize: c.impactedDeviceIds.length,
    impactedDeviceIds: c.impactedDeviceIds
  };
}

/**
 * Deterministic ranking: structural role, then causal precedence (earliest
 * seq), then impact magnitude (larger first), then stable id. A null seq
 * (precedence unknown) sorts AFTER any known seq so evidenced causes win.
 */
function rankCandidates(candidates) {
  return [...candidates].sort((a, b) => {
    const ra = ROLE_RANK[a.role];
    const rb = ROLE_RANK[b.role];
    if (ra !== rb) return ra - rb;
    const sa = a.seq === null || a.seq === undefined ? Infinity : a.seq;
    const sb = b.seq === null || b.seq === undefined ? Infinity : b.seq;
    if (sa !== sb) return sa - sb;
    if (a.impactedDeviceIds.length !== b.impactedDeviceIds.length) {
      return b.impactedDeviceIds.length - a.impactedDeviceIds.length;
    }
    return compareIds(a.candidateId, b.candidateId);
  });
}

/**
 * Confidence policy (uses structure + precedence + explanatory power, never
 * alert count / time proximity):
 *   high   — root splits the component (bridge/cut), has strictly-earliest
 *            precedence among candidates, and its impact covers the observed
 *            isolation/partition symptoms.
 *   medium — root is structural (splits) but precedence is tied, OR it explains
 *            impact without being a component split.
 *   low    — only soft evidence (overload) or a candidate that explains nothing.
 *   unknown— handled earlier (no candidates for real symptoms).
 */
function judgeConfidence(root, ranked, symptoms) {
  if (root.role === 'overload') return CONFIDENCE.LOW;

  const strictlyEarliest = ranked.length === 1 ||
    (root.seq !== null && root.seq !== undefined &&
     (ranked[1].seq === null || ranked[1].seq === undefined || root.seq < ranked[1].seq) &&
     ROLE_RANK[root.role] < ROLE_RANK[ranked[1].role] + 1);

  // A fault explains isolation of its downstream impact AND of its own subject
  // endpoints (breaking a link can isolate either endpoint; a device failure
  // explains its own removal).
  const explained = new Set(root.impactedDeviceIds);
  if (root.type === 'link') {
    if (root.source) explained.add(root.source);
    if (root.target) explained.add(root.target);
  } else {
    explained.add(root.subjectId);
  }
  const explainsIsolation = symptoms.isolatedDevices.every((d) => explained.has(d));
  const explainsPartition = !symptoms.partitioned || root.splits;

  if (root.splits && explainsPartition && explainsIsolation && strictlyEarliest) {
    return CONFIDENCE.HIGH;
  }
  if (root.splits || root.impactedDeviceIds.length > 0) {
    return CONFIDENCE.MEDIUM;
  }
  return CONFIDENCE.LOW;
}

function buildEvidencePath(root, symptoms, bridgeSet) {
  const path = [];
  if (root.type === 'link') {
    path.push({ fact: 'link-down', linkId: root.subjectId, seq: root.seq });
    if (root.isBridge) path.push({ fact: 'link-was-bridge', linkId: root.subjectId });
    if (root.source && root.target) {
      path.push({ fact: 'direction', from: root.source, to: root.target });
    }
    if (root.splits) {
      path.push({ fact: 'component-split', downstream: root.impactedDeviceIds });
    }
  } else {
    path.push({ fact: 'device-down', deviceId: root.subjectId, seq: root.seq });
    if (root.splits) path.push({ fact: 'cut-isolates', downstream: root.impactedDeviceIds });
  }
  if (symptoms.isolatedDevices.length) {
    path.push({ fact: 'observed-isolation', deviceIds: symptoms.isolatedDevices });
  }
  if (symptoms.partitioned) {
    path.push({ fact: 'observed-partition', components: symptoms.afterComponentIds });
  }
  return path;
}

function unknownIncident(componentId, symptoms) {
  return {
    id: `incident:${componentId}`,
    componentId,
    symptoms,
    confidence: CONFIDENCE.UNKNOWN,
    rootCause: null,
    reason: 'no-causal-evidence',
    candidates: [],
    excluded: []
  };
}

/**
 * Top-level pure entry point. Correlates root causes for every affected
 * component between two snapshots given an evidence timeline.
 *
 * @param {NormalizedSnapshot} before
 * @param {NormalizedSnapshot} after
 * @param {{ timeline?:Evidence[], params?:Object }} [opts]
 * @returns {{ incidents: Array<Object> }}
 */
function analyzeRootCause(before, after, opts = {}) {
  const timeline = [...(opts.timeline || [])].sort(sortEvidence);
  const params = opts.params || {};
  const { analyze } = require('./model');
  const afterAnalysis = analyze(after, params);
  const { componentOf: beforeComponentOf } = connectedComponents(before);

  // Candidate incident components: before-components that contain any timeline
  // subject, plus before-components exhibiting after-symptoms. Deterministic.
  const componentIds = new Set();
  const linkBefore = new Map((before.links || []).map((l) => [l.id, l]));
  for (const ev of timeline) {
    if (ev.kind === 'device-down' || ev.kind === 'device-up') {
      if (beforeComponentOf.has(ev.subjectId)) componentIds.add(beforeComponentOf.get(ev.subjectId));
    } else {
      const l = linkBefore.get(ev.subjectId);
      if (l) {
        if (beforeComponentOf.has(l.source)) componentIds.add(beforeComponentOf.get(l.source));
        if (beforeComponentOf.has(l.target)) componentIds.add(beforeComponentOf.get(l.target));
      }
    }
  }
  // Also include components with structural symptoms even absent a timeline.
  for (const comp of connectedComponents(before).components) componentIds.add(comp.id);

  const incidents = [];
  for (const componentId of sortIds([...componentIds])) {
    const incident = analyzeIncident(
      before, after, componentId, timeline, beforeComponentOf, afterAnalysis
    );
    if (incident) incidents.push(incident);
  }

  return { incidents: incidents.sort((a, b) => compareIds(a.id, b.id)) };
}

function sortEvidence(a, b) {
  const sa = a.seq === null || a.seq === undefined ? Infinity : a.seq;
  const sb = b.seq === null || b.seq === undefined ? Infinity : b.seq;
  if (sa !== sb) return sa - sb;
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  return compareIds(a.subjectId, b.subjectId);
}

module.exports = {
  analyzeRootCause,
  evidenceFromChangeSet,
  evidenceFromWindowEvents,
  downstreamOfLink,
  downstreamOfDevice,
  CONFIDENCE,
  ROLE_RANK
};
