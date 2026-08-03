const { v4: uuidv4 } = require('uuid');
const db = require('./database');
const { TopologyGraph, buildSnapshot, sortById, computeVersion } = require('./graph');

const PRESET_SUBNETS = [
  { id: 'subnet-core', name: '核心网络', cidr: '10.0.1.0/24', color: '#3b82f6' },
  { id: 'subnet-dmz', name: 'DMZ区域', cidr: '10.0.2.0/24', color: '#f59e0b' },
  { id: 'subnet-office', name: '办公网络', cidr: '10.0.3.0/24', color: '#10b981' },
  { id: 'subnet-mgmt', name: '管理网络', cidr: '10.0.4.0/24', color: '#8b5cf6' }
];

const PRESET_DEVICES = [
  { id: 'dev-1', hostname: 'CoreRouter-01', ip: '10.0.1.1', type: 'router', ports: 24, subnet: 'subnet-core', x: 400, y: 100 },
  { id: 'dev-2', hostname: 'CoreRouter-02', ip: '10.0.1.2', type: 'router', ports: 24, subnet: 'subnet-core', x: 700, y: 100 },
  { id: 'dev-3', hostname: 'DistSwitch-01', ip: '10.0.1.10', type: 'switch', ports: 48, subnet: 'subnet-core', x: 250, y: 250 },
  { id: 'dev-4', hostname: 'DistSwitch-02', ip: '10.0.1.11', type: 'switch', ports: 48, subnet: 'subnet-core', x: 550, y: 250 },
  { id: 'dev-5', hostname: 'DistSwitch-03', ip: '10.0.1.12', type: 'switch', ports: 48, subnet: 'subnet-core', x: 850, y: 250 },
  { id: 'dev-6', hostname: 'Firewall-01', ip: '10.0.2.1', type: 'firewall', ports: 8, subnet: 'subnet-dmz', x: 350, y: 400 },
  { id: 'dev-7', hostname: 'Firewall-02', ip: '10.0.2.2', type: 'firewall', ports: 8, subnet: 'subnet-dmz', x: 750, y: 400 },
  { id: 'dev-8', hostname: 'WebServer-01', ip: '10.0.2.10', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 250, y: 550 },
  { id: 'dev-9', hostname: 'DBServer-01', ip: '10.0.2.11', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 450, y: 550 },
  { id: 'dev-10', hostname: 'AppServer-01', ip: '10.0.2.12', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 650, y: 550 },
  { id: 'dev-11', hostname: 'MailServer-01', ip: '10.0.2.13', type: 'server', ports: 4, subnet: 'subnet-dmz', x: 850, y: 550 },
  { id: 'dev-12', hostname: 'PC-Admin', ip: '10.0.3.10', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 200, y: 700 },
  { id: 'dev-13', hostname: 'PC-Dev-01', ip: '10.0.3.11', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 400, y: 700 },
  { id: 'dev-14', hostname: 'PC-Dev-02', ip: '10.0.3.12', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 600, y: 700 },
  { id: 'dev-15', hostname: 'MgmtStation-01', ip: '10.0.4.10', type: 'terminal', ports: 1, subnet: 'subnet-mgmt', x: 800, y: 700 }
];

const PRESET_LINKS = [
  { id: 'link-1', source: 'dev-1', target: 'dev-2', bandwidth: 10000 },
  { id: 'link-2', source: 'dev-1', target: 'dev-3', bandwidth: 1000 },
  { id: 'link-3', source: 'dev-1', target: 'dev-4', bandwidth: 1000 },
  { id: 'link-4', source: 'dev-2', target: 'dev-4', bandwidth: 1000 },
  { id: 'link-5', source: 'dev-2', target: 'dev-5', bandwidth: 1000 },
  { id: 'link-6', source: 'dev-3', target: 'dev-6', bandwidth: 1000 },
  { id: 'link-7', source: 'dev-4', target: 'dev-6', bandwidth: 1000 },
  { id: 'link-8', source: 'dev-4', target: 'dev-7', bandwidth: 1000 },
  { id: 'link-9', source: 'dev-5', target: 'dev-7', bandwidth: 1000 },
  { id: 'link-10', source: 'dev-6', target: 'dev-8', bandwidth: 100 },
  { id: 'link-11', source: 'dev-6', target: 'dev-9', bandwidth: 100 },
  { id: 'link-12', source: 'dev-7', target: 'dev-10', bandwidth: 100 },
  { id: 'link-13', source: 'dev-7', target: 'dev-11', bandwidth: 100 },
  { id: 'link-14', source: 'dev-3', target: 'dev-12', bandwidth: 100 },
  { id: 'link-15', source: 'dev-3', target: 'dev-13', bandwidth: 100 },
  { id: 'link-16', source: 'dev-5', target: 'dev-14', bandwidth: 100 },
  { id: 'link-17', source: 'dev-5', target: 'dev-15', bandwidth: 100 },
  { id: 'link-18', source: 'dev-8', target: 'dev-9', bandwidth: 1000 }
];

