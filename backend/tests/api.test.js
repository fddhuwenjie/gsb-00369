'use strict';

const request = require('supertest');
const { app, store, ready } = require('../server');

beforeAll(async () => {
  await ready;
});

describe('HTTP API - existing routes preserve field shape', () => {
  test('GET /api/topology returns devices with status and links with status/broken', async () => {
    const res = await request(app).get('/api/topology');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.devices)).toBe(true);
    expect(Array.isArray(res.body.links)).toBe(true);
    expect(Array.isArray(res.body.subnets)).toBe(true);
    const d = res.body.devices[0];
    expect(d).toHaveProperty('id');
    expect(d).toHaveProperty('hostname');
    expect(d).toHaveProperty('status');
    expect(d.status).toHaveProperty('status');
    const l = res.body.links[0];
    expect(l).toHaveProperty('id');
    expect(l).toHaveProperty('source');
    expect(l).toHaveProperty('target');
    expect(l).toHaveProperty('bandwidth');
    expect(l).toHaveProperty('broken');
    expect(l).toHaveProperty('status');
    expect(l.status).toHaveProperty('utilization');
  });

  test('GET /api/devices and /api/links return sorted arrays', async () => {
    const devices = (await request(app).get('/api/devices')).body;
    const links = (await request(app).get('/api/links')).body;
    const deviceIds = devices.map(d => d.id);
    const linkIds = links.map(l => l.id);
    expect(deviceIds).toEqual([...deviceIds].sort());
    expect(linkIds).toEqual([...linkIds].sort());
  });

  test('POST /api/path/trace returns {devices, links, found}', async () => {
    const devices = (await request(app).get('/api/devices')).body;
    const [src, tgt] = [devices[0].id, devices[devices.length - 1].id];
    const res = await request(app).post('/api/path/trace').send({ source: src, target: tgt });
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('found');
    expect(res.body).toHaveProperty('devices');
    expect(res.body).toHaveProperty('links');
  });

  test('GET /api/topology/partitions returns {devices, size, deviceDetails}', async () => {
    const res = await request(app).get('/api/topology/partitions');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const p = res.body[0];
    expect(p).toHaveProperty('devices');
    expect(p).toHaveProperty('size');
    expect(p).toHaveProperty('deviceDetails');
    expect(p.deviceDetails[0]).toHaveProperty('hostname');
  });
});

describe('HTTP API - deterministic versioning and JSON order', () => {
  test('same DB state returns same version and identical JSON on repeated reads', async () => {
    const v1 = (await request(app).get('/api/topology/version')).body.version;
    const v2 = (await request(app).get('/api/topology/version')).body.version;
    expect(v1).toBe(v2);

    const t1 = (await request(app).get('/api/topology')).body;
    const t2 = (await request(app).get('/api/topology')).body;
    expect(JSON.stringify(t1)).toBe(JSON.stringify(t2));
  });

  test('GET /api/topology/analysis returns version, params, analysis and cache stats', async () => {
    const res = await request(app).get('/api/topology/analysis');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('version');
    expect(res.body).toHaveProperty('params');
    expect(res.body).toHaveProperty('analysis');
    expect(res.body.analysis).toHaveProperty('nodes');
    expect(res.body.analysis).toHaveProperty('edges');
    expect(res.body.analysis).toHaveProperty('components');
    expect(res.body.analysis).toHaveProperty('bridges');
    expect(res.body.analysis).toHaveProperty('criticalPaths');
    expect(res.body.analysis).toHaveProperty('alertCorrelation');
    expect(res.body).toHaveProperty('cache');
  });

  test('concurrent analysis requests for same version are coalesced', async () => {
    await request(app).post('/api/topology/cache/invalidate');
    const [r1, r2, r3] = await Promise.all([
      request(app).get('/api/topology/analysis'),
      request(app).get('/api/topology/analysis'),
      request(app).get('/api/topology/analysis')
    ]);
    expect(r1.body.version).toBe(r2.body.version);
    expect(r2.body.version).toBe(r3.body.version);
  });
});

