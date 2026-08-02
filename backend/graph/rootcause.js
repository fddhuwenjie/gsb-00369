'use strict';

const { compareIds, sortStringArray } = require('./sort');
const { fnv1aHash, stableStringify } = require('./version');
const { buildAdjacency, bfsPath } = require('./algorithms');

const CONFIDENCE = {
  CONFIRMED: 'confirmed',
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
  UNKNOWN: 'unknown'
};

const EVIDENCE_WEIGHTS = {
  bridge_break: 100,
  device_offline: 80,
  sustained_breach: 60,
  data_gap: 40,
  jitter: 20,
  recovery: 0
};

const CAUSE_EVENT_TYPES = new Set([
  'bridge_break',
  'device_offline',
  'sustained_breach',
  'data_gap'
]);

const SYMPTOM_EVENT_TYPES = new Set([
  'jitter',
  'sustained_breach',
  'data_gap',
  'device_alert',
  'link_breach'
]);

function getEventTime(event) {
  if (typeof event.timestamp === 'number') return event.timestamp;
  if (event.windowStart !== undefined) return event.windowStart;
  if (event.time) return new Date(event.time).getTime();
  return 0;
}

function getEventEntityType(event) {
  return event.metricType || event.entityType || 'unknown';
}

function getEventEntityId(event) {
  return event.metricId || event.entityId || event.id;
}

function makeCorrelationId(componentId, evidenceHash) {
  return `rc-${fnv1aHash(`${componentId}|${evidenceHash}`)}`;
}

function makeRevisionId(correlationId, revisionNumber, evidenceHash) {
  return `rev-${fnv1aHash(`${correlationId}|${revisionNumber}|${evidenceHash}`)}`;
}

function collectCandidates(events, analysis) {
  const candidates = [];
  const nodeMap = new Map(analysis.nodes.map(n => [n.id, n]));
  const edgeMap = new Map(analysis.edges.map(e => [e.id, e]));
  const bridgeSet = new Set(analysis.bridges);

  for (const event of events) {
    const entityType = getEventEntityType(event);
    const entityId = getEventEntityId(event);
    const eventTime = getEventTime(event);
    let candidateType = null;
    let evidenceWeight = 0;
    let entity = null;
    let componentId = event.componentId;

    if (entityType === 'link') {
      const edge = edgeMap.get(entityId);
      if (edge) {
        entity = edge;
        if (edge.broken) {
          candidateType = 'bridge_break';
          evidenceWeight = bridgeSet.has(entityId) ? EVIDENCE_WEIGHTS.bridge_break : EVIDENCE_WEIGHTS.data_gap;
        } else if (event.type === 'sustained_breach') {
          candidateType = 'sustained_breach';
          evidenceWeight = EVIDENCE_WEIGHTS.sustained_breach;
        } else if (event.type === 'data_gap') {
          candidateType = 'data_gap';
          evidenceWeight = EVIDENCE_WEIGHTS.data_gap;
        } else if (event.type === 'jitter') {
          candidateType = 'jitter';
          evidenceWeight = EVIDENCE_WEIGHTS.jitter;
        }
        if (!componentId) {
          for (const c of analysis.components) {
            if (c.edgeIds.includes(entityId)) {
              componentId = c.id;
              break;
            }
          }
        }
      }
    } else if (entityType === 'device') {
      const node = nodeMap.get(entityId);
      if (node) {
        entity = node;
        if (event.type === 'sustained_breach' && event.details?.level === 'offline') {
          candidateType = 'device_offline';
          evidenceWeight = EVIDENCE_WEIGHTS.device_offline;
        } else if (event.type === 'data_gap') {
          candidateType = 'data_gap';
          evidenceWeight = EVIDENCE_WEIGHTS.data_gap;
        } else if (event.type === 'jitter') {
          candidateType = 'jitter';
          evidenceWeight = EVIDENCE_WEIGHTS.jitter;
        } else if (event.type === 'sustained_breach') {
          candidateType = 'sustained_breach';
          evidenceWeight = EVIDENCE_WEIGHTS.sustained_breach;
        }
        if (!componentId) {
          for (const c of analysis.components) {
            if (c.nodeIds.includes(entityId)) {
              componentId = c.id;
              break;
            }
          }
        }
      }
    } else if (entityType === 'component') {
      if (event.type === 'data_gap') {
        candidateType = 'data_gap';
        evidenceWeight = EVIDENCE_WEIGHTS.data_gap;
      }
    }

    if (candidateType) {
      candidates.push({
        id: `cand-${fnv1aHash(`${candidateType}|${entityType}|${entityId}|${eventTime}`)}`,
        type: candidateType,
        entityType,
        entityId,
        componentId,
        eventId: event.id,
        event,
        evidenceWeight,
        timestamp: eventTime,
        isBridge: entityType === 'link' && bridgeSet.has(entityId),
        isStructural: candidateType === 'bridge_break' || candidateType === 'device_offline'
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    if (a.evidenceWeight !== b.evidenceWeight) return b.evidenceWeight - a.evidenceWeight;
    return compareIds(a.entityId, b.entityId);
  });

  return candidates;
}

function collectSymptoms(events, analysis) {
  const symptoms = [];
  const nodeMap = new Map(analysis.nodes.map(n => [n.id, n]));
  const edgeMap = new Map(analysis.edges.map(e => [e.id, e]));

  for (const event of events) {
    if (event.type === 'recovery') continue;

    const entityType = getEventEntityType(event);
    const entityId = getEventEntityId(event);
    const eventTime = getEventTime(event);

    let componentId = event.componentId;
    if (!componentId) {
      if (entityType === 'link') {
        for (const c of analysis.components) {
          if (c.edgeIds.includes(entityId)) { componentId = c.id; break; }
        }
      } else if (entityType === 'device') {
        for (const c of analysis.components) {
          if (c.nodeIds.includes(entityId)) { componentId = c.id; break; }
        }
      }
    }

    symptoms.push({
      id: `sym-${fnv1aHash(`${event.id}|${entityType}|${entityId}`)}`,
      eventId: event.id,
      event,
      entityType,
      entityId,
      componentId,
      timestamp: eventTime,
      severity: event.severity || 'warning'
    });
  }

  symptoms.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return compareIds(a.entityId, b.entityId);
  });

  return symptoms;
}