class TopologyStore {
  constructor() {
    this.subnets = [];
    this.devices = [];
    this.links = [];
    this.deviceStatus = {};
    this.linkStatus = {};
    this.alertHistory = [];
    this.initialized = false;
    this.graph = new TopologyGraph();
    this.lastAnalysisVersion = null;
    this.lastAnalysis = null;
  }

  async init() {
    if (this.initialized) return;
    await this._initSubnets();
    await this._loadData();
    this._initStatus();
    this.initialized = true;
    console.log('TopologyStore initialized with SQLite persistence and pure graph model');
  }

  async _initSubnets() {
    const existing = await db.all('SELECT id FROM subnets');
    if (existing.length === 0) {
      for (const sn of PRESET_SUBNETS) {
        await db.run(
          'INSERT INTO subnets (id, name, cidr, color) VALUES (?, ?, ?, ?)',
          [sn.id, sn.name, sn.cidr, sn.color]
        );
      }
    }
    this.subnets = sortById(await db.all('SELECT * FROM subnets'), 'id');
  }

  async _loadData() {
    this.devices = sortById(await db.all('SELECT * FROM devices'), 'id');
    const rawLinks = await db.all('SELECT id, source, target, bandwidth, broken FROM links');

    if (this.devices.length === 0) {
      for (const dev of PRESET_DEVICES) {
        await db.run(
          'INSERT INTO devices (id, hostname, ip, type, ports, subnet, x, y) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [dev.id, dev.hostname, dev.ip, dev.type, dev.ports, dev.subnet, dev.x, dev.y]
        );
      }
      this.devices = sortById(PRESET_DEVICES.map(d => ({ ...d })), 'id');
    }

    if (rawLinks.length === 0) {
      for (const link of PRESET_LINKS) {
        await db.run(
          'INSERT INTO links (id, source, target, bandwidth, broken) VALUES (?, ?, ?, ?, 0)',
          [link.id, link.source, link.target, link.bandwidth]
        );
      }
      this.links = sortById(PRESET_LINKS.map(l => ({ ...l, broken: false })), 'id');
    } else {
      this.links = sortById(rawLinks.map(l => ({ ...l, broken: !!l.broken })), 'id');
    }
  }

  _initStatus() {
    this.devices.forEach(d => {
      this.deviceStatus[d.id] = { status: 'online', lastChange: new Date().toISOString() };
    });
    this.links.forEach(l => {
      this.linkStatus[l.id] = {
        utilization: Math.floor(Math.random() * 60),
        lastUpdate: new Date().toISOString(),
        broken: l.broken
      };
    });
  }

  _sortedDevices() {
    return sortById(this.devices, 'id');
  }

  _sortedLinks() {
    return sortById(this.links, 'id');
  }

  buildSnapshot() {
    return buildSnapshot(
      this._sortedDevices(),
      this._sortedLinks(),
      this.deviceStatus,
      this.linkStatus,
      this.alertHistory
    );
  }

  getCurrentVersion() {
    return computeVersion(this.buildSnapshot());
  }

  async _loadAlertsForSnapshot() {
    const rows = await db.all('SELECT * FROM alerts ORDER BY time DESC');
    this.alertHistory = rows.map(a => this._mapAlert(a));
    return this.alertHistory;
  }

  _mapAlert(a) {
    return {
      id: a.id,
      type: a.type,
      deviceId: a.device_id,
      linkId: a.link_id,
      severity: a.severity,
      message: a.message,
      time: a.time,
      acknowledged: !!a.acknowledged,
      closed: !!a.closed
    };
  }

