/**
 * @jest-environment jsdom
 */

const fs = require('fs');
const path = require('path');

function setupDOM() {
  window.location.hash = '';
  document.body.innerHTML = `
    <div id="investigation-modal" class="modal hidden">
      <div class="modal-content modal-investigation">
        <div class="investigation-header">
          <h3>🔬 调查工作流</h3>
          <div class="investigation-version-bar">
            <span id="inv-pinned-version" class="version-badge">未固定版本</span>
            <button id="btn-inv-refresh" class="btn btn-small">刷新数据</button>
            <button id="btn-inv-pin" class="btn btn-small btn-primary">固定当前版本</button>
            <button id="btn-inv-share" class="btn btn-small">复制分享链接</button>
            <button id="btn-inv-export" class="btn btn-small">📥 导出</button>
            <button id="btn-inv-import" class="btn btn-small">📤 导入</button>
            <input type="file" id="inv-import-file" accept=".json" style="display:none">
            <button class="btn-close" id="btn-close-investigation">&times;</button>
          </div>
        </div>
        <div class="investigation-body">
          <div class="investigation-timeline" id="inv-timeline">
            <div class="timeline-empty">加载中...</div>
          </div>
          <div class="investigation-detail" id="inv-detail">
            <div class="detail-empty">选择时间轴上的事件查看详情</div>
          </div>
        </div>
        <div class="investigation-footer">
          <span id="inv-status" class="inv-status"></span>
          <span id="inv-revision-info" class="inv-revision"></span>
        </div>
      </div>
    </div>
  `;
}

function loadInvestigation() {
  if (!global.fetch) {
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
  }
  const code = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'investigation.js'),
    'utf8'
  );
  const script = document.createElement('script');
  script.textContent = code;
  document.body.appendChild(script);
  return window.InvestigationWorkflow;
}

function makeMockBundle(overrides = {}) {
  return {
    exportedAt: '2024-01-01T00:00:00.000Z',
    version: 'abc12345-params001',
    dataVersion: 'abc12345',
    topology: { devices: [], links: [], subnets: [] },
    analysis: {
      components: [
        { id: 'a', nodeIds: ['a', 'b'], edgeIds: ['l1'], size: 2 },
        { id: 'c', nodeIds: ['c'], edgeIds: [], size: 1 }
      ],
      bridges: ['l1'],
      criticalPaths: [],
      alertCorrelations: [
        {
          componentId: 'a',
          alertCount: 1,
          severity: 'critical',
          alerts: [{ type: 'link', id: 'l1', severity: 'critical', label: 'l1 broken' }]
        }
      ],
      nodes: [],
      edges: []
    },
    windows: {
      version: 'win-xxx',
      windows: [
        { windowStart: 1000, windowEnd: 61000, components: [] }
      ],
      events: [
        {
          id: 'evt-001',
          componentId: 'a',
          type: 'sustained_breach',
          metricType: 'link',
          metricId: 'l1',
          windowStart: 1000,
          windowEnd: 61000,
          severity: 'critical',
          details: { consecutiveWindows: 3, level: 'critical' }
        },
        {
          id: 'evt-002',
          componentId: 'c',
          type: 'data_gap',
          metricType: 'device',
          metricId: 'c',
          windowStart: 1000,
          windowEnd: 61000,
          severity: 'warning',
          details: {}
        }
      ],
      componentSummaries: {}
    },
    rootCause: {
      correlations: [
        {
          correlationId: 'rc-001',
          componentId: 'a',
          confidence: 'confirmed',
          rootCause: {
            type: 'bridge_break',
            entityType: 'link',
            entityId: 'l1',
            eventId: 'evt-001',
            timestamp: 1000,
            isBridge: true,
            isStructural: true
          },
          score: {
            total: 150,
            structuralEvidence: 100,
            temporalEvidence: 20,
            topologicalEvidence: 20,
            componentEvidence: 10,
            severityMatch: 0
          },
          reasons: ['structural_change', 'bridge_candidate'],
          evidencePaths: [
            {
              symptomId: 'sym-001',
              path: { type: 'link_via_graph', fromEntity: 'l1', toEntity: 'l1', nodePath: ['a', 'b'], edgePath: ['l1'], hops: 0 }
            }
          ],
          explainedSymptoms: [
            { eventId: 'evt-001', entityType: 'link', entityId: 'l1', severity: 'critical', timestamp: 1000 }
          ],
          unexplainedSymptoms: [],
          excludedCandidates: [
            {
              candidateId: 'cand-002',
              type: 'data_gap',
              entityType: 'device',
              entityId: 'b',
              score: 30,
              explainedSymptomCount: 0,
              confidence: 'low',
              exclusion: { reason: 'no_symptoms_explained', details: 'No symptoms explained' }
            }
          ],
          affectedEntities: ['link:l1'],
          totalSymptoms: 1
        }
      ],
      unknownCauses: [
        {
          componentId: 'c',
          correlationId: 'rc-unk-001',
          confidence: 'unknown',
          reason: 'insufficient_evidence',
          symptoms: [
            { eventId: 'evt-002', entityType: 'device', entityId: 'c', severity: 'warning', timestamp: 1000 }
          ],
          message: 'Unable to determine root cause for 1 symptom(s) in component c'
        }
      ],
      revisions: [
        {
          revisionId: 'rev-001',
          revisionNumber: 1,
          reason: 'initial',
          timestamp: 1000,
          metadata: {},
          componentChanges: [
            { componentId: 'a', previous: null, current: { correlationId: 'rc-001' }, changeType: 'added' }
          ]
        }
      ]
    },
    ...overrides
  };
}

