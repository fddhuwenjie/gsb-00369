'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const TEST_DB_PATH = path.join(os.tmpdir(), `topology-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);

process.env.DB_PATH = TEST_DB_PATH;

const db = require('../../database');
const { TopologyStore } = require('../../data');

let store;

beforeAll(async () => {
  await db.waitReady();
  store = new TopologyStore();
  await store.init();
}, 30000);

afterAll(async () => {
  try {
    await db.close();
  } catch (e) {}
  try {
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  } catch (e) {}
}, 10000);

describe('API Integration - Topology endpoints', () => {
  test('GET /api/topology returns devices, links, subnets', () => {
    const topo = store.getTopology();
    expect(topo).toHaveProperty('devices');
    expect(topo).toHaveProperty('links');
    expect(topo).toHaveProperty('subnets');
    expect(topo).toHaveProperty('version');
    expect(Array.isArray(topo.devices)).toBe(true);
    expect(Array.isArray(topo.links)).toBe(true);
  });

  test('topology version is deterministic for same state', () => {
    const v1 = store.getTopology().version;
    const v2 = store.getTopology().version;
    expect(v1).toBe(v2);
  });

  test('devices and links are sorted by ID', () => {
    const topo = store.getTopology();
    const deviceIds = topo.devices.map(d => d.id);
    const linkIds = topo.links.map(l => l.id);
    expect(deviceIds).toEqual([...deviceIds].sort());
    expect(linkIds).toEqual([...linkIds].sort());
  });
});

describe('API Integration - Graph Analysis', () => {
  test('getAnalysis returns components, bridges, criticalPaths, alertCorrelations', () => {
    const analysis = store.getAnalysis();
    expect(analysis).toHaveProperty('components');
    expect(analysis).toHaveProperty('bridges');
    expect(analysis).toHaveProperty('criticalPaths');
    expect(analysis).toHaveProperty('alertCorrelations');
    expect(analysis).toHaveProperty('version');
    expect(Array.isArray(analysis.components)).toBe(true);
    expect(Array.isArray(analysis.bridges)).toBe(true);
  });

  test('getPartitions returns partition data with deviceDetails', () => {
    const partitions = store.getPartitions();
    expect(Array.isArray(partitions)).toBe(true);
    if (partitions.length > 0) {
      const p = partitions[0];
      expect(p).toHaveProperty('devices');
      expect(p).toHaveProperty('size');
      expect(p).toHaveProperty('deviceDetails');
      expect(p.size).toBe(p.devices.length);
    }
  });

  test('findPath returns path between connected devices', () => {
    const analysis = store.getAnalysis();
    if (analysis.components.length > 0 && analysis.components[0].size >= 2) {
      const comp = analysis.components[0];
      const source = comp.nodeIds[0];
      const target = comp.nodeIds[1];
      const result = store.findPath(source, target);
      expect(result).toHaveProperty('found');
      expect(result).toHaveProperty('devices');
      expect(result).toHaveProperty('links');
    }
  });
});

describe('API Integration - Device CRUD invalidates cache', () => {
  let addedDeviceId;

  test('addDevice increases device count and changes version', async () => {
    const before = store.getTopology();
    const beforeCount = before.devices.length;

    const device = await store.addDevice({
      hostname: 'TestDevice-Int',
      ip: '10.0.99.99',
      type: 'server',
      ports: 4,
      subnet: 'subnet-office',
      x: 500,
      y: 500
    });

    addedDeviceId = device.id;
    const after = store.getTopology();

    expect(after.devices.length).toBe(beforeCount + 1);
    expect(after.version).not.toBe(before.version);
  });

  test('updateDevice changes attribute and version', async () => {
    if (!addedDeviceId) return;
    const before = store.getTopology();
    await store.updateDevice(addedDeviceId, { hostname: 'UpdatedDevice' });
    const after = store.getTopology();

    expect(after.version).not.toBe(before.version);
    const updated = after.devices.find(d => d.id === addedDeviceId);
    expect(updated.hostname).toBe('UpdatedDevice');
  });

  test('deleteDevice decreases count', async () => {
    if (!addedDeviceId) return;
    const before = store.getTopology();
    const beforeCount = before.devices.length;

    await store.deleteDevice(addedDeviceId);
    const after = store.getTopology();

    expect(after.devices.length).toBe(beforeCount - 1);
    expect(after.devices.find(d => d.id === addedDeviceId)).toBeUndefined();
    addedDeviceId = null;
  });
});

