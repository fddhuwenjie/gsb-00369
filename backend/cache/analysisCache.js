'use strict';

const { analyzeTopology, incrementalAnalyze, computeChangeSet, computeVersion, computeParamsKey } = require('../graph');

class AnalysisCache {
  constructor() {
    this.fullCache = new Map();
    this.inflight = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      inflightMerges: 0,
      incrementalRecomputes: 0,
      fullRecomputes: 0
    };
  }

  _makeKey(dataVersion, paramsKey) {
    return `${dataVersion}::${paramsKey}`;
  }

  async getOrCompute(snapshot, params, computeFn) {
    const dataVersion = computeVersion(snapshot);
    const paramsKey = computeParamsKey(params);
    const key = this._makeKey(dataVersion, paramsKey);

    if (this.fullCache.has(key)) {
      this.stats.hits++;
      return this.fullCache.get(key);
    }

    if (this.inflight.has(key)) {
      this.stats.inflightMerges++;
      return this.inflight.get(key);
    }

    this.stats.misses++;

    const cachedEntry = this._findClosestCached(dataVersion, paramsKey);
    let promise;

    if (cachedEntry) {
      this.stats.incrementalRecomputes++;
      promise = Promise.resolve().then(() => {
        const result = incrementalAnalyze(cachedEntry.analysis, snapshot, params);
        this.fullCache.set(key, result);
        return result;
      });
    } else {
      this.stats.fullRecomputes++;
      promise = Promise.resolve().then(() => {
        const result = computeFn ? computeFn(snapshot, params) : analyzeTopology(snapshot, params);
        this.fullCache.set(key, result);
        return result;
      });
    }

    this.inflight.set(key, promise);

    try {
      const result = await promise;
      return result;
    } finally {
      this.inflight.delete(key);
    }
  }

  _findClosestCached(dataVersion, paramsKey) {
    let bestEntry = null;
    let bestScore = -1;

    for (const [key, analysis] of this.fullCache.entries()) {
      if (!analysis || !analysis.nodes) continue;
      const [cachedVersion, cachedParamsKey] = key.split('::');
      if (cachedParamsKey !== paramsKey) continue;

      let score = 0;
      const oldNodeIds = new Set(analysis.nodes.map(n => n.id));
      score += oldNodeIds.size;

      if (score > bestScore) {
        bestScore = score;
        bestEntry = { key, analysis };
      }
    }

    return bestEntry;
  }

  invalidateByDevice(deviceId) {
    const keysToDelete = [];
    for (const [key, analysis] of this.fullCache.entries()) {
      if (analysis.nodes.some(n => n.id === deviceId)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      this.fullCache.delete(key);
    }
    return keysToDelete.length;
  }

  invalidateByLink(linkId) {
    const keysToDelete = [];
    for (const [key, analysis] of this.fullCache.entries()) {
      if (analysis.edges.some(e => e.id === linkId)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      this.fullCache.delete(key);
    }
    return keysToDelete.length;
  }

  invalidateByComponent(componentId) {
    const keysToDelete = [];
    for (const [key, analysis] of this.fullCache.entries()) {
      if (analysis.components.some(c => c.id === componentId)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      this.fullCache.delete(key);
    }
    return keysToDelete.length;
  }

  invalidateAll() {
    const count = this.fullCache.size;
    this.fullCache.clear();
    this.inflight.clear();
    return count;
  }

  getStats() {
    return {
      ...this.stats,
      cacheSize: this.fullCache.size,
      inflightSize: this.inflight.size
    };
  }

  resetStats() {
    this.stats = {
      hits: 0,
      misses: 0,
      inflightMerges: 0,
      incrementalRecomputes: 0,
      fullRecomputes: 0
    };
  }
}

module.exports = { AnalysisCache };
