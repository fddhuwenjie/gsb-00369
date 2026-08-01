'use strict';

// 调查工作流前端：只渲染图模型层输出（拓扑分析 / 窗口事件 / 根因），
// 不在前端重新计算桥、连通分量或根因。
// 固定版本通过分享链接（#v=<version>）加载冻结调查包；
// 切换版本时整体替换视图，绝不把新缓存结果混入旧视图。

(function (global) {
  const DEFAULT_API_BASE = global.API_BASE || 'http://localhost:8369';

  async function fetchJSON(url, opts) {
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  function el(doc, tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function section(doc, id, title) {
    const wrap = el(doc, 'section');
    wrap.id = id;
    wrap.appendChild(el(doc, 'h2', null, title));
    return wrap;
  }

  // ---- 数据加载（路由层/图模型层输出原样消费） ----

  async function loadVersionList(baseUrl) {
    return fetchJSON(`${baseUrl}/api/investigations`);
  }

  async function loadBundle(baseUrl, version) {
    return fetchJSON(`${baseUrl}/api/investigations/${encodeURIComponent(version)}`);
  }

  async function loadCurrent(baseUrl) {
    const [analysis, rootcause, windows, alerts] = await Promise.all([
      fetchJSON(`${baseUrl}/api/topology/analysis`),
      fetchJSON(`${baseUrl}/api/topology/rootcause`),
      fetchJSON(`${baseUrl}/api/topology/windows`),
      fetchJSON(`${baseUrl}/api/alerts`)
    ]);
    return {
      version: analysis.version,
      pinned: false,
      analysis,
      changeSet: analysis.changeSet,
      rootcause,
      windows,
      alerts
    };
  }

  // ---- 分享链接 ----

  function shareUrl(locationObj, version) {
    return `${locationObj.origin}${locationObj.pathname}#v=${encodeURIComponent(version)}`;
  }

  function versionFromHash(hash) {
    const m = /[#&]v=([^&]+)/.exec(hash || '');
    return m ? decodeURIComponent(m[1]) : null;
  }

  // ---- 导出 / 导入 ----

  function toExportJSON(bundle) {
    return JSON.stringify({ ...bundle, exportedAt: undefined }, null, 2);
  }

  function parseImported(jsonText) {
    const bundle = JSON.parse(jsonText);
    if (!bundle || typeof bundle !== 'object' || !bundle.version || !bundle.analysis) {
      throw new Error('无效的调查包：缺少 version 或 analysis 字段');
    }
    return { ...bundle, imported: true };
  }

  // ---- 渲染（全部为图模型输出的直接投影） ----

  function renderHeader(doc, bundle) {
    const wrap = el(doc, 'div', 'toolbar');
    wrap.id = 'inv-version';
    wrap.appendChild(el(doc, 'span', null, `版本 ${bundle.version.slice(0, 12)}…`));
    const badge = bundle.imported
      ? el(doc, 'span', 'badge imported', '导入视图')
      : bundle.pinned
        ? el(doc, 'span', 'badge pinned', '固定版本')
        : el(doc, 'span', 'badge', '当前');
    wrap.appendChild(badge);
    return wrap;
  }

  function renderTimeline(doc, windows) {
    const sec = section(doc, 'inv-timeline', '时间轴（窗口事件）');
    const wins = (windows && windows.windows) || [];
    const events = (windows && windows.events) || [];
    if (wins.length === 0) {
      sec.appendChild(el(doc, 'div', 'empty', '暂无窗口事件'));
      return sec;
    }
    for (const w of wins) {
      const row = el(doc, 'div', 'win-row');
      row.appendChild(el(doc, 'span', 'win-id', w.id));
      const evs = events.filter(e => e.windowId === w.id);
      if (evs.length === 0) row.appendChild(el(doc, 'span', 'muted', '正常'));
      for (const e of evs) {
        row.appendChild(el(doc, 'span', `ev-chip ${e.type}`, `${e.entityId} · ${e.type}`));
      }
      sec.appendChild(row);
    }
    return sec;
  }

  function renderChangeSet(doc, changeSet) {
    const sec = section(doc, 'inv-changeset', '结构 Change Set');
    if (!changeSet) {
      sec.appendChild(el(doc, 'div', 'empty', '暂无差分（首次分析或固定包未包含）'));
      return sec;
    }
    const rows = [
      ['设备新增', changeSet.devicesAdded],
      ['设备删除', changeSet.devicesRemoved],
      ['设备属性变化', changeSet.devicesChanged.map(c => c.id)],
      ['设备状态变化', changeSet.deviceStatusChanged.map(c => c.id)],
      ['链路新增', changeSet.linksAdded],
      ['链路删除', changeSet.linksRemoved],
      ['链路状态变化', changeSet.linkStateChanged.map(c => c.id)],
      ['指标越阈', changeSet.metricsCrossed.map(c => c.id)]
    ];
    const table = el(doc, 'table');
    for (const [label, ids] of rows) {
      const tr = el(doc, 'tr');
      tr.appendChild(el(doc, 'td', null, label));
      tr.appendChild(el(doc, 'td', null, ids.length > 0 ? ids.join(', ') : '—'));
      table.appendChild(tr);
    }
    const tr = el(doc, 'tr');
    tr.appendChild(el(doc, 'td', null, '结构变化'));
    tr.appendChild(el(doc, 'td', null, changeSet.hasStructuralChanges ? '是' : '否'));
    table.appendChild(tr);
    sec.appendChild(table);
    return sec;
  }

  function renderComponents(doc, analysis) {
    const sec = section(doc, 'inv-components', '拓扑分量与桥');
    const components = (analysis && analysis.components) || [];
    if (components.length === 0) {
      sec.appendChild(el(doc, 'div', 'empty', '暂无拓扑数据'));
      return sec;
    }
    for (const c of components) {
      sec.appendChild(el(doc, 'div', null, `分量 ${c.id}（${c.size} 节点）`));
    }
    sec.appendChild(el(doc, 'h2', null, '桥'));
    const bridges = (analysis && analysis.bridges) || [];
    if (bridges.length === 0) {
      sec.appendChild(el(doc, 'div', 'empty', '无桥'));
    } else {
      const box = el(doc, 'div');
      for (const b of bridges) box.appendChild(el(doc, 'span', 'bridge-chip', b));
      sec.appendChild(box);
    }
    return sec;
  }

  function renderAlerts(doc, alerts) {
    const sec = section(doc, 'inv-alerts', '告警');
    const list = alerts || [];
    if (list.length === 0) {
      sec.appendChild(el(doc, 'div', 'empty', '无告警'));
      return sec;
    }
    for (const a of list) {
      sec.appendChild(el(doc, 'div', null, `[${a.severity}] ${a.message}`));
    }
    return sec;
  }

  function renderRootCause(doc, rootcause) {
    const sec = section(doc, 'inv-rootcause', '根因与证据路径');
    const incidents = (rootcause && rootcause.incidents) || [];
    if (incidents.length === 0) {
      sec.appendChild(el(doc, 'div', 'empty', '无根因事件'));
      return sec;
    }
    for (const inc of incidents) {
      const box = el(doc, 'div', `incident ${inc.status}`);
      box.appendChild(el(doc, 'div', null, `${inc.incidentId} · 状态 ${inc.status}${inc.unknownReason ? `（${inc.unknownReason}）` : ''}`));
      for (const rc of inc.rootCauses || []) {
        const line = el(doc, 'div', 'rc-root');
        line.appendChild(el(doc, 'span', `conf-${rc.confidence}`, `根因 ${rc.entityId}（${rc.confidence}，${rc.score} 分）`));
        line.appendChild(el(doc, 'div', 'muted', `证据：${(rc.evidence || []).join(', ')}`));
        if (rc.evidencePath && rc.evidencePath.nodes.length > 0) {
          line.appendChild(el(doc, 'div', 'rc-path', `路径：${rc.evidencePath.nodes.join(' → ')}`));
        }
        box.appendChild(line);
      }
      if ((inc.excluded || []).length > 0) {
        box.appendChild(el(doc, 'div', 'muted',
          `排除：${inc.excluded.map(e => `${e.entityId}(${(e.reasons || []).join('/')})`).join(', ')}`));
      }
      if (inc.impacted && inc.impacted.nodeIds.length > 0) {
        box.appendChild(el(doc, 'div', 'muted', `影响面：${inc.impacted.nodeIds.join(', ')}`));
      }
      sec.appendChild(box);
    }
    const revisions = (rootcause && rootcause.revisions) || [];
    if (revisions.length > 0) {
      sec.appendChild(el(doc, 'h2', null, '修订记录'));
      for (const r of revisions) {
        sec.appendChild(el(doc, 'div', 'muted',
          `${r.id} · ${r.reason} · ${r.statusBefore} → ${r.statusAfter} · 根因 [${r.causesBefore.join(',')}] → [${r.causesAfter.join(',')}]`));
      }
    }
    return sec;
  }

  function renderBundle(doc, bundle) {
    const root = doc.getElementById('investigation');
    root.innerHTML = '';
    root.appendChild(renderHeader(doc, bundle));
    root.appendChild(renderTimeline(doc, bundle.windows));
    root.appendChild(renderChangeSet(doc, bundle.changeSet));
    root.appendChild(renderComponents(doc, bundle.analysis));
    root.appendChild(renderAlerts(doc, bundle.alerts));
    root.appendChild(renderRootCause(doc, bundle.rootcause));
    return root;
  }

  function renderError(doc, message) {
    const banner = doc.getElementById('inv-error');
    banner.textContent = message;
    banner.style.display = 'block';
    return banner;
  }

  function clearError(doc) {
    const banner = doc.getElementById('inv-error');
    banner.textContent = '';
    banner.style.display = 'none';
  }

  // ---- 页面装配 ----

  async function init(doc, baseUrl = DEFAULT_API_BASE) {
    const versionSelect = doc.getElementById('version-select');
    const shareBtn = doc.getElementById('share-btn');
    const exportBtn = doc.getElementById('export-btn');
    const refreshBtn = doc.getElementById('refresh-btn');
    const importInput = doc.getElementById('import-input');
    const shareLink = doc.getElementById('share-link');
    const view = doc.defaultView;
    const state = { bundles: new Map(), current: null };

    async function show(version) {
      clearError(doc);
      try {
        // 切换版本：整体替换视图数据，固定包只从冻结副本渲染
        const bundle = version === 'current'
          ? await loadCurrent(baseUrl)
          : await loadBundle(baseUrl, version);
        state.current = bundle;
        renderBundle(doc, bundle);
        return bundle;
      } catch (e) {
        renderError(doc, `加载失败：${e.message}`);
        return null;
      }
    }

    try {
      const versions = await loadVersionList(baseUrl);
      versionSelect.innerHTML = '';
      versionSelect.appendChild(el(doc, 'option', null, '当前'));
      versionSelect.options[0].value = 'current';
      for (const v of versions) {
        const opt = el(doc, 'option', null, `${v.version.slice(0, 12)}…${v.pinned ? '（已固定）' : ''}`);
        opt.value = v.version;
        versionSelect.appendChild(opt);
      }
    } catch (e) {
      renderError(doc, `加载版本列表失败：${e.message}`);
    }

    versionSelect.addEventListener('change', () => show(versionSelect.value));
    refreshBtn.addEventListener('click', () => show('current'));
    shareBtn.addEventListener('click', () => {
      if (!state.current) return;
      const url = shareUrl(view.location, state.current.version);
      shareLink.textContent = url;
      if (view.history && view.history.replaceState) view.history.replaceState(null, '', `#v=${encodeURIComponent(state.current.version)}`);
    });
    exportBtn.addEventListener('click', () => {
      if (!state.current) return;
      const json = toExportJSON(state.current);
      const blob = new view.Blob([json], { type: 'application/json' });
      const a = el(doc, 'a');
      a.href = view.URL.createObjectURL(blob);
      a.download = `investigation-${state.current.version.slice(0, 12)}.json`;
      a.click();
      view.URL.revokeObjectURL(a.href);
    });
    importInput.addEventListener('change', () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      const reader = new view.FileReader();
      reader.onload = () => {
        try {
          clearError(doc);
          state.current = parseImported(String(reader.result));
          renderBundle(doc, state.current);
        } catch (e) {
          renderError(doc, `导入失败：${e.message}`);
        }
      };
      reader.readAsText(file);
    });

    const pinnedVersion = versionFromHash(view.location.hash);
    const initial = await show(pinnedVersion || 'current');
    if (initial && pinnedVersion) versionSelect.value = pinnedVersion;
    return { show, state };
  }

  const api = {
    fetchJSON,
    loadVersionList,
    loadBundle,
    loadCurrent,
    shareUrl,
    versionFromHash,
    toExportJSON,
    parseImported,
    renderBundle,
    renderError,
    init
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Investigate = api;
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById('investigation')) {
    window.addEventListener('DOMContentLoaded', () => init(document));
  }
})(typeof window !== 'undefined' ? window : globalThis);