describe('API Integration - Link break causes partition', () => {
  let testDeviceA, testDeviceB, testLink;

  beforeAll(async () => {
    testDeviceA = await store.addDevice({
      hostname: 'PartA', ip: '10.1.0.1', type: 'router', ports: 2,
      subnet: 'subnet-core', x: 0, y: 0
    });
    testDeviceB = await store.addDevice({
      hostname: 'PartB', ip: '10.1.0.2', type: 'router', ports: 2,
      subnet: 'subnet-core', x: 100, y: 0
    });
    testLink = await store.addLink({
      source: testDeviceA.id, target: testDeviceB.id, bandwidth: 1000
    });
  });

  afterAll(async () => {
    if (testLink) await store.deleteLink(testLink.id);
    if (testDeviceA) await store.deleteDevice(testDeviceA.id);
    if (testDeviceB) await store.deleteDevice(testDeviceB.id);
  });

  test('connected devices are in same partition initially', () => {
    const partitions = store.getPartitions();
    const samePartition = partitions.some(p =>
      p.devices.includes(testDeviceA.id) && p.devices.includes(testDeviceB.id)
    );
    expect(samePartition).toBe(true);
  });

  test('breaking link creates separate partitions', async () => {
    await store.breakLink(testLink.id);
    const partitions = store.getPartitions();

    const partA = partitions.find(p => p.devices.includes(testDeviceA.id));
    const partB = partitions.find(p => p.devices.includes(testDeviceB.id));

    expect(partA).toBeDefined();
    expect(partB).toBeDefined();
    expect(partA.devices).not.toContain(testDeviceB.id);
    expect(partB.devices).not.toContain(testDeviceA.id);
  });

  test('restoring link merges partitions', async () => {
    await store.restoreLink(testLink.id);
    const partitions = store.getPartitions();
    const samePartition = partitions.some(p =>
      p.devices.includes(testDeviceA.id) && p.devices.includes(testDeviceB.id)
    );
    expect(samePartition).toBe(true);
  });
});

describe('API Integration - Bridge detection', () => {
  let dA, dB, dC, l1, l2;

  beforeAll(async () => {
    dA = await store.addDevice({ hostname: 'BrA', ip: '10.2.0.1', type: 'switch', ports: 4, subnet: 'subnet-core', x: 0, y: 0 });
    dB = await store.addDevice({ hostname: 'BrB', ip: '10.2.0.2', type: 'switch', ports: 4, subnet: 'subnet-core', x: 100, y: 0 });
    dC = await store.addDevice({ hostname: 'BrC', ip: '10.2.0.3', type: 'switch', ports: 4, subnet: 'subnet-core', x: 200, y: 0 });
    l1 = await store.addLink({ source: dA.id, target: dB.id, bandwidth: 1000 });
    l2 = await store.addLink({ source: dB.id, target: dC.id, bandwidth: 1000 });
  });

  afterAll(async () => {
    if (l1) await store.deleteLink(l1.id);
    if (l2) await store.deleteLink(l2.id);
    if (dA) await store.deleteDevice(dA.id);
    if (dB) await store.deleteDevice(dB.id);
    if (dC) await store.deleteDevice(dC.id);
  });

  test('tree links are identified as bridges', () => {
    const analysis = store.getAnalysis();
    expect(analysis.bridges).toContain(l1.id);
    expect(analysis.bridges).toContain(l2.id);
  });

  test('adding a cycle link removes bridge status', async () => {
    const cycleLink = await store.addLink({ source: dA.id, target: dC.id, bandwidth: 1000 });
    expect(cycleLink).not.toBeNull();
    try {
      const analysis = store.getAnalysis();
      expect(analysis.bridges).not.toContain(l1.id);
      expect(analysis.bridges).not.toContain(l2.id);
    } finally {
      await store.deleteLink(cycleLink.id);
    }
  });
});

describe('API Integration - Determinism across rebuild', () => {
  test('same store state produces same JSON on repeated reads', () => {
    const t1 = JSON.stringify(store.getTopology());
    const t2 = JSON.stringify(store.getTopology());
    expect(t1).toBe(t2);
  });

  test('analysis results are deeply equal on repeated calls', () => {
    const a1 = store.getAnalysis();
    const a2 = store.getAnalysis();
    expect(JSON.stringify(a1)).toBe(JSON.stringify(a2));
  });
});
