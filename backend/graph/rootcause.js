'use strict';

// 告警根因关联与影响传播。
// 候选评分只使用结构证据：桥、连通分量分裂、链路方向（相对分量锚点的下游）、
// 事件先后顺序与告警证据；禁止只按时间接近或告警数量排序。
// 每次重算若改变结论则追加稳定的修订记录，绝不静默覆盖历史。

const { compareIds, stableStringify, normalizeParams } = require('./canonical');

// 证据权重（确定性常数）
const SCORE = {
  BRIDGE_BROKEN: 50, // 结构桥上发生断链
  DEVICE_OFFLINE: 40, // 设备离线（critical 持续越阈）
  BRIDGE_GAP: 30, // 桥上出现数据缺口（指标停报）
  DIRECTION: 20, // 下游方向存在被解释的症状
  DEVICE_ALERT: 15, // 设备告警（warning 持续越阈）
  ORDERING: 15, // 候选证据不晚于首个症状窗口
  SELF_VIOLATION: 5, // 候选自身持续越阈
  ALARM_EVIDENCE: 5 // 告警证据引用候选
};

const CONFIDENCE_LEVELS = [
  { min: 85, level: 'high' },
  { min: 50, level: 'medium' },
  { min: 25, level: 'low' }
];

function confidenceOf(score) {
  for (const c of CONFIDENCE_LEVELS) {
    if (score >= c.min) return c.level;
  }
  return null;
}

// 结构分量：忽略 broken 的原始拓扑分区（故障前的“应有”连通性）。
function structuralComponents(nodes, edges) {
  const adj = new Map(nodes.map(n => [n.id, []]));
  for (const e of edges) {
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source).push(e.target);
    adj.get(e.target).push(e.source);
  }
  for (const list of adj.values()) list.sort(compareIds);
  const compOf = new Map();
  const comps = new Map();
  const sortedIds = Array.from(adj.keys()).sort(compareIds);
  for (const start of sortedIds) {
    if (compOf.has(start)) continue;
    const queue = [start];
    compOf.set(start, start);
    const members = [];
    while (queue.length > 0) {
      const id = queue.shift();
      members.push(id);
      for (const next of adj.get(id)) {
        if (!compOf.has(next)) {
          compOf.set(next, start);
          queue.push(next);
        }
      }
    }
    members.sort(compareIds);
    comps.set(start, members);
  }
  return { compOf, comps };
}

// 结构桥：在包含全部链路（忽略 broken）的图上计算的桥。
// 断掉的桥仍是桥（故障前它就是单点依赖）。
function structuralBridges(nodes, edges) {
  const adj = new Map(nodes.map(n => [n.id, []]));
  for (const e of edges) {
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source).push({ to: e.target, edgeId: e.id });
    adj.get(e.target).push({ to: e.source, edgeId: e.id });
  }
  for (const list of adj.values()) {
    list.sort((a, b) => compareIds(a.to, b.to) || compareIds(a.edgeId, b.edgeId));
  }
  const disc = new Map();
  const low = new Map();
  const bridges = new Set();
  let time = 0;
  for (const start of Array.from(adj.keys()).sort(compareIds)) {
    if (disc.has(start)) continue;
    disc.set(start, time);
    low.set(start, time);
    time++;
    const stack = [{ node: start, parentEdge: null, childIdx: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbors = adj.get(frame.node);
      if (frame.childIdx < neighbors.length) {
        const e = neighbors[frame.childIdx++];
        if (e.edgeId === frame.parentEdge) continue;
        if (!disc.has(e.to)) {
          disc.set(e.to, time);
          low.set(e.to, time);
          time++;
          stack.push({ node: e.to, parentEdge: e.edgeId, childIdx: 0 });
        } else {
          low.set(frame.node, Math.min(low.get(frame.node), disc.get(e.to)));
        }
      } else {
        stack.pop();
        if (frame.parentEdge !== null && stack.length > 0) {
          const parent = stack[stack.length - 1].node;
          low.set(parent, Math.min(low.get(parent), low.get(frame.node)));
          if (low.get(frame.node) > disc.get(parent)) bridges.add(frame.parentEdge);
        }
      }
    }
  }
  return bridges;
}

