'use strict';

const { compareId, stableHashString, stableStringify } = require('./util');
const { analyzeTopology } = require('./algorithms');
const { correlateRootCause, propagationFor, correlationId, buildIndex, collectEvidenceEvents, collectStructuralChanges, generateCandidates } = require('./correlation');
const { diffSnapshots } = require('./diff');

class CorrelationTracker {
  constructor(snapshot, params = {}) {
    this.snapshot = snapshot;
    this.params = params;
    this.analysis = analyzeTopology(snapshot, {
      includeBridges: true,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });
    this.index = buildIndex(snapshot, this.analysis);
    this.revisions = [];
    this.activeByComponent = new Map();
    this.sequence = 0;
  }

  updateSnapshot(snapshot) {
    const prev = this.snapshot;
    this.snapshot = snapshot;
    this.analysis = analyzeTopology(snapshot, {
      includeBridges: true,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });
    this.index = buildIndex(snapshot, this.analysis);
    return diffSnapshots(prev, snapshot);
  }

  _nextSequence() {
    this.sequence += 1;
    return this.sequence;
  }

  revise(windowEvents, changes, options = {}) {
    const affectedComponents = this._identifyAffectedComponents(windowEvents, changes);
    const priorActive = new Map();
    for (const [componentId, rev] of this.activeByComponent) {
      if (affectedComponents.has(componentId)) priorActive.set(componentId, rev);
    }

    const structuralAll = collectStructuralChanges(changes);
    const now = options.asOf || (windowEvents && windowEvents.length
      ? Math.max(...windowEvents.map(e => Number(e.start)).filter(n => !Number.isNaN(n)))
      : 0);

    const componentEvents = this._groupEventsByComponent(windowEvents);
    const newRevisions = [];
    const superseded = [];

    for (const componentId of affectedComponents) {
      const events = componentEvents.get(componentId) || [];
      const componentAnalysis = this._componentAnalysis(componentId);
      const correlation = this._correlateComponent(componentId, events, changes, structuralAll, componentAnalysis);

      const prev = priorActive.get(componentId);
      const prevSignature = prev ? this._revisionSignature(prev) : null;
      const nextSignature = this._revisionSignature(correlation, events);

      if (prev && prevSignature === nextSignature) {
        continue;
      }

      const seq = this._nextSequence();
      const id = correlationId({
        componentId,
        seq,
        rootCause: correlation.primaryRootCause ? correlation.primaryRootCause.candidate : null,
        asOf: now
      });

      if (prev) {
        prev.supersededBy = id;
        prev.status = 'superseded';
        superseded.push({ revisionId: prev.id, supersededBy: id, componentId });
      }

      const revision = {
        id,
        sequence: seq,
        componentId,
        asOf: now,
        status: correlation.unknown ? 'unknown' : 'active',
        primaryRootCause: correlation.primaryRootCause,
        candidates: correlation.candidates,
        excludedCandidates: correlation.excludedCandidates,
        concurrentRootCauses: correlation.concurrentRootCauses,
        evidenceEventCount: correlation.evidenceEventCount,
        unknown: correlation.unknown,
        evidenceEvents: events.map(e => ({ id: e.id, seriesId: e.seriesId, type: e.type, severity: e.severity, start: e.start })),
        supersededBy: null,
        reason: this._revisionReason(prev, correlation, changes, events)
      };
      this.revisions.push(revision);
      newRevisions.push(revision);
      if (!correlation.unknown) {
        this.activeByComponent.set(componentId, revision);
      } else {
        this.activeByComponent.delete(componentId);
      }
    }

    return {
      revisions: newRevisions.slice().sort((a, b) => a.sequence - b.sequence),
      superseded,
      recomputedComponents: Array.from(affectedComponents).sort(compareId),
      history: this.getHistory()
    };
  }

  _revisionReason(prev, correlation, changes, events) {
    if (!prev) {
      return correlation.unknown ? 'insufficient_evidence' : 'initial_correlation';
    }
    if (correlation.unknown) {
      return 'evidence_cleared';
    }
    const prevRoot = prev.primaryRootCause ? prev.primaryRootCause.candidate.id : null;
    const nextRoot = correlation.primaryRootCause ? correlation.primaryRootCause.candidate.id : null;
    if (prevRoot !== nextRoot) return 'root_cause_changed';
    if (events.some(e => e.type === 'recovery')) return 'recovery_observed';
    if (events.some(e => e.type === 'gap')) return 'late_or_missing_data';
    if (changes && changes.some(c => c.type === 'added' || c.type === 'removed')) return 'topology_changed';
    return 'evidence_updated';
  }

  _revisionSignature(correlation, events) {
    if (correlation.unknown) {
      return 'unknown:' + (events || []).map(e => e.id).sort().join(',');
    }
    if (!correlation.primaryRootCause) return 'empty';
    return stableStringify({
      root: correlation.primaryRootCause.candidate,
      score: correlation.primaryRootCause.score,
      confidence: correlation.primaryRootCause.confidence,
      evidence: (events || []).map(e => e.id).sort()
    });
  }

