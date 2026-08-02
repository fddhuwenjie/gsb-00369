'use strict';

(function(global) {
  const API_BASE = 'http://localhost:8369/api';

  const InvestigationWorkflow = {
    state: {
      pinnedVersion: null,
      bundle: null,
      selectedItem: null,
      loading: false,
      error: null
    },

    async fetchBundle() {
      this.state.loading = true;
      this.state.error = null;
      this.updateStatus('加载中...');
      try {
        const res = await fetch(`${API_BASE}/investigation/export`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bundle = await res.json();
          this.state.bundle = bundle;
          this.state.pinnedVersion = bundle.version;
          this.renderTimeline(bundle);
          this.updateVersionBadge(bundle.version);
          this.updateStatus(`已加载版本 ${bundle.version.slice(0, 12)}... | ${bundle.analysis.components.length} 分量, ${bundle.windows.events.length} 事件, ${bundle.rootCause.correlations.length} 根因`);
          this.updateRevisionInfo(bundle.rootCause.revisions);
          return bundle;
      } catch (e) {
        this.state.error = e.message;
        this.updateStatus(`加载失败: ${e.message}`, true);
        this.renderError(e.message);
        throw e;
      } finally {
        this.state.loading = false;
      }
    },

    importBundle(bundle) {
      if (!bundle || !bundle.version) {
        this.updateStatus('导入失败: 无效的调查包', true);
        return false;
      }
      this.state.bundle = bundle;
      this.state.pinnedVersion = bundle.version;
      this.state.selectedItem = null;
      this.renderTimeline(bundle);
      this.updateVersionBadge(bundle.version, true);
      this.updateStatus(`已导入版本 ${bundle.version.slice(0, 12)}... (导出于 ${new Date(bundle.exportedAt).toLocaleString('zh-CN')})`);
      this.updateRevisionInfo(bundle.rootCause?.revisions || []);
      this.renderDetail(null);
      return true;
    },

    renderTimeline(bundle) {
      const container = document.getElementById('inv-timeline');
      if (!container) return;

      const items = this.buildTimelineItems(bundle);
      if (items.length === 0) {
        container.innerHTML = '<div class="timeline-empty">暂无事件或告警数据</div>';
        return;
      }

      container.innerHTML = items.map(item => this.renderTimelineItem(item)).join('');

      container.querySelectorAll('.timeline-item').forEach(el => {
        el.addEventListener('click', () => {
          const id = el.dataset.id;
          const item = items.find(i => i.id === id);
          if (item) {
            container.querySelectorAll('.timeline-item').forEach(i => i.classList.remove('selected'));
            el.classList.add('selected');
            this.state.selectedItem = item;
            this.renderDetail(item);
          }
        });
      });
    },

    buildTimelineItems(bundle) {
      const items = [];

      if (bundle.windows && bundle.windows.events) {
        for (const evt of bundle.windows.events) {
          items.push({
            id: `evt-${evt.id}`,
            kind: 'window_event',
            timestamp: evt.windowStart,
            title: `${this.eventTypeLabel(evt.type)}: ${evt.metricType} ${evt.metricId}`,
            severity: evt.severity,
            componentId: evt.componentId,
            data: evt
          });
        }
      }

      if (bundle.analysis && bundle.analysis.alertCorrelations) {
        for (const corr of bundle.analysis.alertCorrelations) {
          if (corr.alerts) {
            for (const alert of corr.alerts) {
              items.push({
                id: `alert-${corr.componentId}-${alert.id || alert.type + '-' + alert.label}`,
                kind: 'alert',
                timestamp: 0,
                title: `告警: ${alert.label || alert.id}`,
                severity: alert.severity || corr.severity,
                componentId: corr.componentId,
                data: { alert, correlation: corr }
              });
            }
          }
        }
      }

      if (bundle.rootCause && bundle.rootCause.correlations) {
        for (const rc of bundle.rootCause.correlations) {
          items.push({
            id: `rc-${rc.correlationId}`,
            kind: 'root_cause',
            timestamp: rc.rootCause.timestamp || 0,
            title: `根因 [${rc.confidence}]: ${rc.rootCause.type} ${rc.rootCause.entityId}`,
            severity: this.confidenceToSeverity(rc.confidence),
            componentId: rc.componentId,
            data: rc
          });
        }
      }

      if (bundle.rootCause && bundle.rootCause.unknownCauses) {
        for (const unk of bundle.rootCause.unknownCauses) {
          items.push({
            id: `unk-${unk.correlationId}`,
            kind: 'unknown',
            timestamp: 0,
            title: `未知根因: 分量 ${unk.componentId}`,
            severity: 'unknown',
            componentId: unk.componentId,
            data: unk
          });
        }
      }

      if (bundle.rootCause && bundle.rootCause.revisions) {
        for (const rev of bundle.rootCause.revisions) {
          items.push({
            id: `rev-${rev.revisionId}`,
            kind: 'revision',
            timestamp: rev.timestamp || 0,
            title: `修订 #${rev.revisionNumber}: ${this.revisionReasonLabel(rev.reason)}`,
            severity: 'info',
            componentId: rev.componentChanges?.[0]?.componentId,
            data: rev
          });
        }
      }

      items.sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
        return a.id.localeCompare(b.id);
      });

      return items;
    },

    renderTimelineItem(item) {
      const time = item.timestamp ? new Date(item.timestamp).toLocaleString('zh-CN') : '当前';
      const kindLabel = this.kindLabel(item.kind);
      const sevClass = `sev-${item.severity || 'info'}`;
      return `
        <div class="timeline-item ${sevClass}" data-id="${item.id}" data-kind="${item.kind}">
          <div class="timeline-time">${time}</div>
          <div class="timeline-kind">${kindLabel}</div>
          <div class="timeline-title">${this.escapeHtml(item.title)}</div>
          ${item.componentId ? `<div class="timeline-component">分量: ${this.escapeHtml(item.componentId)}</div>` : ''}
        </div>
      `;
    },

    renderDetail(item) {
      const container = document.getElementById('inv-detail');
      if (!container) return;

      if (!item) {
        container.innerHTML = '<div class="detail-empty">选择时间轴上的事件查看详情</div>';
        return;
      }

      let html = '';
      switch (item.kind) {
        case 'window_event':
          html = this.renderEventDetail(item.data);
          break;
        case 'root_cause':
          html = this.renderRootCauseDetail(item.data, this.state.bundle);
          break;
        case 'unknown':
          html = this.renderUnknownDetail(item.data);
          break;
        case 'revision':
          html = this.renderRevisionDetail(item.data);
          break;
        case 'alert':
          html = this.renderAlertDetail(item.data);
          break;
        default:
          html = `<pre>${this.escapeHtml(JSON.stringify(item.data, null, 2))}</pre>`;
      }
      container.innerHTML = html;
    },

    renderEventDetail(evt) {
      return `
        <div class="detail-section">
          <h4>窗口事件</h4>
          <div class="detail-row"><span>事件ID</span><code>${this.escapeHtml(evt.id)}</code></div>
          <div class="detail-row"><span>类型</span><span>${this.eventTypeLabel(evt.type)}</span></div>
          <div class="detail-row"><span>指标类型</span><span>${this.escapeHtml(evt.metricType)}</span></div>
          <div class="detail-row"><span>指标ID</span><code>${this.escapeHtml(evt.metricId)}</code></div>
          <div class="detail-row"><span>分量</span><code>${this.escapeHtml(evt.componentId)}</code></div>
          <div class="detail-row"><span>窗口</span><span>${new Date(evt.windowStart).toLocaleString('zh-CN')} — ${new Date(evt.windowEnd).toLocaleString('zh-CN')}</span></div>
          <div class="detail-row"><span>严重度</span><span class="sev-badge sev-${evt.severity}">${evt.severity}</span></div>
          ${evt.details ? `<div class="detail-section"><h5>详情</h5><pre class="detail-json">${this.escapeHtml(JSON.stringify(evt.details, null, 2))}</pre></div>` : ''}
        </div>
      `;
    },

    renderRootCauseDetail(rc, bundle) {
      const evidencePathsHtml = (rc.evidencePaths || []).map(ep => `
        <div class="evidence-path">
          <div class="ep-header">→ 症状: ${this.escapeHtml(ep.symptomId)}</div>
          <div class="ep-path">跳数: ${ep.path.hops} | 节点: ${(ep.path.nodePath || []).join(' → ')}</div>
          <div class="ep-edges">链路: ${(ep.path.edgePath || []).join(', ')}</div>
        </div>
      `).join('');

      const excludedHtml = (rc.excludedCandidates || []).map(ex => `
        <div class="excluded-candidate">
          <div class="ex-header">${this.escapeHtml(ex.entityType)} ${this.escapeHtml(ex.entityId)} [${ex.confidence}] — 排除原因: ${this.escapeHtml(ex.exclusion.reason)}</div>
          <div class="ex-detail">${this.escapeHtml(ex.exclusion.details)}</div>
          <div class="ex-score">分数: ${ex.score} | 解释症状: ${ex.explainedSymptomCount}</div>
        </div>
      `).join('');

      return `
        <div class="detail-section">
          <h4>根因分析</h4>
          <div class="detail-row"><span>关联ID</span><code>${this.escapeHtml(rc.correlationId)}</code></div>
          <div class="detail-row"><span>分量</span><code>${this.escapeHtml(rc.componentId)}</code></div>
          <div class="detail-row"><span>根因类型</span><span>${this.escapeHtml(rc.rootCause.type)}</span></div>
          <div class="detail-row"><span>实体</span><code>${this.escapeHtml(rc.rootCause.entityType)}: ${this.escapeHtml(rc.rootCause.entityId)}</code></div>
          <div class="detail-row"><span>置信度</span><span class="conf-badge conf-${rc.confidence}">${rc.confidence}</span></div>
          <div class="detail-row"><span>是否结构候选</span><span>${rc.rootCause.isStructural ? '是' : '否'}</span></div>
          <div class="detail-row"><span>是否桥</span><span>${rc.rootCause.isBridge ? '是' : '否'}</span></div>
        </div>
        <div class="detail-section">
          <h5>评分明细</h5>
          <div class="score-grid">
            <div>结构证据: ${rc.score.structuralEvidence}</div>
            <div>时序证据: ${rc.score.temporalEvidence}</div>
            <div>拓扑证据: ${rc.score.topologicalEvidence}</div>
            <div>分量证据: ${rc.score.componentEvidence}</div>
            <div>严重度匹配: ${rc.score.severityMatch}</div>
            <div class="score-total">总分: ${rc.score.total}</div>
          </div>
          <div class="detail-row"><span>判定理由</span></div>
          <ul class="reasons-list">${(rc.reasons || []).map(r => `<li>${this.escapeHtml(r)}</li>`).join('')}</ul>
        </div>
        ${evidencePathsHtml ? `<div class="detail-section"><h5>证据路径 (${rc.evidencePaths.length})</h5>${evidencePathsHtml}</div>` : ''}
        <div class="detail-section">
          <h5>已解释症状 (${rc.explainedSymptoms.length}/${rc.totalSymptoms})</h5>
          ${rc.explainedSymptoms.map(s => `<div class="symptom-item">${this.escapeHtml(s.entityType)}:${this.escapeHtml(s.entityId)} [${s.severity}]</div>`).join('')}
        </div>
        ${excludedHtml ? `<div class="detail-section"><h5>被排除候选 (${rc.excludedCandidates.length})</h5>${excludedHtml}</div>` : ''}
      `;
    },

    renderUnknownDetail(unk) {
      return `
        <div class="detail-section">
          <h4>未知根因</h4>
          <div class="detail-row"><span>关联ID</span><code>${this.escapeHtml(unk.correlationId)}</code></div>
          <div class="detail-row"><span>分量</span><code>${this.escapeHtml(unk.componentId)}</code></div>
          <div class="detail-row"><span>置信度</span><span class="conf-badge conf-unknown">unknown</span></div>
          <div class="detail-row"><span>原因</span><span>${this.escapeHtml(unk.reason)}</span></div>
          <div class="unknown-message">${this.escapeHtml(unk.message)}</div>
          ${unk.bestCandidate ? `<div class="detail-section"><h5>最佳候选</h5><pre class="detail-json">${this.escapeHtml(JSON.stringify(unk.bestCandidate, null, 2))}</pre></div>` : ''}
          <div class="detail-section"><h5>症状列表 (${unk.symptoms.length})</h5>
            ${unk.symptoms.map(s => `<div class="symptom-item">${this.escapeHtml(s.entityType)}:${this.escapeHtml(s.entityId)} [${s.severity}]</div>`).join('')}
          </div>
        </div>
      `;
    },

    renderRevisionDetail(rev) {
      const changesHtml = (rev.componentChanges || []).map(ch => `
        <div class="rev-change">
          <div class="rev-change-header">分量 ${this.escapeHtml(ch.componentId)} — ${this.escapeHtml(ch.changeType)}</div>
          ${ch.previous ? `<div class="rev-prev">之前: ${this.escapeHtml(ch.previous.rootCause?.entityId || '')} [${ch.previous.confidence || ''}]</div>` : ''}
          ${ch.current ? `<div class="rev-curr">之后: ${this.escapeHtml(ch.current.rootCause?.entityId || '')} [${ch.current.confidence || ''}]</div>` : ''}
        </div>
      `).join('');

      return `
        <div class="detail-section">
          <h4>关联修订</h4>
          <div class="detail-row"><span>修订ID</span><code>${this.escapeHtml(rev.revisionId)}</code></div>
          <div class="detail-row"><span>修订号</span><span>#${rev.revisionNumber}</span></div>
          <div class="detail-row"><span>原因</span><span>${this.revisionReasonLabel(rev.reason)}</span></div>
          <div class="detail-row"><span>时间</span><span>${rev.timestamp ? new Date(rev.timestamp).toLocaleString('zh-CN') : 'N/A'}</span></div>
          ${rev.metadata ? `<div class="detail-section"><h5>元数据</h5><pre class="detail-json">${this.escapeHtml(JSON.stringify(rev.metadata, null, 2))}</pre></div>` : ''}
        </div>
        <div class="detail-section"><h5>分量变更 (${(rev.componentChanges || []).length})</h5>${changesHtml || '<div class="detail-empty">无分量变更</div>'}</div>
      `;
    },

    renderAlertDetail(data) {
      const { alert, correlation } = data;
      return `
        <div class="detail-section">
          <h4>告警</h4>
          <div class="detail-row"><span>类型</span><span>${this.escapeHtml(alert.type || '')}</span></div>
          <div class="detail-row"><span>实体</span><code>${this.escapeHtml(alert.id || '')}</code></div>
          <div class="detail-row"><span>严重度</span><span class="sev-badge sev-${alert.severity}">${alert.severity}</span></div>
          <div class="detail-row"><span>分量</span><code>${this.escapeHtml(correlation.componentId)}</code></div>
          <div class="detail-row"><span>分量告警数</span><span>${correlation.alertCount}</span></div>
        </div>
      `;
    },

    renderError(message) {
      const container = document.getElementById('inv-timeline');
      if (container) {
        container.innerHTML = `<div class="timeline-error">加载失败: ${this.escapeHtml(message)}<br><button class="btn btn-small" onclick="InvestigationWorkflow.fetchBundle()">重试</button></div>`;
      }
    },

    updateVersionBadge(version, imported) {
      const el = document.getElementById('inv-pinned-version');
      if (el) {
        el.textContent = `版本: ${version.slice(0, 12)}...${imported ? ' (已导入)' : ''}`;
        el.classList.add('pinned');
      }
    },

    updateStatus(msg, isError) {
      const el = document.getElementById('inv-status');
      if (el) {
        el.textContent = msg;
        el.className = 'inv-status' + (isError ? ' error' : '');
      }
    },

    updateRevisionInfo(revisions) {
      const el = document.getElementById('inv-revision-info');
      if (el && revisions) {
        el.textContent = `修订记录: ${revisions.length} 条`;
      }
    },

    async pinVersion() {
      if (!this.state.bundle) {
        await this.fetchBundle();
      }
      const version = this.state.pinnedVersion;
      const url = new URL(global.location.href);
      url.hash = `inv=${version}`;
      global.history.replaceState(null, '', url.toString());
      this.updateStatus(`已固定版本 ${version.slice(0, 12)}... 分享链接已更新`);
    },

    async shareLink() {
      if (!this.state.pinnedVersion) {
        await this.pinVersion();
      }
      const url = new URL(global.location.href);
      url.hash = `inv=${this.state.pinnedVersion}`;
      try {
        await navigator.clipboard.writeText(url.toString());
        this.updateStatus('分享链接已复制到剪贴板');
      } catch (e) {
        this.updateStatus(`分享链接: ${url.toString()}`);
      }
    },

    async exportBundle() {
      if (!this.state.bundle) {
        await this.fetchBundle();
      }
      const blob = new Blob([JSON.stringify(this.state.bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `investigation-${this.state.pinnedVersion.slice(0, 8)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      this.updateStatus('调查包已导出');
    },

    importFromFile(file) {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const bundle = JSON.parse(e.target.result);
          if (this.importBundle(bundle)) {
            this.updateStatus('调查包已成功导入');
          }
        } catch (err) {
          this.updateStatus(`导入失败: ${err.message}`, true);
        }
      };
      reader.readAsText(file);
    },

    async open() {
      const modal = document.getElementById('investigation-modal');
      if (modal) {
        modal.classList.remove('hidden');
        const hash = global.location.hash.match(/inv=([^&]+)/);
        if (hash) {
          this.updateStatus(`请求固定版本: ${hash[1].slice(0, 12)}...`);
        }
        if (!this.state.bundle) {
          await this.fetchBundle();
        }
      }
    },

    close() {
      const modal = document.getElementById('investigation-modal');
      if (modal) modal.classList.add('hidden');
    },

    eventTypeLabel(type) {
      const labels = {
        jitter: '瞬时抖动',
        sustained_breach: '持续越阈',
        recovery: '恢复',
        data_gap: '数据缺口'
      };
      return labels[type] || type;
    },

    revisionReasonLabel(reason) {
      const labels = {
        initial: '初始分析',
        new_evidence: '新证据',
        late_sample: '迟到样本',
        recovery: '恢复事件',
        structural_change: '结构变更'
      };
      return labels[reason] || reason;
    },

    kindLabel(kind) {
      const labels = {
        window_event: '窗口事件',
        root_cause: '根因',
        unknown: '未知',
        revision: '修订',
        alert: '告警'
      };
      return labels[kind] || kind;
    },

    confidenceToSeverity(conf) {
      const map = { confirmed: 'critical', high: 'critical', medium: 'warning', low: 'info', unknown: 'unknown' };
      return map[conf] || 'info';
    },

    escapeHtml(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },

    bindEvents() {
      document.getElementById('btn-investigation')?.addEventListener('click', () => this.open());
      document.getElementById('btn-close-investigation')?.addEventListener('click', () => this.close());
      document.getElementById('btn-inv-refresh')?.addEventListener('click', () => this.fetchBundle());
      document.getElementById('btn-inv-pin')?.addEventListener('click', () => this.pinVersion());
      document.getElementById('btn-inv-share')?.addEventListener('click', () => this.shareLink());
      document.getElementById('btn-inv-export')?.addEventListener('click', () => this.exportBundle());
      document.getElementById('btn-inv-import')?.addEventListener('click', () => {
        document.getElementById('inv-import-file')?.click();
      });
      document.getElementById('inv-import-file')?.addEventListener('change', (e) => {
        if (e.target.files[0]) this.importFromFile(e.target.files[0]);
        e.target.value = '';
      });

      const modal = document.getElementById('investigation-modal');
      modal?.addEventListener('click', (e) => {
        if (e.target === modal) this.close();
      });
    },

    init() {
      this.bindEvents();
      if (global.location.hash.includes('inv=')) {
        this.open();
      }
    }
  };

  global.InvestigationWorkflow = InvestigationWorkflow;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => InvestigationWorkflow.init());
  } else {
    InvestigationWorkflow.init();
  }
})(window);
