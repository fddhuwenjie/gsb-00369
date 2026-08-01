'use strict';

// 时间窗口分析：把连续指标快照聚合为窗口状态。
// 区分瞬时抖动(flapping)、持续越阈(violated)、恢复(recovered)、数据缺口(gap)。
// 窗口 ID 由数据时间戳派生（floor(ts/windowMs)），事件 ID 由内容派生，
// 不依赖系统当前时间与输入批次；窗口推进只重算受影响的分量摘要。

const { compareIds, normalizeParams } = require('./canonical');
const { thresholdBands, bandOf } = require('./diff');

// 设备状态映射到指标阈值带：online/unknown 正常，alert 警告，offline 严重。
const DEVICE_STATUS_BAND = { online: 0, unknown: 0, alert: 1, offline: 2 };

const WINDOW_STATES = ['normal', 'violated', 'flapping', 'recovered', 'gap'];

// 从快照中提取 (entityId, band, raw) 样本。支持两种输入形态：
// metrics.links[id] = { utilization } | number；metrics.devices[id] = { status } | string。
function extractSamples(snapshot, bands) {
  const metrics = snapshot.metrics || {};
  const out = [];
  for (const [id, v] of Object.entries(metrics.links || {})) {
    const utilization = typeof v === 'number' ? v : v && v.utilization;
    if (!Number.isFinite(utilization)) continue;
    out.push({ entityId: id, kind: 'link', band: bandOf(utilization, bands), raw: utilization });
  }
  for (const [id, v] of Object.entries(metrics.devices || {})) {
    const status = typeof v === 'string' ? v : v && v.status;
    out.push({ entityId: id, kind: 'device', band: DEVICE_STATUS_BAND[status] ?? 0, raw: status });
  }
  return out;
}

const EVENT_TYPE_OF_STATE = {
  violated: 'sustained_violation',
  flapping: 'flapping',
  recovered: 'recovery',
  gap: 'gap'
};

class WindowAnalyzer {
  // params: { windowMs, thresholds: { warning, critical } }
  // topology（可选）: { devices: [{id, componentId}], links: [{id, componentId}] }，
  // 通常直接传入 analyzeGraph 的 nodes/edges，实体沿用稳定分量 ID。
  constructor(params = {}, topology = null) {
    const p = normalizeParams(params);
    this.params = {
      windowMs: Number.isFinite(params.windowMs) && params.windowMs > 0 ? params.windowMs : 60000,
      thresholds: p.thresholds
    };
    this._bands = thresholdBands(this.params);
    this.entityKind = new Map(); // entityId -> 'device' | 'link'
    this.entityComponent = new Map(); // entityId -> componentId | null
    this.componentEntities = new Map(); // componentId -> sorted entityIds
    if (topology) this.setTopology(topology);

    this.samples = new Map(); // entityId -> Map<windowIndex, { bands: number[], maxRaw }>
    this.states = new Map(); // entityId -> Map<windowIndex, state>
    this.range = null; // { min, max } 已观察窗口下标
    this.summaries = new Map(); // `${windowIndex}|${componentId}` -> summary
    this.ingestCount = 0;
    this.lastIngestStats = null;
  }

  setTopology(topology) {
    for (const d of topology.devices || []) {
      this.entityKind.set(d.id, 'device');
      this.entityComponent.set(d.id, d.componentId ?? null);
    }
    for (const l of topology.links || []) {
      this.entityKind.set(l.id, 'link');
      this.entityComponent.set(l.id, l.componentId ?? null);
    }
    this.componentEntities = new Map();
    for (const [entityId, componentId] of this.entityComponent) {
      if (componentId === null || componentId === undefined) continue;
      let list = this.componentEntities.get(componentId);
      if (!list) {
        list = [];
        this.componentEntities.set(componentId, list);
      }
      list.push(entityId);
    }
    for (const list of this.componentEntities.values()) list.sort(compareIds);
  }

  windowId(index) {
    return 'w' + index;
  }

