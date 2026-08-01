const express = require('express');
const cors = require('cors');
const { TopologyStore } = require('./data');
const db = require('./database');

const app = express();
const PORT = 8369;
const store = new TopologyStore();

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.text({ type: 'text/csv', limit: '10mb' }));

async function initStore() {
  await db.waitReady();
  await store.init();
}
const initPromise = initStore();

app.get('/api/topology', async (req, res) => {
  res.json(store.getTopology());
});

app.get('/api/devices', async (req, res) => {
  res.json(store.devices);
});

app.post('/api/devices', async (req, res) => {
  const device = await store.addDevice(req.body);
  res.json(device);
});

app.put('/api/devices/:id', async (req, res) => {
  const device = await store.updateDevice(req.params.id, req.body);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  res.json(device);
});

app.delete('/api/devices/:id', async (req, res) => {
  await store.deleteDevice(req.params.id);
  res.json({ success: true });
});

app.get('/api/links', async (req, res) => {
  res.json(store.links);
});

app.post('/api/links', async (req, res) => {
  const link = await store.addLink(req.body);
  if (!link) return res.status(400).json({ error: 'Link already exists or invalid' });
  res.json(link);
});

app.delete('/api/links/:id', async (req, res) => {
  await store.deleteLink(req.params.id);
  res.json({ success: true });
});

app.post('/api/links/:id/break', async (req, res) => {
  await store.breakLink(req.params.id);
  res.json({ success: true });
});

app.post('/api/links/:id/restore', async (req, res) => {
  await store.restoreLink(req.params.id);
  res.json({ success: true });
});

app.get('/api/links/:id/traffic', async (req, res) => {
  const { range = '1h' } = req.query;
  const data = await store.getTrafficHistory(req.params.id, range);
  res.json(data);
});

app.get('/api/status', async (req, res) => {
  res.json({
    devices: store.deviceStatus,
    links: store.linkStatus
  });
});

app.post('/api/status/simulate', async (req, res) => {
  await store.simulateStatus();
  res.json(store.getTopology());
});

app.get('/api/alerts', async (req, res) => {
  const filters = {};
  if (req.query.severity) filters.severity = req.query.severity;
  if (req.query.type) filters.type = req.query.type;
  if (req.query.acknowledged !== undefined) filters.acknowledged = req.query.acknowledged === 'true';
  res.json(await store.getAlerts(filters));
});

app.get('/api/alerts/history', async (req, res) => {
  const { start, end, month } = req.query;
  res.json(await store.getAlertHistory(start, end, month));
});

app.get('/api/alerts/months', async (req, res) => {
  res.json(await store.getAlertMonths());
});

