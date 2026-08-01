'use strict';

// 根因关联单元测试：多故障并发、桥断开、孤立设备、迟到样本、恢复顺序、
// 相同证据相同排序、缺少证据返回未知。

const test = require('node:test');
const assert = require('node:assert');
const { RootCauseAnalyzer, analyzeGraph, stableStringify } = require('../graph');

const PARAMS = { thresholds: { warning: 80, critical: 90 } };

function dev(id) {
  return { id, hostname: id, ip: '', type: 'router', ports: 1, subnet: null, x: 0, y: 0, status: 'online' };
}
function lnk(id, s, t, broken = false) {
  return { id, source: s, target: t, bandwidth: 100, broken, utilization: 0 };
}
function topologyOf(nodes, links) {
  return analyzeGraph({ devices: nodes, links, alerts: [] }, PARAMS);
}
function ev(windowIndex, entityId, type, kind, severity = 'warning') {
  return {
    id: `ev:w${windowIndex}:${entityId}:${type}`,
    type,
    entityId,
    kind,
    componentId: null, // 由分析器按结构分量解析
    windowId: 'w' + windowIndex,
    windowIndex,
    severity
  };
}

// 拓扑：n1-n2-n3（l2 是桥），n2-n4（l3 是桥）
const NODES = [dev('n1'), dev('n2'), dev('n3'), dev('n4')];

