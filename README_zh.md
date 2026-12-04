<div align="center">
  <img src="docs/readme/hero.svg" alt="NanoMesh — 一套工作流，三层算力" width="100%" />
  <p><strong>面向端侧、边缘与云端的多模态 AI 编排引擎。</strong></p>
  <p>
    <a href="https://nano.andrewwangdev.com"><strong>在线工作台</strong></a> ·
    <a href="#产品界面">产品界面</a> ·
    <a href="#系统架构">系统架构</a> ·
    <a href="DEPLOY_zh.md">私有部署</a> ·
    <a href="README.md">English</a>
  </p>
  <a href="https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml"><img alt="CI Quality Gate" src="https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml/badge.svg?branch=master" /></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" /></a>
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/edge-Cloudflare_Workers-F38020?style=flat-square&amp;logo=cloudflare&amp;logoColor=white" />
  <img alt="WebGPU and Wasm" src="https://img.shields.io/badge/runtime-WebGPU_%2F_Wasm-7774d8?style=flat-square" />
</div>

NanoMesh 是一套支持自主部署的 AI 工作台与编排引擎。用户提供自然语言任务及图像、文档或音频，系统选择满足输入约束的工作流，将各个功能岗位映射到合适的模型，并在可视化画布中流式展示执行过程。岗位、模板与模型端点独立注册，使兼容模型可以替换，而无须重新设计整条管线。

系统统一协调**浏览器本地推理、Cloudflare Workers AI 与远程模型 API**，结合持久化的多轮任务状态。目标不是让所有任务都经过同一个模型，而是让适当的算力承担适当的工作。

## 产品界面

