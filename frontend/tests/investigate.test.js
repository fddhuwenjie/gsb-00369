'use strict';

// API 到页面的最小交互测试：jsdom 渲染真实页面骨架，数据来自真实后端。
// 覆盖版本切换、迟到数据修订、空结果、加载失败、导出再导入。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM } = require('jsdom');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topo-fe-test-'));
process.env.TOPOLOGY_DB_PATH = path.join(tmpDir, 'test.db');

const { app, store, ready } = require('../../backend/server');
const db = require('../../backend/database');
const Investigate = require('../public/investigate.js');

const PAGE_HTML = fs.readFileSync(path.join(__dirname, '../public/investigate.html'), 'utf8');

let server;
let base;

function makeDoc() {
  const dom = new JSDOM(PAGE_HTML, { url: 'http://localhost:3369/investigate.html' });
  return dom.window.document;
}

function winSnap(offsetMs, links = {}, devices = {}) {
  return { timestamp: new Date(Date.parse('2026-08-01T00:00:00Z') + offsetMs).toISOString(), metrics: { links, devices } };
}

async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  await ready;
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('页面装配：当前视图加载并渲染各联动区块', async () => {
  const doc = makeDoc();
  const { state } = await Investigate.init(doc, base);
  assert.ok(state.current, '初始加载必须成功');
  assert.ok(doc.getElementById('inv-timeline'));
  assert.ok(doc.getElementById('inv-changeset'));
  assert.ok(doc.getElementById('inv-components'));
  assert.ok(doc.getElementById('inv-alerts'));
  assert.ok(doc.getElementById('inv-rootcause'));
  assert.ok(doc.getElementById('inv-components').textContent.includes('分量'));
  // 分享链接生成与解析
  const url = Investigate.shareUrl(doc.defaultView.location, state.current.version);
  assert.ok(url.includes('#v='));
  assert.strictEqual(Investigate.versionFromHash(new URL(url).hash), state.current.version);
});

test('版本切换：两个固定版本各自渲染，旧视图不混入新结果', async () => {
  // v1：当前拓扑版本；v2：断开 link-14 后的新版本
  const a1 = await api('GET', '/api/topology/analysis');
  const v1 = a1.body.version;
  await api('POST', '/api/links/link-14/break');
  const a2 = await api('GET', '/api/topology/analysis');
  const v2 = a2.body.version;
  assert.notStrictEqual(v1, v2);

  // 固定两个版本
  const b1 = await Investigate.loadBundle(base, v1);
  const b2 = await Investigate.loadBundle(base, v2);
  assert.strictEqual(b1.pinned, true);

  const doc = makeDoc();
  Investigate.renderBundle(doc, b1);
  const v1Components = doc.getElementById('inv-components').textContent;
  assert.ok(v1Components.includes('link-14'), 'v1 桥列表必须包含 link-14');

  Investigate.renderBundle(doc, b2);
  const v2Components = doc.getElementById('inv-components').textContent;
  assert.ok(!v2Components.includes('分量 dev-1（15 节点）'), 'v2 拓扑已分裂');
  assert.ok(v2Components.includes('dev-12'), 'v2 必须出现 dev-12 独立分量');

  // 切回 v1：视图与首次渲染完全一致，不混入 v2 的任何内容
  Investigate.renderBundle(doc, b1);
  assert.strictEqual(doc.getElementById('inv-components').textContent, v1Components);

  // 再次从服务器读取 v1 固定包：内容未被 v2 时代的新数据回填
  const b1again = await Investigate.loadBundle(base, v1);
  assert.strictEqual(
    JSON.stringify(b1again.analysis.components),
    JSON.stringify(b1.analysis.components)
  );
  await api('POST', '/api/links/link-14/restore');
});