describe('Investigation Workflow - Version Switching', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('fetches bundle and displays version', async () => {
    const bundle = makeMockBundle();
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => bundle
    });

    await inv.fetchBundle();

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/investigation/export')
    );
    expect(inv.state.pinnedVersion).toBe(bundle.version);
    expect(document.getElementById('inv-pinned-version').textContent).toContain('abc12345');
  });

  test('switching versions does not mix new cache into old view', async () => {
    const bundle1 = makeMockBundle({ version: 'v1-version' });
    const bundle2 = makeMockBundle({ version: 'v2-version' });

    global.fetch
      .mockResolvedValueOnce({ ok: true, json: async () => bundle1 })
      .mockResolvedValueOnce({ ok: true, json: async () => bundle2 });

    await inv.fetchBundle();
    expect(inv.state.bundle.version).toBe('v1-version');

    await inv.fetchBundle();
    expect(inv.state.bundle.version).toBe('v2-version');
    expect(inv.state.pinnedVersion).toBe('v2-version');

    const timeline = document.getElementById('inv-timeline');
    expect(timeline.querySelectorAll('.timeline-item').length).toBeGreaterThan(0);
    const items = timeline.querySelectorAll('.timeline-item');
    const rcItem = Array.from(items).find(el => el.dataset.kind === 'root_cause');
    expect(rcItem).toBeTruthy();
  });

  test('pinned version generates shareable URL hash', async () => {
    const bundle = makeMockBundle({ version: 'shareable-ver-123' });
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => bundle
    });

    await inv.fetchBundle();
    await inv.pinVersion();

    expect(window.location.hash).toContain('inv=shareable-ver-123');
    const status = document.getElementById('inv-status').textContent;
    expect(status).toContain('固定版本');
  });
});

describe('Investigation Workflow - Late Data Revision', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('importing late data bundle shows revision in timeline', () => {
    const bundle = makeMockBundle({
      rootCause: {
        correlations: [
          {
            correlationId: 'rc-001',
            componentId: 'a',
            confidence: 'high',
            rootCause: { type: 'sustained_breach', entityType: 'link', entityId: 'l1', timestamp: 1000, isBridge: false, isStructural: false },
            score: { total: 80, structuralEvidence: 0, temporalEvidence: 40, topologicalEvidence: 30, componentEvidence: 10, severityMatch: 0 },
            reasons: ['new_evidence'],
            evidencePaths: [],
            explainedSymptoms: [],
            unexplainedSymptoms: [],
            excludedCandidates: [],
            affectedEntities: [],
            totalSymptoms: 1
          }
        ],
        unknownCauses: [],
        revisions: [
          { revisionId: 'rev-1', revisionNumber: 1, reason: 'initial', timestamp: 1000, metadata: {}, componentChanges: [] },
          {
            revisionId: 'rev-2',
            revisionNumber: 2,
            reason: 'late_sample',
            timestamp: 61000,
            metadata: { sampleCount: 1, isLateSample: true },
            componentChanges: [
              { componentId: 'a', previous: { confidence: 'medium' }, current: { confidence: 'high' }, changeType: 'refined' }
            ]
          }
        ]
      }
    });

    inv.importBundle(bundle);

    const timeline = document.getElementById('inv-timeline');
    const revItems = timeline.querySelectorAll('[data-kind="revision"]');
    expect(revItems.length).toBe(2);

    const lateRev = Array.from(revItems).find(el => el.textContent.includes('迟到样本'));
    expect(lateRev).toBeTruthy();

    const revInfo = document.getElementById('inv-revision-info').textContent;
    expect(revInfo).toContain('2');
  });

  test('revision click shows detail with component changes', () => {
    const bundle = makeMockBundle();
    inv.importBundle(bundle);

    const revItem = document.querySelector('[data-kind="revision"]');
    expect(revItem).toBeTruthy();
    revItem.click();

    const detail = document.getElementById('inv-detail');
    expect(detail.innerHTML).toContain('关联修订');
    expect(detail.innerHTML).toContain('#1');
    expect(detail.innerHTML).toContain('初始分析');
  });
});

