'use strict';

// 纯图模型层：规范化输入、稳定排序、版本计算。
// 本层不访问数据库、不依赖 SQLite 返回顺序、不产生任何副作用。

const crypto = require('crypto');

const DEVICE_ATTR_FIELDS = ['hostname', 'ip', 'type', 'ports', 'subnet', 'x', 'y'];
const LINK_ATTR_FIELDS = ['bandwidth'];

const DEFAULT_PARAMS = Object.freeze({
  thresholds: Object.freeze({ warning: 80, critical: 90 })
});

function compareIds(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sortById(arr) {
  return arr.slice().sort((a, b) => compareIds(a.id, b.id));
}

function normalizeParams(params) {
  const p = params || {};
  const t = p.thresholds || {};
  return {
    thresholds: {
      warning: Number.isFinite(t.warning) ? t.warning : DEFAULT_PARAMS.thresholds.warning,
      critical: Number.isFinite(t.critical) ? t.critical : DEFAULT_PARAMS.thresholds.critical
    }
  };
}

// 规范化单个设备：只保留语义字段，剔除采样时间等易变元数据。
function canonicalDevice(raw, metricsDevices) {
  const m = (metricsDevices && metricsDevices[raw.id]) || {};
  return {
    id: String(raw.id),
    hostname: raw.hostname ?? '',
    ip: raw.ip ?? '',
    type: raw.type ?? '',
    ports: Number(raw.ports) || 0,
    subnet: raw.subnet ?? null,
    x: Number(raw.x) || 0,
    y: Number(raw.y) || 0,
    status: m.status ?? raw.status ?? 'unknown'
  };
}

function canonicalLink(raw, metricsLinks) {
  const m = (metricsLinks && metricsLinks[raw.id]) || {};
  return {
    id: String(raw.id),
    source: String(raw.source),
    target: String(raw.target),
    bandwidth: Number(raw.bandwidth) || 0,
    broken: !!raw.broken,
    utilization: Number(m.utilization ?? raw.utilization ?? 0)
  };
}

function canonicalAlert(raw) {
  return {
    id: String(raw.id),
    type: raw.type ?? '',
    deviceId: raw.deviceId ?? raw.device_id ?? null,
    linkId: raw.linkId ?? raw.link_id ?? null,
    severity: raw.severity ?? '',
    message: raw.message ?? '',
    time: raw.time ?? ''
  };
}

// 规范化快照：设备/链路/告警全部按稳定 ID 排序，
// 指标快照（metrics）只取值，采样时间不参与比较。
function canonicalizeSnapshot(snapshot) {
  const s = snapshot || {};
  const metrics = s.metrics || {};
  return {
    devices: sortById((s.devices || []).map(d => canonicalDevice(d, metrics.devices))),
    links: sortById((s.links || []).map(l => canonicalLink(l, metrics.links))),
    alerts: sortById((s.alerts || []).map(canonicalAlert))
  };
}

// 键序稳定的 JSON 序列化，保证相同数据产生相同字节序列。
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

// 数据版本：仅由规范化后的数据内容决定。
// 相同数据库状态连续读取 => 相同版本；采样时间不参与。
function computeVersion(snapshot) {
  const canonical = canonicalizeSnapshot(snapshot);
  return crypto.createHash('sha256').update(stableStringify(canonical)).digest('hex');
}

module.exports = {
  DEFAULT_PARAMS,
  DEVICE_ATTR_FIELDS,
  LINK_ATTR_FIELDS,
  compareIds,
  sortById,
  normalizeParams,
  canonicalizeSnapshot,
  stableStringify,
  computeVersion
};