[![NanoMesh 对话与实时执行画布](docs/images/CN_Picture_Chat.png)](https://nano.andrewwangdev.com)

*仓库中已有的真实产品截图：对话、工作流、节点执行状态与模型选择。访问在线工作台查看当前部署版本。*

<details>
<summary>查看工作台首页</summary>

![NanoMesh 工作台首页](docs/images/CN_Picture_MainPage.png)

</details>

## 核心能力

| 能力 | 带来的价值 |
| :--- | :--- |
| **岗位与模型解耦** | 以输入输出模态和有序能力标签定义岗位，运行时解析可用模型，不在模板中写死端点。 |
| **异构算力调度** | 在兼容条件下使用 WebGPU/Wasm、Workers AI 或远程推理端点。 |
| **可视化执行计划** | 查看实际模板、模型、节点进度与结果，可改选模板、切换兼容模型或微调岗位提示词，以冻结的本轮输入重新执行。 |
| **多模态编排** | 注册感知、分析、综合输出及生图岗位；在浏览器预处理支持的文档。 |
| **多轮任务树** | 续接上一轮结果、回溯原始媒体、融合新证据或切换任务分支，不盲目透传整个对话。 |
| **可恢复的交付流程** | 断流按运行 ID 确认正式结果、幂等保存历史、限制图片候选时限并支持待结算恢复。 |

## 系统架构

![NanoMesh 单编排引擎与三层异构算力](docs/readme/architecture.svg)

| 算力层 | 运行时 | 典型用途 |
| :--- | :--- | :--- |
| **端侧 Browser** | WebGPU / Wasm、Transformers.js | 兼容的轻量文本或多模态模型，通过浏览器交接协议返回执行结果。 |
| **边缘 Edge** | Cloudflare Workers AI | 原生模型推理、感知、向量嵌入与路由分类。 |
| **云端 Cloud / VPS** | OpenAI 兼容协议或 Google AI 适配器 | 远程综合生成及其他已注册的专用任务。 |

Worker 负责统一编排。D1 保存模板、运行状态、修订、历史、缓存与计费记录；R2 保存上传及生成资产。浏览器推理由交接与续接协议协调，不作为独立公开推理服务暴露。

### 模型仲裁流程

1. **筛选：**校验启用状态、上下文容量和输入模态，选择兼容模板。
2. **岗位解析：**输入输出模态匹配、有序能力标签及既定降级策略。
3. **评分：**语义锚点、评分、上下文余量、算力层偏好和确定性会话扰动。
4. **执行：**冻结主候选及兼容备用模型，流式反馈执行过程，提交权威结果。

具体使用哪一层由岗位能力和实际配置决定，不要求任意一项任务都依次经过三层算力。

[阅读工程设计说明 →](docs/engineering.zh-CN.md)

## 快速体验

打开[在线工作台](https://nano.andrewwangdev.com)登录，使用自制、不含敏感信息的素材。以下是工作流示例，实际计划取决于部署中已启用的岗位、模板和模型。

| 场景 | 示例任务 | 观察重点 |
| :--- | :--- | :--- |
| 文档分析 | 上传短 PDF：提取关键事实并列出三条行动项。 | 浏览器解析、实际岗位序列、结果。 |
| 图像理解 | 上传示意图：描述组成部件及其关系。 | 原始媒体消费与视觉模型。 |
| 图片生成 | 生成一张简洁的模块化 AI 系统插图。 | 生图岗位、正式图片、刷新回读。 |
| 输入框追问 | 保留事实，将上一轮结果改成三列表格。 | 新对话轮次继承最新成功摘要。 |

在画布中查看实际模型及算力层；刷新会话验证保存的正文与媒体。自部署用户可通过 `/admin` 管理算力节点、岗位胜任力矩阵和有序工作流模板。

## 可恢复的执行状态机

![断流、结果查询、恢复与待确认状态](docs/readme/result-recovery.svg)

- **运行标识：**历史按运行追加，重传幂等；内容冲突保留云端与本地副本。
- **结果确认：**无成功终止事件的 SSE 不直接视为完成，按运行 ID 查询正式结果；待确认保持恢复入口，不自动重推理。
- **媒体交付：**生图绕过纯文本结果缓存；验证、暂存、发布受同一候选生命周期约束，迟到结果不会进入正式产物。
- **结算恢复：**独立结算定时任务或同源管理员操作处理积压，不触发附件清理。

## 自主部署

**环境：**Node.js 22.12+，Cloudflare Workers、D1、R2、Workers AI，以及部署指南中列出的认证、邮件和存储配置。

```bash
git clone https://github.com/AndrewWangDev/NanoMesh.git
cd NanoMesh
npm ci
cp wrangler.toml.example wrangler.toml
```

按照[部署指南](DEPLOY_zh.md)创建资源、更新绑定、配置密钥并应用完整的 D1 迁移。在仓库根目录执行：

```bash
npm run dev
npm run deploy
```

示例配置每 15 分钟恢复待结算任务。每日附件清理是独立的维护任务，开启前请核对保留策略；全部 Cron 关闭时，可通过管理员积分结算恢复面板处理积压。

## 工程验证

```bash
npm test
npm run typecheck:all
npm run lint
npm run format:check
```

| 最近一次已验证的代码基线 | 结果 |
| :--- | :--- |
| 单元测试套件 | 27 / 27 |
| Worker 集成场景 | 28 / 28 |
| SQLite 真实 D1 迁移 | 39 份成功应用 |
| 浏览器依赖清单 | 15 项验证通过 |
| 类型、Lint、格式与依赖安全门禁 | 通过 |

[2026-12-04 · `ea6936c4` 的 CI 记录](https://github.com/AndrewWangDev/NanoMesh/actions/runs/47271788746)。集成测试使用外部算力和存储替身；数量是工程回归证据，不是生产吞吐量或延迟基准。

| 源码入口 | 文件 |
| :--- | :--- |
| 模型仲裁与岗位能力 | [`src/orchestration/`](src/orchestration/) |
| 权威状态与运行恢复 | [`src/api/session.ts`](src/api/session.ts) |
| 按运行保存历史 | [`src/api/history.ts`](src/api/history.ts) |
| 浏览器执行与画布 | [`public/app.js`](public/app.js) · [`public/local-runner.js`](public/local-runner.js) |
| 测试 | [`tests/`](tests/) |

**能力边界：**当前是有序多阶段工作流和受支持的并行执行模式，而非任意拓扑的通用 DAG 构造器。本地推理也不意味着整套系统离线；模型下载、编排、持久化与远程任务仍可能使用网络。实际可用模型、能力和费用由部署配置决定。

## 开源协议

[MIT](LICENSE) · [第三方模型及依赖声明](NOTICE)。模型和供应商服务遵循各自的许可证及服务条款；NanoMesh 提供编排能力，并不授予第三方模型权重或服务的使用许可。

Built by [Andrew Wang Dev](https://andrewwangdev.com).