function findEvidencePath(candidate, symptom, analysis, adj) {
  if (!adj) adj = buildAdjacency(analysis.nodes, analysis.edges);

  if (candidate.entityType === 'link' && symptom.entityType === 'link') {
    const edge = analysis.edges.find(e => e.id === candidate.entityId);
    if (!edge) return null;

    const sourceNode = edge.source;
    let targetNode;
    const symEdge = analysis.edges.find(e => e.id === symptom.entityId);
    if (symEdge) {
      targetNode = symEdge.source === sourceNode ? symEdge.target : symEdge.source;
    } else {
      return null;
    }

    const pathResult = bfsPath(sourceNode, targetNode, adj);
    if (!pathResult.found) return null;

    return {
      type: 'link_via_graph',
      fromEntity: candidate.entityId,
      toEntity: symptom.entityId,
      nodePath: pathResult.devices,
      edgePath: pathResult.links,
      hops: pathResult.links.length
    };
  }

  if (candidate.entityType === 'device' && symptom.entityType === 'device') {
    const pathResult = bfsPath(candidate.entityId, symptom.entityId, adj);
    if (!pathResult.found) return null;
    return {
      type: 'device_via_graph',
      fromEntity: candidate.entityId,
      toEntity: symptom.entityId,
      nodePath: pathResult.devices,
      edgePath: pathResult.links,
      hops: pathResult.links.length
    };
  }

  if (candidate.entityType === 'link' && symptom.entityType === 'device') {
    const edge = analysis.edges.find(e => e.id === candidate.entityId);
    if (!edge) return null;
    const startNode = edge.source;
    const pathResult = bfsPath(startNode, symptom.entityId, adj);
    if (!pathResult.found) return null;
    return {
      type: 'link_to_device',
      fromEntity: candidate.entityId,
      toEntity: symptom.entityId,
      nodePath: pathResult.devices,
      edgePath: pathResult.links,
      hops: pathResult.links.length
    };
  }

  if (candidate.entityType === 'device' && symptom.entityType === 'link') {
    const symEdge = analysis.edges.find(e => e.id === symptom.entityId);
    if (!symEdge) return null;
    const targetNode = symEdge.source;
    const pathResult = bfsPath(candidate.entityId, targetNode, adj);
    if (!pathResult.found) return null;
    return {
      type: 'device_to_link',
      fromEntity: candidate.entityId,
      toEntity: symptom.entityId,
      nodePath: pathResult.devices,
      edgePath: pathResult.links,
      hops: pathResult.links.length
    };
  }

  return null;
}