// 活动邻接（排除 broken，含 edgeId，排序）——用于下游/传播计算。
function activeAdjacency(nodes, edges) {
  const adj = new Map(nodes.map(n => [n.id, []]));
  for (const e of edges) {
    if (e.broken) continue;
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source).push({ to: e.target, edgeId: e.id });
    adj.get(e.target).push({ to: e.source, edgeId: e.id });
  }
  for (const list of adj.values()) {
    list.sort((a, b) => compareIds(a.to, b.to) || compareIds(a.edgeId, b.edgeId));
  }
  return adj;
}

// 单故障反事实影响面：修复其他全部断链、仅移除候选时，
// 从锚点不可达的节点集合。避免把其他故障造成的隔离错误归因给本候选。
function detachedSide(anchor, compNodes, compEdges, candidate) {
  // 锚点是方向判定的参照点：移除锚点不构成可归因的下游。
  if (candidate.kind === 'device' && candidate.id === anchor) return new Set();
  const adj = new Map(compNodes.map(id => [id, []]));
  for (const e of compEdges) {
    if (candidate.kind === 'link' && e.id === candidate.id) continue; // 仅移除候选
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source).push(e.target);
    adj.get(e.target).push(e.source);
  }
  for (const list of adj.values()) list.sort(compareIds);
  const reached = new Set();
  if (candidate.kind !== 'device' || candidate.id !== anchor) {
    reached.add(anchor);
    const queue = [anchor];
    while (queue.length > 0) {
      const id = queue.shift();
      for (const next of adj.get(id) || []) {
        if (candidate.kind === 'device' && next === candidate.id) continue;
        if (!reached.has(next)) {
          reached.add(next);
          queue.push(next);
        }
      }
    }
  }
  const detached = new Set();
  for (const id of compNodes) {
    if (!reached.has(id) && id !== candidate.id) detached.add(id);
  }
  return detached;
}

// 确定性 BFS 路径（邻接已排序），用于证据路径。
function bfsPath(adj, start, target) {
  if (start === target) return { nodes: [start], links: [] };
  const parent = new Map();
  const parentEdge = new Map();
  const visited = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    const id = queue.shift();
    for (const e of adj.get(id) || []) {
      if (visited.has(e.to)) continue;
      visited.add(e.to);
      parent.set(e.to, id);
      parentEdge.set(e.to, e.edgeId);
      if (e.to === target) {
        const nodes = [target];
        const links = [];
        let cur = target;
        while (cur !== start) {
          links.push(parentEdge.get(cur));
          cur = parent.get(cur);
          nodes.push(cur);
        }
        nodes.reverse();
        links.reverse();
        return { nodes, links };
      }
      queue.push(e.to);
    }
  }
  return null;
}

class RootCauseAnalyzer {
  constructor(params = {}) {
    this.params = normalizeParams(params);
    this._topologyVersion = null;
    this._nodes = new Map();
    this._edges = new Map();
    this._structural = null; // { compOf, comps }
    this._structuralBridges = new Set();
    this._activeAdj = new Map();
    this._edgeComp = new Map(); // linkId -> 结构分量 ID
    this._seenEventIds = new Set();
    this._incidents = new Map(); // incidentId -> { result, fingerprint, lastEvidenceWindow }
    this._revisions = [];
    this.lastStats = null;
  }

  _entityComp(entityId) {
    if (this._nodes.has(entityId)) return this._structural.compOf.get(entityId) ?? null;
    return this._edgeComp.get(entityId) ?? null;
  }

