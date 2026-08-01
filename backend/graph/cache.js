'use strict';

// 分析缓存：键 = 数据版本 + 分析参数。
// 同一版本的并发计算合并为一次（in-flight Promise 共享）。
// 分量级缓存按结构指纹存取，支持按节点失效（只失效相关分量）。
// 缓存只是性能优化：所有结果均可从数据库重建得到相同输出。

const crypto = require('crypto');
const { stableStringify, normalizeParams } = require('./canonical');

class AnalysisCache {
  constructor({ maxEntries = 64 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = new Map(); // key -> { value }（Map 迭代序即 LRU 序）
    this.inflight = new Map(); // key -> Promise
    this.hits = 0;
    this.misses = 0;
    this.merged = 0;
  }

  _key(version, params) {
    return version + '|' + stableStringify(normalizeParams(params));
  }

  // computeFn 仅在缓存未命中且无在途计算时执行。
  // 并发调用同一版本共享同一个 Promise。
  getOrCompute(version, params, computeFn) {
    const key = this._key(version, params);
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.hits++;
      this.entries.delete(key);
      this.entries.set(key, hit); // LRU 触达
      return Promise.resolve({ result: hit.value, fromCache: true });
    }
    const pending = this.inflight.get(key);
    if (pending) {
      this.merged++;
      return pending;
    }
    this.misses++;
    const promise = Promise.resolve()
      .then(computeFn)
      .then(value => {
        this.entries.set(key, { value });
        if (this.entries.size > this.maxEntries) {
          const oldest = this.entries.keys().next().value;
          this.entries.delete(oldest);
        }
        this.inflight.delete(key);
        return { result: value, fromCache: false };
      })
      .catch(err => {
        this.inflight.delete(key);
        throw err;
      });
    this.inflight.set(key, promise);
    return promise;
  }

  clear() {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.merged = 0;
  }

  stats() {
    return { size: this.entries.size, inflight: this.inflight.size, hits: this.hits, misses: this.misses, merged: this.merged };
  }
}

// 分量结构指纹：成员节点 + 成员边集合决定桥与关键路径。
function componentKey(component) {
  return crypto
    .createHash('sha256')
    .update(stableStringify({ n: component.nodeIds, e: component.edgeIds }))
    .digest('hex');
}

class ComponentCache {
  constructor({ maxEntries = 1024 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = new Map(); // compKey -> details
    this.nodeIndex = new Map(); // nodeId -> Set<compKey>
  }

  _index(component, key) {
    for (const id of component.nodeIds) {
      let set = this.nodeIndex.get(id);
      if (!set) {
        set = new Set();
        this.nodeIndex.set(id, set);
      }
      set.add(key);
    }
  }

  get(component) {
    return this.entries.get(componentKey(component));
  }

  set(component, details) {
    const key = componentKey(component);
    if (!this.entries.has(key)) this._index(component, key);
    this.entries.set(key, details);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest); // 索引保守保留，查找 miss 即自然失效
    }
    return details;
  }

  // 设备/链路写入时调用：只失效包含受影响节点的分量。
  invalidateNodes(nodeIds) {
    for (const id of nodeIds) {
      const keys = this.nodeIndex.get(id);
      if (!keys) continue;
      for (const k of keys) this.entries.delete(k);
      this.nodeIndex.delete(id);
    }
  }

  clear() {
    this.entries.clear();
    this.nodeIndex.clear();
  }

  stats() {
    return { size: this.entries.size, indexedNodes: this.nodeIndex.size };
  }
}

module.exports = { AnalysisCache, ComponentCache, componentKey };
