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
initStore();

app.get('/api/topology', async (req, res) => {
  res.json(store.getTopology());
});

app.get('/api/topology/analysis', (req, res) => {
  res.json(store.getAnalysis());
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

app.get('/api/topology/bridges', (req, res) => {
  const analysis = store.getAnalysis();
  res.json(analysis.bridges);
});

app.get('/api/topology/critical-paths', (req, res) => {
  const analysis = store.getAnalysis();
  res.json(analysis.criticalPaths);
});

app.get('/api/topology/alert-correlations', (req, res) => {
  const analysis = store.getAnalysis();
  res.json(analysis.alertCorrelations);
});

app.get('/api/topology/version', (req, res) => {
  const analysis = store.getAnalysis();
  res.json({
    version: analysis.version,
    dataVersion: analysis.dataVersion,
    paramsKey: analysis.paramsKey
  });
});

app.get('/api/cache/stats', (req, res) => {
  res.json(store.cache.getStats());
});

app.post('/api/metrics/samples', (req, res) => {
  const { samples, isLateSample, isRecovery } = req.body || {};
  if (!Array.isArray(samples)) {
    return res.status(400).json({ error: 'samples array required' });
  }
  const result = store.addMetricSamples(samples, { isLateSample, isRecovery });
  res.json({
    version: result.version,
    totalSamples: result.totalSamples,
    windowCount: result.windowCount,
    eventCount: result.eventCount,
    rootCauseRevision: result.rootCauseUpdate?.revision?.revisionNumber || null
  });
});

app.get('/api/metrics/windows', (req, res) => {
  const result = store.getWindowAnalysis();
  res.json({
    version: result.version,
    params: result.params,
    windows: result.windows,
    componentSummaries: result.componentSummaries,
    totalSamples: result.totalSamples,
    windowCount: result.windowCount,
    eventCount: result.eventCount
  });
});

app.get('/api/metrics/events', (req, res) => {
  const filter = {};
  if (req.query.componentId) filter.componentId = req.query.componentId;
  if (req.query.type) filter.type = req.query.type;
  if (req.query.severity) filter.severity = req.query.severity;
  if (req.query.metricType) filter.metricType = req.query.metricType;
  if (req.query.metricId) filter.metricId = req.query.metricId;
  if (req.query.windowStart) filter.windowStart = parseInt(req.query.windowStart, 10);
  if (req.query.windowEnd) filter.windowEnd = parseInt(req.query.windowEnd, 10);
  res.json(store.getWindowEvents(filter));
});

app.get('/api/metrics/components/:componentId/windows', (req, res) => {
  res.json(store.getComponentWindows(req.params.componentId));
});

app.get('/api/metrics/components/:componentId/summary', (req, res) => {
  res.json(store.getWindowComponentSummary(req.params.componentId));
});

app.put('/api/metrics/window-params', (req, res) => {
  store.setWindowParams(req.body || {});
  res.json({ success: true, params: store.windowParams });
});

app.post('/api/metrics/load-from-db', async (req, res) => {
  const { start, end } = req.body || {};
  const count = await store.loadSamplesFromDb(start, end);
  res.json({ loadedSamples: count });
});

app.get('/api/root-cause/correlations', (req, res) => {
  const result = store.getRootCauseAnalysis();
  res.json({
    correlations: result.correlations,
    unknownCauses: result.unknownCauses,
    totalEvents: result.totalEvents,
    currentRevision: result.currentRevisionNumber
  });
});

app.get('/api/root-cause/revisions', (req, res) => {
  const filter = {};
  if (req.query.componentId) filter.componentId = req.query.componentId;
  if (req.query.reason) filter.reason = req.query.reason;
  if (req.query.sinceRevision) filter.sinceRevision = parseInt(req.query.sinceRevision, 10);
  res.json(store.getRootCauseRevisions(filter));
});

app.get('/api/root-cause/components/:componentId/history', (req, res) => {
  res.json(store.getCorrelationHistory(req.params.componentId));
});

app.get('/api/investigation/export', (req, res) => {
  const topology = store.getTopology();
  const analysis = store.getAnalysis();
  const windowResult = store.getWindowAnalysis();
  const rootCauseResult = store.getRootCauseAnalysis();
  const revisions = store.getRootCauseRevisions();
  const exportedAt = new Date().toISOString();

  res.json({
    exportedAt,
    version: analysis.version,
    dataVersion: analysis.dataVersion,
    topology,
    analysis: {
      components: analysis.components,
      bridges: analysis.bridges,
      criticalPaths: analysis.criticalPaths,
      alertCorrelations: analysis.alertCorrelations,
      nodes: analysis.nodes,
      edges: analysis.edges
    },
    windows: {
      version: windowResult.version,
      windows: windowResult.windows,
      events: windowResult.events,
      componentSummaries: windowResult.componentSummaries
    },
    rootCause: {
      correlations: rootCauseResult.correlations,
      unknownCauses: rootCauseResult.unknownCauses,
      revisions
    }
  });
});

app.post('/api/investigation/import', (req, res) => {
  const bundle = req.body;
  if (!bundle || !bundle.version) {
    return res.status(400).json({ error: 'Invalid investigation bundle' });
  }
  res.json({
    success: true,
    version: bundle.version,
    exportedAt: bundle.exportedAt,
    componentCount: bundle.analysis?.components?.length || 0,
    eventCount: bundle.windows?.events?.length || 0,
    correlationCount: bundle.rootCause?.correlations?.length || 0,
    revisionCount: bundle.rootCause?.revisions?.length || 0
  });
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

setInterval(async () => {
  await store.simulateStatus();
}, 10000);

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Backend server running on http://localhost:${PORT}`);
  });
}

module.exports = { app, store, initStore };
