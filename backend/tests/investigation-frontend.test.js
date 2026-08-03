'use strict';

function makeDom() {
  const elements = {};
  function ensure(id) {
    if (!elements[id]) {
      elements[id] = {
        id, _text: '', _html: '', _listeners: {},
        classList: {
          _set: new Set(),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          contains(c) { return this._set.has(c); },
          toggle(c) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); }
        },
        set textContent(v) { this._text = v; },
        get textContent() { return this._text; },
        set innerHTML(v) { this._html = v; },
        get innerHTML() { return this._html; },
        addEventListener(ev, fn) { this._listeners[ev] = fn; },
        click() { if (this._listeners.click) this._listeners.click({ target: this }); },
        appendChild() {}, removeChild() {},
        setAttribute() {}, getAttribute() { return null; },
        querySelectorAll() { return []; },
        disabled: false
      };
    }
    return elements[id];
  }
  return {
    elements, ensure,
    document: {
      getElementById: ensure,
      createElement: () => ensure('el-' + Math.random()),
      addEventListener: () => {},
      body: { appendChild() {}, removeChild() {} }
    }
  };
}

describe('frontend investigation module', () => {
  let dom, Inv;
  const orig = {};
  beforeEach(() => {
    dom = makeDom();
    orig.document = global.document; orig.fetch = global.fetch;
    orig.Blob = global.Blob; orig.URL = global.URL; orig.window = global.window;
    global.document = dom.document;
    global.Blob = class { constructor(parts) { this.parts = parts; } };
    global.URL = { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} };
    global.window = { location: { href: 'http://test/', origin: 'http://test', search: '' } };
    delete require.cache[require.resolve('../../frontend/public/investigation.js')];
    Inv = require('../../frontend/public/investigation.js');
  });
  afterEach(() => {
    global.document = orig.document; global.fetch = orig.fetch;
    global.Blob = orig.Blob; global.URL = orig.URL; global.window = orig.window;
  });

  test('pins a version and renders graph-model output without recomputation', async () => {
    const bundle = {
      version: 'v1',
      analysis: { components: [{ id: 'cc-A', nodes: ['a'], links: ['l1'], bridges: ['l1'], isolated: true, size: 1 }], bridges: ['l1'] },
      windows: { events: [{ id: 'e1', seriesId: 'l1', type: 'sustained', severity: 'critical', start: 1000, componentId: 'cc-A' }] },
      correlation: {
        primaryRootCause: { candidate: { kind: 'link', id: 'l1' }, confidence: 'high', severity: 'critical',
          reasons: [{ type: 'bridge_broken', weight: 0.45, detail: 'bridge broken' }],
          evidencePath: [{ linkId: 'l1', source: 'a', target: 'b', isBridge: true }],
          propagation: { nodes: ['b', 'c'] } },
        candidates: [{ candidate: { kind: 'link', id: 'l1' }, score: 0.6, confidence: 'high' }]
      },
      changeSet: { changes: [{ kind: 'link', type: 'state_changed', id: 'l1' }] },
      timeline: [{ kind: 'correlation', id: 'r1', time: 1000, componentId: 'cc-A', label: 'root l1', severity: 'critical' }]
    };
    global.fetch = async () => ({ ok: true, status: 200, async json() { return bundle; } });
    Inv.init();
    await Inv.fetchCurrent();
    expect(Inv.getPinned().version).toBe('v1');
    expect(dom.ensure('inv-version').textContent).toBe('v1');
    expect(dom.ensure('inv-component-count').textContent).toBe('1');
    expect(dom.ensure('inv-event-count').textContent).toBe('1');
    expect(dom.ensure('inv-correlation').innerHTML).toContain('bridge_broken');
    expect(dom.ensure('inv-correlation').innerHTML).toContain('l1');
  });

  test('version isolation: live changes do not mutate pinned view until explicit refresh', async () => {
    const mk = v => ({ version: v, analysis: { components: [], bridges: [] }, windows: { events: [] }, correlation: {}, changeSet: null, timeline: [] });
    let current = mk('v1');
    global.fetch = async () => ({ ok: true, status: 200, async json() { return current; } });
    Inv.init();
    await Inv.fetchCurrent();
    expect(Inv.getPinned().version).toBe('v1');
    current = mk('v2');
    expect(Inv.getPinned().version).toBe('v1');
    await Inv.fetchCurrent();
    expect(Inv.getPinned().version).toBe('v2');
  });

  test('empty result is shown explicitly with unknown root cause', () => {
    Inv.pinBundle({ version: 'v-empty', analysis: { components: [], bridges: [] }, windows: { events: [] }, correlation: { primaryRootCause: null, candidates: [] }, changeSet: null, timeline: [] });
    expect(dom.ensure('inv-events').innerHTML).toContain('无窗口事件');
    expect(dom.ensure('inv-correlation').innerHTML).toContain('根因未知');
    expect(dom.ensure('inv-timeline').innerHTML).toContain('没有时间轴事件');
  });

  test('loading failure shows error and does not pin', async () => {
    global.fetch = async () => ({ ok: false, status: 500 });
    Inv.init();
    await expect(Inv.fetchCurrent()).rejects.toThrow();
    expect(dom.ensure('inv-error').classList.contains('hidden')).toBe(false);
    expect(dom.ensure('inv-error').textContent).toContain('失败');
    expect(Inv.getPinned()).toBeNull();
  });

  test('export then import round-trips the same pinned bundle', async () => {
    const bundle = { version: 'v-export', analysis: { components: [{ id: 'cc-1', nodes: ['a'], links: [], bridges: [], isolated: false, size: 1 }], bridges: [] }, windows: { events: [] }, correlation: { primaryRootCause: null, candidates: [], history: [] }, changeSet: null, timeline: [] };
    let downloaded = null;
    global.Blob = class { constructor(parts) { downloaded = parts[0]; } };
    Inv.pinBundle(bundle);
    Inv.exportBundle();
    expect(downloaded).toBeTruthy();
    expect(JSON.parse(downloaded).version).toBe('v-export');
    const file = { text: () => Promise.resolve(downloaded) };
    const imported = await Inv.importBundle(file);
    expect(imported.version).toBe('v-export');
    expect(Inv.getPinned().version).toBe('v-export');
  });

  test('invalid import shows error and keeps previous version', async () => {
    Inv.pinBundle({ version: 'v-kept', analysis: { components: [] }, windows: { events: [] }, correlation: {}, changeSet: null, timeline: [] });
    const file = { text: () => Promise.resolve('{ not valid json') };
    await expect(Inv.importBundle(file)).rejects.toThrow();
    expect(Inv.getPinned().version).toBe('v-kept');
    expect(dom.ensure('inv-error').textContent).toContain('导入失败');
  });

  test('share link contains pinned version', () => {
    Inv.pinBundle({ version: 'abc123', analysis: { components: [] }, windows: { events: [] }, correlation: {}, changeSet: null, timeline: [] });
    global.window = { location: { href: 'http://localhost:3369/', origin: 'http://localhost:3369', search: '' } };
    expect(Inv.shareLink()).toContain('inv=abc123');
  });
});