  async simulateStatus() {
    const now = new Date().toISOString();
    for (const d of this._sortedDevices()) {
      const prev = this.deviceStatus[d.id].status;
      const rand = Math.random();
      let next;
      if (prev === 'online') {
        next = rand < 0.05 ? 'offline' : rand < 0.12 ? 'alert' : 'online';
      } else if (prev === 'offline') {
        next = rand < 0.3 ? 'online' : rand < 0.35 ? 'alert' : 'offline';
      } else {
        next = rand < 0.4 ? 'online' : rand < 0.5 ? 'offline' : 'alert';
      }
      if (next !== prev) {
        this.deviceStatus[d.id] = { status: next, lastChange: now };
        await this._generateDeviceAlert(d, next, prev, now);
      }
    }

    for (const l of this._sortedLinks()) {
      if (l.broken) {
        this.linkStatus[l.id] = { utilization: 0, lastUpdate: now, broken: true };
        continue;
      }
      const prev = this.linkStatus[l.id].utilization;
      const delta = (Math.random() - 0.45) * 30;
      const next = Math.max(0, Math.min(100, Math.round(prev + delta)));
      this.linkStatus[l.id] = { utilization: next, lastUpdate: now };
      await this._addTrafficSample(l.id, next, now);
      if (next > 80 && prev <= 80) {
        await this._generateLinkAlert(l, next, now);
      }
    }
    this.graph.cache.clear();
  }

  async _addTrafficSample(linkId, utilization, timestamp) {
    await db.run(
      'INSERT INTO traffic_samples (link_id, utilization, timestamp) VALUES (?, ?, ?)',
      [linkId, utilization, timestamp]
    );
  }

  async getTrafficHistory(linkId, range = '1h') {
    const ranges = {
      '1h': 3600000,
      '6h': 21600000,
      '24h': 86400000,
      '7d': 604800000
    };
    const ms = ranges[range] || 3600000;
    const startTime = new Date(Date.now() - ms).toISOString();

    const samples = await db.all(
      'SELECT timestamp, utilization FROM traffic_samples WHERE link_id = ? AND timestamp >= ? ORDER BY timestamp ASC',
      [linkId, startTime]
    );

    return samples.map(s => ({
      time: s.timestamp,
      utilization: s.utilization
    }));
  }

  async _generateDeviceAlert(device, newStatus, prevStatus, time) {
    const severity = newStatus === 'offline' ? 'critical' : newStatus === 'alert' ? 'warning' : 'info';
    const msg = newStatus === 'offline'
      ? `设备 ${device.hostname} (${device.ip}) 离线`
      : newStatus === 'alert'
        ? `设备 ${device.hostname} (${device.ip}) 告警`
        : `设备 ${device.hostname} (${device.ip}) 恢复在线`;
    const alert = {
      id: uuidv4(),
      type: 'device',
      deviceId: device.id,
      severity,
      message: msg,
      time,
      acknowledged: false,
      closed: false
    };
    await this._saveAlert(alert);
  }

  async _generateLinkAlert(link, utilization, time) {
    const src = this.devices.find(d => d.id === link.source);
    const tgt = this.devices.find(d => d.id === link.target);
    const severity = utilization > 90 ? 'critical' : 'warning';
    const alert = {
      id: uuidv4(),
      type: 'link',
      linkId: link.id,
      severity,
      message: `链路 ${src?.hostname || link.source} ↔ ${tgt?.hostname || link.target} 利用率 ${utilization}%`,
      time,
      acknowledged: false,
      closed: false
    };
    await this._saveAlert(alert);
  }

  async _saveAlert(alert) {
    await db.run(
      'INSERT INTO alerts (id, type, device_id, link_id, severity, message, time, acknowledged, closed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [alert.id, alert.type, alert.deviceId || null, alert.linkId || null, alert.severity, alert.message, alert.time, alert.acknowledged ? 1 : 0, alert.closed ? 1 : 0]
    );
    this.alertHistory.unshift(alert);
  }