describe('Investigation Workflow - Empty Results', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('empty bundle shows empty state', () => {
    const emptyBundle = makeMockBundle({
      windows: { version: 'w', windows: [], events: [], componentSummaries: {} },
      rootCause: { correlations: [], unknownCauses: [], revisions: [] },
      analysis: {
        components: [], bridges: [], criticalPaths: [],
        alertCorrelations: [], nodes: [], edges: []
      }
    });

    inv.importBundle(emptyBundle);

    const timeline = document.getElementById('inv-timeline');
    expect(timeline.innerHTML).toContain('暂无事件或告警数据');
  });

  test('unknown causes are displayed in timeline', () => {
    const bundle = makeMockBundle({
      rootCause: {
        correlations: [],
        unknownCauses: [
          {
            componentId: 'x',
            correlationId: 'rc-unk',
            confidence: 'unknown',
            reason: 'no_candidate_found',
            symptoms: [{ eventId: 'e1', entityType: 'device', entityId: 'x', severity: 'warning' }],
            message: 'Unable to determine root cause'
          }
        ],
        revisions: []
      }
    });

    inv.importBundle(bundle);

    const unknownItem = document.querySelector('[data-kind="unknown"]');
    expect(unknownItem).toBeTruthy();
    unknownItem.click();

    const detail = document.getElementById('inv-detail');
    expect(detail.innerHTML).toContain('未知根因');
    expect(detail.innerHTML).toContain('Unable to determine');
  });
});

describe('Investigation Workflow - Load Failure', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('fetch failure shows error with retry', async () => {
    global.fetch.mockRejectedValueOnce(new Error('Network error'));

    await expect(inv.fetchBundle()).rejects.toThrow('Network error');

    const timeline = document.getElementById('inv-timeline');
    expect(timeline.innerHTML).toContain('加载失败');
    expect(timeline.innerHTML).toContain('Network error');

    const status = document.getElementById('inv-status');
    expect(status.textContent).toContain('加载失败');
    expect(status.className).toContain('error');
  });

  test('HTTP error status throws', async () => {
    global.fetch.mockResolvedValueOnce({ ok: false, status: 500 });

    await expect(inv.fetchBundle()).rejects.toThrow('HTTP 500');
  });
});

describe('Investigation Workflow - Export and Re-import', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    URL.createObjectURL = jest.fn(() => 'blob:mock');
    URL.revokeObjectURL = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('export creates JSON download', async () => {
    const bundle = makeMockBundle({ version: 'export-test-ver' });
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => bundle });

    const createElementSpy = jest.spyOn(document, 'createElement');
    const clickSpy = jest.fn();
    createElementSpy.mockReturnValueOnce({ click: clickSpy, href: '', download: '' });

    await inv.fetchBundle();
    inv.exportBundle();

    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(createElementSpy).toHaveBeenCalledWith('a');
  });

  test('import from file restores bundle state', () => {
    const bundle = makeMockBundle({ version: 'imported-ver-xyz' });
    const json = JSON.stringify(bundle);
    const file = new Blob([json], { type: 'application/json' });

    inv.importFromFile(file);

    return new Promise(resolve => {
      setTimeout(() => {
        expect(inv.state.pinnedVersion).toBe('imported-ver-xyz');
        expect(inv.state.bundle.version).toBe('imported-ver-xyz');
        const badge = document.getElementById('inv-pinned-version').textContent;
        expect(badge).toContain('imported-ver');
        expect(badge).toContain('已导入');
        resolve();
      }, 100);
    });
  });

  test('invalid import file shows error', () => {
    const file = new Blob(['not json'], { type: 'application/json' });
    inv.importFromFile(file);

    return new Promise(resolve => {
      setTimeout(() => {
        const status = document.getElementById('inv-status').textContent;
        expect(status).toContain('导入失败');
        resolve();
      }, 100);
    });
  });

  test('re-imported bundle preserves all root cause data', () => {
    const bundle = makeMockBundle();
    inv.importBundle(bundle);

    const detail = document.getElementById('inv-detail');
    const rcItem = document.querySelector('[data-kind="root_cause"]');
    rcItem.click();

    expect(detail.innerHTML).toContain('confirmed');
    expect(detail.innerHTML).toContain('bridge_break');
    expect(detail.innerHTML).toContain('l1');
    expect(detail.innerHTML).toContain('证据路径');
    expect(detail.innerHTML).toContain('被排除候选');
  });
});

