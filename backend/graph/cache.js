'use strict';

const { stableStringify, sortById, compareId } = require('./util');
const { analyzeTopology, computeVersion, canonicalSnapshot } = require('./algorithms');

function makeCacheKey(version, params) {
  return version + '|' + stableStringify(params || {});
}

class AnalysisCache {
  constructor(options = {}) {
    this.fullCache = new Map();
    this.componentCache = new Map();
    this.inflight = new Map();
    this.maxEntries = options.maxEntries || 8;
    this.hits = 0;
    this.misses = 0;
    this.coalesced = 0;
  }

  async getOrCompute(snapshot, params, computeFn) {
    const version = computeVersion(snapshot);
    const key = makeCacheKey(version, params);

    if (this.fullCache.has(key)) {
      this.hits++;
      return this.fullCache.get(key);
    }

    if (this.inflight.has(key)) {
      this.coalesced++;
      return this.inflight.get(key);
    }

    this.misses++;
    const promise = Promise.resolve()
      .then(() => computeFn ? computeFn(snapshot, params) : analyzeTopology(snapshot, params))
      .then(result => {
        const entry = { version, params: Object.assign({}, params), result, computedAt: Date.now() };
        this.fullCache.set(key, entry);
        this.evict();
        this.inflight.delete(key);
        return entry;
      })
      .catch(err => {
        this.inflight.delete(key);
        throw err;
      });

    this.inflight.set(key, promise);
    return promise;
  }

  getComponent(componentKey) {
    return this.componentCache.get(componentKey);
  }

  setComponent(componentKey, value) {
    this.componentCache.set(componentKey, value);
  }

  invalidateComponents(affectedComponentIds, nodeIds, linkIds) {
    if (!affectedComponentIds || affectedComponentIds.length === 0) {
      this.clear();
      return;
    }
    const affectedSet = new Set(affectedComponentIds);
    for (const [key, entry] of this.fullCache) {
      if (entry.result && entry.result.components) {
        const hit = entry.result.components.some(c => affectedSet.has(c.id));
        if (hit) this.fullCache.delete(key);
      }
    }
    for (const id of affectedComponentIds) {
      this.componentCache.delete(id);
    }
  }

  invalidateVersion(version) {
    for (const [key, entry] of this.fullCache) {
      if (entry.version === version) this.fullCache.delete(key);
    }
  }

  clear() {
    this.fullCache.clear();
    this.componentCache.clear();
  }

  evict() {
    if (this.fullCache.size <= this.maxEntries) return;
    const keys = Array.from(this.fullCache.keys());
    keys.sort();
    const removeCount = this.fullCache.size - this.maxEntries;
    for (let i = 0; i < removeCount; i++) {
      this.fullCache.delete(keys[i]);
    }
  }

  stats() {
    return {
      size: this.fullCache.size,
      componentCacheSize: this.componentCache.size,
      inflight: this.inflight.size,
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced
    };
  }
}

module.exports = { AnalysisCache, makeCacheKey };