  async addDevice(data) {
    const id = 'dev-' + uuidv4().slice(0, 8);
    const device = {
      id,
      hostname: data.hostname || 'NewDevice',
      ip: data.ip || '0.0.0.0',
      type: data.type || 'terminal',
      ports: data.ports || 1,
      subnet: data.subnet || 'subnet-office',
      x: data.x || 400,
      y: data.y || 400
    };
    await db.run(
      'INSERT INTO devices (id, hostname, ip, type, ports, subnet, x, y) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [device.id, device.hostname, device.ip, device.type, device.ports, device.subnet, device.x, device.y]
    );
    this.devices.push(device);
    this.devices = sortById(this.devices, 'id');
    this.deviceStatus[id] = { status: 'online', lastChange: new Date().toISOString() };
    this._invalidateGraphCache();
    return device;
  }

  async updateDevice(id, data) {
    const idx = this.devices.findIndex(d => d.id === id);
    if (idx === -1) return null;
    Object.assign(this.devices[idx], data);
    await db.run(
      'UPDATE devices SET hostname = ?, ip = ?, type = ?, ports = ?, subnet = ?, x = ?, y = ? WHERE id = ?',
      [this.devices[idx].hostname, this.devices[idx].ip, this.devices[idx].type, this.devices[idx].ports, this.devices[idx].subnet, this.devices[idx].x, this.devices[idx].y, id]
    );
    this._invalidateGraphCache();
    return this.devices[idx];
  }

  async deleteDevice(id) {
    this.devices = this.devices.filter(d => d.id !== id);
    this.links = this.links.filter(l => l.source !== id && l.target !== id);
    delete this.deviceStatus[id];
    await db.run('DELETE FROM devices WHERE id = ?', [id]);
    await db.run('DELETE FROM links WHERE source = ? OR target = ?', [id, id]);
    this._invalidateGraphCache();
    return true;
  }

  async addLink(data) {
    const id = 'link-' + uuidv4().slice(0, 8);
    const link = {
      id,
      source: data.source,
      target: data.target,
      bandwidth: data.bandwidth || 100,
      broken: false
    };
    if (this.links.find(l =>
      (l.source === link.source && l.target === link.target) ||
      (l.source === link.target && l.target === link.source)
    )) return null;
    await db.run(
      'INSERT INTO links (id, source, target, bandwidth, broken) VALUES (?, ?, ?, ?, 0)',
      [link.id, link.source, link.target, link.bandwidth]
    );
    this.links.push(link);
    this.links = sortById(this.links, 'id');
    this.linkStatus[id] = { utilization: Math.floor(Math.random() * 30), lastUpdate: new Date().toISOString() };
    this._invalidateGraphCache();
    return link;
  }

  async deleteLink(id) {
    this.links = this.links.filter(l => l.id !== id);
    delete this.linkStatus[id];
    await db.run('DELETE FROM links WHERE id = ?', [id]);
    this._invalidateGraphCache();
    return true;
  }

  async breakLink(id) {
    const link = this.links.find(l => l.id === id);
    if (!link) return false;
    link.broken = true;
    this.linkStatus[id] = { utilization: 0, lastUpdate: new Date().toISOString(), broken: true };
    await db.run('UPDATE links SET broken = 1 WHERE id = ?', [id]);
    this._invalidateGraphCache();
    return true;
  }

  async restoreLink(id) {
    const link = this.links.find(l => l.id === id);
    if (!link) return false;
    link.broken = false;
    this.linkStatus[id] = { utilization: Math.floor(Math.random() * 30), lastUpdate: new Date().toISOString() };
    await db.run('UPDATE links SET broken = 0 WHERE id = ?', [id]);
    this._invalidateGraphCache();
    return true;
  }

  _invalidateGraphCache() {
    this.graph.cache.clear();
    this.lastAnalysis = null;
    this.lastAnalysisVersion = null;
  }

  getTopology() {
    return {
      devices: this._sortedDevices().map(d => ({
        ...d,
        status: this.deviceStatus[d.id] || { status: 'online' }
      })),
      links: this._sortedLinks().map(l => ({
        ...l,
        status: this.linkStatus[l.id] || { utilization: 0 },
        broken: l.broken
      })),
      subnets: this.subnets
    };
  }

