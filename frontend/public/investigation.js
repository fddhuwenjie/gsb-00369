'use strict';

const Investigation = (() => {
  const API = window.location.origin.startsWith('http')
    ? window.location.origin.replace(':3369', ':8369')
    : '';

  let pinnedBundle = null;
  let selectedComponentId = null;

  function el(id) { return document.getElementById(id); }

  function showError(message) {
    const box = el('inv-error');
    if (!box) return;
    box.textContent = message;
    box.classList.remove('hidden');
  }

  function clearError() {
    const box = el('inv-error');
    if (box) box.classList.add('hidden');
  }

  function setBusy(isBusy) {
    const btn = el('btn-inv-refresh');
    if (btn) btn.disabled = isBusy;
  }

  function fmtTime(t) {
    if (t === null || t === undefined) return '—';
    const n = Number(t);
    if (!Number.isFinite(n)) return String(t);
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return String(t);
    return d.toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }

  function severityClass(sev) {
    if (sev === 'critical') return 'critical';
    if (sev === 'warning') return 'warning';
    return 'info';
  }

  async function fetchCurrent() {
    setBusy(true);
    clearError();
    try {
      const res = await fetch(API + '/api/investigation', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const bundle = await res.json();
      if (!bundle || !bundle.version || !bundle.analysis) {
        throw new Error('响应缺少版本或分析结果');
      }
      pinBundle(bundle);
      return bundle;
    } catch (err) {
      showError('加载调查版本失败: ' + err.message);
      throw err;
    } finally {
      setBusy(false);
    }
  }

  function pinBundle(bundle) {
    pinnedBundle = bundle;
    selectedComponentId = null;
    clearError();
    render(bundle);
    return bundle;
  }

  function getPinned() {
    return pinnedBundle;
  }

  function render(bundle) {
    if (!bundle) return;
    el('inv-version').textContent = bundle.version;
    renderTimeline(bundle.timeline || []);
    renderComponents(bundle.analysis.components || []);
    renderEvents((bundle.windows && bundle.windows.events) || []);
    renderChanges(bundle.changeSet);
    renderCorrelation(bundle.correlation, bundle.analysis);
  }

  function renderTimeline(items) {
    const container = el('inv-timeline');
    if (!items || items.length === 0) {
      container.innerHTML = '<div class="inv-empty">该版本没有时间轴事件</div>';
      return;
    }
    container.innerHTML = items.map(item => {
      const sev = severityClass(item.severity);
      const time = item.time === null || item.time === undefined ? '—' : fmtTime(item.time);
      return `<div class="inv-timeline-item" data-kind="${item.kind}" data-component="${item.componentId || ''}">
        <span class="inv-dot ${sev}"></span>
        <span class="inv-time">${time}</span>
        <span class="inv-kind">${item.kind}</span>
        <span class="inv-label">${escapeHtml(item.label || '')}</span>
      </div>`;
    }).join('');
  }

  function renderComponents(components) {
    el('inv-component-count').textContent = components.length;
    const list = el('inv-components');
    if (components.length === 0) {
      list.innerHTML = '<div class="inv-empty">无分量</div>';
      return;
    }
    list.innerHTML = components.map(c => {
      const bridges = (c.bridges || []).length;
      const isolated = c.isolated ? ' <span class="inv-kind">isolated</span>' : '';
      return `<div class="inv-item" data-component="${c.id}">
        <strong>${c.id}</strong> · ${c.size} 节点 · ${(c.links || []).length} 链路${bridges ? ' · ' + bridges + ' 桥' : ''}${isolated}
      </div>`;
    }).join('');
  }

  function renderEvents(events) {
    el('inv-event-count').textContent = events.length;
    const list = el('inv-events');
    if (events.length === 0) {
      list.innerHTML = '<div class="inv-empty">无窗口事件（空结果）</div>';
      return;
    }
    list.innerHTML = events.map(e => {
      return `<div class="inv-item">
        <span class="inv-kind">${e.type}</span>
        <strong>${escapeHtml(e.seriesId)}</strong>
        <span class="inv-confidence ${severityClass(e.severity)}">${e.severity}</span>
        <div style="color:#94a3b8">${fmtTime(e.start)} · ${e.componentId || ''}</div>
      </div>`;
    }).join('');
  }

  function renderChanges(changeSet) {
    const list = el('inv-changes');
    if (!changeSet || !changeSet.changes || changeSet.changes.length === 0) {
      list.innerHTML = '<div class="inv-empty">无 change set</div>';
      return;
    }
    list.innerHTML = changeSet.changes.map(c => {
      return `<div class="inv-item">
        <span class="inv-kind">${c.kind}/${c.type}</span>
        <strong>${escapeHtml(c.id)}</strong>
      </div>`;
    }).join('');
  }

  function renderCorrelation(correlation, analysis) {
    const box = el('inv-correlation');
    if (!correlation || !correlation.primaryRootCause) {
      box.innerHTML = '<div class="inv-empty">根因未知：缺少足够证据</div>';
      return;
    }
    const rc = correlation.primaryRootCause;
    const confidence = rc.confidence || 'unknown';
    const reasons = (rc.reasons || []).map(r =>
      `<li><strong>${r.type}</strong> · w=${r.weight} — ${escapeHtml(r.detail || '')}</li>`
    ).join('');
    const candidates = (correlation.candidates || []).map(c =>
      `<div class="inv-item">${c.candidate.kind}: <strong>${escapeHtml(c.candidate.id)}</strong> · score ${c.score} · ${c.confidence}</div>`
    ).join('');
    const evidencePath = (rc.evidencePath || []).map(ep =>
      `${ep.source} —[${ep.linkId}${ep.isBridge ? ', bridge' : ''}]→ ${ep.target}`
    ).join('<br>');
    const impacted = rc.propagation && rc.propagation.nodes && rc.propagation.nodes.length
      ? `<div style="color:#94a3b8;margin-top:4px">影响节点: ${rc.propagation.nodes.join(', ')}</div>`
      : '';
    box.innerHTML = `
      <div class="inv-root">
        <div>根因: <strong>${rc.candidate.kind}: ${escapeHtml(rc.candidate.id)}</strong>
          <span class="inv-confidence ${confidence}">${confidence}</span>
          <span class="inv-confidence ${severityClass(rc.severity || 'info')}">${rc.severity || 'info'}</span>
        </div>
        <ul class="inv-evidence">${reasons}</ul>
        ${evidencePath ? `<div class="inv-evidence-path">证据路径:<br>${evidencePath}</div>` : ''}
        ${impacted}
      </div>
      <h4 style="margin-top:12px">候选排序</h4>
      ${candidates || '<div class="inv-empty">无</div>'}`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function shareLink() {
    if (!pinnedBundle) return '';
    const url = new URL(window.location.href);
    url.searchParams.set('inv', pinnedBundle.version);
    return url.toString();
  }

  async function copyShareLink() {
    if (!pinnedBundle) {
      showError('请先固定一个版本');
      return;
    }
    const link = shareLink();
    try {
      await navigator.clipboard.writeText(link);
    } catch (e) {
      window.prompt('复制分享链接', link);
    }
  }

  function exportBundle() {
    if (!pinnedBundle) {
      showError('请先固定一个版本');
      return;
    }
    const blob = new Blob([JSON.stringify(pinnedBundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'investigation-' + pinnedBundle.version + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function importBundle(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const bundle = JSON.parse(reader.result);
          if (!bundle.version || !bundle.analysis) {
            throw new Error('文件不是有效的调查包');
          }
          pinBundle(bundle);
          resolve(bundle);
        } catch (err) {
          showError('导入失败: ' + err.message);
          reject(err);
        }
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
  }

  function maybeLoadFromUrl() {
    const params = new URLSearchParams(window.location.search);
    if (params.has('inv')) {
      return fetchCurrent();
    }
    return Promise.resolve(null);
  }

  function init() {
    const openBtn = el('btn-investigation');
    const modal = el('investigation-modal');
    const closeBtn = el('btn-close-investigation');
    if (openBtn) {
      openBtn.addEventListener('click', () => {
        modal.classList.remove('hidden');
        if (!pinnedBundle) fetchCurrent();
      });
    }
    if (closeBtn) {
      closeBtn.addEventListener('click', () => modal.classList.add('hidden'));
    }
    modal && modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
    const refreshBtn = el('btn-inv-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', fetchCurrent);
    const shareBtn = el('btn-inv-share');
    if (shareBtn) shareBtn.addEventListener('click', copyShareLink);
    const exportBtn = el('btn-inv-export');
    if (exportBtn) exportBtn.addEventListener('click', exportBundle);
    const importInput = el('inv-import-file');
    if (importInput) {
      importInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) importBundle(file);
        e.target.value = '';
      });
    }
  }

  return {
    init,
    fetchCurrent,
    pinBundle,
    getPinned,
    shareLink,
    exportBundle,
    importBundle,
    maybeLoadFromUrl,
    render
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Investigation;
}