  _entityWindowState(entityId, w) {
    const byWindow = this.samples.get(entityId);
    const entry = byWindow && byWindow.get(w);
    if (!entry || entry.bands.length === 0) return 'gap';
    let maxBand = 0;
    let minBand = Infinity;
    for (const b of entry.bands) {
      if (b > maxBand) maxBand = b;
      if (b < minBand) minBand = b;
    }
    if (maxBand === 0) {
      const prev = this._prevState(entityId, w);
      if (prev === 'violated' || prev === 'flapping') return 'recovered';
      return 'normal';
    }
    if (minBand > 0) return 'violated'; // 窗口内全部样本越阈 => 持续越阈
    return 'flapping'; // 窗口内有正常样本也有越阈样本 => 瞬时抖动
  }

  _prevState(entityId, w) {
    const states = this.states.get(entityId);
    const prev = states && states.get(w - 1);
    if (prev) return prev;
    // 虚拟缺口：在已观察范围内但无样本
    if (this.range && w - 1 >= this.range.min) return 'gap';
    return null;
  }

  // 重算单个实体窗口状态，返回状态是否发生变化。
  _recomputeEntityWindow(entityId, w) {
    let states = this.states.get(entityId);
    if (!states) {
      states = new Map();
      this.states.set(entityId, states);
    }
    const next = this._entityWindowState(entityId, w);
    const prev = states.get(w);
    states.set(w, next);
    return prev !== next;
  }

  // 摄入一批指标快照。输入先按时间戳排序，聚合与批次无关：
  // 同一序列分批输入或一次输入收敛到相同的最终状态。
  ingest(snapshots) {
    const valid = [];
    const errors = [];
    for (const s of snapshots || []) {
      const ts = Date.parse(s && (s.timestamp ?? s.time));
      if (!Number.isFinite(ts)) {
        errors.push({ snapshot: (s && (s.timestamp ?? s.time)) ?? null, error: 'invalid timestamp' });
        continue;
      }
      valid.push({ ts, snapshot: s });
    }
    valid.sort((a, b) => a.ts - b.ts);

    const touched = new Map(); // entityId -> Set<windowIndex>
    for (const { ts, snapshot } of valid) {
      const w = Math.floor(ts / this.params.windowMs);
      if (!this.range) this.range = { min: w, max: w };
      else {
        if (w < this.range.min) this.range.min = w;
        if (w > this.range.max) this.range.max = w;
      }
      for (const sample of extractSamples(snapshot, this._bands)) {
        const { entityId, kind, band, raw } = sample;
        if (!this.entityKind.has(entityId)) this.entityKind.set(entityId, kind);
        let byWindow = this.samples.get(entityId);
        if (!byWindow) {
          byWindow = new Map();
          this.samples.set(entityId, byWindow);
        }
        let entry = byWindow.get(w);
        if (!entry) {
          entry = { bands: [], maxRaw: raw };
          byWindow.set(w, entry);
        }
        entry.bands.push(band);
        if (typeof raw === 'number' && (typeof entry.maxRaw !== 'number' || raw > entry.maxRaw)) {
          entry.maxRaw = raw;
        }
        let set = touched.get(entityId);
        if (!set) {
          set = new Set();
          touched.set(entityId, set);
        }
        set.add(w);
      }
    }

    // 只重算受影响实体的受影响窗口；状态变化沿窗口向后级联（恢复判定依赖前一窗口）。
    let recomputedEntityWindows = 0;
    const touchedWindows = new Set();
    for (const [entityId, windows] of touched) {
      const queue = Array.from(windows).sort((a, b) => a - b);
      const seen = new Set();
      while (queue.length > 0) {
        const w = queue.shift();
        if (seen.has(w)) continue;
        seen.add(w);
        touchedWindows.add(w);
        const changed = this._recomputeEntityWindow(entityId, w);
        recomputedEntityWindows++;
        const byWindow = this.samples.get(entityId);
        if (changed && byWindow && byWindow.has(w + 1)) queue.push(w + 1);
      }
    }

    // 分量摘要：只重算受影响窗口的摘要，其余窗口摘要原样保留。
    let recomputedComponentSummaries = 0;
    for (const w of touchedWindows) {
      for (const [componentId, entityIds] of this.componentEntities) {
        this.summaries.set(w + '|' + componentId, this._buildSummary(w, componentId, entityIds));
        recomputedComponentSummaries++;
      }
    }

    this.ingestCount += valid.length;
    this.lastIngestStats = {
      ingested: valid.length,
      errors,
      touchedEntities: Array.from(touched.keys()).sort(compareIds),
      touchedWindows: Array.from(touchedWindows).sort((a, b) => a - b).map(w => this.windowId(w)),
      recomputedEntityWindows,
      recomputedComponentSummaries,
      cachedComponentSummaries: this.summaries.size
    };
    return this.lastIngestStats;
  }

