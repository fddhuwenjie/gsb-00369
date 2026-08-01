const { v4: uuidv4 } = require('uuid');
const db = require('./database');
const graph = require('./graph');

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
    this.initialized = false;
    // Pure graph analysis is delegated to the graph layer. The analyzer holds
    // the only cache; it is a performance optimization and is always rebuildable
    // from the current in-memory state (which mirrors the database).
    this.analyzer = new graph.TopologyAnalyzer();
    // Time-window analysis over a LOGICAL sample sequence. `windowSeq` is a
    // monotonic integer index (never wall-clock time) so window/event output is
    // reproducible from the sample sequence alone.
    this.windowAnalyzer = new graph.WindowAnalyzer();
    this.windowSeq = 0;
    // Root-cause / impact tracking over the same logical sample sequence. Uses
    // the pure engine + append-only revisions; recomputes only affected
    // components on recovery or late samples.
    this.rootCauseAnalyzer = new graph.RootCauseAnalyzer();
    // Baseline snapshot for investigation change sets: the first observed state
    // of the current session. The change set is diff(baseline, current), so the
    // investigation timeline can link structural changes back to components.
    this.baselineSnapshot = null;
  }

  /**
   * Assemble one atomic, version-tagged investigation bundle from a SINGLE
   * snapshot read, so every section (analysis, windows, events, incidents,
   * change set, alerts) is mutually consistent and stamped with the same data
   * version. The frontend consumes these fields directly and never recomputes
   * bridges, components or root causes.
   *
   * @param {Object} [params] analysis params (e.g. utilizationThreshold)
   * @returns {Promise<Object>} version-pinned bundle
   */
  async buildInvestigation(params) {
    const snapshot = this.buildSnapshot();
    const version = graph.computeVersion(snapshot);
    const analysis = this.analyzer.analyze(snapshot, params);
    const baseline = this.baselineSnapshot || snapshot;
    const changeSet = graph.diffSnapshots(baseline, snapshot, params || {});
    const alerts = await this.getAlerts();
    return {
      version,
      generatedFrom: 'graph-model',
      params: analysis.params,
      analysis,
      windows: {
        params: this.windowAnalyzer.params,
        windows: this.windowAnalyzer.getWindows(),
        componentSummaries: this.windowAnalyzer.getComponentSummaries()
      },
      events: this.windowAnalyzer.getEvents(),
      incidents: this.rootCauseAnalyzer.getIncidents(),
      changeSet,
      alerts
    };
  }

  /**
   * Capture the current metric snapshot as the next sample in the window
   * analyzer's logical sequence. Uses an integer seq, not the system clock, so
   * feeding the same sequence of snapshots always yields the same windows and
   * event ids. Returns the recompute report (which windows/components changed).
   */
  captureWindowSample() {
    const snapshot = this.buildSnapshot();
    // The first observed sample becomes the investigation baseline.
    if (!this.baselineSnapshot) this.baselineSnapshot = snapshot;
    const report = this.windowAnalyzer.ingestOne(this.windowSeq, snapshot);
    // Feed the same logical sample to the root-cause tracker so incidents,
    // impact and revisions advance in lock-step with the window stream.
    this.rootCauseAnalyzer.ingestOne(this.windowSeq, snapshot);
    this.windowSeq += 1;
    return report;
  }

  /**
   * Build the timestamp-free snapshot the graph layer consumes. Uses only the
   * in-memory device/link/metric state (which is loaded from SQLite), never a
   * raw query, so ordering is irrelevant to the result.
   */
  buildSnapshot() {
    const deviceStatus = {};
    for (const d of this.devices) {
      deviceStatus[d.id] = { status: this.deviceStatus[d.id]?.status || 'online' };
    }
    const linkMetrics = {};
    for (const l of this.links) {
      linkMetrics[l.id] = { utilization: this.linkStatus[l.id]?.utilization ?? 0 };
    }
    return {
      devices: this.devices.map(d => ({
        id: d.id, hostname: d.hostname, ip: d.ip, type: d.type,
        ports: d.ports, subnet: d.subnet, x: d.x, y: d.y
      })),
      links: this.links.map(l => ({
        id: l.id, source: l.source, target: l.target,
        bandwidth: l.bandwidth, broken: !!l.broken
      })),
      deviceStatus,
      linkMetrics
    };
  }

  /**
   * Run full graph analysis via the analyzer (cached by data version). Callers
   * in the route layer use the returned analysis instead of reimplementing any
   * graph algorithm.
   */
  analyzeTopology(params) {
    return this.analyzer.analyze(this.buildSnapshot(), params);
  }

  /**
   * Invalidate only the cache entries for components touched by a write. Takes
   * the pre-write snapshot and the affected device ids so the analyzer can map
   * them to component signatures. Safe to call with an empty set.
   */
  _invalidateForDevices(prevSnapshot, deviceIds) {
    const { componentOf } = graph.connectedComponents(prevSnapshot);
    const compIds = [];
    for (const id of deviceIds) {
      if (componentOf.has(id)) compIds.push(componentOf.get(id));
    }
    this.analyzer.invalidateComponents(prevSnapshot, compIds);
  }

  async init() {
    if (this.initialized) return;
    await this._initSubnets();
    await this._loadData();
    this._initStatus();
    this.initialized = true;
    console.log('TopologyStore initialized with SQLite persistence');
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
    this.subnets = await db.all('SELECT * FROM subnets');
  }

  async _loadData() {
    this.devices = await db.all('SELECT * FROM devices');
    this.links = await db.all('SELECT id, source, target, bandwidth, broken FROM links');

    if (this.devices.length === 0) {
      for (const dev of PRESET_DEVICES) {
        await db.run(
          'INSERT INTO devices (id, hostname, ip, type, ports, subnet, x, y) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [dev.id, dev.hostname, dev.ip, dev.type, dev.ports, dev.subnet, dev.x, dev.y]
        );
      }
      this.devices = PRESET_DEVICES.map(d => ({ ...d }));
    }

    if (this.links.length === 0) {
      for (const link of PRESET_LINKS) {
        await db.run(
          'INSERT INTO links (id, source, target, bandwidth, broken) VALUES (?, ?, ?, ?, 0)',
          [link.id, link.source, link.target, link.bandwidth]
        );
      }
      this.links = PRESET_LINKS.map(l => ({ ...l, broken: false }));
    } else {
      this.links = this.links.map(l => ({ ...l, broken: !!l.broken }));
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

  async simulateStatus() {
    const now = new Date().toISOString();
    for (const d of this.devices) {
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

    for (const l of this.links) {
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

    // Record this metric update as the next logical sample for time-window
    // analysis. Advancing the stream recomputes only affected components.
    this.captureWindowSample();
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
    this.deviceStatus[id] = { status: 'online', lastChange: new Date().toISOString() };
    // New device is its own (isolated) component; nothing existing is affected,
    // but the data version changes so stale version-scoped results are cleared.
    this.analyzer.invalidateComponents(this.buildSnapshot(), []);
    return device;
  }

  async updateDevice(id, data) {
    const idx = this.devices.findIndex(d => d.id === id);
    if (idx === -1) return null;
    const prevSnapshot = this.buildSnapshot();
    Object.assign(this.devices[idx], data);
    await db.run(
      'UPDATE devices SET hostname = ?, ip = ?, type = ?, ports = ?, subnet = ?, x = ?, y = ? WHERE id = ?',
      [this.devices[idx].hostname, this.devices[idx].ip, this.devices[idx].type, this.devices[idx].ports, this.devices[idx].subnet, this.devices[idx].x, this.devices[idx].y, id]
    );
    this._invalidateForDevices(prevSnapshot, [id]);
    return this.devices[idx];
  }

  async deleteDevice(id) {
    const prevSnapshot = this.buildSnapshot();
    const affected = [id];
    for (const l of this.links) {
      if (l.source === id) affected.push(l.target);
      if (l.target === id) affected.push(l.source);
    }
    this.devices = this.devices.filter(d => d.id !== id);
    this.links = this.links.filter(l => l.source !== id && l.target !== id);
    delete this.deviceStatus[id];
    await db.run('DELETE FROM devices WHERE id = ?', [id]);
    await db.run('DELETE FROM links WHERE source = ? OR target = ?', [id, id]);
    this._invalidateForDevices(prevSnapshot, affected);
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
    const prevSnapshot = this.buildSnapshot();
    await db.run(
      'INSERT INTO links (id, source, target, bandwidth, broken) VALUES (?, ?, ?, ?, 0)',
      [link.id, link.source, link.target, link.bandwidth]
    );
    this.links.push(link);
    this.linkStatus[id] = { utilization: Math.floor(Math.random() * 30), lastUpdate: new Date().toISOString() };
    this._invalidateForDevices(prevSnapshot, [link.source, link.target]);
    return link;
  }

  async deleteLink(id) {
    const prevSnapshot = this.buildSnapshot();
    const link = this.links.find(l => l.id === id);
    const affected = link ? [link.source, link.target] : [];
    this.links = this.links.filter(l => l.id !== id);
    delete this.linkStatus[id];
    await db.run('DELETE FROM links WHERE id = ?', [id]);
    this._invalidateForDevices(prevSnapshot, affected);
    return true;
  }

  async breakLink(id) {
    const link = this.links.find(l => l.id === id);
    if (!link) return false;
    const prevSnapshot = this.buildSnapshot();
    link.broken = true;
    this.linkStatus[id] = { utilization: 0, lastUpdate: new Date().toISOString(), broken: true };
    await db.run('UPDATE links SET broken = 1 WHERE id = ?', [id]);
    this._invalidateForDevices(prevSnapshot, [link.source, link.target]);
    return true;
  }

  async restoreLink(id) {
    const link = this.links.find(l => l.id === id);
    if (!link) return false;
    const prevSnapshot = this.buildSnapshot();
    link.broken = false;
    this.linkStatus[id] = { utilization: Math.floor(Math.random() * 30), lastUpdate: new Date().toISOString() };
    await db.run('UPDATE links SET broken = 0 WHERE id = ?', [id]);
    this._invalidateForDevices(prevSnapshot, [link.source, link.target]);
    return true;
  }

  getTopology() {
    // Sort by stable id so repeated reads of the same database state yield an
    // identical JSON order regardless of SQLite row order. Field meanings are
    // unchanged; the frontend keys everything by id.
    return {
      devices: graph.sortById(this.devices).map(d => ({
        ...d,
        status: this.deviceStatus[d.id] || { status: 'online' }
      })),
      links: graph.sortById(this.links).map(l => ({
        ...l,
        status: this.linkStatus[l.id] || { utilization: 0 },
        broken: l.broken
      })),
      subnets: graph.sortById(this.subnets)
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
    return alerts.map(a => ({
      ...a,
      deviceId: a.device_id,
      linkId: a.link_id,
      acknowledged: !!a.acknowledged,
      closed: !!a.closed
    }));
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
    return alerts.map(a => ({
      ...a,
      deviceId: a.device_id,
      linkId: a.link_id,
      acknowledged: !!a.acknowledged,
      closed: !!a.closed
    }));
  }

  async getAlertMonths() {
    const rows = await db.all('SELECT DISTINCT strftime(\'%Y-%m\', time) as month FROM alerts ORDER BY month DESC');
    return rows.map(r => r.month).filter(Boolean);
  }

  async acknowledgeAlert(id) {
    await db.run('UPDATE alerts SET acknowledged = 1 WHERE id = ?', [id]);
    const alert = await db.get('SELECT * FROM alerts WHERE id = ?', [id]);
    if (!alert) return null;
    return {
      ...alert,
      deviceId: alert.device_id,
      linkId: alert.link_id,
      acknowledged: !!alert.acknowledged,
      closed: !!alert.closed
    };
  }

  async closeAlert(id) {
    await db.run('UPDATE alerts SET closed = 1 WHERE id = ?', [id]);
    const alert = await db.get('SELECT * FROM alerts WHERE id = ?', [id]);
    if (!alert) return null;
    return {
      ...alert,
      deviceId: alert.device_id,
      linkId: alert.link_id,
      acknowledged: !!alert.acknowledged,
      closed: !!alert.closed
    };
  }

  findPath(sourceId, targetId) {
    // Graph traversal lives entirely in the pure model layer; the store only
    // supplies the snapshot. Output contract is unchanged: { devices, links,
    // found }.
    return graph.findPath(this.buildSnapshot(), sourceId, targetId);
  }

  getPartitions() {
    // Connected components come from the graph layer. We keep the exact
    // response shape the frontend expects (devices/size/deviceDetails) and only
    // map ids to details here. Component order and membership are stably sorted
    // by the model, never by SQLite row order.
    const { components } = graph.connectedComponents(this.buildSnapshot());
    const byId = new Map(this.devices.map(d => [d.id, d]));
    return components.map(comp => ({
      devices: comp.deviceIds,
      size: comp.size,
      deviceDetails: comp.deviceIds.map(id => {
        const d = byId.get(id);
        return { id: d.id, hostname: d.hostname, ip: d.ip, type: d.type };
      })
    }));
  }

  async saveSnapshot(name = null) {
    const id = 'snap-' + uuidv4().slice(0, 8);
    const snapshotData = JSON.stringify(this.getTopology());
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

    Object.keys(bySubnet).forEach(subnetId => {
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
    const rows = this.devices.map(d => {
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