function isCandidateOnPath(candidate, path, analysis) {
  if (!path) return false;
  if (candidate.entityType === 'link') {
    return path.edgePath.includes(candidate.entityId);
  }
  if (candidate.entityType === 'device') {
    return path.nodePath.includes(candidate.entityId);
  }
  return false;
}

function scoreCandidate(candidate, symptoms, analysis, adj) {
  const score = {
    total: 0,
    structuralEvidence: 0,
    temporalEvidence: 0,
    topologicalEvidence: 0,
    componentEvidence: 0,
    severityMatch: 0,
    explainedSymptoms: [],
    unexplainedSymptoms: [],
    evidencePaths: [],
    reasons: []
  };

  if (candidate.isStructural) {
    score.structuralEvidence += 50;
    score.reasons.push('structural_change');
  }
  if (candidate.isBridge) {
    score.structuralEvidence += 30;
    score.reasons.push('bridge_candidate');
  }
  if (candidate.evidenceWeight >= 80) {
    score.structuralEvidence += 20;
    score.reasons.push('high_evidence_weight');
  }

  for (const symptom of symptoms) {
    if (symptom.entityId === candidate.entityId &&
        symptom.entityType === candidate.entityType) {
      score.explainedSymptoms.push(symptom);
      score.temporalEvidence += 5;
      continue;
    }

    if (candidate.componentId && symptom.componentId &&
        candidate.componentId !== symptom.componentId) {
      score.unexplainedSymptoms.push(symptom);
      continue;
    }

    const path = findEvidencePath(candidate, symptom, analysis, adj);
    if (path && path.hops >= 0) {
      const timeDiff = symptom.timestamp - candidate.timestamp;
      if (timeDiff >= 0) {
        score.temporalEvidence += 10;
        score.topologicalEvidence += Math.max(1, 20 - path.hops * 2);
        score.explainedSymptoms.push(symptom);
        score.evidencePaths.push({
          symptomId: symptom.id,
          path
        });
        score.reasons.push(`explains_${symptom.entityId}_via_${path.hops}_hops`);
      } else {
        score.unexplainedSymptoms.push(symptom);
      }
    } else {
      score.unexplainedSymptoms.push(symptom);
    }
  }

  if (candidate.componentId) {
    const componentSymptoms = symptoms.filter(s => s.componentId === candidate.componentId);
    if (componentSymptoms.length > 0) {
      score.componentEvidence += 10;
    }
  }

  const severityOrder = { critical: 3, warning: 2, info: 1 };
  const candidateSev = candidate.event?.severity || 'warning';
  for (const s of score.explainedSymptoms) {
    if (severityOrder[candidateSev] >= severityOrder[s.severity]) {
      score.severityMatch += 2;
    }
  }

  score.total = score.structuralEvidence + score.temporalEvidence +
                score.topologicalEvidence + score.componentEvidence +
                score.severityMatch;

  return score;
}

function determineConfidence(score, candidate, totalSymptoms) {
  if (totalSymptoms === 0) {
    return CONFIDENCE.UNKNOWN;
  }

  const explainedRatio = score.explainedSymptoms.length / totalSymptoms;
  const hasGraphPath = score.evidencePaths.length > 0;
  const hasSelfEvidence = score.explainedSymptoms.some(s =>
    s.entityId === candidate.entityId && s.entityType === candidate.entityType
  );

  if (candidate.type === 'bridge_break' && explainedRatio >= 0.5 && (hasGraphPath || hasSelfEvidence)) {
    return CONFIDENCE.CONFIRMED;
  }

  if (candidate.isStructural && explainedRatio >= 0.5 && score.total >= 60) {
    return CONFIDENCE.HIGH;
  }

  if (score.total >= 50 && explainedRatio >= 0.3) {
    return CONFIDENCE.MEDIUM;
  }

  if (score.total >= 15 && explainedRatio > 0) {
    return CONFIDENCE.LOW;
  }

  return CONFIDENCE.UNKNOWN;
}