describe('Investigation Workflow - Evidence Path Display', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('root cause detail shows evidence paths and excluded candidates', () => {
    const bundle = makeMockBundle();
    inv.importBundle(bundle);

    const rcItem = document.querySelector('[data-kind="root_cause"]');
    rcItem.click();

    const detail = document.getElementById('inv-detail');
    expect(detail.innerHTML).toContain('证据路径');
    expect(detail.innerHTML).toContain('节点: a → b');
    expect(detail.innerHTML).toContain('被排除候选');
    expect(detail.innerHTML).toContain('no_symptoms_explained');
  });

  test('event detail shows event metadata', () => {
    const bundle = makeMockBundle();
    inv.importBundle(bundle);

    const evtItem = document.querySelector('[data-kind="window_event"]');
    evtItem.click();

    const detail = document.getElementById('inv-detail');
    expect(detail.innerHTML).toContain('窗口事件');
    expect(detail.innerHTML).toContain('evt-001');
    expect(detail.innerHTML).toContain('持续越阈');
  });

  test('timeline items are sorted by time', () => {
    const bundle = makeMockBundle({
      windows: {
        version: 'w',
        windows: [],
        events: [
          { id: 'evt-late', componentId: 'a', type: 'recovery', metricType: 'link', metricId: 'l1', windowStart: 60000, windowEnd: 120000, severity: 'info', details: {} },
          { id: 'evt-early', componentId: 'a', type: 'data_gap', metricType: 'link', metricId: 'l1', windowStart: 1000, windowEnd: 61000, severity: 'critical', details: {} },
          { id: 'evt-mid', componentId: 'a', type: 'jitter', metricType: 'link', metricId: 'l1', windowStart: 30000, windowEnd: 90000, severity: 'warning', details: {} }
        ],
        componentSummaries: {}
      },
      rootCause: { correlations: [], unknownCauses: [], revisions: [] },
      analysis: {
        components: [{ id: 'a', nodeIds: ['a'], edgeIds: ['l1'], size: 1 }],
        bridges: [], criticalPaths: [], alertCorrelations: [], nodes: [], edges: []
      }
    });

    inv.importBundle(bundle);

    const items = document.querySelectorAll('.timeline-item');
    const eventItems = Array.from(items).filter(el => el.dataset.kind === 'window_event');
    expect(eventItems.length).toBe(3);
    expect(eventItems[0].textContent).toContain('08:00:01');
    expect(eventItems[1].textContent).toContain('08:00:30');
    expect(eventItems[2].textContent).toContain('08:01:00');
  });
});

describe('Investigation Workflow - No Frontend Recomputation', () => {
  let inv;

  beforeEach(() => {
    setupDOM();
    global.fetch = jest.fn();
    inv = loadInvestigation();
  });

  afterEach(() => {
    delete global.window.InvestigationWorkflow;
    jest.restoreAllMocks();
  });

  test('uses bridges from API, does not compute them', () => {
    const bundle = makeMockBundle();
    inv.importBundle(bundle);

    const rcItem = document.querySelector('[data-kind="root_cause"]');
    rcItem.click();

    const detail = document.getElementById('inv-detail');
    expect(detail.innerHTML).toContain('是否桥');
    expect(inv.state.bundle.analysis.bridges).toEqual(['l1']);
  });

  test('uses components from API, does not compute them', () => {
    const bundle = makeMockBundle();
    inv.importBundle(bundle);

    expect(inv.state.bundle.analysis.components.length).toBe(2);
    const timeline = document.getElementById('inv-timeline');
    const compLabels = timeline.querySelectorAll('.timeline-component');
    expect(compLabels.length).toBeGreaterThan(0);
  });
});