  async getAlerts(filters = {}) {
    let sql = 'SELECT * FROM alerts WHERE closed = 0';
    const params = [];
    if (filters.severity) {
      sql += ' AND severity = ?';
      params.push(filters.severity);
    }
    if (filters.type) {
      sql += ' AND type = ?';
      params.push(filters.type);
    }
    if (filters.acknowledged !== undefined) {
      sql += ' AND acknowledged = ?';
      params.push(filters.acknowledged ? 1 : 0);
    }
    sql += ' ORDER BY CASE severity WHEN "critical" THEN 0 WHEN "warning" THEN 1 ELSE 2 END ASC, time DESC';
    const alerts = await db.all(sql, params);
    return alerts.map(a => this._mapAlert(a));
  }

  async getAlertHistory(startTime, endTime, month = null) {
    let sql = 'SELECT * FROM alerts';
    const params = [];
    const conditions = [];
    if (month) {
      conditions.push('strftime(\'%Y-%m\', time) = ?');
      params.push(month);
    }
    if (startTime) {
      conditions.push('time >= ?');
      params.push(startTime);
    }
    if (endTime) {
      conditions.push('time <= ?');
      params.push(endTime);
    }
    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }
    sql += ' ORDER BY time DESC';
    const alerts = await db.all(sql, params);
    return alerts.map(a => this._mapAlert(a));
  }

  async getAlertMonths() {
    const rows = await db.all('SELECT DISTINCT strftime(\'%Y-%m\', time) as month FROM alerts ORDER BY month DESC');
    return rows.map(r => r.month).filter(Boolean);
  }

  async acknowledgeAlert(id) {
    await db.run('UPDATE alerts SET acknowledged = 1 WHERE id = ?', [id]);
    const alert = await db.get('SELECT * FROM alerts WHERE id = ?', [id]);
    if (!alert) return null;
    return this._mapAlert(alert);
  }

  async closeAlert(id) {
    await db.run('UPDATE alerts SET closed = 1 WHERE id = ?', [id]);
    const alert = await db.get('SELECT * FROM alerts WHERE id = ?', [id]);
    if (!alert) return null;
    return this._mapAlert(alert);
  }

  findPath(sourceId, targetId) {
    const snapshot = this.buildSnapshot();
    return this.graph.findPath(snapshot, sourceId, targetId);
  }

  getPartitions() {
    const snapshot = this.buildSnapshot();
    const analysis = this.graph.analyze(snapshot, {
      includeBridges: false,
      includeCriticalPath: false,
      includeAlertCorrelation: false
    });

    return analysis.components.map(c => ({
      devices: c.nodes,
      size: c.size,
      deviceDetails: c.nodes.map(nodeId => {
        const d = this.devices.find(dev => dev.id === nodeId);
        return {
          id: d.id,
          hostname: d.hostname,
          ip: d.ip,
          type: d.type
        };
      })
    }));
  }

  async analyzeTopology(params = {}) {
    await this._loadAlertsForSnapshot();
    const snapshot = this.buildSnapshot();
    const version = computeVersion(snapshot);
    const entry = await this.graph.analyzeCached(snapshot, params);
    this.lastAnalysis = entry.result;
    this.lastAnalysisVersion = entry.version;
    return {
      version,
      params: entry.params,
      analysis: entry.result,
      cache: this.graph.cacheStats()
    };
  }

  async diffSince(previousSnapshot) {
    await this._loadAlertsForSnapshot();
    const current = this.buildSnapshot();
    const diff = this.graph.diff(previousSnapshot, current);
    return {
      previousVersion: diff.previousVersion,
      nextVersion: diff.nextVersion,
      changes: diff.changes,
      affectedNodeIds: diff.affectedNodeIds,
      affectedComponentIds: diff.affectedComponentIds,
      hasStructuralChange: diff.hasStructuralChange
    };
  }

  cacheStats() {
    return this.graph.cacheStats();
  }

  _parseWindowParams(query = {}) {
    const params = {};
    if (query.windowMs !== undefined) params.windowMs = Number(query.windowMs);
    if (query.origin !== undefined) params.origin = Number(query.origin);
    if (query.persistenceWindows !== undefined) params.persistenceWindows = Number(query.persistenceWindows);
    if (query.gapToleranceWindows !== undefined) params.gapToleranceWindows = Number(query.gapToleranceWindows);
    if (query.warningThreshold !== undefined) params.warningThreshold = Number(query.warningThreshold);
    if (query.criticalThreshold !== undefined) params.criticalThreshold = Number(query.criticalThreshold);
    return params;
  }

  async _loadWindowSamples(startTime, endTime) {
    let sql = 'SELECT link_id, utilization, timestamp FROM traffic_samples';
    const params = [];
    const conditions = [];
    if (startTime) {
      conditions.push('timestamp >= ?');
      params.push(startTime);
    }
    if (endTime) {
      conditions.push('timestamp <= ?');
      params.push(endTime);
    }
    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY timestamp ASC';
    const rows = await db.all(sql, params);
    return rows.map(r => ({
      id: r.link_id,
      t: r.timestamp,
      utilization: r.utilization,
      broken: this.links.find(l => l.id === r.link_id)?.broken === true
    }));
  }

  async analyzeWindowRange(query = {}) {
    const snapshot = this.buildSnapshot();
    const params = this._parseWindowParams(query);
    let samples;
    if (query.samples && Array.isArray(query.samples)) {
      samples = query.samples;
    } else {
      samples = await this._loadWindowSamples(query.start, query.end);
    }
    const result = this.graph.analyzeWindows(snapshot, samples, params);
    const version = computeVersion(snapshot);
    return {
      version,
      params: result.params,
      range: { start: query.start || null, end: query.end || null, sampleCount: samples.length },
      events: result.events,
      componentSummaries: result.componentSummaries,
      windows: result.windows
    };
  }

  initWindowIngest(params = {}) {
    const snapshot = this.buildSnapshot();
    return this.graph.initWindowAnalyzer(snapshot, params);
  }

  async ingestWindowSamples(samples) {
    if (!this.graph.windowAnalyzer) {
      this.initWindowIngest({});
    }
    const ingested = samples.map(s => ({
      id: s.id,
      t: s.t,
      utilization: s.utilization,
      broken: this.links.find(l => l.id === s.id)?.broken === true
    }));
    const result = this.graph.addWindowSamples(ingested);
    return result;
  }

  getWindowState() {
    const snapshot = this.buildSnapshot();
    if (!this.graph.windowAnalyzer) {
      return { version: computeVersion(snapshot), events: [], componentSummaries: [], windows: {} };
    }
    const result = this.graph.getWindowResult();
    return {
      version: computeVersion(snapshot),
      params: result.params,
      events: result.events,
      componentSummaries: result.componentSummaries,
      windows: result.windows,
      recomputedComponents: result.recomputedComponents
    };
  }

  queryWindowEvents(filter = {}) {
    if (!this.graph.windowAnalyzer) return [];
    return this.graph.getWindowEvents(filter);
  }

  correlateNow(windowEvents = null, changes = []) {
    const snapshot = this.buildSnapshot();
    const events = windowEvents !== null
      ? windowEvents
      : (this.graph.windowAnalyzer ? this.graph.getWindowEvents() : []);
    return this.graph.correlate(snapshot, events, changes);
  }

  propagationFor(linkId) {
    const snapshot = this.buildSnapshot();
    return this.graph.propagation(snapshot, linkId);
  }

  initCorrelation() {
    const snapshot = this.buildSnapshot();
    return this.graph.initCorrelationTracker(snapshot);
  }

  reviseCorrelation(windowEvents, changes, options) {
    if (!this.graph.correlationTracker) {
      this.initCorrelation();
    }
    return this.graph.reviseCorrelation(windowEvents, changes, options);
  }

  getCorrelationHistory() {
    if (!this.graph.correlationTracker) return [];
    return this.graph.correlationTracker.getHistory();
  }

  getCorrelationActive() {
    if (!this.graph.correlationTracker) return [];
    return this.graph.correlationTracker.getActive();
  }

  getCorrelationRevision(id) {
    if (!this.graph.correlationTracker) return null;
    return this.graph.correlationTracker.getRevision(id);
  }

  buildInvestigation(options = {}) {
    const snapshot = this.buildSnapshot();
    const version = computeVersion(snapshot);
    const analysis = this.graph.analyze(snapshot, options.analysisParams || {});
    const topology = this.getTopology();

    let windowState = { events: [], componentSummaries: [], windows: {} };
    if (this.graph.windowAnalyzer) {
      windowState = this.graph.getWindowResult() || windowState;
    }

    let correlation = { primaryRootCause: null, candidates: [], history: [], active: [] };
    if (this.graph.correlationTracker) {
      correlation = {
        primaryRootCause: null,
        candidates: [],
        history: this.graph.correlationTracker.getHistory(),
        active: this.graph.correlationTracker.getActive()
      };
      const active = correlation.active;
      if (active.length > 0) {
        correlation.primaryRootCause = active[0].primaryRootCause;
        correlation.candidates = active[0].candidates || [];
      }
    }

    const changeSet = options.changeSet || null;

    const timeline = this.buildTimeline(analysis, windowState, correlation, changeSet);

    return {
      version,
      generatedAt: new Date().toISOString(),
      params: { analysis: options.analysisParams || {} },
      topology,
      analysis,
      windows: {
        events: windowState.events || [],
        componentSummaries: windowState.componentSummaries || [],
        windows: windowState.windows || {}
      },
      correlation: {
        primaryRootCause: correlation.primaryRootCause,
        candidates: correlation.candidates,
        history: correlation.history,
        active: correlation.active
      },
      changeSet,
      timeline
    };
  }

  buildTimeline(analysis, windowState, correlation, changeSet) {
    const items = [];
    for (const component of analysis.components || []) {
      items.push({
        kind: 'component',
        id: component.id,
        time: null,
        componentId: component.id,
        label: '分量 ' + component.id,
        size: component.size,
        bridges: component.bridges,
        severity: component.isolated ? 'critical' : 'info'
      });
    }
    for (const e of (windowState && windowState.events) || []) {
      items.push({
        kind: 'windowEvent',
        id: e.id,
        time: e.start,
        componentId: e.componentId,
        seriesId: e.seriesId,
        label: e.seriesId + ' ' + e.type,
        type: e.type,
        severity: e.severity
      });
    }
    for (const change of (changeSet && changeSet.changes) || []) {
      items.push({
        kind: 'change',
        id: change.kind + ':' + change.type + ':' + change.id,
        time: null,
        componentId: null,
        label: change.kind + ' ' + change.type + ' ' + change.id,
        changeType: change.type,
        severity: change.type === 'state_changed' ? 'critical' : change.type === 'metric_threshold' ? 'warning' : 'info'
      });
    }
    for (const rev of (correlation && correlation.history) || []) {
      items.push({
        kind: 'correlation',
        id: rev.id,
        time: rev.asOf || null,
        componentId: rev.componentId,
        label: rev.unknown ? '未知根因' : ('根因: ' + (rev.primaryRootCause ? rev.primaryRootCause.candidate.id : 'unknown')),
        status: rev.status,
        confidence: rev.primaryRootCause ? rev.primaryRootCause.confidence : 'unknown',
        severity: rev.primaryRootCause ? rev.primaryRootCause.severity : 'info',
        revisionId: rev.id
      });
    }
    items.sort((a, b) => {
      const ta = a.time === null ? Infinity : a.time;
      const tb = b.time === null ? Infinity : b.time;
      if (ta !== tb) return ta - tb;
      const order = { component: 0, change: 1, windowEvent: 2, correlation: 3 };
      return (order[a.kind] ?? 9) - (order[b.kind] ?? 9);
    });
    return items;
  }

  async saveSnapshot(name = null) {
    const id = 'snap-' + uuidv4().slice(0, 8);
    const topology = this.getTopology();
    const snapshotData = JSON.stringify(topology);
    const createdAt = new Date().toISOString();
    await db.run(
      'INSERT INTO topology_snapshots (id, name, snapshot_data, created_at) VALUES (?, ?, ?, ?)',
      [id, name || `快照 ${createdAt}`, snapshotData, createdAt]
    );
    return { id, name: name || `快照 ${createdAt}`, createdAt };
  }

  async listSnapshots() {
    const snapshots = await db.all('SELECT id, name, created_at FROM topology_snapshots ORDER BY created_at DESC');
    return snapshots.map(s => ({
      id: s.id,
      name: s.name,
      createdAt: s.created_at
    }));
  }

  async getSnapshot(id) {
    const snapshot = await db.get('SELECT snapshot_data FROM topology_snapshots WHERE id = ?', [id]);
    if (!snapshot) return null;
    return JSON.parse(snapshot.snapshot_data);
  }

  async deleteSnapshot(id) {
    await db.run('DELETE FROM topology_snapshots WHERE id = ?', [id]);
    return true;
  }

  importDevicesFromCSV(csvContent) {
    const lines = csvContent.trim().split('\n');
    const headers = lines[0].toLowerCase().split(',').map(h => h.trim());
    const devices = [];
    const errors = [];

    for (let i = 1; i < lines.length; i++) {
      const values = lines[i].split(',').map(v => v.trim());
      if (values.length < 2) {
        errors.push({ line: i + 1, error: '数据不完整' });
        continue;
      }
      const device = {};
      headers.forEach((h, idx) => {
        if (h.includes('主机名') || h.includes('hostname')) device.hostname = values[idx];
        if (h.includes('ip') || h.includes('地址')) device.ip = values[idx];
        if (h.includes('类型') || h.includes('type')) device.type = values[idx];
        if (h.includes('端口') || h.includes('port')) device.ports = parseInt(values[idx]) || 1;
        if (h.includes('子网') || h.includes('subnet')) device.subnet = values[idx];
      });
      if (!device.hostname || !device.ip) {
        errors.push({ line: i + 1, error: '缺少主机名或IP' });
        continue;
      }
      if (!device.type) device.type = 'terminal';
      if (!device.subnet) device.subnet = 'subnet-office';
      device.x = 400 + Math.random() * 200 - 100;
      device.y = 400 + Math.random() * 200 - 100;
      devices.push(device);
    }

    return { devices, errors };
  }

  generateLinkSuggestions(devices) {
    const suggestions = [];
    const bySubnet = {};

    devices.forEach((d, idx) => {
      if (!bySubnet[d.subnet]) bySubnet[d.subnet] = [];
      bySubnet[d.subnet].push({ ...d, importIndex: idx });
    });

    Object.keys(bySubnet).sort().forEach(subnetId => {
      const subnetDevices = bySubnet[subnetId];
      const switches = subnetDevices.filter(d => d.type === 'switch');
      const others = subnetDevices.filter(d => d.type !== 'switch');

      others.forEach(dev => {
        if (switches.length > 0) {
          const targetSwitch = switches[Math.floor(Math.random() * switches.length)];
          suggestions.push({
            source: dev.hostname,
            target: targetSwitch.hostname,
            sourceImportIndex: dev.importIndex,
            targetImportIndex: targetSwitch.importIndex,
            reason: `同子网(${subnetId})自动连接交换机`,
            bandwidth: 100
          });
        }
      });

      for (let i = 0; i < switches.length; i++) {
        for (let j = i + 1; j < switches.length; j++) {
          suggestions.push({
            source: switches[i].hostname,
            target: switches[j].hostname,
            sourceImportIndex: switches[i].importIndex,
            targetImportIndex: switches[j].importIndex,
            reason: `同子网(${subnetId})交换机互联`,
            bandwidth: 1000
          });
        }
      }
    });

    return suggestions;
  }

  exportCSV() {
    const header = 'ID,主机名,IP地址,设备类型,端口数,子网,状态\n';
    const rows = this._sortedDevices().map(d => {
      const st = this.deviceStatus[d.id]?.status || 'unknown';
      const subnet = this.subnets.find(s => s.id === d.subnet)?.cidr || d.subnet;
      return `${d.id},${d.hostname},${d.ip},${d.type},${d.ports},${subnet},${st}`;
    }).join('\n');
    return header + rows;
  }

  exportAlertStats() {
    const now = new Date();
    const oneHourAgo = new Date(now - 3600000).toISOString();
    const recent = this.alertHistory ? this.alertHistory.filter(a => a.time >= oneHourAgo) : [];
    const byDevice = {};
    const bySeverity = { critical: 0, warning: 0, info: 0 };
    recent.forEach(a => {
      const key = a.deviceId || a.linkId || 'unknown';
      byDevice[key] = (byDevice[key] || 0) + 1;
      bySeverity[a.severity] = (bySeverity[a.severity] || 0) + 1;
    });
    return {
      total: recent.length,
      bySeverity,
      byDevice,
      period: { start: oneHourAgo, end: now.toISOString() }
    };
  }
}

module.exports = { TopologyStore, PRESET_SUBNETS };