app.put('/api/alerts/:id/acknowledge', async (req, res) => {
  const alert = await store.acknowledgeAlert(req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  res.json(alert);
});

app.put('/api/alerts/:id/close', async (req, res) => {
  const alert = await store.closeAlert(req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  res.json(alert);
});

app.post('/api/path/trace', async (req, res) => {
  const { source, target } = req.body;
  if (!source || !target) return res.status(400).json({ error: 'Source and target required' });
  const result = store.findPath(source, target);
  res.json(result);
});

app.get('/api/topology/partitions', async (req, res) => {
  res.json(store.getPartitions());
});

app.get('/api/topology/analysis', async (req, res) => {
  // Full deterministic graph analysis (nodes, edges, components, bridges,
  // critical paths, alert correlations). All graph work is delegated to the
  // pure graph layer via the analyzer; the route only forwards the result.
  const params = {};
  if (req.query.utilizationThreshold !== undefined) {
    params.utilizationThreshold = Number(req.query.utilizationThreshold);
  }
  res.json(await store.analyzer.analyzeAsync(store.buildSnapshot(), params));
});

app.get('/api/topology/windows', async (req, res) => {
  // Time-window analysis over the logical sample sequence. Optionally filtered
  // to a single window index. Deterministic w.r.t. the ingested sequence; no
  // system-clock or SQLite-order dependence. All graph work stays in the graph
  // layer.
  if (req.query.windowIndex !== undefined) {
    const w = store.windowAnalyzer.getWindow(Number(req.query.windowIndex));
    if (!w) return res.status(404).json({ error: 'Window not found' });
    return res.json(w);
  }
  res.json({
    params: store.windowAnalyzer.params,
    windows: store.windowAnalyzer.getWindows(),
    componentSummaries: store.windowAnalyzer.getComponentSummaries()
  });
});

app.get('/api/topology/window-events', async (req, res) => {
  // Query time-window events with optional filters (type, componentId, linkId,
  // windowIndex). Result order is stable across ingest batching.
  const filter = {};
  if (req.query.type) filter.type = req.query.type;
  if (req.query.componentId) filter.componentId = req.query.componentId;
  if (req.query.linkId) filter.linkId = req.query.linkId;
  if (req.query.windowIndex !== undefined) filter.windowIndex = Number(req.query.windowIndex);
  res.json(store.windowAnalyzer.getEvents(filter));
});

app.get('/api/topology/incidents', async (req, res) => {
  // Root-cause incidents with explainable evidence paths, confidence levels and
  // excluded candidates. Optionally filtered to one component. All correlation
  // is done in the pure graph layer; the route only forwards the result.
  if (req.query.componentId) {
    const inc = store.rootCauseAnalyzer.getIncident(req.query.componentId);
    if (!inc) return res.status(404).json({ error: 'Incident not found' });
    return res.json(inc);
  }
  res.json(store.rootCauseAnalyzer.getIncidents());
});

app.get('/api/topology/incidents/revisions', async (req, res) => {
  // Append-only revision history of root-cause correlations. Optionally scoped
  // to one component. History is never overwritten in place.
  res.json(store.rootCauseAnalyzer.getRevisions(req.query.componentId));
});

app.get('/api/topology/investigation', async (req, res) => {
  // Atomic, version-tagged bundle linking topology components, change set,
  // alerts, window events and root-cause evidence — all consistent to one data
  // version. The frontend consumes these fields directly and never recomputes
  // any graph algorithm. Passing ?version= pins the view: if the live data
  // version has moved on, we return 409 with the current version so the client
  // can decide to refresh rather than silently mixing a new version into an old
  // pinned view.
  const params = {};
  if (req.query.utilizationThreshold !== undefined) {
    params.utilizationThreshold = Number(req.query.utilizationThreshold);
  }
  const bundle = await store.buildInvestigation(params);
  if (req.query.version !== undefined && req.query.version !== bundle.version) {
    return res.status(409).json({
      error: 'version-mismatch',
      requestedVersion: req.query.version,
      currentVersion: bundle.version
    });
  }
  res.json(bundle);
});

app.post('/api/topology/snapshot', async (req, res) => {
  const { name } = req.body || {};
  const snapshot = await store.saveSnapshot(name);
  res.json(snapshot);
});

app.get('/api/topology/snapshots', async (req, res) => {
  res.json(await store.listSnapshots());
});

app.get('/api/topology/snapshots/:id', async (req, res) => {
  const snapshot = await store.getSnapshot(req.params.id);
  if (!snapshot) return res.status(404).json({ error: 'Snapshot not found' });
  res.json(snapshot);
});

app.delete('/api/topology/snapshots/:id', async (req, res) => {
  await store.deleteSnapshot(req.params.id);
  res.json({ success: true });
});

app.post('/api/devices/import', async (req, res) => {
  const csvContent = typeof req.body === 'string' ? req.body : req.body.csv;
  if (!csvContent) return res.status(400).json({ error: 'CSV content required' });

  const result = store.importDevicesFromCSV(csvContent);
  const suggestions = store.generateLinkSuggestions(result.devices);

  res.json({
    devices: result.devices,
    errors: result.errors,
    linkSuggestions: suggestions
  });
});

app.post('/api/devices/import/confirm', async (req, res) => {
  const { devices, links = [] } = req.body;
  if (!devices || !Array.isArray(devices)) {
    return res.status(400).json({ error: 'Devices array required' });
  }

  const createdDevices = [];
  const deviceIdMap = {};

  for (const dev of devices) {
    const created = await store.addDevice(dev);
    createdDevices.push(created);
    deviceIdMap[dev.hostname] = created.id;
  }

  const createdLinks = [];
  for (const link of links) {
    const sourceId = deviceIdMap[link.source] || link.source;
    const targetId = deviceIdMap[link.target] || link.target;
    if (sourceId && targetId) {
      const created = await store.addLink({
        source: sourceId,
        target: targetId,
        bandwidth: link.bandwidth || 100
      });
      if (created) createdLinks.push(created);
    }
  }

  res.json({
    devices: createdDevices,
    links: createdLinks
  });
});

app.get('/api/export/csv', async (req, res) => {
  const csv = store.exportCSV();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename=devices.csv');
  res.send('\ufeff' + csv);
});

app.get('/api/export/pdf', async (req, res) => {
  const stats = store.exportAlertStats();
  const devices = store.devices.map(d => ({
    ...d,
    status: store.deviceStatus[d.id]?.status || 'unknown'
  }));

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>告警统计报告</title>
<style>
  body { font-family: 'Microsoft YaHei', sans-serif; padding: 40px; color: #1f2937; }
  h1 { text-align: center; color: #1e40af; border-bottom: 2px solid #3b82f6; padding-bottom: 10px; }
  h2 { color: #374151; margin-top: 30px; }
  table { width: 100%; border-collapse: collapse; margin: 15px 0; }
  th, td { border: 1px solid #d1d5db; padding: 8px 12px; text-align: left; }
  th { background: #eff6ff; color: #1e40af; }
  .critical { color: #dc2626; font-weight: bold; }
  .warning { color: #f59e0b; font-weight: bold; }
  .info { color: #3b82f6; }
  .summary { display: flex; gap: 30px; margin: 20px 0; }
  .summary-card { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px; flex: 1; text-align: center; }
  .summary-card .number { font-size: 32px; font-weight: bold; }
  .footer { text-align: center; color: #9ca3af; margin-top: 40px; font-size: 12px; }
</style></head><body>
  <h1>网络设备告警统计报告</h1>
  <p style="text-align:center;color:#6b7280">报告时间：${new Date().toLocaleString('zh-CN')}</p>
  <p style="text-align:center;color:#6b7280">统计时段：${stats.period.start} ~ ${stats.period.end}</p>

  <div class="summary">
    <div class="summary-card"><div class="number" style="color:#dc2626">${stats.bySeverity.critical}</div><div>严重告警</div></div>
    <div class="summary-card"><div class="number" style="color:#f59e0b">${stats.bySeverity.warning}</div><div>警告告警</div></div>
    <div class="summary-card"><div class="number" style="color:#3b82f6">${stats.bySeverity.info}</div><div>信息告警</div></div>
    <div class="summary-card"><div class="number">${stats.total}</div><div>告警总数</div></div>
  </div>

  <h2>设备清单</h2>
  <table>
    <tr><th>主机名</th><th>IP地址</th><th>类型</th><th>端口数</th><th>状态</th></tr>
    ${devices.map(d => `<tr><td>${d.hostname}</td><td>${d.ip}</td><td>${d.type}</td><td>${d.ports}</td><td class="${d.status}">${d.status === 'online' ? '在线' : d.status === 'offline' ? '离线' : d.status === 'alert' ? '告警' : d.status}</td></tr>`).join('')}
  </table>

  <div class="footer">网络拓扑监控系统 - 自动生成报告</div>
</body></html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename=alert-report.html');
  res.send(html);
});

// When run directly (`node server.js`) start the periodic simulation and bind
// the port. When required by tests, export the app/store/ready handle instead
// so tests can drive the real routes without a background timer or a fixed port.
if (require.main === module) {
  setInterval(async () => {
    await store.simulateStatus();
  }, 10000);

  app.listen(PORT, () => {
    console.log(`Backend server running on http://localhost:${PORT}`);
  });
}

module.exports = { app, store, ready: initPromise };
