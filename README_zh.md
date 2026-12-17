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

NanoMesh 是一套支持自主部署的 AI 工作台与编排引擎。输入任务指令并按需附上图像、文档或音频，系统会选择兼容的工作流，为各岗位分配合适的模型，并在画布上实时展示执行进度。同一工作流可以替换使用满足岗位要求的模型。

系统统一调度**浏览器本地推理、Cloudflare Workers AI 与远程模型 API**，并持续保存多轮任务状态。专用模型协作完成感知、推理与综合生成。

## 产品界面

[![NanoMesh 对话与实时执行画布](docs/images/CN_Picture_Chat.png)](https://nano.andrewwangdev.com)

*实时查看工作流和模型执行过程。*

<details>
<summary>查看工作台首页</summary>

![NanoMesh 工作台首页](docs/images/CN_Picture_MainPage.png)

</details>

## 核心能力

| 能力 | 带来的价值 |
| :--- | :--- |
| **岗位与模型解耦** | 以输入输出模态和有序能力标签定义岗位，运行时为各岗位选择兼容模型。 |
| **异构算力调度** | 在兼容条件下使用 WebGPU/Wasm、Workers AI 或远程推理端点。 |
| **可视化执行计划** | 查看实际模板、模型、DAG 箭头资产流向、节点输入输出明细、只读 Git 会话树、历史提交 DAG 与资产详情；可改选模板、切换兼容模型或微调岗位提示词，以冻结的本轮输入重新执行。 |
| **多模态编排** | 支持有序多阶段工作流和并行执行，可组合媒体感知、文本分析和图片生成，也可在浏览器解析支持的文档。 |
| **多轮任务树** | 按当前任务选取相关历史结果与媒体，支持续接结果、回溯原始素材、融合新证据和切换任务分支。 |
| **可恢复的交付流程** | 支持恢复中断的结果，并在重新打开会话时查看已保存的历史。 |

## 系统架构

![NanoMesh 单编排引擎与三层异构算力](docs/readme/architecture.svg)

| 算力层 | 运行时 | 典型用途 |
| :--- | :--- | :--- |
| **端侧 Browser** | WebGPU / Wasm、Transformers.js | 兼容的轻量文本或多模态模型，通过浏览器交接协议返回执行结果。 |
| **边缘 Edge** | Cloudflare Workers AI | 原生模型推理、感知、向量嵌入与路由分类。 |
| **云端 Cloud / VPS** | OpenAI 兼容协议或 Google AI 适配器 | 远程综合生成及其他已注册的专用任务。 |

Worker 负责统一编排。D1 保存模板、运行状态、修订、历史、缓存与计费记录。R2 保存上传及生成资产。浏览器通过交接与续接协议参与工作流执行。

### 模型仲裁流程

1. **筛选：**校验启用状态、上下文容量和输入模态，选择兼容模板。
2. **岗位解析：**输入输出模态匹配、有序能力标签及既定降级策略。
3. **评分：**语义锚点、评分、上下文余量、算力层偏好和确定性会话扰动。
4. **执行：**冻结主候选及兼容备用模型，流式反馈执行过程，提交权威结果。

每条工作流按岗位需求和模型可用性选择算力层。

[阅读工程设计说明 →](docs/engineering.zh-CN.md)

## 快速体验

登录[在线工作台](https://nano.andrewwangdev.com)，试试下面的指令。上传时请使用不含敏感信息的文件。自主部署后，可用自己配置的模型和模板体验这些工作流。

| 场景 | 示例指令 |
| :--- | :--- |
| 文档分析 | 上传 PDF，输入「提取关键事实并列出三条行动项」。 |
| 图像理解 | 上传示意图，输入「描述图中的组成部件及其关系」。 |
| 图片生成 | 「生成一张简洁的模块化 AI 系统插图」。 |
| 对话追问 | 「把刚才的回答整理成三列表格，保留关键事实」。 |

在画布上查看工作流进度和正在运行的模型。要调整同一轮结果，可在画布中改选模板、模型或修改岗位提示词。要继续对话，直接在输入框追问。

## 执行恢复与结果交付

- 执行中断后可恢复，自动核对并补回已提交的结果。
- 媒体通过校验后交付，超时或失败时可切换到兼容的备用模型。
- 积分结算支持幂等重试和自动恢复。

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

## 工程验证

```bash
npm test                                                # 单元、Worker 集成、内存 SQLite、多轮意图与资产召回套件
npm run typecheck:all
npm run lint
npm run format:check
node scripts/check-browser-dependencies.mjs --advisories
```

| 最近一次已验证基线（`599fbb0`，本地门禁） | 结果 |
| :--- | :--- |
| 单元测试套件 | 37 / 37 |
| Worker 集成场景 | 30 / 30 |
| SQLite 真实 D1 迁移 | 40 份成功应用 |
| 多轮意图与资产召回套件 | 通过（意图单元、召回对照与离线回放核验） |
| 浏览器依赖清单 | 20 项验证通过 |
| 类型、Lint、格式与依赖安全门禁 | 通过 |

分支实时状态：[GitHub Actions CI Quality Gate](https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml)

| 源码入口 | 文件 |
| :--- | :--- |
| 模型仲裁、意图解析与岗位能力 | [`src/orchestration/`](src/orchestration/) |
| 权威状态与运行恢复 | [`src/api/session.ts`](src/api/session.ts) |
| 按运行保存历史 | [`src/api/history.ts`](src/api/history.ts) |
| 浏览器执行与工作台视图 | [`public/app.js`](public/app.js) · [`public/local-runner.js`](public/local-runner.js) · [`public/workspace-view.js`](public/workspace-view.js) · [`public/dag-edges.js`](public/dag-edges.js) · [`public/history-dag.js`](public/history-dag.js) · [`public/asset-inspector.js`](public/asset-inspector.js) |
| 测试 | [`tests/`](tests/) |

## 开源协议与社区

[MIT](LICENSE) · [第三方模型及依赖声明](NOTICE) · [贡献指南](.github/CONTRIBUTING.md) · [安全策略](.github/SECURITY.md)。第三方模型和服务遵循各自的许可证及服务条款。

Built by [Andrew Wang Dev](https://andrewwangdev.com).
