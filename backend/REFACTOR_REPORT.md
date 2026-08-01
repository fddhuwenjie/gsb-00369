# 网络拓扑分析链路重构报告

## 目标与约束

在**不改变现有 HTTP 路由与前端字段含义**的前提下，把图计算从 `server.js`、数据库访问和响应拼装中抽离为一个**纯图模型层**，并支持确定性增量分析、按稳定 ID 排序、版本化缓存、并发合并，以及修复 lockfile。

## 新增架构

纯图层位于 `backend/graph/`，**不含任何数据库访问或 HTTP 依赖**：

| 文件 | 职责 |
|------|------|
| [ordering.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/ordering.js) | 自然 ID 比较器（`dev-2` < `dev-10`）、稳定排序、规范化 JSON（键序无关） |
| [version.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/version.js) | 剔除易变时间戳的内容哈希版本、每节点结构签名 |
| [model.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/model.js) | 纯算法：连通分量、桥、割点、关键路径、最短路径、孤立设备、告警关联；全部按稳定 ID 排序，迭代实现（10k 节点不爆栈） |
| [diff.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/diff.js) | 两快照间确定性 change set，区分新增/删除/属性变化/状态变化/指标越阈，计算受影响分量 |
| [analyzer.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/analyzer.js) | 门面：按分量签名缓存、按版本+参数缓存结果、并发合并、增量分析 |

路由层（[server.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/server.js)）与存储层（[data.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/data.js)）**不再实现任何图算法**，仅调用图层。

## 路由 / 字段兼容性

- 现有路由 `POST /api/path/trace`、`GET /api/topology/partitions`、`GET /api/topology` 的响应结构与字段含义**保持不变**（`findPath` 返回 `{devices, links, found}`；分区返回 `{devices, size, deviceDetails}`）。
- `getTopology` 现按稳定 ID 排序输出，前端全部以 `id` 为键，字段含义不受影响。
- 新增**附加**路由 `GET /api/topology/analysis`（全量图分析），不影响既有接口。

## 确定性保证

- **相同数据库状态 → 相同版本与 JSON 顺序**：所有列表按稳定 ID 排序，版本为剔除时间戳后的规范化内容哈希。
- **采样时间变化但指标值未变 → 不产生结构变化**：版本与分量签名都只包含指标**值**，不含 `lastUpdate`/`lastChange` 等时间戳。
- **缓存是纯性能优化**：冷缓存、热缓存、纯 `model.analyze` 三者输出逐字节一致（测试与基准均验证）；进程重启后从数据库重建结果相同。

## 缓存与失效

- 结果缓存键 = `数据版本 + 分析参数`；同版本并发计算通过共享 Promise 合并（`analyzeAsync`）。
- 分量缓存键 = 分量内容签名；设备/链路写入仅失效**受影响分量**（`_invalidateForDevices`），未受影响分量签名保持热态。

## Lockfile 修复

`backend/package-lock.json` 原本引用 `tinyglobby → picomatch ^4.0.4` 却**缺少 `picomatch` 包条目**，导致 `npm ci` 失败（`Missing: picomatch@4.0.5 from lock file`）。已通过 `npm install --package-lock-only` 补齐（+13 行），现 `npm ci` 在前后端均成功。

## 测试

`node --test`，共 **31 项全部通过**（`backend/test/`）：

- 纯图单测：断链分区、桥（链 vs 环）、并行链路无桥、孤立设备、割点、关键路径、确定性最短路径、告警关联排序、版本稳定性、指标抖动、删除再新增、属性/状态区分、输入顺序无关。
- API 集成测试：拓扑读取确定性、分析版本稳定、路径查询、**断桥造成分区并恢复**、删除再新增一致性、缓存==冷重建。
- 规模测试：**10,000 节点稀疏图**分析完成且确定性成立。

## 性能与内存（Node v22，见 `bench/report.js`）

### 全量分析

| 节点 | 边 | 分量 | 全量分析 (ms) | 堆增量 (MB) |
|-----:|---:|-----:|--------------:|------------:|
| 100 | 99 | 1 | 2.4 | 1.8 |
| 1000 | 990 | 10 | 15.3 | 3.1 |
| 5000 | 4950 | 50 | 110.9 | 19.3 |
| 10000 | 9900 | 100 | 347.2 | 23.5 |

### 全量 vs 增量（10,000 节点，单分量变更）

| 操作 | 时间 (ms) | 重算分量数 |
|------|----------:|-----------:|
| 全量（冷） | 232.0 | 100 |
| 增量（热） | 218.9 | **1** |

增量**仅重算受影响分量** `["dev-1"]`。在此稀疏规模下墙钟提速仅约 1.06×——因为增量的 diff/签名步骤仍需对全图做一次哈希遍历，而每分量分析本身（Tarjan 求桥/割点）在稀疏图上开销较小；当单分量分析成本更高（稠密分量）时，跳过 99 个分量的收益会显著放大。此为如实测量结果。

### 一致性与确定性

