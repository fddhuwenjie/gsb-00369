const API_BASE = 'http://localhost:8369/api';

const DEVICE_ICONS = {
  router: (g, size) => {
    const s = size * 0.6;
    g.append('circle').attr('cx', 0).attr('cy', 0).attr('r', s * 0.35).attr('fill', '#3b82f6').attr('class', 'node-icon');
    g.append('circle').attr('cx', 0).attr('cy', 0).attr('r', s * 0.65).attr('fill', 'none').attr('stroke', '#3b82f6').attr('stroke-width', 2).attr('class', 'node-icon');
    [[0, -1], [0, 1], [-1, 0], [1, 0]].forEach(([dx, dy]) => {
      g.append('line').attr('x1', dx * s * 0.35).attr('y1', dy * s * 0.35).attr('x2', dx * s * 0.9).attr('y2', dy * s * 0.9).attr('stroke', '#3b82f6').attr('stroke-width', 2.5).attr('class', 'node-icon');
      g.append('circle').attr('cx', dx * s * 0.9).attr('cy', dy * s * 0.9).attr('r', 3).attr('fill', '#3b82f6').attr('class', 'node-icon');
    });
  },
  switch: (g, size) => {
    const s = size * 0.55;
    g.append('rect').attr('x', -s).attr('y', -s * 0.5).attr('width', s * 2).attr('height', s).attr('rx', 3).attr('fill', 'none').attr('stroke', '#8b5cf6').attr('stroke-width', 2).attr('class', 'node-icon');
    [-0.6, -0.2, 0.2, 0.6].forEach((pos, i) => {
      g.append('line').attr('x1', pos * s).attr('y1', -s * 0.5).attr('x2', pos * s).attr('y2', -s * 0.85).attr('stroke', '#8b5cf6').attr('stroke-width', 2).attr('class', 'node-icon');
      g.append('line').attr('x1', pos * s).attr('y1', s * 0.5).attr('x2', pos * s).attr('y2', s * 0.85).attr('stroke', '#8b5cf6').attr('stroke-width', 2).attr('class', 'node-icon');
    });
  },
  server: (g, size) => {
    const s = size * 0.5;
    [-1, 0].forEach((offset, i) => {
      g.append('rect').attr('x', -s).attr('y', offset * s * 0.9 - s * 0.35).attr('width', s * 2).attr('height', s * 0.55).attr('rx', 3).attr('fill', 'none').attr('stroke', '#10b981').attr('stroke-width', 1.8).attr('class', 'node-icon');
      g.append('circle').attr('cx', s * 0.6).attr('cy', offset * s * 0.9 - s * 0.08).attr('r', 2.5).attr('fill', '#10b981').attr('class', 'node-icon');
    });
    g.append('rect').attr('x', -s).attr('y', s * 0.55).attr('width', s * 2).attr('height', s * 0.25).attr('rx', 2).attr('fill', 'none').attr('stroke', '#10b981').attr('stroke-width', 1.5).attr('class', 'node-icon');
  },
  terminal: (g, size) => {
    const s = size * 0.55;
    g.append('rect').attr('x', -s).attr('y', -s * 0.7).attr('width', s * 2).attr('height', s * 1.0).attr('rx', 3).attr('fill', 'none').attr('stroke', '#f59e0b').attr('stroke-width', 2).attr('class', 'node-icon');
    g.append('line').attr('x1', 0).attr('y1', s * 0.3).attr('x2', 0).attr('y2', s * 0.6).attr('stroke', '#f59e0b').attr('stroke-width', 2).attr('class', 'node-icon');
    g.append('line').attr('x1', -s * 0.5).attr('y1', s * 0.6).attr('x2', s * 0.5).attr('y2', s * 0.6).attr('stroke', '#f59e0b').attr('stroke-width', 2).attr('class', 'node-icon');
  },
  firewall: (g, size) => {
    const s = size * 0.55;
    g.append('rect').attr('x', -s).attr('y', -s).attr('width', s * 2).attr('height', s * 2).attr('rx', 3).attr('fill', 'none').attr('stroke', '#ef4444').attr('stroke-width', 2).attr('class', 'node-icon');
    g.append('line').attr('x1', -s).attr('y1', -s * 0.33).attr('x2', s).attr('y2', -s * 0.33).attr('stroke', '#ef4444').attr('stroke-width', 1.5).attr('class', 'node-icon');
    g.append('line').attr('x1', -s).attr('y1', s * 0.33).attr('x2', s).attr('y2', s * 0.33).attr('stroke', '#ef4444').attr('stroke-width', 1.5).attr('class', 'node-icon');
    [[0, -0.65], [0, 0], [0, 0.65]].forEach(([dx, dy]) => {
      const cy = dy * s;
      g.append('path').attr('d', `M${dx * s - 4},${cy - 3} L${dx * s},${cy - 7} L${dx * s + 4},${cy - 3} L${dx * s + 4},${cy + 3} L${dx * s},${cy + 7} L${dx * s - 4},${cy + 3} Z`).attr('fill', '#ef4444').attr('class', 'node-icon');
    });
  }
};

const STATUS_COLORS = {
  online: '#10b981',
  offline: '#ef4444',
  alert: '#f59e0b'
};

const SUBNET_COLORS = {
  'subnet-core': '#3b82f6',
  'subnet-dmz': '#f59e0b',
  'subnet-office': '#10b981',
  'subnet-mgmt': '#8b5cf6'
};

const PARTITION_COLORS = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

const TYPE_NAMES = {
  router: '路由器',
  switch: '交换机',
  server: '服务器',
  terminal: '终端',
  firewall: '防火墙'
};

let topologyData = { devices: [], links: [], subnets: [] };
let partitions = [];
let simulation = null;
let svg, g, linkGroup, subnetGroup, partitionGroup, deviceGroup;
let zoomBehavior;
let pathHighlight = { devices: [], links: [] };
let linkBreakTarget = null;
let editingDeviceId = null;
let connectingFrom = null;
let alertPanelOpen = false;
let trafficChart = null;
let currentTrafficLinkId = null;
let importData = { devices: [], linkSuggestions: [], selectedLinks: [] };

async function fetchTopology() {
  try {
    const res = await fetch(`${API_BASE}/topology`);
    topologyData = await res.json();
    if (document.getElementById('chk-partitions')?.checked) {
      await fetchPartitions();
    }
    updateTopology();
    updatePathSelectors();
    updateCounts();
  } catch (e) {
    console.error('Failed to fetch topology:', e);
  }
}

async function fetchPartitions() {
  try {
    const res = await fetch(`${API_BASE}/topology/partitions`);
    partitions = await res.json();
    const partitionBadge = document.getElementById('partition-info');
    if (partitions.length > 1) {
      partitionBadge?.classList.remove('hidden');
      partitionBadge.textContent = `${partitions.length} 个网络分区`;
    } else {
      partitionBadge?.classList.add('hidden');
    }
  } catch (e) {
    console.error('Failed to fetch partitions:', e);
    partitions = [];
  }
}

