'use strict';

const { compareIds } = require('./sort');
const { fnv1aHash, stableStringify } = require('./version');
const {
  analyzeRootCauses,
  computeEvidenceFingerprint,
  makeRevisionId,
  CONFIDENCE
} = require('./rootCause');

const REVISION_REASONS = {
  NEW_EVIDENCE: 'new_evidence',
  LATE_SAMPLE: 'late_sample',
  RECOVERY: 'recovery',
  STRUCTURAL_CHANGE: 'structural_change',
  INITIAL: 'initial'
};

class RootCauseTracker {
  constructor(analysis, options) {
    this.analysis = analysis;
    this.options = {
      includeLowConfidence: true,
      ...(options || {})
    };
    this.currentResult = null;
    this.revisions = [];
    this.revisionNumbers = new Map();
    this.currentFingerprint = null;
    this.affectedComponentIds = new Set();
  }

  updateAnalysis(analysis) {
    this.analysis = analysis;
    const affectedComponents = new Set();
    if (analysis.changeSet) {
      for (const cid of analysis.changeSet.affectedComponentIds) {
        affectedComponents.add(cid);
      }
    }
    if (affectedComponents.size > 0) {
      this.affectedComponentIds = affectedComponents;
    }
  }

  updateEvents(events, reason, metadata) {
    const affectedComponents = this._determineAffectedComponents(events, reason);

    if (this.currentResult) {
      const newResult = analyzeRootCauses(this.analysis, events, this.options);
      const newFingerprint = computeEvidenceFingerprint(newResult);

      if (newFingerprint === this.currentFingerprint) {
        return {
          changed: false,
          result: this.currentResult,
          revision: null
        };
      }

      const componentChanges = this._diffCorrelations(
        this.currentResult,
        newResult,
        affectedComponents
      );

      const hasMeaningfulChange = componentChanges.length > 0 ||
        newResult.unknownCauses.length !== this.currentResult.unknownCauses.length;

      if (!hasMeaningfulChange) {
        this.currentResult = newResult;
        this.currentFingerprint = newFingerprint;
        return {
          changed: false,
          result: this.currentResult,
          revision: null
        };
      }

      const revNumber = this._nextRevisionNumber();
      const evidenceHash = fnv1aHash(newFingerprint + revNumber);
      const revisionId = makeRevisionId('global', revNumber, evidenceHash);

      const revision = {
        revisionId,
        revisionNumber: revNumber,
        reason: reason || REVISION_REASONS.NEW_EVIDENCE,
        timestamp: this._getLatestEventTime(events),
        metadata: metadata || {},
        componentChanges,
        previousFingerprint: this.currentFingerprint,
        newFingerprint,
        supersededCorrelations: componentChanges
          .filter(c => c.previous && c.current &&
            (c.previous.rootCause.entityId !== c.current.rootCause.entityId ||
             c.previous.confidence !== c.current.confidence))
          .map(c => c.previous.correlationId)
      };

      this.revisions.push(revision);
      this.currentResult = newResult;
      this.currentFingerprint = newFingerprint;
      this.affectedComponentIds = new Set();

      return {
        changed: true,
        result: this.currentResult,
        revision
      };
    } else {
      const newResult = analyzeRootCauses(this.analysis, events, this.options);
      const newFingerprint = computeEvidenceFingerprint(newResult);
      const revNumber = this._nextRevisionNumber();
      const evidenceHash = fnv1aHash(newFingerprint + revNumber);
      const revisionId = makeRevisionId('global', revNumber, evidenceHash);

      const revision = {
        revisionId,
        revisionNumber: revNumber,
        reason: REVISION_REASONS.INITIAL,
        timestamp: this._getLatestEventTime(events),
        metadata: metadata || {},
        componentChanges: newResult.correlations.map(c => ({
          componentId: c.componentId,
          previous: null,
          current: {
            correlationId: c.correlationId,
            rootCause: c.rootCause,
            confidence: c.confidence,
            score: c.score.total
          },
          changeType: 'added'
        })),
        previousFingerprint: null,
        newFingerprint,
        supersededCorrelations: []
      };

      this.revisions.push(revision);
      this.currentResult = newResult;
      this.currentFingerprint = newFingerprint;

      return {
        changed: true,
        result: this.currentResult,
        revision
      };
    }
  }