| 检查 | 结果 |
|------|:----:|
| 缓存 == 冷重建 == 纯模型（100/1000/10000 节点） | ✅ |
| 相同 DB 状态 → 相同 JSON | ✅ |
| 仅采样时间变化 → 相同版本 | ✅ |

## 构建与测试运行结果

- `npm ci`（backend、frontend）：成功。
- `npm test`（backend）：**31/31 通过**。
- 前端静态服务冒烟：HTTP 200。

---

# 第二轮：时间窗口分析

在第一轮纯图模型与确定性 change set 之上，新增**确定性时间窗口分析**（[window.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/window.js)），复用已有的稳定设备/链路/分量 ID。

## 设计

- **逻辑序列而非墙钟**：每个样本携带整数 `seq`；窗口 `w` 覆盖 `seq ∈ [w·windowSize, (w+1)·windowSize)`。**不读取系统时间**，输出仅是 (样本序列, 参数) 的纯函数。
- **每链路状态机**在窗口内分类：`jitter`（瞬时抖动越阈）、`sustained-breach`（连续 ≥ `minSustain` 次越阈，或跨窗口延续的越阈）、`recovery`（越阈后回落）、`data-gap`（分量级，窗口内缺失 seq）。
- **跨窗口进位（carry）**：把「进入窗口时是否处于越阈 / 连续越阈计数 / 上一个 present seq」按窗口顺序串起来，是 seq 前缀的纯函数——因此跨窗口边界的持续越阈能被正确识别，且**与分批方式无关**。
- **仅重算受影响分量**：窗口签名 + 分量-窗口签名双层缓存；推进流时未变窗口/分量直接命中缓存。缓存是纯优化：冷分析器与热分析器输出逐字节一致。

## 确定性与批不变性（核心证明）

差分测试 `batch invariance: one-shot == per-sample == chunked` 证明：同一序列**一次性输入**、**逐样本输入**、**任意分块输入**、乃至**乱序到达**，最终 events（含 ID 与顺序）与 componentSummaries **逐字节相同**。事件 ID 为内容派生 `evt:w<窗口>:<类型>:<主体ID>`，全部按稳定 ID 排序。

## API（沿用第一轮字段兼容要求，纯新增）

- `GET /api/topology/windows`（可选 `?windowIndex=`）— 窗口列表 + 分量摘要
- `GET /api/topology/window-events`（可选 `?type=&componentId=&linkId=&windowIndex=`）— 事件查询，顺序稳定
- 既有路由与前端字段含义**零改动**（集成测试 `existing routes ... unchanged by the window feature` 校验）。
- 路由层仍不含任何图/窗口算法，只转发图层结果。

## 测试

`npm test` 共 **46 项全部通过**（第一轮 35 + 本轮 11）：

- 纯窗口单测：jitter / sustained-breach / recovery / data-gap 分类、跨窗口越阈、确定性、**批不变性（含乱序）**、增量只重算受影响分量、冷==热缓存、分量隔离、与系统时间无关。
- API 集成测试：`/windows`、`/window-events` 字段与确定性、既有路由兼容。

## 最终构建与测试

- `npm ci`（backend、frontend）：成功。
- `npm test`（backend）：**46/46 通过**。
- 新窗口端点 HTTP 冒烟：现存窗口 200、缺失窗口 404。

---

# 第三轮：告警根因关联与影响传播

