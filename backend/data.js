const { v4: uuidv4 } = require('uuid');
const db = require('./database');
const {
  AnalysisCache,
  ComponentCache,
  analyzeGraph,
  analyzeIncremental,
  findPath: graphFindPath,
  computeVersion,
  compareIds,
  WindowAnalyzer,
  RootCauseAnalyzer
} = require('./graph');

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
    // 图分析缓存：键 = 数据版本 + 分析参数；分量缓存支持按节点失效。
    // 缓存仅为性能优化，进程重启后从数据库重建结果一致。
    this._analysisCache = new AnalysisCache();
    this._componentCache = new ComponentCache();
    this._analysisParams = { thresholds: { warning: 80, critical: 90 } };
    this._lastSnapshot = null;
    this._lastAnalysis = null;
    // 时间窗口分析器：惰性创建，窗口参数与阈值参数保持一致。
    this._windowAnalyzer = null;
    this._windowParams = { windowMs: 60000, thresholds: this._analysisParams.thresholds };
    // 根因关联分析器：基于结构 change set 与窗口事件。
    this._rootCauseAnalyzer = null;
    // 版本注册表与冻结调查包：分享链接固定版本，新结果不回填旧包。
    this._analysisByVersion = new Map();
    this._investigations = new Map();
    this._maxVersions = 50;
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
    this.subnets = await db.all('SELECT * FROM subnets ORDER BY id ASC');
  }

  async _loadData() {
    // 显式 ORDER BY + 图模型层内部再按稳定 ID 排序，禁止依赖 SQLite 返回顺序。
    this.devices = await db.all('SELECT * FROM devices ORDER BY id ASC');
    this.links = await db.all('SELECT id, source, target, bandwidth, broken FROM links ORDER BY id ASC');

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
    this._componentCache.invalidateNodes([id]);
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
    this._componentCache.invalidateNodes([id]);
    return this.devices[idx];
  }

  async deleteDevice(id) {
    const affected = new Set([id]);
    for (const l of this.links) {
      if (l.source === id || l.target === id) {
        affected.add(l.source);
        affected.add(l.target);
      }
    }
    this.devices = this.devices.filter(d => d.id !== id);
    this.links = this.links.filter(l => l.source !== id && l.target !== id);
    delete this.deviceStatus[id];
    await db.run('DELETE FROM devices WHERE id = ?', [id]);
    await db.run('DELETE FROM links WHERE source = ? OR target = ?', [id, id]);
    this._componentCache.invalidateNodes(Array.from(affected));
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
    this.linkStatus[id] = { utilization: Math.floor(Math.random() * 30), lastUpdate: new Date().toISOString() };
    this._componentCache.invalidateNodes([link.source, link.target]);
    return link;
  }

  async deleteLink(id) {
    const link = this.links.find(l => l.id === id);
    this.links = this.links.filter(l => l.id !== id);
    delete this.linkStatus[id];
    await db.run('DELETE FROM links WHERE id = ?', [id]);
    if (link) this._componentCache.invalidateNodes([link.source, link.target]);
    return true;
  }

  async breakLink(id) {
    const link = this.links.find(l => l.id === id);
    if (!link) return false;
    link.broken = true;
    this.linkStatus[id] = { utilization: 0, lastUpdate: new Date().toISOString(), broken: true };
    await db.run('UPDATE links SET broken = 1 WHERE id = ?', [id]);
    this._componentCache.invalidateNodes([link.source, link.target]);
    return true;
  }

  async restoreLink(id) {
    const link = this.links.find(l => l.id === id);
    if (!link) return false;
    link.broken = false;
    this.linkStatus[id] = { utilization: Math.floor(Math.random() * 30), lastUpdate: new Date().toISOString() };
    await db.run('UPDATE links SET broken = 0 WHERE id = ?', [id]);
    this._componentCache.invalidateNodes([link.source, link.target]);
    return true;
  }

  getTopology() {
    // 输出按稳定 ID 排序：相同数据状态必然产生相同 JSON 顺序。
    const devices = this.devices.slice().sort((a, b) => compareIds(a.id, b.id));
    const links = this.links.slice().sort((a, b) => compareIds(a.id, b.id));
    return {
      devices: devices.map(d => ({
        ...d,
        status: this.deviceStatus[d.id] || { status: 'online' }
      })),
      links: links.map(l => ({
        ...l,
        status: this.linkStatus[l.id] || { utilization: 0 },
        broken: l.broken
      })),
      subnets: this.subnets
    };
  }

  // 构建图模型层输入快照：设备 + 链路 + 指标（状态/利用率），可选告警。
  // 采样时间戳不进入快照，避免只有时间变化时制造结构变化。
  _buildSnapshot(alerts = []) {
    return {
      devices: this.devices.map(d => ({
        id: d.id,
        hostname: d.hostname,
        ip: d.ip,
        type: d.type,
        ports: d.ports,
        subnet: d.subnet,
        x: d.x,
        y: d.y,
        status: this.deviceStatus[d.id]?.status || 'unknown'
      })),
      links: this.links.map(l => ({
        id: l.id,
        source: l.source,
        target: l.target,
        bandwidth: l.bandwidth,
        broken: !!l.broken,
        utilization: this.linkStatus[l.id]?.utilization ?? 0
      })),
      alerts: alerts.map(a => ({
        id: a.id,
        type: a.type,
        deviceId: a.deviceId ?? a.device_id ?? null,
        linkId: a.linkId ?? a.link_id ?? null,
        severity: a.severity,
        message: a.message,
        time: a.time
      }))
    };
  }

  // 图分析入口：路由层只调用这里，不得重新实现图算法。
  // 相同数据版本 + 相同参数 => 命中缓存；同一版本并发计算自动合并；
  // 数据变化时基于上一快照做确定性增量分析，只重算受影响分量。
  async getAnalysis() {
    const alerts = await this.getAlerts();
    const snapshot = this._buildSnapshot(alerts);
    const params = this._analysisParams;
    const prevSnapshot = this._lastSnapshot;
    const prevAnalysis = this._lastAnalysis;

    const { result, fromCache } = await this._analysisCache.getOrCompute(
      computeVersion(snapshot),
      params,
      async () => {
        if (prevSnapshot && prevAnalysis) {
          return analyzeIncremental(prevSnapshot, snapshot, params, this._componentCache);
        }
        return {
          analysis: analyzeGraph(snapshot, params),
          changeSet: null,
          stats: { mode: 'full' }
        };
      }
    );

    this._lastSnapshot = snapshot;
    this._lastAnalysis = result.analysis;
    // 登记版本（冻结副本），供调查包与分享链接按版本检索
    if (!this._analysisByVersion.has(result.analysis.version)) {
      this._analysisByVersion.set(result.analysis.version, structuredClone({
        analysis: result.analysis,
        changeSet: result.changeSet,
        stats: result.stats
      }));
      if (this._analysisByVersion.size > this._maxVersions) {
        const oldest = this._analysisByVersion.keys().next().value;
        this._analysisByVersion.delete(oldest);
        this._investigations.delete(oldest);
      }
    }
    return {
      ...result.analysis,
      changeSet: result.changeSet,
      stats: result.stats,
      cache: { hit: fromCache, ...this._analysisCache.stats() }
    };
  }

  // ---- 时间窗口分析 ----
  // 实体沿用图分析的稳定分量 ID；摄入只重算受影响分量摘要。

  _getWindowAnalyzer() {
    if (!this._windowAnalyzer) this._windowAnalyzer = new WindowAnalyzer(this._windowParams);
    return this._windowAnalyzer;
  }

  // 摄入指标快照序列：[{ timestamp, metrics: { links: {id: {utilization}}, devices: {id: {status}} } }]
  async ingestWindowSnapshots(snapshots) {
    const analysis = await this.getAnalysis();
    const analyzer = this._getWindowAnalyzer();
    analyzer.setTopology({ devices: analysis.nodes, links: analysis.edges });
    return analyzer.ingest(snapshots);
  }

  getWindows() {
    return this._getWindowAnalyzer().getState();
  }

  getWindowEvents(filters = {}) {
    let events = this._getWindowAnalyzer().getState().events;
    if (filters.type) events = events.filter(e => e.type === filters.type);
    if (filters.entityId) events = events.filter(e => e.entityId === filters.entityId);
    if (filters.componentId) events = events.filter(e => e.componentId === filters.componentId);
    if (filters.windowId) events = events.filter(e => e.windowId === filters.windowId);
    if (filters.severity) events = events.filter(e => e.severity === filters.severity);
    return events;
  }

  resetWindows() {
    this._windowAnalyzer = null;
    this._rootCauseAnalyzer = null; // 证据清空，关联状态一并重置（显式操作，非静默覆盖）
    this._investigations.clear(); // 冻结包内含窗口/根因证据，一并清空
    return true;
  }

  // ---- 调查工作流：固定版本的冻结调查包 ----

  // 已知版本列表（按产生顺序，确定性）。
  listInvestigations() {
    return Array.from(this._analysisByVersion.keys()).map(version => ({
      version,
      pinned: this._investigations.has(version)
    }));
  }

  // 按版本获取冻结调查包：首次固定时打包当前证据状态（拓扑分析、
  // 窗口事件、根因、告警），之后到达的新数据不回填旧包。
  async getInvestigation(version) {
    if (this._investigations.has(version)) return this._investigations.get(version);
    const entry = this._analysisByVersion.get(version);
    if (!entry) return null;
    const bundle = {
      version,
      pinned: true,
      analysis: structuredClone(entry.analysis),
      changeSet: structuredClone(entry.changeSet),
      rootcause: this._rootCauseAnalyzer ? structuredClone(this._rootCauseAnalyzer.getState()) : null,
      windows: structuredClone(this._getWindowAnalyzer().getState()),
      alerts: await this.getAlerts()
    };
    this._investigations.set(version, bundle);
    return bundle;
  }

  // ---- 根因关联与影响传播 ----

  _getRootCauseAnalyzer() {
    if (!this._rootCauseAnalyzer) this._rootCauseAnalyzer = new RootCauseAnalyzer(this._analysisParams);
    return this._rootCauseAnalyzer;
  }

  // 惰性重算：仅在拓扑版本或窗口事件变化时重算受影响分量的事件。
  async getRootCause() {
    const analysis = await this.getAnalysis();
    const windowState = this._getWindowAnalyzer().getState();
    const alerts = await this.getAlerts();
    return this._getRootCauseAnalyzer().update({
      topology: analysis,
      events: windowState.events,
      changeSet: analysis.changeSet,
      alerts
    });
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

  // 路径追踪：委托纯图模型层的确定性 BFS，此处不做任何图计算。
  findPath(sourceId, targetId) {
    return graphFindPath(this._buildSnapshot(), sourceId, targetId);
  }

  // 分区视图：由图分析结果的连通分量派生，保持原响应形状
  // { devices, size, deviceDetails }，分量与内部列表均按稳定 ID 排序。
  async getPartitions() {
    const analysis = await this.getAnalysis();
    const byId = new Map(this.devices.map(d => [d.id, d]));
    return analysis.components.map(c => ({
      devices: c.nodeIds,
      size: c.size,
      deviceDetails: c.nodeIds
        .map(id => byId.get(id))
        .filter(Boolean)
        .map(d => ({
          id: d.id,
          hostname: d.hostname,
          ip: d.ip,
          type: d.type
        }))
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