async function fetchAlerts() {
  try {
    const severity = document.getElementById('alert-severity-filter').value;
    const params = new URLSearchParams();
    if (severity) params.set('severity', severity);
    const res = await fetch(`${API_BASE}/alerts?${params}`);
    const alerts = await res.json();
    renderAlerts(alerts);
    const activeCount = alerts.filter(a => a.severity === 'critical' || a.severity === 'warning').length;
    document.getElementById('alert-count').textContent = activeCount;
  } catch (e) {
    console.error('Failed to fetch alerts:', e);
  }
}

function initSVG() {
  const container = document.getElementById('topology-container');
  const width = container.clientWidth;
  const height = container.clientHeight;

  svg = d3.select('#topology-svg')
    .attr('width', width)
    .attr('height', height);

  const defs = svg.append('defs');

  const gradient = defs.append('linearGradient').attr('id', 'link-gradient-green');
  gradient.append('stop').attr('offset', '0%').attr('stop-color', '#10b981');
  gradient.append('stop').attr('offset', '100%').attr('stop-color', '#10b981');

  defs.append('filter').attr('id', 'glow')
    .append('feGaussianBlur').attr('stdDeviation', '3').attr('result', 'coloredBlur');
  const feMerge = defs.select('#glow').append('feMerge');
  feMerge.append('feMergeNode').attr('in', 'coloredBlur');
  feMerge.append('feMergeNode').attr('in', 'SourceGraphic');

  zoomBehavior = d3.zoom()
    .scaleExtent([0.1, 5])
    .on('zoom', (event) => {
      g.attr('transform', event.transform);
    });

  svg.call(zoomBehavior);

  g = svg.append('g');
  partitionGroup = g.append('g').attr('class', 'partition-group');
  subnetGroup = g.append('g').attr('class', 'subnet-group');
  linkGroup = g.append('g').attr('class', 'link-group');
  deviceGroup = g.append('g').attr('class', 'device-group');

  svg.on('click', (event) => {
    if (event.target === svg.node()) {
      connectingFrom = null;
      d3.selectAll('.port-dot').attr('fill', '#3b82f6');
      removeContextMenu();
    }
  });

  window.addEventListener('resize', () => {
    const w = container.clientWidth;
    const h = container.clientHeight;
    svg.attr('width', w).attr('height', h);
  });
}

function initSimulation() {
  simulation = d3.forceSimulation(topologyData.devices)
    .force('link', d3.forceLink(topologyData.links).id(d => d.id).distance(150).strength(0.5))
    .force('charge', d3.forceManyBody().strength(-600))
    .force('center', d3.forceCenter(550, 400))
    .force('collision', d3.forceCollide().radius(50))
    .on('tick', ticked);
}

function ticked() {
  linkGroup.selectAll('.link-line')
    .attr('x1', d => d.source.x)
    .attr('y1', d => d.source.y)
    .attr('x2', d => d.target.x)
    .attr('y2', d => d.target.y);

  linkGroup.selectAll('.link-hitarea')
    .attr('x1', d => d.source.x)
    .attr('y1', d => d.source.y)
    .attr('x2', d => d.target.x)
    .attr('y2', d => d.target.y);

  linkGroup.selectAll('.bandwidth-label')
    .attr('x', d => (d.source.x + d.target.x) / 2)
    .attr('y', d => (d.source.y + d.target.y) / 2 - 8);

  deviceGroup.selectAll('.device-node')
    .attr('transform', d => `translate(${d.x},${d.y})`);

  updateSubnetZones();
  updatePartitionZones();
}

function getLinkColor(utilization, broken) {
  if (broken) return '#6b7280';
  if (utilization > 80) return '#ef4444';
  if (utilization > 50) return '#f59e0b';
  return '#10b981';
}

function getLinkWidth(utilization, broken) {
  if (broken) return 1.5;
  if (utilization > 80) return 3.5;
  if (utilization > 50) return 2.5;
  return 2;
}

function updateTopology() {
  updatePartitionZones();
  updateSubnetZones();
  updateLinks();
  updateDevices();
  if (simulation) {
    simulation.nodes(topologyData.devices);
    simulation.force('link').links(topologyData.links);
    simulation.alpha(0.3).restart();
  }
}