在前两轮的结构 change set（[diff.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/diff.js)）与窗口事件（[window.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/window.js)）之上，新增**确定性根因关联 + 影响传播**：纯引擎 [rootcause.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/rootcause.js) + 有状态修订跟踪器 [incident.js](file:///Users/huwenjie/项目/gsb/gsb-00369/backend/graph/incident.js)。

## 评分依据（明确禁止仅按时间接近或告警数量）

候选根因按**固定优先级**打分排序：
1. **结构角色**（`component-split` 桥断裂分裂分量 > `device-cut` 设备切断 > `link-down` 冗余链路断 > `device-down` > `overload` 软证据）
2. **因果先后**（逻辑 seq 时间线上更早发生者 = 可能的因；这是因果序，不是时间接近）
3. **影响量级**（沿链路方向 source→target 传播，能解释的下游设备数）
4. **稳定 ID**（最终确定性 tiebreak）

## 输出

每个 incident 输出：可解释**证据路径**（`link-was-bridge` / `direction` / `component-split` / `observed-isolation` / `observed-partition` 等事实链）、**置信等级**（high / medium / low / **unknown**）、**影响集合**、以及**被排除候选**（每个带机读原因 `downstream-effect-of-root` 或 `weaker-structural-evidence`）。

- **缺证据即明确 unknown**：有当前症状但时间线无因果证据 → `confidence:'unknown'`, `rootCause:null`, `reason:'no-causal-evidence'`，绝不猜测。
- **仅当前有结构症状才算 open incident**：完全恢复后 incident 关闭（不靠时间线历史残留）。

## 有状态跟踪：恢复 / 迟到样本 / 修订

- 观测为逻辑 `{seq, snapshot}`（整数 seq，**绝不用墙钟**）。迟到 / 乱序样本按 seq 排序后重建时间线 → **最终 incident 集是样本集的纯函数，与到达顺序无关**。
- **仅重算受影响分量**：每 incident 按内容签名缓存；设备恢复或迟到样本落地时，只有签名变化的分量重算，其余命中缓存。冷跟踪器与热跟踪器输出逐字节一致。
- **修订只追加不覆盖**：每次 incident 变化追加 `{componentId, rev, seq, previousHash, hash, changeReason, incident}`，形成哈希链（`incident-opened` → `evidence-updated` → `incident-resolved`）。历史永不静默覆盖。

## API（沿用字段兼容要求，纯新增）

- `GET /api/topology/incidents`（可选 `?componentId=`，缺失返回 404）— 根因 incidents
- `GET /api/topology/incidents/revisions`（可选 `?componentId=`）— 追加式修订链
- 既有路由与前端字段含义**零改动**；路由层不含任何算法，只转发图层结果。

## 测试

`npm test` 共 **62 项全部通过**（前两轮 46 + 本轮 16）：

- 纯根因单测（13）：桥断裂、孤立设备、多故障并发（分属不同分量→独立 incident；同分量→最强结构因胜出、其余带原因排除）、结构排序**不受更早 overload 干扰**、缺证据→unknown、无症状→无 incident、证据顺序无关、迟到样本==顺序输入、恢复关闭 + 解决修订、修订追加不覆盖、重算作用域限定、冷==热缓存。
- API 集成测试（3）：`/incidents` 确定性 + 证据路径 + 影响集、`/incidents/revisions` 追加链、未知 component 返回 404。

## 最终构建与测试

- `npm ci`（backend、frontend）：成功。
- `npm test`（backend）：**62/62 通过**。
- 根因端点 HTTP 冒烟：桥断裂 incident（link-17，high，影响 dev-15）、修订链、未知 component 404。

---

# 第四轮：前端调查工作流

把前三轮的确定性拓扑、窗口事件与根因结果接入前端调查工作流。**前端只消费图模型输出，绝不重算桥/分量/根因。**

## 后端：原子版本化 bundle

- `data.js` 新增 `buildInvestigation(params)`：单次 `buildSnapshot()` 读取，组装 `{version, generatedFrom:'graph-model', params, analysis, windows, events, incidents, changeSet, alerts}`——所有 section 用**同一 version** 打戳，互相一致。`changeSet = diff(baseline, current)`，baseline 为本会话首个观测样本。
- 路由（纯新增）`GET /api/topology/investigation`：可选 `?version=` 固定版本；实时版本已推进时返回 **409 + currentVersion**，让客户端刷新而非把新版本混入旧固定视图。既有路由与字段零改动。

## 前端：DOM 无关的控制器 + UI

- [investigation.js](file:///Users/huwenjie/项目/gsb/gsb-00369/frontend/public/investigation.js) = `InvestigationController`（UMD：浏览器全局 + node module）。职责：
  - 状态机 idle/loading/ready/empty/error；
  - **版本固定 + 陈旧响应防护**：每次 load 递增 token，只有 token 最新**且**版本匹配的响应才应用 → 切换版本时新缓存结果永不混入旧视图（服务端 409 + 客户端二次校验双保险）；
  - 从 bundle 字段构建**联动时间轴**（change/event/alert/incident 四条 lane，全部按已有稳定 ID 关联 component↔changeSet↔alerts↔evidence），不跑任何图算法；
  - 分享链接（`?investigationVersion=`）、导出/再导入（自描述 envelope，版本一致性校验，导入不 fetch、不重算）。
- [app.js](file:///Users/huwenjie/项目/gsb/gsb-00369/frontend/public/app.js) 渲染层：调查面板（版本选择/刷新/分享/导出/导入 + 分量/时间轴/证据三栏），并用 bundle 里的 `bridges`/`isolatedDevices`/分量成员**直接**高亮 D3 画布（`.inv-bridge`/`.inv-isolated`/`.inv-focus`）。浏览器端 E2E 验证：面板渲染、版本填充、证据路径（`cut-isolates → dev-12,dev-13`）与排除候选正常，无 console 报错。

## 测试

- 前端交互测试 `frontend/test/investigation.controller.test.js`（**11 项**，`npm test` via node:test + 脚本化 mock fetch）：版本切换（陈旧响应被丢弃 / pin 不一致不覆盖 / 服务端返回异版本被拒）、迟到数据修订、空结果、加载失败（网络/HTTP500/409）、导出再导入往返、时间轴按 ID 联动、分享链接往返。
- 后端 API 测试新增（**3 项**）：`/investigation` bundle 形状 + 单版本一致 + 重复读字节一致、pin 命中 200、pin 陈旧 409。
- 全套：backend **65/65**、frontend **11/11** 通过。

## 最终构建与测试

- `npm ci`（backend、frontend）：成功。
- `npm test`：backend **65/65**、frontend **11/11** 通过。
- 浏览器 E2E 冒烟：调查面板端到端渲染，消费真实根因数据，无 console 错误。