function getExclusionReason(candidate, bestCandidate, score, bestScore, symptoms) {
  if (candidate.id === bestCandidate.id) return null;

  if (score.explainedSymptoms.length === 0) {
    return { reason: 'no_symptoms_explained', details: 'Candidate does not explain any observed symptoms via graph topology' };
  }

  if (score.total < bestScore.total * 0.3) {
    return { reason: 'significantly_lower_score', details: `Score ${score.total} is less than 30% of best score ${bestScore.total}` };
  }

  if (candidate.timestamp > bestCandidate.timestamp && candidate.isStructural && bestCandidate.isStructural) {
    return { reason: 'later_causal_event', details: `Candidate occurred at ${candidate.timestamp}, after best candidate at ${bestCandidate.timestamp}` };
  }

  if (!candidate.isStructural && bestCandidate.isStructural) {
    return { reason: 'non_structural_vs_structural', details: 'Non-structural candidate has weaker evidence than structural cause' };
  }

  if (score.explainedSymptoms.length < bestScore.explainedSymptoms.length) {
    return {
      reason: 'fewer_symptoms_explained',
      details: `Explains ${score.explainedSymptoms.length}/${symptoms.length} symptoms vs best ${bestScore.explainedSymptoms.length}/${symptoms.length}`
    };
  }

  return { reason: 'lower_combined_score', details: `Combined evidence score ${score.total} < ${bestScore.total}` };
}