function updatePartitionZones() {
  if (!document.getElementById('chk-partitions')?.checked || partitions.length <= 1) {
    partitionGroup.selectAll('*').remove();
    return;
  }

  const partitionData = partitions.map((p, idx) => {
    const devs = topologyData.devices.filter(d => p.devices.includes(d.id));
    if (devs.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    devs.forEach(d => {
      const x = d.x || 0, y = d.y || 0;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    });
    return {
      id: idx,
      color: PARTITION_COLORS[idx % PARTITION_COLORS.length],
      x: minX - 80,
      y: minY - 80,
      width: Math.max(maxX - minX + 160, 150),
      height: Math.max(maxY - minY + 160, 100),
      size: p.size
    };
  }).filter(Boolean);

  const zones = partitionGroup.selectAll('.partition-zone').data(partitionData, d => d.id);
  zones.enter()
    .append('rect')
    .attr('class', 'partition-zone')
    .merge(zones)
    .attr('x', d => d.x)
    .attr('y', d => d.y)
    .attr('width', d => d.width)
    .attr('height', d => d.height)
    .attr('fill', d => d.color)
    .attr('stroke', d => d.color);

  const labels = partitionGroup.selectAll('.partition-label').data(partitionData, d => d.id);
  labels.enter()
    .append('text')
    .attr('class', 'partition-label')
    .merge(labels)
    .attr('x', d => d.x + 12)
    .attr('y', d => d.y + 20)
    .attr('fill', d => d.color)
    .text(d => `分区 ${d.id + 1} (${d.size} 设备)`);

  zones.exit().remove();
  labels.exit().remove();
}

function updateSubnetZones() {
  if (!document.getElementById('chk-subnet')?.checked) {
    subnetGroup.selectAll('*').remove();
    return;
  }

  const subnets = {};
  topologyData.devices.forEach(d => {
    if (!subnets[d.subnet]) subnets[d.subnet] = [];
    subnets[d.subnet].push(d);
  });

  const subnetData = topologyData.subnets.map(sn => {
    const devs = subnets[sn.id] || [];
    if (devs.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    devs.forEach(d => {
      const x = d.x || 0, y = d.y || 0;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    });
    return {
      id: sn.id,
      name: sn.name,
      color: sn.color,
      x: minX - 60,
      y: minY - 60,
      width: Math.max(maxX - minX + 120, 150),
      height: Math.max(maxY - minY + 120, 100)
    };
  }).filter(Boolean);

  const zones = subnetGroup.selectAll('.subnet-zone').data(subnetData, d => d.id);
  zones.enter()
    .append('rect')
    .attr('class', 'subnet-zone')
    .merge(zones)
    .attr('x', d => d.x)
    .attr('y', d => d.y)
    .attr('width', d => d.width)
    .attr('height', d => d.height)
    .attr('fill', d => d.color)
    .attr('stroke', d => d.color);

  const labels = subnetGroup.selectAll('.subnet-label').data(subnetData, d => d.id);
  labels.enter()
    .append('text')
    .attr('class', 'subnet-label')
    .merge(labels)
    .attr('x', d => d.x + 12)
    .attr('y', d => d.y + 20)
    .attr('fill', d => d.color)
    .text(d => d.name);

  zones.exit().remove();
  labels.exit().remove();
}

function updateLinks() {
  const links = topologyData.links;

  linkGroup.selectAll('.link-hitarea').data(links, d => d.id)
    .join('line')
    .attr('class', 'link-hitarea')
    .on('contextmenu', (event, d) => {
      event.preventDefault();
      showLinkContextMenu(event, d);
    })
    .on('mouseenter', (event, d) => showLinkTooltip(event, d))
    .on('mouseleave', hideLinkTooltip)
    .on('dblclick', (event, d) => {
      event.stopPropagation();
      openTrafficChart(d);
    });

  linkGroup.selectAll('.link-line').data(links, d => d.id)
    .join('line')
    .attr('class', d => {
      let cls = 'link-line';
      if (d.broken) cls += ' broken';
      if (pathHighlight.links.includes(d.id)) cls += ' path-highlight';
      return cls;
    })
    .attr('stroke', d => getLinkColor(d.status?.utilization || 0, d.broken))
    .attr('stroke-width', d => getLinkWidth(d.status?.utilization || 0, d.broken));

  linkGroup.selectAll('.bandwidth-label').data(links, d => d.id)
    .join('text')
    .attr('class', 'bandwidth-label')
    .text(d => d.broken ? '断开' : `${d.status?.utilization || 0}%`);
}

function updateDevices() {
  const nodes = deviceGroup.selectAll('.device-node')
    .data(topologyData.devices, d => d.id);

  const enter = nodes.enter()
    .append('g')
    .attr('class', 'device-node')
    .attr('transform', d => `translate(${d.x || 400},${d.y || 400})`)
    .call(d3.drag()
      .on('start', dragStarted)
      .on('drag', dragged)
      .on('end', dragEnded)
    )
    .on('dblclick', (event, d) => {
      event.stopPropagation();
      openEditModal(d);
    })
    .on('mouseenter', (event, d) => showDeviceTooltip(event, d))
    .on('mouseleave', hideDeviceTooltip);

  enter.append('circle')
    .attr('class', d => `node-bg status-${d.status?.status || 'online'}`)
    .attr('r', 28);

  enter.append('circle')
    .attr('class', d => `node-status-ring status-${d.status?.status || 'online'}`)
    .attr('r', 32);

  enter.each(function(d) {
    const iconFn = DEVICE_ICONS[d.type] || DEVICE_ICONS.terminal;
    iconFn(d3.select(this), 28);
  });

  enter.append('text')
    .attr('class', 'node-label')
    .attr('dy', 42)
    .text(d => d.hostname);

  const portPositions = [
    { dx: 0, dy: -32 },
    { dx: 32, dy: 0 },
    { dx: 0, dy: 32 },
    { dx: -32, dy: 0 }
  ];

  portPositions.forEach((pos, idx) => {
    enter.append('circle')
      .attr('class', 'port-dot')
      .attr('cx', pos.dx)
      .attr('cy', pos.dy)
      .attr('data-port-index', idx)
      .on('mousedown', (event, d) => {
        event.stopPropagation();
        startConnection(event, d);
      });
  });

  nodes.merge(enter)
    .select('.node-bg')
    .attr('class', d => `node-bg status-${d.status?.status || 'online'}`)
    .attr('fill', d => {
      const s = d.status?.status || 'online';
      if (s === 'online') return 'rgba(16, 185, 129, 0.15)';
      if (s === 'offline') return 'rgba(239, 68, 68, 0.15)';
      return 'rgba(245, 158, 11, 0.15)';
    });

  nodes.merge(enter)
    .select('.node-status-ring')
    .attr('class', d => `node-status-ring status-${d.status?.status || 'online'}`)
    .attr('stroke', d => STATUS_COLORS[d.status?.status || 'online']);

  nodes.merge(enter)
    .select('.node-label')
    .text(d => d.hostname);

  const isHighlighted = (id) => pathHighlight.devices.includes(id);

  nodes.merge(enter)
    .select('.node-bg')
    .attr('stroke', d => isHighlighted(d.id) ? '#3b82f6' : 'none')
    .attr('stroke-width', d => isHighlighted(d.id) ? 3 : 0);

  nodes.exit().remove();
}

function dragStarted(event, d) {
  if (event.sourceEvent?.target?.classList?.contains('port-dot')) return;
  if (!event.active) simulation.alphaTarget(0.3).restart();
  d.fx = d.x;
  d.fy = d.y;
}

function dragged(event, d) {
  if (event.sourceEvent?.target?.classList?.contains('port-dot')) return;
  d.fx = event.x;
  d.fy = event.y;
}

function dragEnded(event, d) {
  if (event.sourceEvent?.target?.classList?.contains('port-dot')) return;
  if (!event.active) simulation.alphaTarget(0);
  d.fx = null;
  d.fy = null;
}

function startConnection(event, d) {
  if (connectingFrom) {
    if (connectingFrom.id !== d.id) {
      createLink(connectingFrom.id, d.id);
    }
    connectingFrom = null;
    d3.selectAll('.port-dot').attr('fill', '#3b82f6');
  } else {
    connectingFrom = d;
    d3.select(event.target).attr('fill', '#60a5fa');
    d3.selectAll('.port-dot').filter(function() {
      const node = d3.select(this.parentNode);
      return node.datum()?.id === d.id;
    }).attr('fill', '#60a5fa');
  }
}

async function createLink(sourceId, targetId) {
  try {
    const res = await fetch(`${API_BASE}/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: sourceId, target: targetId, bandwidth: 100 })
    });
    if (res.ok) {
      await fetchTopology();
    }
  } catch (e) {
    console.error('Failed to create link:', e);
  }
}

function showDeviceTooltip(event, d) {
  const tooltip = document.getElementById('device-detail');
  const subnet = topologyData.subnets.find(s => s.id === d.subnet);
  const statusText = d.status?.status === 'online' ? '在线' : d.status?.status === 'offline' ? '离线' : '告警';
  const statusCls = d.status?.status || 'online';
  tooltip.innerHTML = `
    <h4>${d.hostname}</h4>
    <div class="tooltip-row"><span>IP地址</span><span>${d.ip}</span></div>
    <div class="tooltip-row"><span>设备类型</span><span>${TYPE_NAMES[d.type] || d.type}</span></div>
    <div class="tooltip-row"><span>端口数</span><span>${d.ports}</span></div>
    <div class="tooltip-row"><span>子网</span><span>${subnet?.name || d.subnet}</span></div>
    <div class="tooltip-row"><span>状态</span><span class="status-badge ${statusCls}">${statusText}</span></div>
    <div style="margin-top: 8px; padding-top: 8px; border-top: 1px solid #475569; font-size: 11px; color: #64748b;">
      双击编辑 | 拖拽端口连线
    </div>
  `;
  positionTooltip(tooltip, event);
  tooltip.classList.remove('hidden');
}

function showLinkTooltip(event, d) {
  const tooltip = document.getElementById('link-tooltip');
  const src = topologyData.devices.find(dev => dev.id === d.source?.id || dev.id === d.source);
  const tgt = topologyData.devices.find(dev => dev.id === d.target?.id || dev.id === d.target);
  const util = d.status?.utilization || 0;
  tooltip.innerHTML = `
    <h4>网络链路</h4>
    <div class="tooltip-row"><span>源设备</span><span>${src?.hostname || d.source}</span></div>
    <div class="tooltip-row"><span>目标设备</span><span>${tgt?.hostname || d.target}</span></div>
    <div class="tooltip-row"><span>带宽</span><span>${d.bandwidth} Mbps</span></div>
    <div class="tooltip-row"><span>利用率</span><span>${util}%</span></div>
    <div class="tooltip-row"><span>状态</span><span>${d.broken ? '断开' : '正常'}</span></div>
    <div style="margin-top: 8px; padding-top: 8px; border-top: 1px solid #475569; font-size: 11px; color: #64748b;">
      双击查看流量趋势 | 右键更多操作
    </div>
  `;
  positionTooltip(tooltip, event);
  tooltip.classList.remove('hidden');
}

function positionTooltip(el, event) {
  let x = event.clientX + 12;
  let y = event.clientY + 12;
  if (x + 280 > window.innerWidth) x = event.clientX - 280;
  if (y + 250 > window.innerHeight) y = event.clientY - 250;
  el.style.left = x + 'px';
  el.style.top = y + 'px';
}

function hideDeviceTooltip() {
  document.getElementById('device-detail').classList.add('hidden');
}

function hideLinkTooltip() {
  document.getElementById('link-tooltip').classList.add('hidden');
}

function showLinkContextMenu(event, d) {
  removeContextMenu();
  const src = topologyData.devices.find(dev => dev.id === d.source?.id || dev.id === d.source);
  const tgt = topologyData.devices.find(dev => dev.id === d.target?.id || dev.id === d.target);
  const menu = document.createElement('div');
  menu.className = 'link-context-menu';
  menu.style.left = event.clientX + 'px';
  menu.style.top = event.clientY + 'px';

  let menuHTML = `<button class="traffic-btn">📊 查看流量趋势</button>`;
  if (d.broken) {
    menuHTML += `<button class="restore-link">🔗 恢复链路</button>`;
  } else {
    menuHTML += `<button class="break-link">✂️ 断开链路模拟</button>`;
  }
  menuHTML += `<button class="danger delete-link">🗑 删除链路</button>`;
  menu.innerHTML = menuHTML;

  document.body.appendChild(menu);

  menu.querySelector('.traffic-btn')?.addEventListener('click', () => {
    openTrafficChart(d);
    removeContextMenu();
  });

  menu.querySelector('.break-link')?.addEventListener('click', () => {
    linkBreakTarget = d;
    document.getElementById('link-break-info').textContent = `确认断开 ${src?.hostname || d.source} ↔ ${tgt?.hostname || d.target} 之间的链路？`;
    document.getElementById('link-break-panel').classList.remove('hidden');
    removeContextMenu();
  });

  menu.querySelector('.restore-link')?.addEventListener('click', async () => {
    await fetch(`${API_BASE}/links/${d.id}/restore`, { method: 'POST' });
    fetchTopology();
    removeContextMenu();
  });

  menu.querySelector('.delete-link')?.addEventListener('click', async () => {
    await fetch(`${API_BASE}/links/${d.id}`, { method: 'DELETE' });
    fetchTopology();
    removeContextMenu();
  });

  setTimeout(() => {
    document.addEventListener('click', removeContextMenu, { once: true });
  }, 10);
}

function removeContextMenu() {
  document.querySelectorAll('.link-context-menu').forEach(el => el.remove());
}

function openEditModal(d) {
  editingDeviceId = d.id;
  document.getElementById('edit-hostname').value = d.hostname;
  document.getElementById('edit-ip').value = d.ip;
  document.getElementById('edit-type').value = d.type;
  document.getElementById('edit-ports').value = d.ports;

  const subnetSelect = document.getElementById('edit-subnet');
  subnetSelect.innerHTML = '';
  topologyData.subnets.forEach(sn => {
    const opt = document.createElement('option');
    opt.value = sn.id;
    opt.textContent = `${sn.name} (${sn.cidr})`;
    if (sn.id === d.subnet) opt.selected = true;
    subnetSelect.appendChild(opt);
  });

  document.getElementById('editing-modal').classList.remove('hidden');
}

async function saveDevice() {
  const data = {
    hostname: document.getElementById('edit-hostname').value,
    ip: document.getElementById('edit-ip').value,
    type: document.getElementById('edit-type').value,
    ports: parseInt(document.getElementById('edit-ports').value),
    subnet: document.getElementById('edit-subnet').value
  };
  await fetch(`${API_BASE}/devices/${editingDeviceId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  document.getElementById('editing-modal').classList.add('hidden');
  fetchTopology();
}

async function deleteDevice() {
  await fetch(`${API_BASE}/devices/${editingDeviceId}`, { method: 'DELETE' });
  document.getElementById('editing-modal').classList.add('hidden');
  fetchTopology();
}

function updatePathSelectors() {
  const srcSelect = document.getElementById('path-source');
  const tgtSelect = document.getElementById('path-target');
  const devices = topologyData.devices;

  [srcSelect, tgtSelect].forEach(sel => {
    const current = sel.value;
    sel.innerHTML = '<option value="">选择设备...</option>';
    devices.forEach(d => {
      const opt = document.createElement('option');
      opt.value = d.id;
      opt.textContent = `${d.hostname} (${d.ip})`;
      sel.appendChild(opt);
    });
    sel.value = current;
  });
}

function updateCounts() {
  document.getElementById('device-count').textContent = `${topologyData.devices.length} 设备`;
  document.getElementById('link-count').textContent = `${topologyData.links.length} 链路`;
}

async function tracePath() {
  const source = document.getElementById('path-source').value;
  const target = document.getElementById('path-target').value;
  if (!source || !target) return;

  try {
    const res = await fetch(`${API_BASE}/path/trace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, target })
    });
    const result = await res.json();
    pathHighlight = { devices: result.devices, links: result.links };

    updateDevices();
    updateLinks();

    if (!result.found) {
      alert('未找到可达路径！');
    }
  } catch (e) {
    console.error('Path trace failed:', e);
  }
}

function clearPath() {
  pathHighlight = { devices: [], links: [] };
  updateDevices();
  updateLinks();
}

function renderAlerts(alerts) {
  const list = document.querySelector('.alert-list');
  if (alerts.length === 0) {
    list.innerHTML = '<div class="empty-state">暂无活动告警</div>';
    return;
  }
  list.innerHTML = alerts.map(a => `
    <div class="alert-item">
      <div class="alert-header">
        <span class="alert-severity ${a.severity}">${a.severity === 'critical' ? '严重' : a.severity === 'warning' ? '警告' : '信息'}</span>
        <span class="alert-time">${new Date(a.time).toLocaleString('zh-CN')}</span>
      </div>
      <div class="alert-message">${a.message}</div>
      ${!a.acknowledged && !a.closed ? `
        <div class="alert-actions">
          <button class="ack-btn" onclick="acknowledgeAlert('${a.id}')">确认</button>
          <button class="close-btn" onclick="closeAlert('${a.id}')">关闭</button>
        </div>
      ` : a.acknowledged && !a.closed ? `
        <div class="alert-actions">
          <button class="close-btn" onclick="closeAlert('${a.id}')">关闭</button>
        </div>
      ` : ''}
    </div>
  `).join('');
}

async function acknowledgeAlert(id) {
  await fetch(`${API_BASE}/alerts/${id}/acknowledge`, { method: 'PUT' });
  fetchAlerts();
}

async function closeAlert(id) {
  await fetch(`${API_BASE}/alerts/${id}/close`, { method: 'PUT' });
  fetchAlerts();
}

async function loadAlertMonths() {
  try {
    const res = await fetch(`${API_BASE}/alerts/months`);
    const months = await res.json();
    const select = document.getElementById('history-month');
    select.innerHTML = '<option value="">全部月份</option>';
    months.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      select.appendChild(opt);
    });
  } catch (e) {
    console.error('Failed to load months:', e);
  }
}

async function queryAlertHistory() {
  const start = document.getElementById('history-start').value;
  const end = document.getElementById('history-end').value;
  const month = document.getElementById('history-month').value;
  const params = new URLSearchParams();
  if (start) params.set('start', new Date(start).toISOString());
  if (end) params.set('end', new Date(end).toISOString());
  if (month) params.set('month', month);

  try {
    const res = await fetch(`${API_BASE}/alerts/history?${params}`);
    const history = await res.json();
    const list = document.querySelector('.alert-history-list');
    if (history.length === 0) {
      list.innerHTML = '<div class="empty-state">无历史记录</div>';
      return;
    }
    list.innerHTML = history.slice(0, 200).map(a => `
      <div class="alert-item">
        <div class="alert-header">
          <span class="alert-severity ${a.severity}">${a.severity === 'critical' ? '严重' : a.severity === 'warning' ? '警告' : '信息'}</span>
          <span class="alert-time">${new Date(a.time).toLocaleString('zh-CN')}</span>
        </div>
        <div class="alert-message">${a.message}</div>
      </div>
    `).join('');
  } catch (e) {
    console.error('Failed to query history:', e);
  }
}

async function openTrafficChart(link) {
  currentTrafficLinkId = link.id;
  const src = topologyData.devices.find(d => d.id === link.source?.id || d.id === link.source);
  const tgt = topologyData.devices.find(d => d.id === link.target?.id || d.id === link.target);

  document.getElementById('traffic-link-info').innerHTML = `
    <strong>${src?.hostname || link.source}</strong> ↔ <strong>${tgt?.hostname || link.target}</strong>
    <span style="margin-left: 12px; color: #64748b;">带宽: ${link.bandwidth} Mbps</span>
  `;

  document.getElementById('traffic-modal').classList.remove('hidden');
  await loadTrafficData();
}

async function loadTrafficData() {
  const range = document.getElementById('traffic-range-select').value;
  try {
    const res = await fetch(`${API_BASE}/links/${currentTrafficLinkId}/traffic?range=${range}`);
    const data = await res.json();
    renderTrafficChart(data);
  } catch (e) {
    console.error('Failed to load traffic data:', e);
  }
}

function renderTrafficChart(data) {
  const ctx = document.getElementById('traffic-chart').getContext('2d');

  if (trafficChart) {
    trafficChart.destroy();
  }

  const labels = data.map(d => new Date(d.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
  const values = data.map(d => d.utilization);

  const gradient = ctx.createLinearGradient(0, 0, 0, 300);
  gradient.addColorStop(0, 'rgba(59, 130, 246, 0.3)');
  gradient.addColorStop(1, 'rgba(59, 130, 246, 0.05)');

  trafficChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label: '带宽利用率 (%)',
        data: values,
        borderColor: '#3b82f6',
        backgroundColor: gradient,
        fill: true,
        tension: 0.4,
        pointRadius: data.length > 50 ? 0 : 3,
        pointHoverRadius: 5,
        borderWidth: 2
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        y: {
          beginAtZero: true,
          max: 100,
          grid: { color: 'rgba(71, 85, 105, 0.3)' },
          ticks: { color: '#94a3b8' }
        },
        x: {
          grid: { color: 'rgba(71, 85, 105, 0.3)' },
          ticks: { color: '#94a3b8', maxRotation: 45, maxTicksLimit: 12 }
        }
      },
      plugins: {
        legend: {
          labels: { color: '#f1f5f9' }
        },
        tooltip: {
          callbacks: {
            label: (ctx) => `利用率: ${ctx.raw}%`
          }
        }
      },
      interaction: {
        intersect: false,
        mode: 'index'
      }
    }
  });
}

async function saveSnapshot() {
  const name = prompt('输入快照名称:', `快照 ${new Date().toLocaleString('zh-CN')}`);
  if (name === null) return;

  try {
    const res = await fetch(`${API_BASE}/topology/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    if (res.ok) {
      alert('快照保存成功！');
    }
  } catch (e) {
    console.error('Failed to save snapshot:', e);
    alert('保存失败');
  }
}

async function showSnapshots() {
  try {
    const res = await fetch(`${API_BASE}/topology/snapshots`);
    const snapshots = await res.json();
    const container = document.getElementById('snapshots-list-container');

    if (snapshots.length === 0) {
      container.innerHTML = '<div class="empty-state">暂无快照</div>';
    } else {
      container.innerHTML = snapshots.map(s => `
        <div class="snapshot-item">
          <div class="snapshot-info">
            <div class="snapshot-name">${s.name}</div>
            <div class="snapshot-time">${new Date(s.createdAt).toLocaleString('zh-CN')}</div>
          </div>
          <div class="snapshot-actions">
            <button class="btn btn-small" onclick="replaySnapshot('${s.id}')">回放</button>
            <button class="btn btn-small btn-danger" onclick="deleteSnapshot('${s.id}')">删除</button>
          </div>
        </div>
      `).join('');
    }
    document.getElementById('snapshots-modal').classList.remove('hidden');
  } catch (e) {
    console.error('Failed to load snapshots:', e);
  }
}

async function replaySnapshot(id) {
  try {
    const res = await fetch(`${API_BASE}/topology/snapshots/${id}`);
    const snapshot = await res.json();
    if (snapshot) {
      topologyData = snapshot;
      updateTopology();
      updatePathSelectors();
      updateCounts();
      document.getElementById('snapshots-modal').classList.add('hidden');
      alert('快照已加载到画布');
    }
  } catch (e) {
    console.error('Failed to load snapshot:', e);
  }
}

async function deleteSnapshot(id) {
  if (!confirm('确定删除此快照？')) return;
  try {
    await fetch(`${API_BASE}/topology/snapshots/${id}`, { method: 'DELETE' });
    showSnapshots();
  } catch (e) {
    console.error('Failed to delete snapshot:', e);
  }
}

function openImportModal() {
  document.getElementById('import-modal').classList.remove('hidden');
  document.getElementById('import-preview-section').style.display = 'none';
  document.getElementById('import-suggestions-section').style.display = 'none';
  importData = { devices: [], linkSuggestions: [], selectedLinks: [] };
}

function handleImportFile(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const csvContent = e.target.result;
      const res = await fetch(`${API_BASE}/devices/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv' },
        body: csvContent
      });
      const result = await res.json();

      importData.devices = result.devices;
      importData.linkSuggestions = result.linkSuggestions;
      importData.selectedLinks = result.linkSuggestions.map((_, i) => i);

      if (result.errors.length > 0) {
        alert(`发现 ${result.errors.length} 个错误行`);
      }

      renderImportPreview();
      renderImportSuggestions();
    } catch (err) {
      console.error('Import failed:', err);
      alert('导入失败: ' + err.message);
    }
  };
  reader.readAsText(file);
}

function renderImportPreview() {
  document.getElementById('import-count').textContent = importData.devices.length;
  document.getElementById('import-preview-section').style.display = 'block';

  const table = document.getElementById('import-preview-table');
  table.innerHTML = `
    <div class="import-preview-row header">
      <span>主机名</span><span>IP地址</span><span>类型</span><span>端口</span><span>子网</span>
    </div>
    ${importData.devices.map(d => `
      <div class="import-preview-row">
        <span>${d.hostname}</span><span>${d.ip}</span><span>${TYPE_NAMES[d.type] || d.type}</span><span>${d.ports}</span><span>${d.subnet}</span>
      </div>
    `).join('')}
  `;
}

function renderImportSuggestions() {
  document.getElementById('import-suggestions-section').style.display = 'block';
  const list = document.getElementById('import-suggestions-list');

  list.innerHTML = importData.linkSuggestions.map((s, idx) => `
    <div class="suggestion-item">
      <input type="checkbox" id="sug-${idx}" ${importData.selectedLinks.includes(idx) ? 'checked' : ''}
        onchange="toggleSuggestion(${idx})">
      <label for="sug-${idx}" class="suggestion-text">
        ${s.source} → ${s.target}
        <span class="suggestion-reason">${s.reason}</span>
      </label>
    </div>
  `).join('');
}

function toggleSuggestion(idx) {
  const pos = importData.selectedLinks.indexOf(idx);
  if (pos >= 0) {
    importData.selectedLinks.splice(pos, 1);
  } else {
    importData.selectedLinks.push(idx);
  }
}

async function confirmImport() {
  if (importData.devices.length === 0) {
    alert('没有可导入的设备');
    return;
  }

  const selectedLinks = importData.selectedLinks.map(i => importData.linkSuggestions[i]);

  try {
    const res = await fetch(`${API_BASE}/devices/import/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        devices: importData.devices,
        links: selectedLinks
      })
    });
    const result = await res.json();
    alert(`成功导入 ${result.devices.length} 台设备, ${result.links.length} 条链路`);
    document.getElementById('import-modal').classList.add('hidden');
    fetchTopology();
  } catch (e) {
    console.error('Import confirm failed:', e);
    alert('导入失败');
  }
}

async function checkPartitions() {
  await fetchPartitions();
  if (partitions.length > 1) {
    document.getElementById('chk-partitions').checked = true;
    updateTopology();
    alert(`检测到 ${partitions.length} 个网络分区`);
  } else {
    alert('网络连通正常，未检测到分区');
  }
}

async function exportPNG() {
  try {
    const container = document.getElementById('topology-container');
    const canvas = await html2canvas(container, {
      backgroundColor: '#0f172a',
      scale: 2
    });
    const link = document.createElement('a');
    link.download = `topology-${Date.now()}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  } catch (e) {
    console.error('PNG export failed:', e);
  }
}

async function exportCSV() {
  try {
    const res = await fetch(`${API_BASE}/export/csv`);
    const blob = await res.blob();
    const link = document.createElement('a');
    link.download = `devices-${Date.now()}.csv`;
    link.href = URL.createObjectURL(blob);
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (e) {
    console.error('CSV export failed:', e);
  }
}

async function exportPDF() {
  try {
    const res = await fetch(`${API_BASE}/export/pdf`);
    const blob = await res.blob();
    const link = document.createElement('a');
    link.download = `alert-report-${Date.now()}.html`;
    link.href = URL.createObjectURL(blob);
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (e) {
    console.error('PDF export failed:', e);
  }
}

function initDragAndDrop() {
  document.querySelectorAll('.palette-item').forEach(item => {
    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('device-type', item.dataset.type);
      e.dataTransfer.effectAllowed = 'copy';
    });
  });

  const container = document.getElementById('topology-container');
  container.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  container.addEventListener('drop', async (e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('device-type');
    if (!type) return;

    const rect = container.getBoundingClientRect();
    const point = d3.zoomTransform(svg.node()).invert([e.clientX - rect.left, e.clientY - rect.top]);

    try {
      const res = await fetch(`${API_BASE}/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type,
          hostname: `${TYPE_NAMES[type]}-${Math.floor(Math.random() * 100)}`,
          ip: `10.0.1.${100 + Math.floor(Math.random() * 150)}`,
          ports: type === 'router' ? 24 : type === 'switch' ? 48 : type === 'firewall' ? 8 : type === 'server' ? 4 : 1,
          subnet: 'subnet-office',
          x: point[0],
          y: point[1]
        })
      });
      if (res.ok) {
        await fetchTopology();
      }
    } catch (err) {
      console.error('Failed to add device:', err);
    }
  });
}

