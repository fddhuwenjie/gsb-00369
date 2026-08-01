/**
 * InvestigationController — the frontend investigation workflow brain.
 *
 * This module is deliberately DOM-agnostic so it can be unit-tested under
 * node:test and reused in the browser (UMD-style export at the bottom). It does
 * NOT recompute bridges, connected components or root causes: every field it
 * exposes is consumed directly from the backend graph-model bundle returned by
 * GET /api/topology/investigation. Its jobs are:
 *
 *   1. Load a version-tagged bundle and expose status (idle/loading/ready/
 *      empty/error).
 *   2. Pin an analysis version for sharing/export and GUARANTEE that switching
 *      versions never mixes a newer cached result into an older pinned view: an
 *      async response is applied only if its request token is still current AND
 *      its version matches what the caller expected.
 *   3. Build ONE linked timeline view model that ties together topology
 *      components, the change set, alerts, window events and root-cause evidence
 *      paths — all keyed by the stable ids already present in the bundle.
 *   4. Export the current pinned bundle and re-import it losslessly; produce a
 *      shareable link that pins the version.
 *
 * The controller keeps no derived graph state; it is a pure projection of the
 * bundle plus UI selection.
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Investigation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STATUS = Object.freeze({
    IDLE: 'idle',
    LOADING: 'loading',
    READY: 'ready',
    EMPTY: 'empty',
    ERROR: 'error'
  });

  const EXPORT_KIND = 'topology-investigation-export';
  const EXPORT_SCHEMA = 1;

  class InvestigationController {
    /**
     * @param {Object} opts
     * @param {(url:string)=>Promise<{ok:boolean,status:number,json:()=>Promise<any>}>} opts.fetchImpl
     *        fetch-compatible function (injected for testability).
     * @param {string} [opts.apiBase] base URL for API calls.
     * @param {(state:Object)=>void} [opts.onChange] called after every state transition.
     */
    constructor(opts = {}) {
      if (typeof opts.fetchImpl !== 'function') {
        throw new Error('InvestigationController requires a fetchImpl');
      }
      this.fetchImpl = opts.fetchImpl;
      this.apiBase = opts.apiBase || '/api';
      this.onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};

      this.status = STATUS.IDLE;
      this.bundle = null;        // the currently-applied bundle
      this.pinnedVersion = null; // version the view is pinned to (for share/export)
      this.error = null;
      this.selection = { componentId: null, linkId: null, deviceId: null };

      // Monotonic request token. Every load bumps it; only the response whose
      // token equals the latest may be applied. This is what prevents a slow
      // response for an old version from clobbering a newer view (and vice
      // versa) when switching versions.
      this._token = 0;
    }

    getState() {
      return {
        status: this.status,
        version: this.bundle ? this.bundle.version : null,
        pinnedVersion: this.pinnedVersion,
        error: this.error,
        selection: { ...this.selection }
      };
    }

    _emit() {
      this.onChange(this.getState());
    }

    _setStatus(status, error = null) {
      this.status = status;
      this.error = error;
      this._emit();
    }

    /**
     * Load the live investigation bundle (latest version). If `pin` is true the
     * loaded version becomes the pinned version.
     *
     * @param {{pin?:boolean, params?:Object}} [options]
     */
    async load(options = {}) {
      return this._loadInternal({ pin: options.pin !== false, params: options.params });
    }

    /**
     * Switch to a specific pinned version. The request pins the version; if the
     * server's live version has moved on it responds 409 and we surface an error
     * WITHOUT touching the currently-applied bundle — an old view is never
     * silently overwritten with a different version's data.
     *
     * @param {string} version
     */
    async switchToVersion(version) {
      return this._loadInternal({ pin: true, pinVersion: version });
    }

    async _loadInternal({ pin, pinVersion, params }) {
      const token = ++this._token;
      const expectVersion = pinVersion || null;
      this._setStatus(STATUS.LOADING);

      let res;
      try {
        res = await this.fetchImpl(this._url(expectVersion, params));
      } catch (e) {
        // Network/transport failure. Ignore if superseded.
        if (token !== this._token) return this.getState();
        this._setStatus(STATUS.ERROR, { kind: 'network', message: String(e && e.message || e) });
        return this.getState();
      }

      // A newer load started while we awaited: drop this stale response so it
      // can never merge into the current view.
      if (token !== this._token) return this.getState();

      if (!res.ok) {
        let body = null;
        try { body = await res.json(); } catch (_) { /* ignore */ }
        if (token !== this._token) return this.getState();
        const kind = res.status === 409 ? 'version-mismatch' : 'http';
        this._setStatus(STATUS.ERROR, {
          kind, status: res.status,
          currentVersion: body && body.currentVersion,
          requestedVersion: body && body.requestedVersion,
          message: (body && body.error) || `HTTP ${res.status}`
        });
        return this.getState();
      }

      let bundle;
      try {
        bundle = await res.json();
      } catch (e) {
        if (token !== this._token) return this.getState();
        this._setStatus(STATUS.ERROR, { kind: 'parse', message: String(e && e.message || e) });
        return this.getState();
      }

      if (token !== this._token) return this.getState(); // superseded during json()

      // If we pinned a specific version, the applied bundle MUST match it. This
      // is a second guard on top of the server's 409: never mix versions.
      if (expectVersion && bundle.version !== expectVersion) {
        this._setStatus(STATUS.ERROR, {
          kind: 'version-mismatch',
          requestedVersion: expectVersion,
          currentVersion: bundle.version,
          message: 'server returned a different version than pinned'
        });
        return this.getState();
      }

      this._applyBundle(bundle, pin);
      return this.getState();
    }

    _applyBundle(bundle, pin) {
      this.bundle = bundle;
      if (pin) this.pinnedVersion = bundle.version;
      // Clear any selection that no longer exists in the new bundle so the view
      // never references stale ids from a different version.
      this._pruneSelection();
      const empty = this._isEmptyBundle(bundle);
      this._setStatus(empty ? STATUS.EMPTY : STATUS.READY);
    }

    _isEmptyBundle(bundle) {
      const a = bundle.analysis || {};
      const noNodes = !a.nodes || a.nodes.length === 0;
      const noIncidents = !bundle.incidents || bundle.incidents.length === 0;
      const noEvents = !bundle.events || bundle.events.length === 0;
      const noChanges = !bundle.changeSet || bundle.changeSet.isEmpty;
      // "Empty result" for the investigation = nothing to investigate: no
      // topology and no findings at all.
      return noNodes && noIncidents && noEvents && noChanges;
    }

    _pruneSelection() {
      const view = this.buildViewModel();
      if (!view) { this.selection = { componentId: null, linkId: null, deviceId: null }; return; }
      const compIds = new Set(view.components.map((c) => c.id));
      const linkIds = new Set(view.edges.map((e) => e.id));
      const devIds = new Set(view.nodes.map((n) => n.id));
      if (this.selection.componentId && !compIds.has(this.selection.componentId)) this.selection.componentId = null;
      if (this.selection.linkId && !linkIds.has(this.selection.linkId)) this.selection.linkId = null;
      if (this.selection.deviceId && !devIds.has(this.selection.deviceId)) this.selection.deviceId = null;
    }

    _url(version, params) {
      const q = [];
      if (version) q.push('version=' + encodeURIComponent(version));
      if (params && params.utilizationThreshold !== undefined) {
        q.push('utilizationThreshold=' + encodeURIComponent(params.utilizationThreshold));
      }
      return `${this.apiBase}/topology/investigation${q.length ? '?' + q.join('&') : ''}`;
    }

    // --- selection ------------------------------------------------------------

    /** Select a component; returns the linked focus (never recomputes graph). */
    selectComponent(componentId) {
      this.selection = { componentId, linkId: null, deviceId: null };
      this._emit();
      return this.getFocus();
    }

    selectLink(linkId) {
      this.selection = { componentId: this.selection.componentId, linkId, deviceId: null };
      this._emit();
      return this.getFocus();
    }

    /**
     * A focus view: everything linked to the current selection, drawn only from
     * bundle fields. Links component ↔ change set ↔ alerts ↔ events ↔ evidence.
     */
    getFocus() {
      const view = this.buildViewModel();
      if (!view) return null;
      const compId = this.selection.componentId;
      if (!compId) return { componentId: null, timeline: view.timeline, incidents: view.incidents };

      const comp = view.components.find((c) => c.id === compId) || null;
      const timeline = view.timeline.filter((t) => t.componentId === compId);
      const incidents = view.incidents.filter((i) => i.componentId === compId);
      return { componentId: compId, component: comp, timeline, incidents };
    }

    // --- view model -----------------------------------------------------------

    /**
     * Build the linked timeline view model from the bundle. Pure projection:
     * every entry references stable ids that already exist in the graph-model
     * output. The frontend renderer consumes this directly.
     *
     * @returns {Object|null}
     */
    buildViewModel() {
      if (!this.bundle) return null;
      const b = this.bundle;
      const a = b.analysis || {};
      const nodes = a.nodes || [];
      const edges = a.edges || [];
      const components = a.components || [];

      // Map devices/links -> componentId using the analysis output only.
      const compOfDevice = new Map(nodes.map((n) => [n.id, n.componentId]));
      const compOfLink = new Map();
      for (const e of edges) {
        const c = compOfDevice.get(e.source) || compOfDevice.get(e.target) || null;
        compOfLink.set(e.id, c);
      }

      // One unified, deterministically-ordered timeline. Each lane entry is tied
      // to a component so the UI can cross-link on selection.
      const timeline = [];

      // change-set lane
      for (const ch of (b.changeSet && b.changeSet.changes) || []) {
        const componentId = ch.id && (compOfLink.get(ch.id) || compOfDevice.get(ch.id)) || null;
        timeline.push({
          lane: 'change', key: `change:${ch.kind}:${ch.id}`, seq: null,
          kind: ch.kind, subjectId: ch.id, componentId, detail: ch
        });
      }
      // window-event lane (seq = windowIndex, already causal-ordered)
      for (const ev of b.events || []) {
        timeline.push({
          lane: 'event', key: ev.id, seq: ev.windowIndex,
          kind: ev.type, subjectId: ev.linkId || ev.componentId,
          componentId: ev.componentId, detail: ev
        });
      }
      // alert lane
      for (const al of b.alerts || []) {
        const subjectId = al.linkId || al.deviceId || null;
        const componentId = subjectId
          ? (compOfLink.get(subjectId) || compOfDevice.get(subjectId) || null)
          : null;
        timeline.push({
          lane: 'alert', key: `alert:${al.id}`, seq: null,
          kind: al.severity, subjectId, componentId, detail: al
        });
      }
      // incident/evidence lane
      for (const inc of b.incidents || []) {
        timeline.push({
          lane: 'incident', key: inc.id, seq: inc.rootCause ? inc.rootCause.seq : null,
          kind: inc.confidence, subjectId: inc.rootCause ? inc.rootCause.subjectId : null,
          componentId: inc.componentId, detail: inc
        });
      }

      timeline.sort(compareTimeline);

      return {
        version: b.version,
        params: b.params,
        nodes,
        edges,
        components: components.map((c) => ({ ...c })),
        incidents: b.incidents || [],
        windows: (b.windows && b.windows.windows) || [],
        timeline,
        // Convenience highlight sets straight from the model (no recompute).
        bridges: a.bridges || [],
        isolatedDevices: a.isolatedDevices || [],
        articulationPoints: a.articulationPoints || []
      };
    }

    // --- share / export / import ---------------------------------------------

    /**
     * A shareable link that pins the current version so a recipient sees exactly
     * the same analysis.
     *
     * @param {string} [baseUrl] page URL to build on (defaults to '')
     */
    shareLink(baseUrl = '') {
      const version = this.pinnedVersion || (this.bundle && this.bundle.version);
      if (!version) return null;
      const sep = baseUrl.includes('?') ? '&' : '?';
      return `${baseUrl}${sep}investigationVersion=${encodeURIComponent(version)}`;
    }

    /** Parse a pinned version out of a share link / query string. */
    static versionFromLink(url) {
      const m = /[?&]investigationVersion=([^&#]+)/.exec(url || '');
      return m ? decodeURIComponent(m[1]) : null;
    }

    /**
     * Export the current pinned bundle as a self-describing, version-tagged
     * object suitable for JSON download. Re-importing it reproduces the exact
     * view without any recomputation.
     */
    exportBundle() {
      if (!this.bundle) return null;
      return {
        kind: EXPORT_KIND,
        schema: EXPORT_SCHEMA,
        version: this.bundle.version,
        exportedAt: null, // intentionally no wall-clock: keeps exports reproducible
        bundle: this.bundle
      };
    }

    /**
     * Import a previously-exported object. Validates the envelope and applies
     * the embedded bundle as the (pinned) current view. Throws on malformed
     * input. This performs NO graph computation — it trusts the stored
     * graph-model output.
     *
     * @param {Object} payload result of exportBundle()
     */
    importBundle(payload) {
      if (!payload || payload.kind !== EXPORT_KIND) {
        throw new Error('not a topology investigation export');
      }
      if (payload.schema !== EXPORT_SCHEMA) {
        throw new Error(`unsupported export schema: ${payload.schema}`);
      }
      if (!payload.bundle || typeof payload.bundle.version !== 'string') {
        throw new Error('export is missing a versioned bundle');
      }
      if (payload.version !== payload.bundle.version) {
        throw new Error('export version does not match embedded bundle version');
      }
      // Applying an import supersedes any in-flight load.
      this._token++;
      this._applyBundle(payload.bundle, true);
      return this.getState();
    }
  }

  function compareTimeline(a, b) {
    // seq-known entries first, ordered by seq; then lane; then key (stable id).
    const sa = a.seq === null || a.seq === undefined ? Infinity : a.seq;
    const sb = b.seq === null || b.seq === undefined ? Infinity : b.seq;
    if (sa !== sb) return sa - sb;
    if (a.lane !== b.lane) return a.lane < b.lane ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  }

  return { InvestigationController, STATUS, EXPORT_KIND, EXPORT_SCHEMA };
});