  _buildSummary(w, componentId, entityIds) {
    const counts = { normal: 0, violated: 0, flapping: 0, recovered: 0, gap: 0 };
    let total = 0;
    for (const entityId of entityIds) {
      const byWindow = this.samples.get(entityId);
      if (!byWindow || byWindow.size === 0) continue; // 从未上报的实体不参与摘要
      total++;
      const state = this.states.get(entityId)?.get(w) || 'gap';
      counts[state]++;
    }
    return { windowId: this.windowId(w), componentId, total, ...counts };
  }

  // 完整确定性视图：所有列表按稳定 ID/窗口下标排序。
  getState() {
    const windows = [];
    const entities = [];
    const events = [];
    const components = [];

    if (this.range) {
      for (let w = this.range.min; w <= this.range.max; w++) {
        windows.push({
          id: this.windowId(w),
          index: w,
          start: new Date(w * this.params.windowMs).toISOString(),
          end: new Date((w + 1) * this.params.windowMs).toISOString()
        });
      }
    }

    const entityIds = Array.from(this.samples.keys()).filter(id => {
      const byWindow = this.samples.get(id);
      return byWindow && byWindow.size > 0;
    }).sort(compareIds);

    for (const entityId of entityIds) {
      const byWindow = this.samples.get(entityId);
      const entityStates = this.states.get(entityId) || new Map();
      const windowList = [];
      for (let w = this.range.min; w <= this.range.max; w++) {
        const entry = byWindow.get(w);
        const state = entityStates.get(w) || 'gap';
        windowList.push({
          windowId: this.windowId(w),
          index: w,
          state,
          samples: entry ? entry.bands.length : 0,
          maxBand: entry && entry.bands.length > 0 ? Math.max(...entry.bands) : null
        });
        const eventType = EVENT_TYPE_OF_STATE[state];
        if (eventType) {
          const maxBand = entry && entry.bands.length > 0 ? Math.max(...entry.bands) : null;
          events.push({
            id: `ev:${this.windowId(w)}:${entityId}:${eventType}`,
            type: eventType,
            entityId,
            kind: this.entityKind.get(entityId) || 'device',
            componentId: this.entityComponent.get(entityId) ?? null,
            windowId: this.windowId(w),
            windowIndex: w,
            severity: state === 'recovered' ? 'info' : maxBand === 2 ? 'critical' : 'warning'
          });
        }
      }
      entities.push({
        id: entityId,
        kind: this.entityKind.get(entityId) || 'device',
        componentId: this.entityComponent.get(entityId) ?? null,
        windows: windowList
      });
    }

    events.sort((a, b) =>
      a.windowIndex - b.windowIndex || compareIds(a.entityId, b.entityId) || compareIds(a.type, b.type)
    );

    const summaryKeys = Array.from(this.summaries.keys()).sort((a, b) => {
      const [wa, ca] = a.split('|');
      const [wb, cb] = b.split('|');
      return Number(wa) - Number(wb) || compareIds(ca, cb);
    });
    for (const key of summaryKeys) components.push(this.summaries.get(key));

    return { params: this.params, windows, entities, events, components };
  }
}

module.exports = { WindowAnalyzer, WINDOW_STATES, DEVICE_STATUS_BAND };
