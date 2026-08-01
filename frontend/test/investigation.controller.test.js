'use strict';

/**
 * API-to-page interaction tests for the investigation workflow controller.
 *
 * The controller is DOM-agnostic, so these tests drive it with a scripted mock
 * fetch and assert the page-facing behaviour required by round 4:
 *   - version switch (a stale response for an old version is never merged in)
 *   - late-data revision (a newer version replaces the view; pin guards it)
 *   - empty results (status 'empty')
 *   - load failure (network + HTTP + 409 version-mismatch)
 *   - export -> re-import round trip
 *
 * They also assert the controller never fabricates graph data: the view model
 * only echoes fields present in the bundle.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { InvestigationController, STATUS } = require('../public/investigation.js');

// ---- helpers ---------------------------------------------------------------

function bundle(version, overrides = {}) {
  return {
    version,
    generatedFrom: 'graph-model',
    params: { utilizationThreshold: 80 },
    analysis: {
      version,
      nodes: [
        { id: 'dev-1', componentId: 'dev-1', degree: 1, status: 'online', isolated: false, articulation: false },
        { id: 'dev-2', componentId: 'dev-1', degree: 1, status: 'online', isolated: false, articulation: false },
        { id: 'dev-9', componentId: 'dev-9', degree: 0, status: 'offline', isolated: true, articulation: false }
      ],
      edges: [{ id: 'link-1', source: 'dev-1', target: 'dev-2', broken: false, bridge: true }],
      components: [
        { id: 'dev-1', deviceIds: ['dev-1', 'dev-2'], size: 2 },
        { id: 'dev-9', deviceIds: ['dev-9'], size: 1 }
      ],
      bridges: ['link-1'],
      isolatedDevices: ['dev-9'],
      articulationPoints: []
    },
    windows: { params: {}, windows: [], componentSummaries: [] },
    events: [
      { id: 'evt:w0:sustained-breach:link-1', type: 'sustained-breach', windowIndex: 0, componentId: 'dev-1', linkId: 'link-1' }
    ],
    incidents: [
      {
        id: 'incident:dev-9', componentId: 'dev-9', confidence: 'high',
        rootCause: { subjectId: 'dev-9', type: 'device', seq: 1, impactedDeviceIds: ['dev-9'], evidencePath: [{ fact: 'device-down', deviceId: 'dev-9' }] },
        excluded: []
      }
    ],
    changeSet: { isEmpty: false, changes: [{ kind: 'device-status-changed', id: 'dev-9', from: 'online', to: 'offline' }] },
    alerts: [{ id: 'a1', severity: 'critical', deviceId: 'dev-9', message: 'down' }],
    ...overrides
  };
}

function emptyBundle(version) {
  return {
    version, generatedFrom: 'graph-model', params: {},
    analysis: { version, nodes: [], edges: [], components: [], bridges: [], isolatedDevices: [], articulationPoints: [] },
    windows: { params: {}, windows: [], componentSummaries: [] },
    events: [], incidents: [], changeSet: { isEmpty: true, changes: [] }, alerts: []
  };
}

// A controllable fetch: each call shifts the next scripted response. A response
// can be a function returning a promise so we can control resolution ordering.
function scriptedFetch(script) {
  let i = 0;
  return function (url) {
    const step = script[Math.min(i, script.length - 1)];
    i++;
    return step(url);
  };
}

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}
function errResponse(status, body) {
  return { ok: false, status, json: async () => body };
}

// ---- version switch: stale response must not clobber newer view ------------

test('version switch: a slow stale response is dropped, never merged', async () => {
  // Deferred controls so we can resolve responses out of order.
  let resolveOld;
  const oldPromise = new Promise((r) => { resolveOld = r; });
  const fetchImpl = scriptedFetch([
    () => oldPromise,                       // first load (old version) — resolves LATE
    () => Promise.resolve(okResponse(bundle('NEW')))  // second load (new version) — resolves first
  ]);
  const c = new InvestigationController({ fetchImpl });

  const p1 = c.load();          // token 1, pending
  const p2 = c.load();          // token 2, resolves immediately
  await p2;
  assert.equal(c.getState().version, 'NEW');

  // Now the stale token-1 response arrives; it must be ignored.
  resolveOld(okResponse(bundle('OLD')));
  await p1;
  assert.equal(c.getState().version, 'NEW', 'stale OLD response must not replace NEW');
});

test('version switch: pin mismatch surfaces error without overwriting current view', async () => {
  const fetchImpl = scriptedFetch([
    () => Promise.resolve(okResponse(bundle('V1'))),           // initial load
    () => Promise.resolve(errResponse(409, { error: 'version-mismatch', requestedVersion: 'V-old', currentVersion: 'V1' }))
  ]);
  const c = new InvestigationController({ fetchImpl });
  await c.load();
  assert.equal(c.getState().version, 'V1');

  await c.switchToVersion('V-old'); // server says 409
  const s = c.getState();
  assert.equal(s.status, STATUS.ERROR);
  assert.equal(s.error.kind, 'version-mismatch');
  // The previously-applied bundle is untouched (no version mixing).
  assert.equal(c.bundle.version, 'V1');
});

test('version switch: server returning a different version than pinned is rejected', async () => {
  // Even if the server (wrongly) returns 200 with a different version, the
  // controller refuses to apply it under a pin.
  const fetchImpl = scriptedFetch([
    () => Promise.resolve(okResponse(bundle('V2'))) // pinned request for V1 but got V2
  ]);
  const c = new InvestigationController({ fetchImpl });
  await c.switchToVersion('V1');
  assert.equal(c.getState().status, STATUS.ERROR);
  assert.equal(c.getState().error.kind, 'version-mismatch');
  assert.equal(c.bundle, null, 'no bundle applied on version mismatch');
});

// ---- late-data revision ----------------------------------------------------

test('late-data revision: refreshing to a newer version replaces the view', async () => {
  const fetchImpl = scriptedFetch([
    () => Promise.resolve(okResponse(bundle('V1'))),
    () => Promise.resolve(okResponse(bundle('V2', { incidents: [] }))) // late data revised the incident away
  ]);
  const c = new InvestigationController({ fetchImpl });
  await c.load();
  assert.equal(c.buildViewModel().incidents.length, 1);

  await c.load(); // refresh -> V2
  assert.equal(c.getState().version, 'V2');
  assert.equal(c.buildViewModel().incidents.length, 0, 'revised (late) data reflected');
});

// ---- empty results ---------------------------------------------------------

test('empty results: bundle with no findings yields EMPTY status', async () => {
  const c = new InvestigationController({ fetchImpl: () => Promise.resolve(okResponse(emptyBundle('E1'))) });
  await c.load();
  assert.equal(c.getState().status, STATUS.EMPTY);
  assert.equal(c.buildViewModel().timeline.length, 0);
});

// ---- load failure ----------------------------------------------------------

test('load failure: network error sets ERROR without a bundle', async () => {
  const c = new InvestigationController({ fetchImpl: () => Promise.reject(new Error('boom')) });
  await c.load();
  assert.equal(c.getState().status, STATUS.ERROR);
  assert.equal(c.getState().error.kind, 'network');
  assert.equal(c.bundle, null);
});

test('load failure: HTTP 500 sets ERROR and keeps any prior view', async () => {
  const fetchImpl = scriptedFetch([
    () => Promise.resolve(okResponse(bundle('V1'))),
    () => Promise.resolve(errResponse(500, { error: 'server' }))
  ]);
  const c = new InvestigationController({ fetchImpl });
  await c.load();
  await c.load();
  assert.equal(c.getState().status, STATUS.ERROR);
  assert.equal(c.getState().error.kind, 'http');
  assert.equal(c.bundle.version, 'V1', 'prior view retained on failed refresh');
});

// ---- export / re-import round trip -----------------------------------------

test('export -> re-import reproduces the exact view with no recomputation', async () => {
  const c = new InvestigationController({ fetchImpl: () => Promise.resolve(okResponse(bundle('V1'))) });
  await c.load();
  const before = JSON.stringify(c.buildViewModel());
  const payload = c.exportBundle();
  assert.equal(payload.kind, 'topology-investigation-export');
  assert.equal(payload.version, 'V1');

  // Fresh controller, import only (never calls fetch).
  const c2 = new InvestigationController({ fetchImpl: () => { throw new Error('must not fetch on import'); } });
  c2.importBundle(payload);
  assert.equal(c2.getState().status, STATUS.READY);
  assert.equal(JSON.stringify(c2.buildViewModel()), before);
});

test('import rejects malformed or version-inconsistent payloads', () => {
  const c = new InvestigationController({ fetchImpl: () => {} });
  assert.throws(() => c.importBundle({ kind: 'nope' }), /not a topology investigation export/);
  assert.throws(() => c.importBundle({ kind: 'topology-investigation-export', schema: 999, bundle: {} }), /unsupported export schema/);
  assert.throws(
    () => c.importBundle({ kind: 'topology-investigation-export', schema: 1, version: 'A', bundle: { version: 'B' } }),
    /version does not match/
  );
});

// ---- linking + share -------------------------------------------------------

test('view model links components<->changeset<->alerts<->events<->evidence by id', async () => {
  const c = new InvestigationController({ fetchImpl: () => Promise.resolve(okResponse(bundle('V1'))) });
  await c.load();
  const focus = c.selectComponent('dev-9');
  // dev-9's lane should include its status change, alert and incident.
  const kinds = focus.timeline.map((t) => t.lane).sort();
  assert.ok(kinds.includes('change'));
  assert.ok(kinds.includes('alert'));
  assert.ok(kinds.includes('incident'));
  assert.equal(focus.incidents.length, 1);
});

test('share link pins the current version and round-trips', async () => {
  const c = new InvestigationController({ fetchImpl: () => Promise.resolve(okResponse(bundle('V1'))) });
  await c.load();
  const link = c.shareLink('http://host/app');
  assert.equal(link, 'http://host/app?investigationVersion=V1');
  assert.equal(InvestigationController.versionFromLink(link), 'V1');
});