  _determineAffectedComponents(events, reason) {
    const affected = new Set();

    if (this.affectedComponentIds.size > 0) {
      for (const cid of this.affectedComponentIds) {
        affected.add(cid);
      }
    }

    if (events) {
      for (const event of events) {
        if (event.componentId) affected.add(event.componentId);
      }
    }

    if (reason === REVISION_REASONS.LATE_SAMPLE && events) {
      for (const event of events) {
        if (event.componentId) affected.add(event.componentId);
      }
    }

    return affected;
  }

  _diffCorrelations(oldResult, newResult, affectedComponents) {
    const changes = [];
    const oldMap = new Map(oldResult.correlations.map(c => [c.componentId, c]));
    const newMap = new Map(newResult.correlations.map(c => [c.componentId, c]));

    const allComponentIds = new Set([
      ...oldResult.correlations.map(c => c.componentId),
      ...newResult.correlations.map(c => c.componentId)
    ]);

    for (const componentId of allComponentIds) {
      if (affectedComponents.size > 0 && !affectedComponents.has(componentId)) {
        continue;
      }

      const oldCorr = oldMap.get(componentId);
      const newCorr = newResult.correlations.find(c => c.componentId === componentId);

      if (oldCorr && !newCorr) {
        changes.push({
          componentId,
          previous: {
            correlationId: oldCorr.correlationId,
            rootCause: oldCorr.rootCause,
            confidence: oldCorr.confidence,
            score: oldCorr.score.total
          },
          current: null,
          changeType: 'removed',
          reason: 'root_cause_resolved'
        });
      } else if (!oldCorr && newCorr) {
        changes.push({
          componentId,
          previous: null,
          current: {
            correlationId: newCorr.correlationId,
            rootCause: newCorr.rootCause,
            confidence: newCorr.confidence,
            score: newCorr.score.total
          },
          changeType: 'added'
        });
      } else if (oldCorr && newCorr) {
        const rootChanged = oldCorr.rootCause.entityId !== newCorr.rootCause.entityId ||
                           oldCorr.rootCause.type !== newCorr.rootCause.type;
        const confidenceChanged = oldCorr.confidence !== newCorr.confidence;
        const scoreChanged = oldCorr.score.total !== newCorr.score.total;
        const explainedChanged = oldCorr.explainedSymptoms.length !== newCorr.explainedSymptoms.length;

        if (rootChanged || confidenceChanged || scoreChanged || explainedChanged) {
          changes.push({
            componentId,
            previous: {
              correlationId: oldCorr.correlationId,
              rootCause: oldCorr.rootCause,
              confidence: oldCorr.confidence,
              score: oldCorr.score.total
            },
            current: {
              correlationId: newCorr.correlationId,
              rootCause: newCorr.rootCause,
              confidence: newCorr.confidence,
              score: newCorr.score.total
            },
            changeType: rootChanged ? 'root_cause_changed' : 'refined',
            rootCauseChanged: rootChanged
          });
        }
      }
    }

    return changes;
  }

  _nextRevisionNumber() {
    return this.revisions.length + 1;
  }

  _getLatestEventTime(events) {
    if (!events || events.length === 0) return null;
    let maxTime = 0;
    for (const event of events) {
      const t = event.windowStart || event.timestamp || 0;
      if (t > maxTime) maxTime = t;
    }
    return maxTime;
  }

  getResult() {
    return {
      ...this.currentResult,
      revisions: this.revisions.slice(),
      currentRevisionNumber: this.revisions.length
    };
  }

  getRevisions(filter = {}) {
    let result = this.revisions;
    if (filter.componentId) {
      result = result.filter(r =>
        r.componentChanges.some(c => c.componentId === filter.componentId)
      );
    }
    if (filter.reason) {
      result = result.filter(r => r.reason === filter.reason);
    }
    if (filter.sinceRevision) {
      result = result.filter(r => r.revisionNumber > filter.sinceRevision);
    }
    return result;
  }

  getCorrelationHistory(componentId) {
    const history = [];
    for (const rev of this.revisions) {
      const change = rev.componentChanges.find(c => c.componentId === componentId);
      if (change) {
        history.push({
          revisionId: rev.revisionId,
          revisionNumber: rev.revisionNumber,
          reason: rev.reason,
          timestamp: rev.timestamp,
          ...change
        });
      }
    }
    return history;
  }

  reset() {
    this.currentResult = null;
    this.revisions = [];
    this.revisionNumbers.clear();
    this.currentFingerprint = null;
    this.affectedComponentIds.clear();
  }
}

module.exports = {
  RootCauseTracker,
  REVISION_REASONS
};
