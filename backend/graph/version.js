'use strict';

function stableStringify(obj) {
  if (obj === null || obj === undefined) return JSON.stringify(obj);
  if (typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

function fnv1aHash(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function computeVersion(snapshot) {
  const devices = (snapshot.devices || [])
    .map(d => ({
      id: d.id,
      hostname: d.hostname,
      ip: d.ip,
      type: d.type,
      ports: d.ports,
      subnet: d.subnet,
      x: d.x,
      y: d.y
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const links = (snapshot.links || [])
    .map(l => ({
      id: l.id,
      source: l.source,
      target: l.target,
      bandwidth: l.bandwidth,
      broken: l.broken ? 1 : 0
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const metrics = {};
  if (snapshot.metrics) {
    if (snapshot.metrics.devices) {
      metrics.devices = {};
      for (const k of Object.keys(snapshot.metrics.devices).sort()) {
        metrics.devices[k] = { status: snapshot.metrics.devices[k].status };
      }
    }
    if (snapshot.metrics.links) {
      metrics.links = {};
      for (const k of Object.keys(snapshot.metrics.links).sort()) {
        metrics.links[k] = { utilization: snapshot.metrics.links[k].utilization };
      }
    }
  }

  const canonical = stableStringify({ devices, links, metrics });
  return fnv1aHash(canonical);
}

function computeParamsKey(params) {
  return fnv1aHash(stableStringify(params || {}));
}

module.exports = { stableStringify, fnv1aHash, computeVersion, computeParamsKey };
