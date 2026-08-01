'use strict';

/**
 * API integration tests. These boot the real Express app (from server.js)
 * against a throwaway SQLite database on an ephemeral port and exercise the
 * HTTP surface end-to-end. They assert that graph-related routes keep their
 * existing contract and that repeated reads of the same DB state are
 * byte-identical (determinism), the whole point of the refactor.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

// Isolate the database BEFORE requiring the app (database.js reads the env var
// at module load).
const tmpDb = path.join(os.tmpdir(), `topology-test-${process.pid}-${Date.now()}.db`);
process.env.TOPOLOGY_DB_PATH = tmpDb;

const { app, store, ready } = require('../server');

let server;
let baseUrl;

async function api(method, url, body, headers = {}) {
  const opts = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (typeof body === 'string') {
      opts.body = body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  const res = await fetch(`${baseUrl}${url}`, opts);
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, raw: text };
}

test.before(async () => {
  await ready;
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const f of [tmpDb, `${tmpDb}-journal`, `${tmpDb}-wal`, `${tmpDb}-shm`]) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
});

test('GET /api/topology returns preset devices and links', async () => {
  const { status, body } = await api('GET', '/api/topology');
  assert.equal(status, 200);
  assert.equal(body.devices.length, 15);
  assert.equal(body.links.length, 18);
});

test('GET /api/topology is byte-identical across repeated reads (determinism)', async () => {
  const a = await api('GET', '/api/topology');
  const b = await api('GET', '/api/topology');
  // status objects contain volatile timestamps; compare the structural fields
  // the frontend keys on to prove ordering is stable.
  const shape = (r) => JSON.stringify({
    devices: r.body.devices.map((d) => d.id),
    links: r.body.links.map((l) => [l.id, l.source, l.target, l.broken])
  });
  assert.equal(shape(a), shape(b));
});

test('GET /api/topology/analysis is deterministic and version-stable', async () => {
  const a = await api('GET', '/api/topology/analysis');
  const b = await api('GET', '/api/topology/analysis');
  assert.equal(a.status, 200);
  assert.equal(a.body.version, b.body.version);
  assert.equal(JSON.stringify(a.body), JSON.stringify(b.body));
  assert.ok(Array.isArray(a.body.bridges));
  assert.ok(Array.isArray(a.body.components));
});

test('POST /api/path/trace finds a path between connected devices', async () => {
  const { status, body } = await api('POST', '/api/path/trace', { source: 'dev-8', target: 'dev-1' });
  assert.equal(status, 200);
  assert.equal(body.found, true);
  assert.equal(body.devices[0], 'dev-8');
  assert.equal(body.devices[body.devices.length - 1], 'dev-1');
});

test('breaking a bridge link creates a partition via /api/topology/partitions', async () => {
  // link-17 connects dev-5 to the leaf dev-15 (MgmtStation-01) — a bridge.
  const before = await api('GET', '/api/topology/partitions');
  assert.equal(before.body.length, 1);

  await api('POST', '/api/links/link-17/break');
  const after = await api('GET', '/api/topology/partitions');
  assert.equal(after.body.length, 2);
  // dev-15 is now isolated in its own partition.
  const solo = after.body.find((p) => p.size === 1);
  assert.deepEqual(solo.devices, ['dev-15']);

  // Restore and confirm the partition heals — cache invalidation is correct.
  await api('POST', '/api/links/link-17/restore');
  const healed = await api('GET', '/api/topology/partitions');
  assert.equal(healed.body.length, 1);
});

test('delete then re-add a link keeps analysis consistent and cache correct', async () => {
  const start = await api('GET', '/api/topology/analysis');
  await api('DELETE', '/api/links/link-18'); // dev-8 <-> dev-9 (a cycle edge)
  const afterDelete = await api('GET', '/api/topology/analysis');
  assert.notEqual(afterDelete.body.version, start.body.version);

  // Re-add an equivalent link; structure should match the original (ids differ).
  await api('POST', '/api/links', { source: 'dev-8', target: 'dev-9', bandwidth: 1000 });
  const afterReadd = await api('GET', '/api/topology/analysis');
  assert.deepEqual(
    afterReadd.body.components.map((c) => c.deviceIds),
    start.body.components.map((c) => c.deviceIds)
  );
});

test('cache is pure optimization: warm route result equals cold rebuild', async () => {
  // Warm cache via the route, then compare to a fresh analyzer over the same
  // in-memory snapshot (a cold rebuild from current DB-backed state).
  const warm = await api('GET', '/api/topology/analysis');
  const graph = require('../graph');
  const cold = new graph.TopologyAnalyzer().analyze(store.buildSnapshot());
  assert.equal(JSON.stringify(warm.body), JSON.stringify(cold));
});

test('GET /api/topology/windows exposes windows + component summaries', async () => {
  // Drive a deterministic sample sequence through the store's window analyzer
  // by calling captureWindowSample directly (avoids the random simulator).
  store.windowAnalyzer = new (require('../graph').WindowAnalyzer)();
  store.windowSeq = 0;
  for (let i = 0; i < 6; i++) store.captureWindowSample();

  const { status, body } = await api('GET', '/api/topology/windows');
  assert.equal(status, 200);
  assert.ok(Array.isArray(body.windows));
  assert.ok(Array.isArray(body.componentSummaries));
  assert.ok(body.windows.length >= 1);
  // Each window carries the documented, stable fields.
  const w = body.windows[0];
  for (const k of ['windowIndex', 'startSeq', 'endSeq', 'sampleSeqs', 'missingSeqs', 'dataGap', 'components', 'events']) {
    assert.ok(k in w, `window missing field ${k}`);
  }
});

test('GET /api/topology/windows is deterministic across repeated reads', async () => {
  const a = await api('GET', '/api/topology/windows');
  const b = await api('GET', '/api/topology/windows');
  assert.equal(JSON.stringify(a.body), JSON.stringify(b.body));
});

test('GET /api/topology/window-events filters by type and is stably ordered', async () => {
  const all = await api('GET', '/api/topology/window-events');
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.body));
  // Filtering by an unknown type yields an empty array (never an error).
  const none = await api('GET', '/api/topology/window-events?type=does-not-exist');
  assert.deepEqual(none.body, []);
  // Event ids are content-derived and unique per (window,type,subject).
  const ids = all.body.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('existing routes and field meanings are unchanged by the window feature', async () => {
  // The window feature is additive: topology/partitions/path-trace keep shape.
  const topo = await api('GET', '/api/topology');
  assert.ok('devices' in topo.body && 'links' in topo.body && 'subnets' in topo.body);
  const parts = await api('GET', '/api/topology/partitions');
  assert.ok(parts.body.every((p) => 'devices' in p && 'size' in p && 'deviceDetails' in p));
});

test('GET /api/topology/incidents returns root-cause incidents deterministically', async () => {
  const graph = require('../graph');
  // Drive a deterministic break -> observe -> recovery sequence through the
  // store's root-cause tracker (bypasses the random simulator).
  store.rootCauseAnalyzer = new graph.RootCauseAnalyzer();
  const healthy = store.buildSnapshot();
  store.rootCauseAnalyzer.ingestOne(0, healthy);
  const broken = JSON.parse(JSON.stringify(healthy));
  // Break link-17 (dev-5 <-> leaf dev-15) — a bridge => isolates dev-15.
  broken.links.find((l) => l.id === 'link-17').broken = true;
  store.rootCauseAnalyzer.ingestOne(1, broken);

  const a = await api('GET', '/api/topology/incidents');
  assert.equal(a.status, 200);
  assert.ok(Array.isArray(a.body));
  const inc = a.body.find((i) => i.rootCause && i.rootCause.subjectId === 'link-17');
  assert.ok(inc, 'link-17 bridge break should be a root cause');
  assert.ok(inc.rootCause.impactedDeviceIds.includes('dev-15'));
  assert.ok(Array.isArray(inc.rootCause.evidencePath) && inc.rootCause.evidencePath.length > 0);

  // Deterministic across repeated reads.
  const b = await api('GET', '/api/topology/incidents');
  assert.equal(JSON.stringify(a.body), JSON.stringify(b.body));
});

test('GET /api/topology/incidents/revisions exposes an append-only chain', async () => {
  // Recover link-17 => the incident resolves and a resolution revision appends.
  const healthy = store.buildSnapshot();
  healthy.links.find((l) => l.id === 'link-17').broken = false;
  store.rootCauseAnalyzer.ingestOne(2, healthy);

  const { status, body } = await api('GET', '/api/topology/incidents/revisions');
  assert.equal(status, 200);
  assert.ok(Array.isArray(body));
  // The chain contains an opened and a resolved revision, hash-linked.
  const reasons = body.map((r) => r.changeReason);
  assert.ok(reasons.includes('incident-opened'));
  assert.ok(reasons.includes('incident-resolved'));
  for (const r of body) assert.ok('hash' in r && 'previousHash' in r && 'rev' in r);
});

test('GET /api/topology/incidents?componentId=unknown returns 404', async () => {
  const res = await api('GET', '/api/topology/incidents?componentId=does-not-exist');
  assert.equal(res.status, 404);
});

test('GET /api/topology/investigation returns a version-tagged, consistent bundle', async () => {
  const { status, body } = await api('GET', '/api/topology/investigation');
  assert.equal(status, 200);
  // Every section is stamped with the same data version (single-snapshot read).
  assert.equal(typeof body.version, 'string');
  assert.equal(body.analysis.version, body.version);
  assert.equal(body.generatedFrom, 'graph-model');
  for (const k of ['analysis', 'windows', 'events', 'incidents', 'changeSet', 'alerts']) {
    assert.ok(k in body, `bundle missing ${k}`);
  }
  // Repeated read of the same DB state is byte-identical (determinism).
  const again = await api('GET', '/api/topology/investigation');
  assert.equal(JSON.stringify(body), JSON.stringify(again.body));
});

test('GET /api/topology/investigation?version=<match> pins successfully', async () => {
  const first = await api('GET', '/api/topology/investigation');
  const pinned = await api('GET', `/api/topology/investigation?version=${first.body.version}`);
  assert.equal(pinned.status, 200);
  assert.equal(pinned.body.version, first.body.version);
});

test('GET /api/topology/investigation?version=<stale> returns 409 with currentVersion', async () => {
  const res = await api('GET', '/api/topology/investigation?version=STALEVERSION');
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'version-mismatch');
  assert.equal(typeof res.body.currentVersion, 'string');
  assert.equal(res.body.requestedVersion, 'STALEVERSION');
});