// ---------------------------------------------------------------------------
// Investigation workflow (round 4).
//
// The controller (investigation.js) owns all state, version pinning and stale-
// response guarding. This UI layer only renders the controller's view model
// and highlights the existing D3 canvas using fields that come STRAIGHT from
// the graph-model bundle (components/bridges/isolated/evidence). It never
// recomputes bridges, components or root causes.
// ---------------------------------------------------------------------------

let investigationController = null;

function getInvestigationController() {
  if (!investigationController) {
    investigationController = new Investigation.InvestigationController({
      apiBase: API_BASE,
      fetchImpl: (url) => fetch(url),
      onChange: renderInvestigation
    });
  }
  return investigationController;
}

async function openInvestigation() {
  document.getElementById('investigation-modal').classList.remove('hidden');
  const c = getInvestigationController();
  // Honour a shared pinned version from the page URL, else load the latest.
  const shared = Investigation.InvestigationController.versionFromLink(window.location.search);
  if (shared) await c.switchToVersion(shared);
  else await c.load();
}

function bindInvestigationEvents() {
  document.getElementById('btn-close-investigation').addEventListener('click', () => {
    document.getElementById('investigation-modal').classList.add('hidden');
    clearInvestigationHighlight();
  });

  document.getElementById('btn-inv-refresh').addEventListener('click', () => {
    getInvestigationController().load();
  });

  document.getElementById('investigation-version-select').addEventListener('change', (e) => {
    const v = e.target.value;
    if (v) getInvestigationController().switchToVersion(v);
  });

  document.getElementById('btn-inv-share').addEventListener('click', () => {
    const link = getInvestigationController().shareLink(window.location.origin + window.location.pathname);
    const el = document.getElementById('investigation-sharelink');
    el.textContent = link || '无可分享版本';
  });

  document.getElementById('btn-inv-export').addEventListener('click', () => {
    const payload = getInvestigationController().exportBundle();
    if (!payload) return;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.download = `investigation-${payload.version}.json`;
    a.href = URL.createObjectURL(blob);
    a.click();
    URL.revokeObjectURL(a.href);
  });

  document.getElementById('inv-import-file').addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        getInvestigationController().importBundle(JSON.parse(e.target.result));
      } catch (err) {
        const el = document.getElementById('investigation-error');
        el.textContent = '导入失败: ' + err.message;
        el.classList.remove('hidden');
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  });
}

