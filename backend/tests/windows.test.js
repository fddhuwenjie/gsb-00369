'use strict';

// 时间窗口分析单元测试：分类、确定性、增量重算、分批/一次输入差分。

const test = require('node:test');
const assert = require('node:assert');
const { WindowAnalyzer, analyzeGraph, stableStringify } = require('../graph');

const WINDOW_MS = 60000;
const PARAMS = { windowMs: WINDOW_MS, thresholds: { warning: 80, critical: 90 } };
const T0 = Date.parse('2026-08-01T00:00:00.000Z');

function ts(offsetMs) {
  return new Date(T0 + offsetMs).toISOString();
}

// 生成一条指标快照。links: {id: util}, devices: {id: status}
function ms(offsetMs, links = {}, devices = {}) {
  return { timestamp: ts(offsetMs), metrics: { links, devices } };
}

const TOPOLOGY_SNAPSHOT = {
  devices: [
    { id: 'd1', hostname: 'd1', ip: '', type: 'router', ports: 1, subnet: null, x: 0, y: 0, status: 'online' },
    { id: 'd2', hostname: 'd2', ip: '', type: 'router', ports: 1, subnet: null, x: 0, y: 0, status: 'online' },
    { id: 'd3', hostname: 'd3', ip: '', type: 'router', ports: 1, subnet: null, x: 0, y: 0, status: 'online' }
  ],
  links: [
    { id: 'l1', source: 'd1', target: 'd2', bandwidth: 100, broken: false, utilization: 0 },
    { id: 'l2', source: 'd2', target: 'd3', bandwidth: 100, broken: false, utilization: 0 }
  ],
  alerts: []
};

function makeAnalyzer() {
  const topo = analyzeGraph(TOPOLOGY_SNAPSHOT, PARAMS);
  return new WindowAnalyzer(PARAMS, { devices: topo.nodes, links: topo.edges });
}

test('窗口分类：持续越阈 / 瞬时抖动 / 恢复 / 数据缺口', () => {
  const a = makeAnalyzer();
  a.ingest([
    // 窗口 w0：l1 全部样本越阈 => 持续越阈；l2 越阈后回落 => 瞬时抖动；d1 offline => 越阈
    ms(1000, { l1: 85, l2: 88 }, { d1: 'offline' }),
    ms(2000, { l1: 92, l2: 40 }),
    // 窗口 w1：l1 无样本 => 数据缺口；l2 仍正常（前一窗口抖动 => 恢复）；d1 恢复 online
    ms(61000, { l2: 30 }, { d1: 'online' }),
    // 窗口 w2：l1 正常（前一窗口缺口 => 不算恢复）；l2 正常
    ms(121000, { l1: 50, l2: 20 })
  ]);

  const state = a.getState();
  assert.strictEqual(state.windows.length, 3);

  const l1 = state.entities.find(e => e.id === 'l1');
  assert.deepStrictEqual(l1.windows.map(w => w.state), ['violated', 'gap', 'normal']);
  const l2 = state.entities.find(e => e.id === 'l2');
  assert.deepStrictEqual(l2.windows.map(w => w.state), ['flapping', 'recovered', 'normal']);
  const d1 = state.entities.find(e => e.id === 'd1');
  assert.deepStrictEqual(d1.windows.map(w => w.state), ['violated', 'recovered', 'gap']);

  const eventTypes = Object.fromEntries(state.events.map(e => [e.id, e.type]));
  const w0 = state.windows[0].id;
  const w1 = state.windows[1].id;
  assert.strictEqual(eventTypes[`ev:${w0}:l1:sustained_violation`], 'sustained_violation');
  assert.strictEqual(eventTypes[`ev:${w0}:l2:flapping`], 'flapping');
  assert.strictEqual(eventTypes[`ev:${w1}:l2:recovery`], 'recovery');
  assert.strictEqual(eventTypes[`ev:${w1}:l1:gap`], 'gap');
  // l1 在 w2 只是缺口后的正常，不产生 recovery 事件
  assert.ok(!state.events.some(e => e.entityId === 'l1' && e.windowId === state.windows[2].id));
});

test('确定性：事件 ID 与顺序与运行次数、系统时间无关', () => {
  const input = [
    ms(1000, { l1: 95 }, { d1: 'alert' }),
    ms(2000, { l1: 95 }),
    ms(61000, { l1: 10 }, { d1: 'online' })
  ];
  const r1 = makeAnalyzer();
  r1.ingest(input);
  const s1 = stableStringify(r1.getState());

  // 另起一个分析器，在“另一个系统时刻”跑同样数据
  const r2 = makeAnalyzer();
  r2.ingest(input.map(x => ({ ...x })));
  const s2 = stableStringify(r2.getState());

  assert.strictEqual(s1, s2, '相同快照序列和参数必须得到相同事件 ID、顺序和分量摘要');
  const ev1 = r1.getState().events.map(e => e.id);
  assert.deepStrictEqual(ev1, r2.getState().events.map(e => e.id));
});