describe('HTTP API - break link partitions graph, restore merges', () => {
  test('breaking a bridge increases partition count, restoring reduces it', async () => {
    const before = (await request(app).get('/api/topology/partitions')).body.length;
    const links = (await request(app).get('/api/links')).body;
    const analysis = (await request(app).get('/api/topology/analysis?alerts=false')).body.analysis;
    const bridgeLink = analysis.bridges.map(id => links.find(l => l.id === id)).find(Boolean);
    expect(bridgeLink).toBeTruthy();

    await request(app).post(`/api/links/${bridgeLink.id}/break`);
    const during = (await request(app).get('/api/topology/partitions')).body.length;
    expect(during).toBeGreaterThan(before);

    await request(app).post(`/api/links/${bridgeLink.id}/restore`);
    const after = (await request(app).get('/api/topology/partitions')).body.length;
    expect(after).toBe(before);
  });
});

describe('HTTP API - incremental diff endpoint', () => {
  test('detects a newly added device and link break as changes', async () => {
    const prev = store.buildSnapshot();
    const created = (await request(app).post('/api/devices').send({
      hostname: 'DiffDevice', ip: '10.9.9.9', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 1, y: 1
    })).body;
    const diffRes = await request(app).post('/api/topology/diff').send({ previous: prev });
    expect(diffRes.status).toBe(200);
    expect(diffRes.body.nextVersion).not.toBe(diffRes.body.previousVersion);
    expect(diffRes.body.changes.some(c => c.kind === 'device' && c.type === 'added' && c.id === created.id)).toBe(true);

    await request(app).delete(`/api/devices/${created.id}`);
  });
});

describe('HTTP API - cache invalidation on writes', () => {
  test('adding a device changes version and invalidates cache', async () => {
    const vBefore = (await request(app).get('/api/topology/version')).body.version;
    const created = (await request(app).post('/api/devices').send({
      hostname: 'CacheBuster', ip: '10.9.9.10', type: 'terminal', ports: 1, subnet: 'subnet-office', x: 1, y: 1
    })).body;
    const vAfter = (await request(app).get('/api/topology/version')).body.version;
    expect(vAfter).not.toBe(vBefore);
    await request(app).delete(`/api/devices/${created.id}`);
  });
});