function renderInvestigation(state) {
  const statusEl = document.getElementById('investigation-status');
  if (statusEl) statusEl.textContent = state.status;

  const pinnedEl = document.getElementById('investigation-pinned');
  if (pinnedEl) {
    if (state.pinnedVersion) {
      pinnedEl.textContent = '📌 ' + state.pinnedVersion.slice(0, 10);
      pinnedEl.classList.remove('hidden');
    } else {
      pinnedEl.classList.add('hidden');
    }
  }

  const errEl = document.getElementById('investigation-error');
  const emptyEl = document.getElementById('investigation-empty');
  errEl.classList.add('hidden');
  emptyEl.classList.add('hidden');

  if (state.status === 'error') {
    errEl.classList.remove('hidden');
    const e = state.error || {};
    errEl.textContent = e.kind === 'version-mismatch'
      ? `版本不一致：请求 ${e.requestedVersion || ''}，当前 ${e.currentVersion || ''}`
      : `加载失败 (${e.kind || 'error'}): ${e.message || ''}`;
    return; // never overwrite the existing view with a failed load
  }
  if (state.status === 'empty') {
    emptyEl.classList.remove('hidden');
  }

  const c = getInvestigationController();
  const view = c.buildViewModel();
  renderInvestigationVersionSelect(view, state);
  renderInvestigationComponents(view, state);
  renderInvestigationTimeline(c.getFocus(), state);
  renderInvestigationEvidence(view, state);
  applyInvestigationHighlight(view, state);
}