test('差分：同一序列分批输入与一次输入得到相同最终分析结果', () => {
  // 4 个窗口、3 个实体、40 条快照
  const seq = [];
  for (let i = 0; i < 40; i++) {
    const w = Math.floor(i / 10);
    seq.push(ms(
      w * WINDOW_MS + (i % 10) * 5000,
      { l1: i % 7 === 0 ? 95 : 50, l2: w === 2 ? 85 : 30 },
      { d1: w === 1 ? 'offline' : 'online' }
    ));
  }

  const once = makeAnalyzer();
  once.ingest(seq);

  const batched = makeAnalyzer();
  batched.ingest(seq.slice(0, 7));
  batched.ingest(seq.slice(7, 25));
  batched.ingest(seq.slice(25));

  assert.strictEqual(stableStringify(once.getState()), stableStringify(batched.getState()));

  // 更强结论：批次乱序输入也收敛到同一结果（摄入按时间戳排序、重算按窗口级联）
  const shuffled = makeAnalyzer();
  shuffled.ingest(seq.slice(25));
  shuffled.ingest(seq.slice(0, 7));
  shuffled.ingest(seq.slice(7, 25));
  assert.strictEqual(stableStringify(once.getState()), stableStringify(shuffled.getState()));
});

test('窗口推进只重算受影响分量摘要', () => {
  const a = makeAnalyzer();
  a.ingest([ms(1000, { l1: 50 }), ms(61000, { l1: 55 }), ms(121000, { l1: 60 })]);
  const before = a.getState();
  const summaryKey = s => `${s.windowId}|${s.componentId}`;
  const beforeSummaries = new Map(before.components.map(s => [summaryKey(s), s]));
  assert.strictEqual(beforeSummaries.size, 3);

  // 新窗口只包含 l2 样本：只新增该窗口摘要，旧摘要对象不被重算
  const stats = a.ingest([ms(181000, { l2: 85 })]);
  assert.deepStrictEqual(stats.touchedEntities, ['l2']);
  assert.strictEqual(stats.recomputedComponentSummaries, 1, '只有受影响窗口的分量摘要被重算');

  const after = a.getState();
  const afterSummaries = new Map(after.components.map(s => [summaryKey(s), s]));
  assert.strictEqual(afterSummaries.size, 4);
  for (const [key, s] of beforeSummaries) {
    assert.deepStrictEqual(afterSummaries.get(key), s, `旧窗口摘要 ${key} 不得变化`);
  }
});

test('分量摘要按稳定分量 ID 归类', () => {
  // 断开 l2 => d3 独立成第二个分量
  const broken = {
    ...TOPOLOGY_SNAPSHOT,
    links: TOPOLOGY_SNAPSHOT.links.map(l => (l.id === 'l2' ? { ...l, broken: true } : l))
  };
  const topo = analyzeGraph(broken, PARAMS);
  const a = new WindowAnalyzer(PARAMS, { devices: topo.nodes, links: topo.edges });
  a.ingest([ms(1000, {}, { d1: 'online', d3: 'offline' })]);

  const state = a.getState();
  const compA = state.components.find(c => c.componentId === 'd1');
  const compB = state.components.find(c => c.componentId === 'd3');
  assert.strictEqual(compA.violated, 0);
  assert.strictEqual(compB.violated, 1, 'd3 的越阈只计入其所在分量');
  const d3Event = state.events.find(e => e.entityId === 'd3');
  assert.strictEqual(d3Event.componentId, 'd3');
});

test('阈值带内抖动不产生事件，临界值按带边界判定', () => {
  const a = makeAnalyzer();
  a.ingest([
    ms(1000, { l1: 81 }), // 带内（>80 但全部同带）
    ms(2000, { l1: 85 })
  ]);
  let state = a.getState();
  const l1 = state.entities.find(e => e.id === 'l1');
  assert.strictEqual(l1.windows[0].state, 'violated'); // 全部样本 >80 => 持续越阈（warning 带）
  assert.strictEqual(state.events.find(e => e.entityId === 'l1').severity, 'warning');

  const b = makeAnalyzer();
  b.ingest([ms(1000, { l1: 95 }), ms(2000, { l1: 92 })]); // 全部 >90 => critical
  const ev = b.getState().events.find(e => e.entityId === 'l1');
  assert.strictEqual(ev.severity, 'critical');

  const c = makeAnalyzer();
  c.ingest([ms(1000, { l1: 50 }), ms(2000, { l1: 55 })]); // 全部正常 => 无事件
  assert.strictEqual(c.getState().events.length, 0);
});

test('非法时间戳被剔除且不污染状态', () => {
  const a = makeAnalyzer();
  const stats = a.ingest([
    { timestamp: 'not-a-time', metrics: { links: { l1: 95 } } },
    ms(1000, { l1: 50 })
  ]);
  assert.strictEqual(stats.ingested, 1);
  assert.strictEqual(stats.errors.length, 1);
  const state = a.getState();
  assert.strictEqual(state.windows.length, 1);
  assert.strictEqual(state.events.length, 0);
});