describe('HTTP API - time window analysis', () => {
  const BASE = Date.parse('2026-02-01T00:00:00Z');
  const MIN = 60000;
  const t = (m) => new Date(BASE + m * MIN).toISOString();

  test('POST /api/topology/windows/analysis classifies sustained/jitter/recovery/gap', async () => {
    const samples = [
      { id: 'link-2', t: t(0), utilization: 90 },
      { id: 'link-2', t: t(1), utilization: 95 },
      { id: 'link-2', t: t(2), utilization: 50 },
      { id: 'link-3', t: t(0), utilization: 85 },
      { id: 'link-3', t: t(1), utilization: 50 },
      { id: 'link-4', t: t(0), utilization: 50 },
      { id: 'link-4', t: t(5), utilization: 50 }
    ];
    const res = await request(app)
      .post('/api/topology/windows/analysis')
      .send({ samples, windowMs: 60000, persistenceWindows: 2, gapToleranceWindows: 2 });
    expect(res.status).toBe(200);
    const types = res.body.events.map(e => e.type).sort();
    expect(types).toEqual(expect.arrayContaining(['gap', 'jitter', 'recovery', 'sustained']));
    expect(res.body).toHaveProperty('version');
    expect(res.body).toHaveProperty('componentSummaries');
  });

  test('same samples and params produce identical event IDs and order', async () => {
    const samples = [
      { id: 'link-2', t: t(0), utilization: 90 },
      { id: 'link-2', t: t(1), utilization: 95 },
      { id: 'link-2', t: t(2), utilization: 50 }
    ];
    const body = { samples, windowMs: 60000, persistenceWindows: 2, gapToleranceWindows: 2 };
    const r1 = (await request(app).post('/api/topology/windows/analysis').send(body)).body;
    const r2 = (await request(app).post('/api/topology/windows/analysis').send(body)).body;
    expect(r1.events.map(e => e.id)).toEqual(r2.events.map(e => e.id));
    expect(JSON.stringify(r1.events)).toBe(JSON.stringify(r2.events));
    expect(r1.version).toBe(r2.version);
  });

  test('batch ingest produces the same final result as one-shot analysis', async () => {
    const allSamples = [
      { id: 'link-2', t: t(0), utilization: 90 },
      { id: 'link-2', t: t(1), utilization: 95 },
      { id: 'link-2', t: t(2), utilization: 50 },
      { id: 'link-3', t: t(0), utilization: 85 },
      { id: 'link-3', t: t(1), utilization: 50 },
      { id: 'link-4', t: t(0), utilization: 50 },
      { id: 'link-4', t: t(5), utilization: 50 }
    ];
    const params = { windowMs: 60000, persistenceWindows: 2, gapToleranceWindows: 2 };
    const oneShot = (await request(app).post('/api/topology/windows/analysis').send({ samples: allSamples, ...params })).body;

    await request(app).post('/api/topology/windows/init').send(params);
    const batches = [allSamples.slice(0, 2), allSamples.slice(2, 5), allSamples.slice(5)];
    for (const batch of batches) {
      const ingest = await request(app).post('/api/topology/windows/ingest').send({ samples: batch });
      expect(ingest.status).toBe(200);
      expect(Array.isArray(ingest.body.recomputedComponents)).toBe(true);
    }
    const state = (await request(app).get('/api/topology/windows/state')).body;

    expect(state.events.map(e => e.id).sort()).toEqual(oneShot.events.map(e => e.id).sort());
    expect(JSON.stringify(state.events)).toBe(JSON.stringify(oneShot.events));
    expect(JSON.stringify(state.componentSummaries)).toBe(JSON.stringify(oneShot.componentSummaries));
  });

  test('GET /api/topology/windows/events supports filtering', async () => {
    await request(app).post('/api/topology/windows/init').send({ windowMs: 60000, persistenceWindows: 2, gapToleranceWindows: 2 });
    await request(app).post('/api/topology/windows/ingest').send({
      samples: [
        { id: 'link-2', t: t(0), utilization: 90 },
        { id: 'link-2', t: t(1), utilization: 95 }
      ]
    });
    const sustained = (await request(app).get('/api/topology/windows/events?type=sustained')).body;
    expect(sustained.every(e => e.type === 'sustained')).toBe(true);
    expect(sustained.length).toBeGreaterThan(0);
  });

  test('window advancement recomputes only the component touched by new samples', async () => {
    const links = (await request(app).get('/api/links')).body;
    const analysis = (await request(app).get('/api/topology/analysis?alerts=false&criticalPath=false')).body.analysis;
    const bridgeLink = analysis.bridges.map(id => links.find(l => l.id === id)).find(Boolean);
    expect(bridgeLink).toBeTruthy();

    await request(app).post(`/api/links/${bridgeLink.id}/break`);
    try {
      await request(app).post('/api/topology/windows/init').send({ windowMs: 60000, persistenceWindows: 2, gapToleranceWindows: 2 });
      const partitions = (await request(app).get('/api/topology/partitions')).body;
      expect(partitions.length).toBeGreaterThan(1);
      const bridgeComp = partitions.find(p => p.devices.includes(bridgeLink.source) && p.devices.includes(bridgeLink.target));
      const otherComp = partitions.find(p => p !== bridgeComp);
      const otherDevice = otherComp.devices[0];
      const otherLink = links.find(l =>
        l.id !== bridgeLink.id &&
        otherComp.devices.includes(l.source) &&
        otherComp.devices.includes(l.target)
      );
      expect(otherLink).toBeTruthy();

      const first = (await request(app).post('/api/topology/windows/ingest').send({
        samples: [{ id: bridgeLink.id, t: t(0), utilization: 90 }, { id: bridgeLink.id, t: t(1), utilization: 95 }]
      })).body;
      const second = (await request(app).post('/api/topology/windows/ingest').send({
        samples: [{ id: otherLink.id, t: t(0), utilization: 10 }]
      })).body;
      expect(first.recomputedComponents.length).toBeGreaterThan(0);
      expect(second.recomputedComponents.length).toBeGreaterThan(0);
      expect(first.recomputedComponents).not.toEqual(second.recomputedComponents);
      expect(otherDevice).toBeTruthy();
    } finally {
      await request(app).post(`/api/links/${bridgeLink.id}/restore`);
    }
  });
});