function renderInvestigationVersionSelect(view, state) {
  const sel = document.getElementById('investigation-version-select');
  if (!sel || !view) return;
  // The version list is just the known versions (current + pinned); the model
  // is the source of truth. We never fabricate versions on the client.
  const versions = [];
  if (view.version) versions.push(view.version);
  if (state.pinnedVersion && !versions.includes(state.pinnedVersion)) versions.push(state.pinnedVersion);
  sel.innerHTML = versions.map(v =>
    `<option value="${v}" ${v === view.version ? 'selected' : ''}>${v.slice(0, 12)}</option>`
  ).join('');
}

function renderInvestigationComponents(view, state) {
  const el = document.getElementById('investigation-component-list');
  if (!el) return;
  if (!view || view.components.length === 0) { el.innerHTML = '<div class="empty-state">无分量</div>'; return; }
  el.innerHTML = view.components.map(comp => {
    const active = state.selection.componentId === comp.id ? ' active' : '';
    return `<div class="inv-component${active}" data-component-id="${comp.id}">
      <span class="inv-comp-id">${comp.id}</span>
      <span class="toolbar-badge">${comp.size} 设备</span>
    </div>`;
  }).join('');
  el.querySelectorAll('.inv-component').forEach(node => {
    node.addEventListener('click', () => {
      getInvestigationController().selectComponent(node.dataset.componentId);
    });
  });
}