function analyzeRootCauses(analysis, events, rawOptions) {
  const options = {
    includeLowConfidence: true,
    ...(rawOptions || {})
  };

  if (!events || events.length === 0) {
    return {
      version: analysis.version,
      correlations: [],
      unknownCauses: [],
      totalEvents: 0,
      analyzedAt: null
    };
  }

  const adj = buildAdjacency(analysis.nodes, analysis.edges);
  const candidates = collectCandidates(events, analysis);
  const symptoms = collectSymptoms(events, analysis);

  const componentEvents = new Map();
  for (const event of events) {
    const cid = event.componentId || '_unknown';
    if (!componentEvents.has(cid)) componentEvents.set(cid, []);
    componentEvents.get(cid).push(event);
  }

  const correlations = [];
  const unknownCauses = [];

  for (const [componentId, compEvents] of componentEvents.entries()) {
    if (componentId === '_unknown') continue;

    const compCandidates = candidates.filter(c => c.componentId === componentId);
    const compSymptoms = symptoms.filter(s => s.componentId === componentId);

    if (compCandidates.length === 0 && compSymptoms.length > 0) {
      const symptomIds = compSymptoms.map(s => s.eventId).sort();
      const evidenceHash = fnv1aHash(stableStringify(symptomIds));
      unknownCauses.push({
        componentId,
        correlationId: makeCorrelationId(componentId, evidenceHash),
        confidence: CONFIDENCE.UNKNOWN,
        reason: 'no_candidate_found',
        symptoms: compSymptoms.map(s => ({
          eventId: s.eventId,
          entityType: s.entityType,
          entityId: s.entityId,
          severity: s.severity,
          timestamp: s.timestamp
        })),
        message: `Unable to determine root cause for ${compSymptoms.length} symptom(s) in component ${componentId}: no structural or metric breach candidate found`
      });
      continue;
    }

    if (compCandidates.length === 0) continue;

    const scoredCandidates = compCandidates.map(candidate => ({
      candidate,
      score: scoreCandidate(candidate, compSymptoms, analysis, adj)
    }));

    scoredCandidates.sort((a, b) => {
      if (b.score.total !== a.score.total) return b.score.total - a.score.total;
      if (a.candidate.timestamp !== b.candidate.timestamp) return a.candidate.timestamp - b.candidate.timestamp;
      if (b.candidate.evidenceWeight !== a.candidate.evidenceWeight) {
        return b.candidate.evidenceWeight - a.candidate.evidenceWeight;
      }
      return compareIds(a.candidate.entityId, b.candidate.entityId);
    });

    const best = scoredCandidates[0];
    const confidence = determineConfidence(best.score, best.candidate, compSymptoms.length);

    const excludedCandidates = scoredCandidates.slice(1).map(sc => {
      const exclusion = getExclusionReason(sc.candidate, best.candidate, sc.score, best.score, compSymptoms);
      return {
        candidateId: sc.candidate.id,
        type: sc.candidate.type,
        entityType: sc.candidate.entityType,
        entityId: sc.candidate.entityId,
        score: sc.score.total,
        explainedSymptomCount: sc.score.explainedSymptoms.length,
        confidence: determineConfidence(sc.score, sc.candidate, compSymptoms.length),
        exclusion
      };
    }).filter(e => e.exclusion !== null);

    if (confidence === CONFIDENCE.UNKNOWN) {
      const symptomIds = compSymptoms.map(s => s.eventId).sort();
      const evidenceHash = fnv1aHash(stableStringify(symptomIds));
      unknownCauses.push({
        componentId,
        correlationId: makeCorrelationId(componentId, evidenceHash),
        confidence: CONFIDENCE.UNKNOWN,
        reason: 'insufficient_evidence',
        bestCandidate: {
          type: best.candidate.type,
          entityType: best.candidate.entityType,
          entityId: best.candidate.entityId,
          score: best.score.total
        },
        symptoms: compSymptoms.map(s => ({
          eventId: s.eventId,
          entityType: s.entityType,
          entityId: s.entityId,
          severity: s.severity,
          timestamp: s.timestamp
        })),
        message: `Unable to determine root cause for ${compSymptoms.length} symptom(s) in component ${componentId}: best candidate has insufficient evidence (score ${best.score.total})`
      });
      continue;
    }

    const evidenceHash = fnv1aHash(stableStringify({
      best: best.candidate.id,
      score: best.score.total,
      confidence,
      events: compEvents.map(e => e.id).sort()
    }));

    const correlationId = makeCorrelationId(componentId, evidenceHash);

    const affectedEntities = new Set();
    for (const s of best.score.explainedSymptoms) {
      affectedEntities.add(`${s.entityType}:${s.entityId}`);
    }
    affectedEntities.add(`${best.candidate.entityType}:${best.candidate.entityId}`);

    correlations.push({
      correlationId,
      componentId,
      confidence,
      rootCause: {
        type: best.candidate.type,
        entityType: best.candidate.entityType,
        entityId: best.candidate.entityId,
        eventId: best.candidate.eventId,
        timestamp: best.candidate.timestamp,
        isBridge: best.candidate.isBridge,
        isStructural: best.candidate.isStructural
      },
      score: {
        total: best.score.total,
        structuralEvidence: best.score.structuralEvidence,
        temporalEvidence: best.score.temporalEvidence,
        topologicalEvidence: best.score.topologicalEvidence,
        componentEvidence: best.score.componentEvidence,
        severityMatch: best.score.severityMatch
      },
      reasons: best.score.reasons,
      evidencePaths: best.score.evidencePaths,
      explainedSymptoms: best.score.explainedSymptoms.map(s => ({
        eventId: s.eventId,
        entityType: s.entityType,
        entityId: s.entityId,
        severity: s.severity,
        timestamp: s.timestamp
      })),
      unexplainedSymptoms: best.score.unexplainedSymptoms.map(s => ({
        eventId: s.eventId,
        entityType: s.entityType,
        entityId: s.entityId,
        severity: s.severity,
        timestamp: s.timestamp
      })),
      excludedCandidates,
      affectedEntities: Array.from(affectedEntities).sort(),
      totalSymptoms: compSymptoms.length
    });
  }

  correlations.sort((a, b) => {
    if (a.componentId !== b.componentId) return compareIds(a.componentId, b.componentId);
    return compareIds(a.correlationId, b.correlationId);
  });

  unknownCauses.sort((a, b) => compareIds(a.componentId, b.componentId));

  return {
    version: analysis.version,
    correlations,
    unknownCauses,
    totalEvents: events.length,
    totalCandidates: candidates.length,
    totalSymptoms: symptoms.length
  };
}

function computeEvidenceFingerprint(correlationResult) {
  const key = stableStringify({
    correlations: correlationResult.correlations.map(c => ({
      id: c.correlationId,
      root: c.rootCause,
      score: c.score.total,
      conf: c.confidence,
      explained: c.explainedSymptoms.map(s => s.eventId).sort(),
      excluded: c.excludedCandidates.map(e => e.candidateId).sort()
    })),
    unknown: correlationResult.unknownCauses.map(u => ({
      id: u.correlationId,
      comp: u.componentId
    }))
  });
  return fnv1aHash(key);
}

module.exports = {
  CONFIDENCE,
  EVIDENCE_WEIGHTS,
  collectCandidates,
  collectSymptoms,
  findEvidencePath,
  scoreCandidate,
  determineConfidence,
  analyzeRootCauses,
  computeEvidenceFingerprint,
  makeCorrelationId,
  makeRevisionId,
  getEventTime
};