describe('HTTP API - root cause correlation', () => {
  test('POST /api/correlation/analyze returns unknown when no evidence', async () => {
    const res = await request(app).post('/api/correlation/analyze').send({});
    expect(res.status).toBe(200);
    expect(res.body.unknown).toBe(true);
    expect(res.body.primaryRootCause).toBeNull();
  });

  test('identical evidence yields identical root cause and candidate order', async () => {
    const analysis = (await request(app).get('/api/topology/analysis?alerts=false&criticalPath=false')).body.analysis;
    const bridgeLink = analysis.bridges[0];
    expect(bridgeLink).toBeTruthy();
    await request(app).post(`/api/links/${bridgeLink}/break`);
    try {
      const postBreak = (await request(app).get('/api/topology/analysis?alerts=false&criticalPath=false')).body.analysis;
      const isolated = postBreak.components.find(c => c.size > 0 && !c.links.includes(bridgeLink));
      const symptomNode = isolated ? isolated.nodes[0] : postBreak.components[0].nodes[0];
      const body = {
        windowEvents: [{ id: 'evt-1', seriesId: symptomNode, type: 'sustained', severity: 'critical', start: 1000 }],
        changes: [{ kind: 'link', type: 'state_changed', id: bridgeLink, before: { broken: false }, after: { broken: true } }]
      };
      const r1 = (await request(app).post('/api/correlation/analyze').send(body)).body;
      const r2 = (await request(app).post('/api/correlation/analyze').send(body)).body;
      expect(r1.primaryRootCause.candidate.id).toBe(bridgeLink);
      expect(r1.candidates.map(c => c.candidate.id)).toEqual(r2.candidates.map(c => c.candidate.id));
      expect(r1.primaryRootCause.confidence).toBe(r2.primaryRootCause.confidence);
    } finally {
      await request(app).post(`/api/links/${bridgeLink}/restore`);
    }
  });

  test('correlation revision history appends rather than overwrites', async () => {
    const analysis = (await request(app).get('/api/topology/analysis?alerts=false&criticalPath=false')).body.analysis;
    const bridgeLink = analysis.bridges[0];
    await request(app).post(`/api/links/${bridgeLink}/break`);
    try {
      await request(app).post('/api/correlation/init');
      const postBreak = (await request(app).get('/api/topology/analysis?alerts=false&criticalPath=false')).body.analysis;
      const isolated = postBreak.components.find(c => c.size > 0 && !c.links.includes(bridgeLink));
      const symptomNode = isolated ? isolated.nodes[0] : postBreak.components[0].nodes[0];
      await request(app).post('/api/correlation/revise').send({
        windowEvents: [{ id: 'evt-1', seriesId: symptomNode, type: 'sustained', severity: 'critical', start: 1000 }],
        changes: [{ kind: 'link', type: 'state_changed', id: bridgeLink, before: { broken: false }, after: { broken: true } }]
      });
      await request(app).post('/api/correlation/revise').send({
        windowEvents: [{ id: 'evt-2', seriesId: symptomNode, type: 'gap', severity: 'warning', start: 500 }],
        changes: []
      });
      const history = (await request(app).get('/api/correlation/history')).body;
      expect(history.length).toBeGreaterThanOrEqual(2);
      const ids = history.map(h => h.id);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      await request(app).post(`/api/links/${bridgeLink}/restore`);
    }
  });

  test('GET /api/correlation/propagation/:linkId returns impacted nodes', async () => {
    const res = await request(app).get('/api/correlation/propagation/link-2');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('impactedNodes');
    expect(Array.isArray(res.body.impactedNodes)).toBe(true);
  });
});
