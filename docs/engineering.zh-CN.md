# NanoMesh 工程设计说明

[产品首页](../README_zh.md) · [English](engineering.md) · [部署指南](../DEPLOY_zh.md)

本文说明仓库中的实现。下方回归结果已在 [`599fbb0`](https://github.com/AndrewWangDev/NanoMesh/tree/599fbb02280583c2d4e824500a83cdba2256e6e4) 完成本地核验；分支实时状态见 [GitHub Actions CI](https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml)。各部署的启用模型和端点可用性由实际配置决定。

## 1. 请求协议与资产

浏览器构造 `UnifiedProtocolEnvelope`，携带会话、轮次、用户指令、资产清单、输出约束及输入长度估计。规范资产模态为 `text`、`image`、`audio`、`text_doc`，兼容的 `pdf` 在接口边界归一化。支持的文档在浏览器提取文本；需要持久化的媒体进入 R2。PDF 文本提取最多读取 40 页。提取结果过短时，浏览器可将最多前三页渲染为图片。

`DAGRole` 描述岗位的输入输出模态、按优先级排列的标签、可选原始媒体需求及补偿 Prompt；`DAGTemplate` 描述有序岗位序列；`ModelMetadata` 独立保存端点、模态、标签、上下文容量、评分、语义锚点、推理位置与适配器。浏览器模型 Revision 属于冻结模型身份。

参考 [`types.ts`](../src/orchestration/types.ts)、[`app.js`](../public/app.js)、[`local-runner.js`](../public/local-runner.js)。

## 2. 仲裁算法

![统一编排与三层算力](readme/architecture.svg)

**硬筛选：**启用状态、有效评分、输入上下文容量及浏览器推理开关共同约束模型；模板按岗位输入供给和用户媒体消费规则筛选。单节点模板要求物理媒体模态集合完全匹配，并单独校验文本供给。多岗位模板要求输入由用户或前序岗位提供。原始媒体的重复读取依赖显式需求与计划绑定。

**岗位胜任力：**岗位输入、输出集合均需得到模型支持；能力标签按优先级逐个尝试，而不是同时要求所有降级标签。当标签无匹配时，可按模态回退并注入补偿 Prompt。模板相关度及能力边界由 Workers AI 辅助判断，无法满足时返回 fast-fail 哨兵。

**模型评分：**Worker 通过 Workers AI 绑定调用 `@cf/baai/bge-m3` 生成用于语义评分的向量。未取得向量时，语义加分为零。实际运行公式为

$$
S = \mu_0 + 1.25\max(0,s-0.65) + 0.25\frac{R_m}{5} + 0.15F + A_{tier} + J_{session}
$$

| 项 | 实现 |
| :--- | :--- |
| $\mu_0$ | 通才先验：配置值或默认 0.25；专才为零 |
| $s$ | 与模型语义锚点的最大正余弦相似度 |
| $R_m$ | 评分函数使用的有效模型评分 |
| $F$ | 0–1 范围的上下文余量 |
| $A_{tier}$ | Browser +0.15，Edge +0.10，其他层 0 |
| $J_{session}$ | 基于会话及模型 ID 的确定性扰动，0–0.049 |

当前 `concurrency_penalty = 0`，不在评分中依赖全局实时连接计数。排序生成主候选和最多两个兼容备用；冻结计划保留模型及版本身份。算力层偏好并不等价于已经证明的成本或时延全局最优。

参考 [`subsistence.ts`](../src/orchestration/subsistence.ts)、[`competence.ts`](../src/orchestration/competence.ts)、[`scoring.ts`](../src/orchestration/scoring.ts)。

## 3. 执行与 SSE

管理员在模板中排序岗位。执行中可按受支持的模式并行处理资料、汇合结果，再交给后续岗位。浏览器推理通过续接或提交接口交回结果。

| 事件 | 用途 |
| :--- | :--- |
| `dag_plan` | 实际模板、节点拓扑、计划绑定资产 `bound_assets` 与模型分配 |
| `node_start` / `node_status` | 节点启动（携带认领输入 `claimed_inputs`）及执行中状态更新 |
| `node_failover` | 主候选失败或超时后的兼容备用模型接管 |
| `node_complete` | 节点完成身份、实际模型/缓存来源，以及确认后的实际输入输出（`actual_inputs`、`actual_outputs`） |
| `client_exec_request` / `dag_handover` | 将当前岗位及 `claimed_inputs` 交给浏览器推理 |
| `dag_resume` | 浏览器中间节点返回后的云端续接，可选携带服务端确认的 `completed_browser_node` |
| `text_chunk` / `asset_chunk` | 正文及媒体交付（`asset_chunk` 携带生产节点 `node_id` 及生命周期状态 `asset_status`：`local_uploaded` / `staging` / `committed`） |
| `billing_status` | 阶段积分预占或结算状态更新 |
| `clarification_required` | 多轮引用或分支存在歧义时请求用户澄清 |
| `dag_complete` | 当前服务端流结束。按负载字段判断安全拦截、能力不可达或需要澄清。`tail_requires_client_commit` 表示等待浏览器提交，`state_committed: false` 表示仍需确认结果或恢复提交。 |
| `dag_error` | 执行出错，按运行状态处理失败。 |
| `security_blocked` / `capability_unreachable` | 安全或能力边界 |

符合条件的低温文本执行可使用确定性节点缓存；生图绕过纯文本结果缓存。模型端点及 Revision 纳入冻结身份，避免不兼容版本复用。系统分开记录节点认领输入（`claimed_inputs`）与裁剪/执行确认后的实际输入输出（`actual_inputs`、`actual_outputs`），确保故障切换、缓存命中与长文档裁剪归因准确。

## 4. 多轮任务树

会话账本持久化资产、分支、提交、修订及权威成功摘要。在进入模板执行前，多轮意图仲裁依次经过三个阶段：

1. **Stage 0A — 历史资产召回（[`assetRecall.ts`](../src/orchestration/assetRecall.ts)）：**在单次有界同步请求中结合 `@cf/baai/bge-m3` 向量相似度、文件名/正文匹配与当前分支近期使用记录，通过倒数秩融合（RRF）排序候选资产。
2. **Stage 0B / 0C — 联合意图与资产复核（[`intent.ts`](../src/orchestration/intent.ts)、[`intentReview.ts`](../src/orchestration/intentReview.ts)）：**由 `@cf/cloudflare/clef-flash` 完成首轮操作、目标分支与资产绑定判断；当候选覆盖不足、存在歧义或置信边界偏低时，由 `@cf/cloudflare/clef-2` 复核或扩大候选，再按结果请求用户澄清（`clarification_required`）或回退至结构化 Llama 分类。

合成样例的离线评测记录保存在 [`tests/recall_results.md`](../tests/recall_results.md) 与 [`tests/intent_results.md`](../tests/intent_results.md)（用于开发回归对照，不作为线上准确率估计）。追问意图可选择：

| 意图 | 行为 |
| :--- | :--- |
| `ANCHOR_TAIL` | 基于当前成功产物继续 |
| `REBIND_ROOT` | 回溯当前分支所需原始媒体 |
| `CROSS_FUSION` | 融合新媒体和相关历史证据 |
| `DETACH_RESET` | 建立独立任务上下文 |
| `SWITCH_BRANCH` | 切换至历史分支 |

解析器决定本轮继承的分支摘要与资产。画布重新执行沿用冻结输入，新的追问继承最近成功状态。在浏览器工作台（[`workspace-view.js`](../public/workspace-view.js)、[`dag-edges.js`](../public/dag-edges.js)、[`history-dag.js`](../public/history-dag.js)、[`asset-inspector.js`](../public/asset-inspector.js)）中，切换至只读 Git 会话树、查看 DAG 箭头资产标记、按有界分页预览历史提交 DAG 或打开资产详情抽屉，均不改变当前分支、冻结重跑计划或输入草稿。

## 5. 状态恢复与交付

![断流后只读查询](readme/result-recovery.svg)

| 边界 | 设计 |
| :--- | :--- |
| 断流恢复 | 按所属会话/run ID（未收到计划时使用 client operation ID）查询正式结果。提交成功恢复正文、媒体及历史；查询失败保留待确认入口，不自动重新推理。Retry Save 复用恢复逻辑。 |
| 历史 | `(user_id, session_id, run_id)` 唯一；业务字段稳定比较，重试幂等；409 保留云端记录和本地冲突副本；游标分页保留早期历史。 |
| 历史限制 | 新会话上限 200；到上限仍可向已有会话追加。单轮记录上限为 512 KiB。收到 HTTP 413 时，客户端保留本地待提交记录和现有历史。 |
| 图片 | 图片候选必须交付有效媒体。校验内容、登记 STAGING、写入 R2、发布媒体；失败可以按既有规则切换兼容备用，主动取消不再尝试备用。 |
| 图片时限 | 首响应及闲置 45 秒、单服务端图片候选共享总时限 90 秒（包含发布）、解码图片最多 15 MiB。迟到写入不进入正式结果；这些是预算参数，不是实际性能 SLA。 |
| 结算 | 预占及阶段结算幂等；独立结算 Cron 或同源管理员动作每批重试最多 50 条待结算；队列状态查询不执行恢复，结算不清理附件。 |

参考 [`session.ts`](../src/api/session.ts)、[`history.ts`](../src/api/history.ts)、[`dispatcher.ts`](../src/orchestration/dispatcher.ts)、[`admin.ts`](../src/api/admin.ts)。

## 6. 安全与运维边界

- 服务端鉴权与资源归属校验保护会话和资产接口；历史请求携带账号围栏（`X-History-Account`），退出或切换账号时前端会清理并隔离本地会话状态。
- 带鉴权 Cookie 的写请求统一经过 CSRF 来源与 Fetch Metadata 校验（`Origin`、`Sec-Fetch-Site`、`Referer`），来源信息缺失或不匹配时拒绝请求，同时保持纯非浏览器 Bearer 客户端兼容；非 multipart 写接口强制精确校验 JSON `Content-Type`。
- Markdown 渲染使用 DOMPurify 3.5.1（本基线）清洗并在不可用时回退至转义文本，限制不可信内容的外部图片解析与内联样式外链加载。主站和管理端采用严格脚本 CSP（不含 `'unsafe-inline'`），HTML 响应统一附加 `Cache-Control: no-transform`（保留原有缓存指令）以防边缘改写注入内联脚本。浏览器依赖清单与安全公告校验在 CI 中自动执行。
- 浏览器推理在用户设备上执行。任务编排、续接和会话保存仍需连接 Worker，未缓存的模型文件从配置的来源下载。远程推理按岗位调用所选供应商。可用模型和单次运行的积分消耗由部署启用的模型及其费率决定。[部署指南](../DEPLOY_zh.md)
- 隔离实例内的限流不是全局同步配额。积分结算定时任务（`*/15 * * * *`，不调用 R2）与每日维护任务（`0 3 * * *`，处理延迟 R2 删除队列、过期令牌/计数器及超过 24 小时的 `tmp/` 孤儿对象）职责分离，示例配置 `wrangler.toml.example` 默认同时启用；若不希望自动清理 R2，可仅保留结算恢复计划。

## 7. 测试证据

在仓库根目录执行 `npm test`、`npm run typecheck:all`、`npm run lint`、`npm run format:check` 与 `node scripts/check-browser-dependencies.mjs --advisories`。其中 `npm test` 顺序运行 6 组脚本：`tests/unit_test.ts`（核心编排与浏览器 VM 流程）、`tests/integration_test.ts`（模拟 Worker 依赖与九种端/边/云算力组合）、`tests/sqlite_state_closure_test.ts`（真实内存 SQLite 迁移与状态契约，模拟 R2/推理）、`tests/intent_test.ts`（多轮意图仲裁规则）、`tests/recall_test.ts`（Stage 0A 召回排序）及 `tests/intent_eval.ts --verify`（Stage 0B/0C 离线回放核验）。在 `599fbb0` 基线的本地门禁中，37 个单元套件、30 个集成场景、40 份迁移、3 组意图/召回套件、20 项浏览器依赖与静态/安全门禁全部通过；持续集成状态见 [GitHub Actions CI](https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml)。生产吞吐量、延迟、硬件兼容性和真实模型流程需要在对应环境中实测验证。

历史版本中的协议示例可从[原中文 README](https://github.com/AndrewWangDev/NanoMesh/blob/ea6936c41a8701d75eb64e1118346ddf25ce8ba8/README_zh.md)查阅。以当前源码和本说明为准，不将历史设计指标视作实际保证。
