# NanoMesh 工程设计说明

[产品首页](../README_zh.md) · [English](engineering.md) · [部署指南](../DEPLOY_zh.md)

本文说明仓库中的实现。下方回归结果对应 [`726a13bd`](https://github.com/AndrewWangDev/NanoMesh/tree/726a13bd39b6da3624454bcb0752994ca89ad845)。各部署的启用模型和端点可用性由实际配置决定。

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
| `dag_plan` | 实际模板、节点拓扑与模型分配 |
| `node_start` / `node_complete` | 节点进度、实际模型与完成状态 |
| `client_exec_request` | 将当前岗位交给浏览器推理 |
| `text_chunk` / `asset_chunk` | 正文及媒体交付 |
| `dag_complete` | 当前服务端流结束。按负载字段判断安全拦截、能力不可达或需要澄清。`tail_requires_client_commit` 表示等待浏览器提交，`state_committed: false` 表示仍需确认结果或恢复提交。 |
| `dag_error` | 执行出错，按运行状态处理失败。 |
| `security_blocked` / `capability_unreachable` | 安全或能力边界 |

符合条件的低温文本执行可使用确定性节点缓存；生图绕过纯文本结果缓存。模型端点及 Revision 纳入冻结身份，避免不兼容版本复用。

## 4. 多轮任务树

| 意图 | 行为 |
| :--- | :--- |
| `ANCHOR_TAIL` | 基于当前成功产物继续 |
| `REBIND_ROOT` | 回溯当前分支所需原始媒体 |
| `CROSS_FUSION` | 融合新媒体和相关历史证据 |
| `DETACH_RESET` | 建立独立任务上下文 |
| `SWITCH_BRANCH` | 切换至历史分支 |

会话账本持久化资产、分支、提交、修订及权威成功摘要。画布重新执行沿用冻结输入，新的追问继承最近成功状态。浏览旧历史时维持当前会话状态。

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

服务器鉴权与资源归属检查保护会话和资产接口。历史 API 包含账号围栏，但不承诺跨账号切换后的所有旧标签页内存状态均完全隔离。Markdown 使用 DOMPurify 3.5.1（本基线）清洗，不可用时回退至转义文本。主站采用限制脚本执行的 CSP。隔离实例内的限流也不是全局同步配额。结算定时任务独立于附件清理，运维须明确配置其保留策略。

浏览器推理在用户设备上执行。任务编排、续接和会话保存仍需连接 Worker，未缓存的模型文件从配置的来源下载。远程推理按岗位调用所选供应商。可用模型和单次运行的积分消耗由部署启用的模型及其费率决定。 [部署指南](../DEPLOY_zh.md)

## 7. 测试证据

`npm test` 执行单元测试、模拟 Worker 集成测试和内存 SQLite 状态测试。[CI 记录](https://github.com/AndrewWangDev/NanoMesh/actions/runs/47332644109) 显示 27 个单元套件、28 个集成场景、39 份迁移以及依赖和静态检查均通过。九种算力组合使用模拟依赖。生产吞吐量、延迟、硬件兼容性和真实模型流程需要在对应环境中验证。

历史版本中的协议示例可从[原中文 README](https://github.com/AndrewWangDev/NanoMesh/blob/ea6936c41a8701d75eb64e1118346ddf25ce8ba8/README_zh.md)查阅。以当前源码和本说明为准，不将历史设计指标视作实际保证。