  _setTopology(topology) {
    this._nodes = new Map(topology.nodes.map(n => [n.id, n]));
    this._edges = new Map(topology.edges.map(e => [e.id, e]));
    this._structural = structuralComponents(topology.nodes, topology.edges);
    this._structuralBridges = structuralBridges(topology.nodes, topology.edges);
    this._activeAdj = activeAdjacency(topology.nodes, topology.edges);
    this._edgeComp = new Map();
    for (const e of topology.edges) {
      this._edgeComp.set(e.id, this._structural.compOf.get(e.source) ?? null);
    }
  }

  // 症状是否被候选解释：自身症状，或症状位于候选失效后的下游影响面。
  _explains(candidate, symptom, detached) {
    if (symptom.entityId === candidate.id) return true;
    if (symptom.kind === 'device') return detached.has(symptom.entityId);
    const edge = this._edges.get(symptom.entityId);
    if (!edge) return false;
    if (detached.has(edge.source) && detached.has(edge.target)) return true;
    // 症状链路一端在下游、另一端就是候选设备自身
    if (candidate.kind === 'device') {
      return (detached.has(edge.source) && edge.target === candidate.id) ||
        (detached.has(edge.target) && edge.source === candidate.id);
    }
    return false;
  }

  _computeIncident(compId, compEvents, alertsByEntity) {
    const incidentId = 'inc:' + compId;
    const compNodes = this._structural.comps.get(compId) || [];
    const symptoms = compEvents.filter(e => e.type !== 'recovery');
    const recoveries = compEvents.filter(e => e.type === 'recovery');
    if (symptoms.length === 0) return null;

    const firstSymptomWindow = Math.min(...symptoms.map(e => e.windowIndex));
    const lastEvidenceWindow = Math.max(...compEvents.map(e => e.windowIndex));

    // 候选：分量内的全部链路与设备
    const compEdges = [];
    const candidates = [];
    for (const e of this._edges.values()) {
      if (this._edgeComp.get(e.id) === compId) {
        compEdges.push(e);
        candidates.push({ id: e.id, kind: 'link' });
      }
    }
    compEdges.sort((a, b) => compareIds(a.id, b.id));
    for (const id of compNodes) candidates.push({ id, kind: 'device' });

    const eventsByEntity = new Map();
    for (const e of compEvents) {
      let list = eventsByEntity.get(e.entityId);
      if (!list) {
        list = [];
        eventsByEntity.set(e.entityId, list);
      }
      list.push(e);
    }

    const rootCauses = [];
    const excluded = [];
    const candInfo = new Map(); // entityId -> { detached, explainedIds, hasBreakEvidence }

    for (const candidate of candidates) {
      const candEvents = eventsByEntity.get(candidate.id) || [];
      const candWindows = candEvents.map(e => e.windowIndex);
      const evidence = [];
      let score = 0;

      if (candidate.kind === 'link') {
        const edge = this._edges.get(candidate.id);
        if (edge && edge.broken && this._structuralBridges.has(candidate.id)) {
          score += SCORE.BRIDGE_BROKEN;
          evidence.push('BRIDGE_BROKEN');
        }
        if (this._structuralBridges.has(candidate.id) && candEvents.some(e => e.type === 'gap')) {
          score += SCORE.BRIDGE_GAP;
          evidence.push('BRIDGE_GAP');
        }
        if (candEvents.some(e => e.type === 'sustained_violation')) {
          score += SCORE.SELF_VIOLATION;
          evidence.push('SELF_VIOLATION');
        }
      } else {
        const off = candEvents.find(e => e.type === 'sustained_violation');
        if (off && off.severity === 'critical') {
          score += SCORE.DEVICE_OFFLINE;
          evidence.push('DEVICE_OFFLINE');
        } else if (off) {
          score += SCORE.DEVICE_ALERT;
          evidence.push('DEVICE_ALERT');
        }
      }
      if (alertsByEntity && alertsByEntity.has(candidate.id)) {
        score += SCORE.ALARM_EVIDENCE;
        evidence.push('ALARM_EVIDENCE');
      }
      const detached = detachedSide(compId, compNodes, compEdges, candidate);
      const explained = symptoms.filter(s => this._explains(candidate, s, detached));
      candInfo.set(candidate.id, {
        candidate,
        detached,
        explainedIds: new Set(explained.map(e => e.id)),
        hasBreakEvidence: evidence.includes('BRIDGE_BROKEN') || evidence.includes('BRIDGE_GAP')
      });
      const explainedOthers = explained.filter(s => s.entityId !== candidate.id);
      if (explainedOthers.length > 0 && detached.size > 0) {
        score += SCORE.DIRECTION;
        evidence.push('DIRECTION');
      }

      // 事件先后：候选证据晚于首个症状 => 排除（不能是原因）
      if (candWindows.length > 0) {
        const firstCandWindow = Math.min(...candWindows);
        if (firstCandWindow > firstSymptomWindow && explained.length === 0) {
          excluded.push({ entityId: candidate.id, kind: candidate.kind, reasons: ['AFTER_SYMPTOMS'] });
          continue;
        }
        if (firstCandWindow <= firstSymptomWindow) {
          score += SCORE.ORDERING;
          evidence.push('ORDERING');
        }
      }

      if (explained.length === 0) {
        excluded.push({
          entityId: candidate.id,
          kind: candidate.kind,
          reasons: [candEvents.length > 0 ? 'SYMPTOM_ONLY' : 'NOT_UPSTREAM']
        });
        continue;
      }

      const confidence = confidenceOf(score);
      if (!confidence) {
        excluded.push({ entityId: candidate.id, kind: candidate.kind, reasons: ['INSUFFICIENT_EVIDENCE'] });
        continue;
      }

      // 证据路径：候选 -> 最远被解释症状（在包含候选链路的活动图上）
      const adj = new Map();
      for (const [k, v] of this._activeAdj) adj.set(k, v.slice());
      if (candidate.kind === 'link') {
        const edge = this._edges.get(candidate.id);
        if (edge && edge.broken) {
          adj.get(edge.source)?.push({ to: edge.target, edgeId: edge.id });
          adj.get(edge.target)?.push({ to: edge.source, edgeId: edge.id });
          adj.get(edge.source)?.sort((a, b) => compareIds(a.to, b.to) || compareIds(a.edgeId, b.edgeId));
          adj.get(edge.target)?.sort((a, b) => compareIds(a.to, b.to) || compareIds(a.edgeId, b.edgeId));
        }
      }
      let bestPath = null;
      let bestSymptom = null;
      const sortedExplained = explained.slice().sort((a, b) => compareIds(a.entityId, b.entityId));
      for (const s of sortedExplained) {
        const target = s.kind === 'device'
          ? s.entityId
          : (() => {
              const edge = this._edges.get(s.entityId);
              if (!edge) return null;
              // 链路症状：以远离候选的端点为目标
              if (candidate.kind === 'link' && candidate.id === s.entityId) return edge.target;
              const pS = bfsPath(adj, candidate.id, edge.source);
              const pT = bfsPath(adj, candidate.id, edge.target);
              const lenS = pS ? pS.nodes.length : Infinity;
              const lenT = pT ? pT.nodes.length : Infinity;
              return lenT >= lenS ? edge.target : edge.source;
            })();
        if (!target) continue;
        const start = candidate.kind === 'device' ? candidate.id : (() => {
          const edge = this._edges.get(candidate.id);
          // 从候选链路位于下游侧的端点开始传播；自身即症状时从 source 起
          if (detached.has(edge.target)) return edge.target;
          if (detached.has(edge.source)) return edge.source;
          return edge.source;
        })();
        const path = bfsPath(adj, start, target);
        if (path && (!bestPath || path.nodes.length > bestPath.nodes.length)) {
          bestPath = path;
          bestSymptom = s;
        }
      }

      rootCauses.push({
        entityId: candidate.id,
        kind: candidate.kind,
        confidence,
        score,
        evidence,
        explains: sortedExplained.map(s => s.id).sort(compareIds),
        evidencePath: bestPath || { nodes: [], links: [] },
        pathSymptom: bestSymptom ? bestSymptom.entityId : null
      });
    }

    rootCauses.sort((a, b) => b.score - a.score || compareIds(a.entityId, b.entityId));

    // 抑制：无断链级证据、且症状完全被上游根因解释的候选 => 降为被排除候选。
    // （例如桥断开导致下游设备离线：设备是受害者而非根因。）
    const finalRootCauses = [];
    for (const rc of rootCauses) {
      const info = candInfo.get(rc.entityId);
      if (info && !info.hasBreakEvidence) {
        const upstream = rootCauses.find(other => {
          if (other === rc) return false;
          const oi = candInfo.get(other.entityId);
          if (!oi) return false;
          let inDetached;
          if (rc.kind === 'device') {
            inDetached = oi.detached.has(rc.entityId);
          } else {
            const edge = this._edges.get(rc.entityId);
            inDetached = !!edge && oi.detached.has(edge.source) && oi.detached.has(edge.target);
          }
          if (!inDetached) return false;
          for (const id of info.explainedIds) {
            if (!oi.explainedIds.has(id)) return false;
          }
          return true;
        });
        if (upstream) {
          excluded.push({
            entityId: rc.entityId,
            kind: rc.kind,
            reasons: ['EXPLAINED_BY_UPSTREAM'],
            upstream: upstream.entityId
          });
          continue;
        }
      }
      finalRootCauses.push(rc);
    }
    rootCauses.length = 0;
    rootCauses.push(...finalRootCauses);

    excluded.sort((a, b) => compareIds(a.entityId, b.entityId));

    // 影响传播：所有根因下游影响面的并集
    const impactedNodes = new Set();
    for (const rc of rootCauses) {
      const detached = detachedSide(compId, compNodes, compEdges, { id: rc.entityId, kind: rc.kind });
      for (const id of detached) impactedNodes.add(id);
    }
    const impactedEdges = [];
    for (const e of this._edges.values()) {
      if (this._edgeComp.get(e.id) !== compId) continue;
      if (impactedNodes.has(e.source) && impactedNodes.has(e.target)) impactedEdges.push(e.id);
      else if (rootCauses.some(rc => rc.kind === 'link' && rc.entityId === e.id)) impactedEdges.push(e.id);
    }
    impactedEdges.sort(compareIds);

    // 恢复判定：每个症状实体存在晚于其最后症状的 recovery 事件
    const symptomEntities = Array.from(new Set(symptoms.map(s => s.entityId))).sort(compareIds);
    const unresolved = symptomEntities.filter(id => {
      const lastSym = Math.max(...symptoms.filter(s => s.entityId === id).map(s => s.windowIndex));
      return !recoveries.some(r => r.entityId === id && r.windowIndex > lastSym);
    });

    let status;
    if (rootCauses.length === 0) {
      status = 'unknown';
    } else if (unresolved.length === 0) {
      status = 'resolved';
    } else {
      status = 'identified';
    }

    return {
      incidentId,
      componentId: compId,
      status,
      unknownReason: rootCauses.length === 0 ? 'INSUFFICIENT_EVIDENCE' : null,
      firstSymptomWindow,
      lastEvidenceWindow,
      symptoms: symptoms.map(s => s.id).sort(compareIds),
      rootCauses,
      excluded,
      impacted: { nodeIds: Array.from(impactedNodes).sort(compareIds), edgeIds: impactedEdges },
      unresolvedEntities: unresolved
    };
  }