  _groupEventsByComponent(windowEvents) {
    const map = new Map();
    for (const e of collectEvidenceEvents(windowEvents)) {
      const componentId = e.componentId ||
        this.index.componentByLink.get(e.seriesId) ||
        this.index.componentByNode.get(e.seriesId) ||
        'cc-unassigned';
      if (!map.has(componentId)) map.set(componentId, []);
      map.get(componentId).push(e);
    }
    return map;
  }

  _identifyAffectedComponents(windowEvents, changes) {
    const affected = new Set();
    for (const e of collectEvidenceEvents(windowEvents)) {
      const comp = e.componentId ||
        this.index.componentByLink.get(e.seriesId) ||
        this.index.componentByNode.get(e.seriesId);
      if (comp) affected.add(comp);
    }
    const structural = collectStructuralChanges(changes);
    for (const linkId of structural.brokenLinks) {
      const comp = this.index.componentByLink.get(linkId);
      if (comp) affected.add(comp);
    }
    for (const linkId of structural.restoredLinks) {
      const comp = this.index.componentByLink.get(linkId);
      if (comp) affected.add(comp);
    }
    for (const deviceId of structural.offlineDevices) {
      const comp = this.index.componentByNode.get(deviceId);
      if (comp) affected.add(comp);
    }
    for (const deviceId of structural.onlineDevices) {
      const comp = this.index.componentByNode.get(deviceId);
      if (comp) affected.add(comp);
    }
    if (affected.size === 0 && (windowEvents && windowEvents.length > 0)) {
      affected.add('cc-unassigned');
    }
    return affected;
  }

  _componentAnalysis(componentId) {
    const component = this.analysis.components.find(c => c.id === componentId);
    if (!component) return { nodes: [], links: [], boundaryLinks: [], bridges: [] };
    const nodeSet = new Set(component.nodes);
    const boundaryLinks = [];
    for (const link of this.index.links) {
      if (component.links.includes(link.id)) continue;
      const touches = nodeSet.has(link.source) || nodeSet.has(link.target);
      if (touches) boundaryLinks.push(link.id);
    }
    return {
      nodes: component.nodes,
      links: component.links,
      boundaryLinks,
      bridges: component.bridges
    };
  }

  _correlateComponent(componentId, events, changes, structuralAll, componentInfo) {
    const relevantLinks = new Set(componentInfo.links);
    const relevantNodes = new Set(componentInfo.nodes);
    const candidateLinkIds = new Set(componentInfo.links);
    for (const id of componentInfo.boundaryLinks || []) candidateLinkIds.add(id);

    const scopedEvents = events.filter(e =>
      relevantLinks.has(e.seriesId) || relevantNodes.has(e.seriesId)
    );

    const scopedChanges = (changes || []).filter(c => {
      if (c.kind === 'link') return candidateLinkIds.has(c.id);
      if (c.kind === 'device') return relevantNodes.has(c.id);
      return false;
    });
    const scopedStructural = collectStructuralChanges(scopedChanges);
    const fullIndex = this.index;
    const allBridges = new Set();
    for (const b of fullIndex.bridgeSet) allBridges.add(b);
    for (const b of componentInfo.bridges) allBridges.add(b);
    const scopedIndex = {
      ...fullIndex,
      bridgeSet: allBridges
    };

    const candidates = [];
    const excluded = [];
    for (const linkId of candidateLinkIds) {
      const link = fullIndex.linkMap.get(linkId);
      if (!link) continue;
      const result = require('./correlation').scoreCandidate(scopedIndex, { kind: 'link', id: linkId }, scopedEvents, scopedStructural);
      if (!result) continue;
      if (result.confidence === 'unknown') {
        excluded.push({ candidate: result.candidate, reason: 'no_supporting_evidence', detail: 'link in component but no evidence' });
      } else {
        candidates.push(result);
      }
    }
    for (const nodeId of componentInfo.nodes) {
      if (!scopedStructural.offlineDevices.has(nodeId)) continue;
      const result = require('./correlation').scoreCandidate(scopedIndex, { kind: 'device', id: nodeId }, scopedEvents, scopedStructural);
      if (result && result.confidence !== 'unknown') candidates.push(result);
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const rank = { critical: 0, warning: 1, info: 2 };
      if (a.severity !== b.severity) return rank[a.severity] - rank[b.severity];
      return compareId(a.candidate.id, b.candidate.id);
    });

    const primary = candidates[0] || null;
    const threshold = primary ? primary.score * 0.8 : 0;
    const concurrent = candidates.filter(c => c.score >= threshold).map(c => ({
      rootCause: c.candidate,
      score: c.score,
      confidence: c.confidence,
      impactedNodes: c.propagation.nodes,
      impactedEventIds: c.propagation.events.map(e => e.id)
    }));

    return {
      primaryRootCause: primary,
      candidates,
      excludedCandidates: excluded,
      concurrentRootCauses: concurrent,
      evidenceEventCount: scopedEvents.length,
      unknown: candidates.length === 0
    };
  }

  getHistory() {
    return this.revisions.slice().sort((a, b) => a.sequence - b.sequence);
  }

  getActive() {
    return Array.from(this.activeByComponent.values()).sort((a, b) => compareId(a.componentId, b.componentId));
  }

  getRevision(id) {
    return this.revisions.find(r => r.id === id) || null;
  }

  propagate(candidateLinkId) {
    return propagationFor(this.snapshot, this.analysis, candidateLinkId);
  }
}

module.exports = { CorrelationTracker };