test('迟到数据修订：固定包保留旧证据，当前视图反映修订', async () => {
  await api('POST', '/api/topology/windows/reset');
  const v = (await api('GET', '/api/topology/analysis')).body.version;

  // 初始证据：只有下游缺口 => unknown
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [winSnap(121000, {}, { 'dev-12': 'online' }), winSnap(181000, {}, { 'dev-1': 'online' })]
  });
  await api('GET', '/api/topology/rootcause');

  // 固定当前版本 => 冻结包（此时无修订记录）
  const bundle = await Investigate.loadBundle(base, v);
  assert.strictEqual(bundle.rootcause.revisions.length, 0);
  const pinnedIncident = bundle.rootcause.incidents.find(i => i.incidentId === 'inc:dev-1');

  // 迟到样本：更早窗口的桥缺口证据晚到 => 产生 late_metrics 修订
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [winSnap(1000, { 'link-14': 95 })]
  });
  const live = await api('GET', '/api/topology/rootcause');
  assert.ok(live.body.revisions.some(r => r.reason === 'late_metrics'));

  // 旧固定包不得混入新修订
  const bundleAgain = await Investigate.loadBundle(base, v);
  assert.strictEqual(bundleAgain.rootcause.revisions.length, 0, '固定包不得被新修订回填');
  const pinnedAgain = bundleAgain.rootcause.incidents.find(i => i.incidentId === 'inc:dev-1');
  assert.strictEqual(pinnedAgain.status, pinnedIncident.status);

  // 当前视图（loadCurrent）必须包含新修订
  const doc = makeDoc();
  const current = await Investigate.loadCurrent(base);
  Investigate.renderBundle(doc, current);
  assert.ok(doc.getElementById('inv-rootcause').textContent.includes('late_metrics'));

  // 固定包渲染则没有 late_metrics
  const doc2 = makeDoc();
  Investigate.renderBundle(doc2, bundleAgain);
  assert.ok(!doc2.getElementById('inv-rootcause').textContent.includes('late_metrics'));
});

test('空结果：无任何证据时各区块显示空态而非报错', async () => {
  await api('POST', '/api/topology/windows/reset');
  const v = (await api('GET', '/api/topology/analysis')).body.version;
  const bundle = await Investigate.loadBundle(base, v);

  const doc = makeDoc();
  Investigate.renderBundle(doc, bundle);
  assert.ok(doc.getElementById('inv-timeline').textContent.includes('暂无窗口事件'));
  assert.ok(doc.getElementById('inv-rootcause').textContent.includes('无根因事件'));
  assert.ok(doc.getElementById('inv-alerts').textContent.includes('无告警'));
  assert.strictEqual(doc.getElementById('inv-error').style.display !== 'block', true);
});

test('加载失败：版本不存在与服务器不可达都显示错误而非白屏', async () => {
  // 404：版本不存在
  const doc = makeDoc();
  try {
    await Investigate.loadBundle(base, 'no-such-version');
    assert.fail('应当抛出 HTTP 404');
  } catch (e) {
    Investigate.renderError(doc, `加载失败：${e.message}`);
  }
  const banner = doc.getElementById('inv-error');
  assert.strictEqual(banner.style.display, 'block');
  assert.ok(banner.textContent.includes('HTTP 404'));

  // 服务器不可达：init 不抛出，错误上屏
  const doc2 = makeDoc();
  const { state } = await Investigate.init(doc2, 'http://127.0.0.1:1');
  assert.strictEqual(state.current, null);
  assert.ok(doc2.getElementById('inv-error').textContent.includes('加载失败'));

  // 导入损坏文件 => 明确报错
  assert.throws(() => Investigate.parseImported('{"foo":1}'), /无效的调查包/);
});

test('导出再导入：内容一致且标记为导入视图', async () => {
  // 构造有证据的场景
  await api('POST', '/api/topology/windows/reset');
  await api('POST', '/api/topology/windows/ingest', {
    snapshots: [
      winSnap(1000, { 'link-1': 95 }, { 'dev-1': 'offline' }),
      winSnap(61000, { 'link-1': 40 }, { 'dev-1': 'online' })
    ]
  });
  const v = (await api('GET', '/api/topology/analysis')).body.version;
  const bundle = await Investigate.loadBundle(base, v);

  // 导出
  const exported = Investigate.toExportJSON(bundle);
  assert.ok(exported.includes(v.slice(0, 12)));

  // 导入并渲染：与直接渲染逐区块一致（头部徽标除外）
  const imported = Investigate.parseImported(exported);
  assert.strictEqual(imported.imported, true);

  const docA = makeDoc();
  Investigate.renderBundle(docA, bundle);
  const docB = makeDoc();
  Investigate.renderBundle(docB, imported);

  for (const id of ['inv-timeline', 'inv-changeset', 'inv-components', 'inv-alerts', 'inv-rootcause']) {
    assert.strictEqual(
      docB.getElementById(id).innerHTML,
      docA.getElementById(id).innerHTML,
      `区块 ${id} 导出再导入后必须一致`
    );
  }
  assert.ok(docB.getElementById('inv-version').textContent.includes('导入视图'));

  // HTTP 字段兼容：原有接口形状不变
  const topo = await api('GET', '/api/topology');
  assert.ok(Array.isArray(topo.body.devices) && Array.isArray(topo.body.links) && Array.isArray(topo.body.subnets));
  assert.ok('status' in topo.body.devices[0]);
});