function renderInvestigationTimeline(focus, state) {
  const el = document.getElementById('investigation-timeline-list');
  const focusBadge = document.getElementById('investigation-focus');
  if (!el) return;
  if (focusBadge) {
    if (state.selection.componentId) {
      focusBadge.textContent = '聚焦 ' + state.selection.componentId;
      focusBadge.classList.remove('hidden');
    } else {
      focusBadge.classList.add('hidden');
    }
  }
  const items = focus ? focus.timeline : [];
  if (!items || items.length === 0) { el.innerHTML = '<div class="empty-state">无时间轴条目</div>'; return; }
  el.innerHTML = items.map(t => `
    <div class="inv-timeline-item lane-${t.lane}" data-key="${t.key}">
      <span class="inv-lane">${t.lane}</span>
      <span class="inv-kind">${t.kind}</span>
      <span class="inv-subject">${t.subjectId || ''}</span>
      <span class="inv-seq">${t.seq === null || t.seq === undefined ? '' : 'w' + t.seq}</span>
    </div>
  `).join('');
}

function renderInvestigationEvidence(view, state) {
  const el = document.getElementById('investigation-evidence-list');
  if (!el) return;
  if (!view) { el.innerHTML = ''; return; }
  let incidents = view.incidents;
  if (state.selection.componentId) {
    incidents = incidents.filter(i => i.componentId === state.selection.componentId);
  }
  if (incidents.length === 0) { el.innerHTML = '<div class="empty-state">无根因结果</div>'; return; }
  el.innerHTML = incidents.map(inc => {
    const rc = inc.rootCause;
    const evidence = rc && rc.evidencePath
      ? rc.evidencePath.map(f => `<li>${f.fact}${f.linkId ? ' · ' + f.linkId : ''}${f.deviceIds ? ' · ' + f.deviceIds.join(',') : ''}${f.downstream ? ' → ' + f.downstream.join(',') : ''}</li>`).join('')
      : '';
    const excluded = (inc.excluded || []).map(e => `<li>${e.candidateId}: ${e.reason}</li>`).join('');
    return `<div class="inv-incident conf-${inc.confidence}">
      <div class="inv-incident-head">
        <span class="inv-comp-id">${inc.componentId}</span>
        <span class="toolbar-badge">${inc.confidence}</span>
        ${rc ? `<span class="inv-root">根因: ${rc.subjectId}</span>` : '<span class="inv-root">根因: 未知</span>'}
      </div>
      ${rc ? `<div class="inv-impact">影响: ${rc.impactedDeviceIds.join(', ') || '—'}</div>` : ''}
      ${evidence ? `<ul class="inv-evidence">${evidence}</ul>` : ''}
      ${excluded ? `<div class="inv-excluded-title">排除候选:</div><ul class="inv-excluded">${excluded}</ul>` : ''}
    </div>`;
  }).join('');
}