test('桥断开：断开的结构桥是根因，下游症状被解释，证据路径与影响面正确', () => {
  const topo = topologyOf(NODES, [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3', true), lnk('l3', 'n2', 'n4')]);
  const events = [
    ev(0, 'l2', 'gap', 'link'), // 桥指标停报，早于症状
    ev(1, 'n3', 'gap', 'device'), // 下游设备缺口
    ev(1, 'n3', 'sustained_violation', 'device', 'critical'),
    ev(2, 'l3', 'sustained_violation', 'link') // 无关症状
  ];
  const rca = new RootCauseAnalyzer(PARAMS);
  const state = rca.update({ topology: topo, events });

  assert.strictEqual(state.incidents.length, 1);
  const inc = state.incidents[0];
  assert.strictEqual(inc.incidentId, 'inc:n1');
  assert.strictEqual(inc.status, 'identified');

  const root = inc.rootCauses[0];
  assert.strictEqual(root.entityId, 'l2');
  assert.strictEqual(root.confidence, 'high'); // 桥断开 + 缺口 + 方向 + 先后
  assert.ok(root.evidence.includes('BRIDGE_BROKEN'));
  assert.ok(root.evidence.includes('BRIDGE_GAP'));
  assert.ok(root.evidence.includes('DIRECTION'));
  assert.ok(root.evidence.includes('ORDERING'));
  assert.ok(root.explains.includes('ev:w1:n3:gap'), '必须解释下游缺口症状');

  // 证据路径：l2 下游端点 n3 出发可达症状实体
  assert.ok(root.evidencePath.nodes.length > 0);
  // 影响面：n3 被隔离
  assert.deepStrictEqual(inc.impacted.nodeIds, ['n3']);
  assert.deepStrictEqual(inc.impacted.edgeIds, ['l2']);

  // l3 只有自身症状且不解释他人 => 被排除并给出理由
  const l3ex = inc.excluded.find(e => e.entityId === 'l3');
  assert.ok(l3ex, 'l3 必须在被排除候选中');
  assert.ok(l3ex.reasons.includes('SYMPTOM_ONLY') || l3ex.reasons.includes('INSUFFICIENT_EVIDENCE'));
});

test('多故障并发：两个分量各自定位根因；同分量双桥断开按分数与 ID 稳定排序', () => {
  // 分量 A：a1-a2-a3（la2 断）；分量 B：b1-b2-b3（lb2 断）
  const nodes = [dev('a1'), dev('a2'), dev('a3'), dev('b1'), dev('b2'), dev('b3')];
  const links = [
    lnk('la1', 'a1', 'a2'), lnk('la2', 'a2', 'a3', true),
    lnk('lb1', 'b1', 'b2'), lnk('lb2', 'b2', 'b3', true)
  ];
  const topo = topologyOf(nodes, links);
  const events = [
    ev(0, 'la2', 'gap', 'link'), ev(1, 'a3', 'gap', 'device'),
    ev(0, 'lb2', 'gap', 'link'), ev(1, 'b3', 'gap', 'device')
  ];
  const rca = new RootCauseAnalyzer(PARAMS);
  const state = rca.update({ topology: topo, events });
  assert.strictEqual(state.incidents.length, 2);
  assert.strictEqual(state.incidents[0].rootCauses[0].entityId, 'la2');
  assert.strictEqual(state.incidents[1].rootCauses[0].entityId, 'lb2');

  // 同分量双桥断开：c1-c2-c3-c4，lc2、lc3 都断
  const topo2 = topologyOf(
    [dev('c1'), dev('c2'), dev('c3'), dev('c4')],
    [lnk('lc1', 'c1', 'c2'), lnk('lc2', 'c2', 'c3', true), lnk('lc3', 'c3', 'c4', true)]
  );
  const events2 = [
    ev(0, 'lc2', 'gap', 'link'), ev(0, 'lc3', 'gap', 'link'),
    ev(1, 'c3', 'gap', 'device'), ev(1, 'c4', 'gap', 'device')
  ];
  const rca2 = new RootCauseAnalyzer(PARAMS);
  const state2 = rca2.update({ topology: topo2, events: events2 });
  const inc = state2.incidents[0];
  assert.strictEqual(inc.rootCauses.length, 2);
  const ids = inc.rootCauses.map(r => r.entityId);
  assert.deepStrictEqual(ids, ['lc2', 'lc3'], '同分排序必须确定性（分数相同按 ID）');
  assert.deepStrictEqual(inc.impacted.nodeIds, ['c3', 'c4']);
});

test('孤立设备：自身离线可定位，仅缺口证据不足返回未知', () => {
  // 孤立设备离线：根因即自身
  const topo = topologyOf([dev('iso')], []);
  const rca = new RootCauseAnalyzer(PARAMS);
  const state = rca.update({
    topology: topo,
    events: [ev(0, 'iso', 'sustained_violation', 'device', 'critical')]
  });
  const inc = state.incidents[0];
  assert.strictEqual(inc.status, 'identified');
  assert.strictEqual(inc.rootCauses[0].entityId, 'iso');
  assert.ok(inc.rootCauses[0].evidence.includes('DEVICE_OFFLINE'));

  // 孤立设备只有缺口：缺少因果证据 => 明确未知
  const rca2 = new RootCauseAnalyzer(PARAMS);
  const state2 = rca2.update({ topology: topo, events: [ev(0, 'iso', 'gap', 'device')] });
  const inc2 = state2.incidents[0];
  assert.strictEqual(inc2.status, 'unknown');
  assert.strictEqual(inc2.unknownReason, 'INSUFFICIENT_EVIDENCE');
  assert.strictEqual(inc2.rootCauses.length, 0);
  assert.ok(inc2.excluded.some(e => e.entityId === 'iso'));
});

test('迟到样本：仅重算受影响分量，追加 late_metrics 修订而非覆盖历史', () => {
  // 拓扑无断链：只有下游症状时缺少因果证据 => unknown
  const topo = topologyOf(NODES, [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3'), lnk('l3', 'n2', 'n4')]);
  const rca = new RootCauseAnalyzer(PARAMS);

  // 第一批：只有下游症状，无因果证据 => unknown
  const s1 = rca.update({ topology: topo, events: [ev(2, 'n3', 'gap', 'device'), ev(3, 'n3', 'gap', 'device')] });
  assert.strictEqual(s1.incidents[0].status, 'unknown');
  assert.strictEqual(s1.revisions.length, 0);

  // 迟到样本：窗口 0 的桥缺口证据晚到（早于已有症状窗口）
  const s2 = rca.update({
    topology: topo,
    events: [ev(2, 'n3', 'gap', 'device'), ev(3, 'n3', 'gap', 'device'), ev(0, 'l2', 'gap', 'link')]
  });
  const inc = s2.incidents[0];
  assert.strictEqual(inc.status, 'identified');
  assert.strictEqual(inc.rootCauses[0].entityId, 'l2');
  assert.strictEqual(s2.revisions.length, 1, '必须产生一条修订记录');
  const rev = s2.revisions[0];
  assert.strictEqual(rev.reason, 'late_metrics');
  assert.strictEqual(rev.statusBefore, 'unknown');
  assert.strictEqual(rev.statusAfter, 'identified');
  assert.deepStrictEqual(rev.causesAfter, ['l2']);
  assert.strictEqual(rev.revision, 1);
});

test('恢复顺序：全部症状恢复后事件 resolved，产生 recovery 修订；乱序恢复无效', () => {
  const topo = topologyOf(NODES, [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3', true), lnk('l3', 'n2', 'n4')]);
  const rca = new RootCauseAnalyzer(PARAMS);
  const base = [ev(0, 'l2', 'gap', 'link'), ev(1, 'n3', 'gap', 'device')];
  rca.update({ topology: topo, events: base });

  // 乱序恢复：recovery 窗口早于症状窗口 => 不得 resolved
  const s1 = rca.update({ topology: topo, events: [...base, ev(0, 'n3', 'recovery', 'device')] });
  assert.strictEqual(s1.incidents[0].status, 'identified');

  // 正确顺序恢复：窗口 4 恢复所有症状实体
  const s2 = rca.update({
    topology: topo,
    events: [...base, ev(0, 'n3', 'recovery', 'device'), ev(4, 'n3', 'recovery', 'device'), ev(4, 'l2', 'recovery', 'link')]
  });
  const inc = s2.incidents[0];
  assert.strictEqual(inc.status, 'resolved');
  const rev = s2.revisions[s2.revisions.length - 1];
  assert.strictEqual(rev.reason, 'recovery');
  assert.strictEqual(rev.statusAfter, 'resolved');
});

test('确定性：相同证据得到相同根因排序与相同 JSON', () => {
  const topo = topologyOf(NODES, [lnk('l1', 'n1', 'n2'), lnk('l2', 'n2', 'n3', true), lnk('l3', 'n2', 'n4')]);
  const events = [ev(0, 'l2', 'gap', 'link'), ev(1, 'n3', 'gap', 'device'), ev(2, 'l3', 'sustained_violation', 'link')];

  const run = () => {
    const rca = new RootCauseAnalyzer(PARAMS);
    return stableStringify(rca.update({ topology: topo, events }).getState ?? rca.getState());
  };
  const r1 = new RootCauseAnalyzer(PARAMS);
  const out1 = r1.update({ topology: topo, events });
  const r2 = new RootCauseAnalyzer(PARAMS);
  const out2 = r2.update({ topology: topo, events });
  assert.strictEqual(stableStringify(out1), stableStringify(out2));

  // 事件输入顺序打乱 => 同一结果
  const r3 = new RootCauseAnalyzer(PARAMS);
  const out3 = r3.update({ topology: topo, events: events.slice().reverse() });
  assert.strictEqual(stableStringify(out1), stableStringify(out3));

  // 无新证据的重复 update => 无修订、无重算
  const again = r1.update({ topology: topo, events });
  assert.strictEqual(again.revisions.length, 0);
  assert.strictEqual(again.stats.newEventCount, 0);
});

test('迟到样本只重算受影响分量，其他分量结论与对象保持不动', () => {
  const nodes = [dev('a1'), dev('a2'), dev('a3'), dev('b1'), dev('b2'), dev('b3')];
  const links = [
    lnk('la1', 'a1', 'a2'), lnk('la2', 'a2', 'a3', true),
    lnk('lb1', 'b1', 'b2'), lnk('lb2', 'b2', 'b3', true)
  ];
  const topo = topologyOf(nodes, links);
  const rca = new RootCauseAnalyzer(PARAMS);
  const base = [
    ev(1, 'a3', 'gap', 'device'),
    ev(0, 'lb2', 'gap', 'link'), ev(1, 'b3', 'gap', 'device')
  ];
  const s1 = rca.update({ topology: topo, events: base });
  const incB = s1.incidents.find(i => i.incidentId === 'inc:b1');
  assert.strictEqual(incB.rootCauses[0].entityId, 'lb2');

  // 迟到样本只落在分量 A
  const s2 = rca.update({ topology: topo, events: [...base, ev(0, 'la2', 'gap', 'link')] });
  assert.strictEqual(s2.stats.recomputedIncidents, 1, '只重算受影响分量');
  const incB2 = s2.incidents.find(i => i.incidentId === 'inc:b1');
  assert.deepStrictEqual(incB2, incB, '未受影响分量结论必须原样保留');
  assert.strictEqual(s2.revisions.length, 1);
  assert.strictEqual(s2.revisions[0].incidentId, 'inc:a1');
  assert.strictEqual(s2.revisions[0].reason, 'late_metrics');
});
