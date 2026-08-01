'use strict';

// 两个快照之间的确定性增量分析：
// 区分设备/链路新增、删除、属性变化、状态变化和指标越阈。
// 采样时间不参与比较；指标只有越过阈值带边界才记为变化。

const {
  compareIds,
  normalizeParams,
  canonicalizeSnapshot,
  DEVICE_ATTR_FIELDS,
  LINK_ATTR_FIELDS
} = require('./canonical');

function thresholdBands(params) {
  const t = normalizeParams(params).thresholds;
  return [t.warning, t.critical].sort((a, b) => a - b);
}

// 指标所在阈值带：小于所有阈值为 0，每越过一个阈值 +1。
function bandOf(value, bands) {
  let band = 0;
  for (const th of bands) {
    if (value > th) band++;
  }
  return band;
}

function diffFields(prev, next, fields) {
  const changes = {};
  for (const f of fields) {
    if (prev[f] !== next[f]) changes[f] = { from: prev[f], to: next[f] };
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

function indexById(arr) {
  const m = new Map();
  for (const item of arr) m.set(item.id, item);
  return m;
}

// 生成稳定 change set：所有数组按 ID 排序。
// 同时给出受影响节点与受影响分量判定所需的结构化信息。
function diffSnapshots(prevInput, nextInput, params) {
  const prev = canonicalizeSnapshot(prevInput);
  const next = canonicalizeSnapshot(nextInput);
  const bands = thresholdBands(params);

  const prevDevices = indexById(prev.devices);
  const nextDevices = indexById(next.devices);
  const prevLinks = indexById(prev.links);
  const nextLinks = indexById(next.links);

  const devicesAdded = [];
  const devicesRemoved = [];
  const devicesChanged = [];
  const deviceStatusChanged = [];
  const linksAdded = [];
  const linksRemoved = [];
  const linksChanged = [];
  const linkStateChanged = [];
  const metricsCrossed = [];

  for (const d of next.devices) {
    if (!prevDevices.has(d.id)) devicesAdded.push(d.id);
  }
  for (const d of prev.devices) {
    if (!nextDevices.has(d.id)) devicesRemoved.push(d.id);
  }
  for (const d of next.devices) {
    const p = prevDevices.get(d.id);
    if (!p) continue;
    const attr = diffFields(p, d, DEVICE_ATTR_FIELDS);
    if (attr) devicesChanged.push({ id: d.id, fields: attr });
    if (p.status !== d.status) {
      deviceStatusChanged.push({ id: d.id, from: p.status, to: d.status });
    }
  }

  for (const l of next.links) {
    if (!prevLinks.has(l.id)) linksAdded.push(l.id);
  }
  for (const l of prev.links) {
    if (!nextLinks.has(l.id)) linksRemoved.push(l.id);
  }
  for (const l of next.links) {
    const p = prevLinks.get(l.id);
    if (!p) continue;
    const attr = diffFields(p, l, LINK_ATTR_FIELDS);
    if (attr) linksChanged.push({ id: l.id, fields: attr });
    if (p.broken !== l.broken) {
      linkStateChanged.push({ id: l.id, from: p.broken, to: l.broken });
    }
    const fromBand = bandOf(p.utilization, bands);
    const toBand = bandOf(l.utilization, bands);
    if (fromBand !== toBand) {
      metricsCrossed.push({
        id: l.id,
        metric: 'utilization',
        from: p.utilization,
        to: l.utilization,
        direction: toBand > fromBand ? 'up' : 'down',
        crossed: bands.slice(Math.min(fromBand, toBand), Math.max(fromBand, toBand))
      });
    }
  }

  // 结构变化只来自：设备/链路增删、链路 broken 翻转。
  // 属性、状态、指标变化不影响连通性。
  const affected = new Set();
  const linkById = id => nextLinks.get(id) || prevLinks.get(id);
  for (const id of devicesAdded) affected.add(id);
  for (const id of devicesRemoved) affected.add(id);
  for (const id of linksAdded.concat(linksRemoved)) {
    const l = linkById(id);
    if (l) {
      affected.add(l.source);
      affected.add(l.target);
    }
  }
  for (const c of linkStateChanged) {
    const l = linkById(c.id);
    if (l) {
      affected.add(l.source);
      affected.add(l.target);
    }
  }

  const changeSet = {
    devicesAdded: devicesAdded.sort(compareIds),
    devicesRemoved: devicesRemoved.sort(compareIds),
    devicesChanged: devicesChanged.sort((a, b) => compareIds(a.id, b.id)),
    deviceStatusChanged: deviceStatusChanged.sort((a, b) => compareIds(a.id, b.id)),
    linksAdded: linksAdded.sort(compareIds),
    linksRemoved: linksRemoved.sort(compareIds),
    linksChanged: linksChanged.sort((a, b) => compareIds(a.id, b.id)),
    linkStateChanged: linkStateChanged.sort((a, b) => compareIds(a.id, b.id)),
    metricsCrossed: metricsCrossed.sort((a, b) => compareIds(a.id, b.id)),
    affectedNodeIds: Array.from(affected).sort(compareIds)
  };
  changeSet.hasStructuralChanges =
    changeSet.devicesAdded.length > 0 ||
    changeSet.devicesRemoved.length > 0 ||
    changeSet.linksAdded.length > 0 ||
    changeSet.linksRemoved.length > 0 ||
    changeSet.linkStateChanged.length > 0;
  changeSet.isEmpty =
    !changeSet.hasStructuralChanges &&
    changeSet.devicesChanged.length === 0 &&
    changeSet.deviceStatusChanged.length === 0 &&
    changeSet.linksChanged.length === 0 &&
    changeSet.metricsCrossed.length === 0;

  return changeSet;
}

module.exports = { diffSnapshots, thresholdBands, bandOf };