function applyInvestigationHighlight(view, state) {
  clearInvestigationHighlight();
  if (!view) return;
  // Highlight bridges and isolated devices straight from the model output.
  const bridgeSet = new Set(view.bridges);
  const isolatedSet = new Set(view.isolatedDevices);
  const compId = state.selection.componentId;
  const compDeviceSet = compId
    ? new Set((view.components.find(c => c.id === compId) || {}).deviceIds || [])
    : null;

  if (typeof linkGroup !== 'undefined' && linkGroup) {
    linkGroup.selectAll('.link-line').classed('inv-bridge', d => bridgeSet.has(d.id));
  }
  if (typeof deviceGroup !== 'undefined' && deviceGroup) {
    deviceGroup.selectAll('.device-node')
      .classed('inv-isolated', d => isolatedSet.has(d.id))
      .classed('inv-focus', d => compDeviceSet ? compDeviceSet.has(d.id) : false);
  }
}

function clearInvestigationHighlight() {
  if (typeof linkGroup !== 'undefined' && linkGroup) {
    linkGroup.selectAll('.link-line').classed('inv-bridge', false);
  }
  if (typeof deviceGroup !== 'undefined' && deviceGroup) {
    deviceGroup.selectAll('.device-node').classed('inv-isolated', false).classed('inv-focus', false);
  }
}

function bindEvents() {
  document.getElementById('btn-trace-path').addEventListener('click', tracePath);
  document.getElementById('btn-clear-path').addEventListener('click', clearPath);

  document.getElementById('btn-export-png').addEventListener('click', exportPNG);
  document.getElementById('btn-export-csv').addEventListener('click', exportCSV);
  document.getElementById('btn-export-pdf').addEventListener('click', exportPDF);
  document.getElementById('btn-import-devices').addEventListener('click', openImportModal);
  document.getElementById('btn-snapshot').addEventListener('click', saveSnapshot);
  document.getElementById('btn-snapshots-list').addEventListener('click', showSnapshots);
  document.getElementById('btn-check-partitions').addEventListener('click', checkPartitions);
  document.getElementById('btn-investigation').addEventListener('click', openInvestigation);
  bindInvestigationEvents();

  document.getElementById('import-file').addEventListener('change', handleImportFile);
  document.getElementById('btn-import-cancel').addEventListener('click', () => {
    document.getElementById('import-modal').classList.add('hidden');
  });
  document.getElementById('btn-import-confirm').addEventListener('click', confirmImport);

  document.getElementById('btn-close-snapshots').addEventListener('click', () => {
    document.getElementById('snapshots-modal').classList.add('hidden');
  });

  document.getElementById('btn-close-traffic').addEventListener('click', () => {
    document.getElementById('traffic-modal').classList.add('hidden');
  });
  document.getElementById('traffic-range-select').addEventListener('change', loadTrafficData);

  document.getElementById('btn-layout').addEventListener('click', () => {
    topologyData.devices.forEach(d => { d.fx = null; d.fy = null; });
    simulation.alpha(1).restart();
  });

  document.getElementById('btn-zoom-fit').addEventListener('click', () => {
    const container = document.getElementById('topology-container');
    const width = container.clientWidth;
    const height = container.clientHeight;
    const bounds = g.node().getBBox();
    if (bounds.width === 0 || bounds.height === 0) return;
    const scale = Math.min(width / (bounds.width + 100), height / (bounds.height + 100)) * 0.9;
    const tx = width / 2 - (bounds.x + bounds.width / 2) * scale;
    const ty = height / 2 - (bounds.y + bounds.height / 2) * scale;
    svg.transition().duration(500).call(zoomBehavior.transform, d3.zoomIdentity.translate(tx, ty).scale(scale));
  });

  document.getElementById('chk-subnet').addEventListener('change', updateSubnetZones);
  document.getElementById('chk-partitions').addEventListener('change', async () => {
    if (document.getElementById('chk-partitions').checked) {
      await fetchPartitions();
    }
    updatePartitionZones();
  });

  document.getElementById('btn-alert-panel').addEventListener('click', () => {
    alertPanelOpen = !alertPanelOpen;
    document.getElementById('alert-panel').classList.toggle('hidden', !alertPanelOpen);
    if (alertPanelOpen) {
      fetchAlerts();
      loadAlertMonths();
    }
  });

  document.getElementById('btn-close-alerts').addEventListener('click', () => {
    alertPanelOpen = false;
    document.getElementById('alert-panel').classList.add('hidden');
  });

  document.getElementById('alert-severity-filter').addEventListener('change', fetchAlerts);

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
  });

  document.getElementById('btn-query-history').addEventListener('click', queryAlertHistory);

  document.getElementById('btn-confirm-break').addEventListener('click', async () => {
    if (linkBreakTarget) {
      await fetch(`${API_BASE}/links/${linkBreakTarget.id}/break`, { method: 'POST' });
      linkBreakTarget = null;
      document.getElementById('link-break-panel').classList.add('hidden');
      fetchTopology();
    }
  });

  document.getElementById('btn-cancel-break').addEventListener('click', () => {
    linkBreakTarget = null;
    document.getElementById('link-break-panel').classList.add('hidden');
  });

  document.getElementById('btn-save-device').addEventListener('click', saveDevice);
  document.getElementById('btn-cancel-edit').addEventListener('click', () => {
    document.getElementById('editing-modal').classList.add('hidden');
  });
  document.getElementById('btn-delete-device').addEventListener('click', deleteDevice);

  document.querySelectorAll('.modal').forEach(modal => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        modal.classList.add('hidden');
      }
    });
  });
}

async function init() {
  initSVG();
  await fetchTopology();
  initSimulation();
  initDragAndDrop();
  bindEvents();

  setInterval(async () => {
    await fetchTopology();
    if (alertPanelOpen) fetchAlerts();
  }, 10000);

  setTimeout(() => {
    document.getElementById('btn-zoom-fit').click();
  }, 500);
}

document.addEventListener('DOMContentLoaded', init);