  _fingerprint(incident) {
    return stableStringify({
      status: incident.status,
      symptoms: incident.symptoms,
      causes: incident.rootCauses.map(r => [r.entityId, r.confidence, r.score]),
      impacted: incident.impacted
    });
  }

  // 输入最新拓扑分析、累计窗口事件、结构 change set 与告警证据。
  // 只重算受影响分量的事件；结论变化时追加修订记录。
  update({ topology, events = [], changeSet = null, alerts = [] }) {
    const oldCompOf = this._structural ? this._structural.compOf : null;
    const topologyChanged = topology && topology.version !== this._topologyVersion;
    if (topologyChanged) {
      this._setTopology(topology);
      this._topologyVersion = topology.version;
    }

    const newEvents = events.filter(e => !this._seenEventIds.has(e.id));
    for (const e of newEvents) this._seenEventIds.add(e.id);

    const affected = new Set();
    for (const e of newEvents) {
      const comp = this._entityComp(e.entityId);
      if (comp) affected.add(comp);
    }
    if (topologyChanged) {
      if (changeSet && Array.isArray(changeSet.affectedNodeIds)) {
        for (const id of changeSet.affectedNodeIds) {
          const comp = this._structural.compOf.get(id) ?? (oldCompOf && oldCompOf.get(id));
          if (comp) affected.add(comp);
        }
      } else if (this._incidents.size === 0) {
        for (const comp of this._structural.comps.keys()) affected.add(comp);
      }
    }

    const alertsByEntity = new Map();
    for (const a of alerts || []) {
      const ref = a.deviceId || a.linkId;
      if (ref) alertsByEntity.set(ref, true);
    }

    const eventsByComp = new Map();
    for (const e of events) {
      const comp = this._entityComp(e.entityId);
      if (!comp) continue;
      let list = eventsByComp.get(comp);
      if (!list) {
        list = [];
        eventsByComp.set(comp, list);
      }
      list.push(e);
    }

    let recomputed = 0;
    const newRevisions = [];
    for (const compId of Array.from(affected).sort(compareIds)) {
      const compEvents = eventsByComp.get(compId) || [];
      const incidentId = 'inc:' + compId;
      const incident = this._computeIncident(compId, compEvents, alertsByEntity);
      const prev = this._incidents.get(incidentId);
      recomputed++;

      if (!incident) {
        this._incidents.delete(incidentId);
        continue;
      }
      const fingerprint = this._fingerprint(incident);
      if (prev && prev.fingerprint === fingerprint) {
        prev.result = incident; // 指纹未变：内容等价，直接保留
        continue;
      }

      // 结论变化 => 追加修订记录（不覆盖历史）
      if (prev) {
        const lateEvent = newEvents.some(e =>
          this._entityComp(e.entityId) === compId && e.windowIndex <= prev.result.lastEvidenceWindow
        );
        const recoveryEvent = newEvents.some(e =>
          this._entityComp(e.entityId) === compId && e.type === 'recovery'
        );
        const reason = lateEvent
          ? 'late_metrics'
          : recoveryEvent
            ? 'recovery'
            : topologyChanged
              ? 'topology_change'
              : 'new_evidence';
        const revision = {
          id: `rev:${incidentId}:${prev.revisionCount + 1}`,
          incidentId,
          revision: prev.revisionCount + 1,
          reason,
          evidenceWindow: incident.lastEvidenceWindow,
          statusBefore: prev.result.status,
          statusAfter: incident.status,
          causesBefore: prev.result.rootCauses.map(r => r.entityId),
          causesAfter: incident.rootCauses.map(r => r.entityId)
        };
        this._revisions.push(revision);
        newRevisions.push(revision);
      }

      this._incidents.set(incidentId, {
        result: incident,
        fingerprint,
        revisionCount: prev ? prev.revisionCount + 1 : 0
      });
    }

    this.lastStats = {
      recomputedIncidents: recomputed,
      totalIncidents: this._incidents.size,
      reusedIncidents: this._incidents.size - recomputed,
      newEventCount: newEvents.length
    };
    return this.getState(newRevisions);
  }

  getState(lastRevisions = []) {
    const incidents = Array.from(this._incidents.values())
      .map(i => i.result)
      .sort((a, b) => compareIds(a.incidentId, b.incidentId));
    return {
      incidents,
      revisions: this._revisions.slice(),
      stats: { ...(this.lastStats || {}), lastRevisions: lastRevisions.map(r => r.id) }
    };
  }
}

module.exports = { RootCauseAnalyzer, SCORE, CONFIDENCE_LEVELS };
