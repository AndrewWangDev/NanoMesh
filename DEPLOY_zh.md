# NanoMesh 自托管部署指南

在自己的 Cloudflare 账户中部署 NanoMesh，并在 `/admin` 配置模型、模板和推理端点。

---

## 目录
- [一、 架构设计与生态定位](#一-架构设计与生态定位)
- [二、 Cloudflare 部署](#二-cloudflare-部署)
- [三、 三级算力节点自托管实战手册](#三-三级算力节点自托管实战手册)
  - [1. 轻节点 (Light Node - Browser WebGPU)](#1-轻节点-light-node---browser-webgpu)
  - [2. 中节点 (Medium Node - Workers AI Edge)](#2-中节点-medium-node---workers-ai-edge)
  - [3. 重节点 (Heavy Node - 自备 VPS / 商业 API)](#3-重节点-heavy-node---自备-vps--商业-api)
- [四、 管理员后台与线性工作流编排](#四-管理员后台与线性工作流编排)
- [五、 本地开发与全量测试套件](#五-本地开发与全量测试套件)

---

## 一、 架构设计与生态定位

- **端侧浏览器**通过 WebGPU 或 Wasm 在用户设备上运行兼容模型。
- **边缘节点**通过 Worker 绑定调用 Workers AI。
- **远程节点**通过支持的协议接入自建 HTTPS 推理网关或商用 API。

Worker 协调工作流，D1 保存工作流状态和积分账本，R2 保存上传及生成的媒体。部署成本取决于实际配置和用量。

---

## 二、 Cloudflare 部署

### 前置环境

- [Node.js 22.12.0 或更新版本](https://nodejs.org/)及 npm。
- 可使用 Workers、D1、R2 和 Workers AI 的 [Cloudflare 账户](https://dash.cloudflare.com/)。
- 与站点对应的 Turnstile 组件，以及通过验证的 Resend 发信地址。

### Step 1: 克隆、安装依赖并登录

```bash
git clone https://github.com/AndrewWangDev/NanoMesh.git
cd NanoMesh
npm ci
npx wrangler login
```

下文使用锁文件安装的 Wrangler 版本。

---

### Step 2: 创建 Cloudflare 边缘基础设施资源
在终端中依次创建 D1 边缘数据库与 R2 对象存储存储桶：

```bash
# 1. 创建 D1 数据库 (名称推荐: nanomesh-db)
npx wrangler d1 create nanomesh-db

# 终端将输出类似如下信息，请记录下 database_id：
# [[d1_databases]]
# binding = "DB"
# database_name = "nanomesh-db"
# database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"

# 2. 创建 R2 资产存储桶 (名称推荐: nanomesh-assets)
npx wrangler r2 bucket create nanomesh-assets
```

---

### Step 3: 配置 `wrangler.toml`
以 [`wrangler.toml.example`](wrangler.toml.example) 为起点。Bash 使用 `cp wrangler.toml.example wrangler.toml`，PowerShell 使用 `Copy-Item wrangler.toml.example wrangler.toml`。已有部署时，可将相关设置合并到现有配置。

- 填入实际的 Worker 名称、D1 数据库名称和 ID、R2 存储桶名称。保留 `DB`、`R2`、`AI`、`ASSETS` 绑定及 `run_worker_first = true`。
- 按站点配置 `TURNSTILE_SITE_KEY`、`RESEND_FROM_EMAIL`、`FRONTEND_URL` 以及 `R2_BUCKET_NAME`（自定义存储桶名时必须与 `[[r2_buckets]].bucket_name` 保持一致，默认 `nanomesh-assets`，否则 R2 S3 预签名上传/下载会指向错误桶名）。
- 若仅通过自定义域名提供服务，绑定域名后设置 `workers_dev = false`，并单独检查预览地址。

### 结算恢复与每日维护定时任务

- 示例默认同时启用 `*/15 * * * *` 与 `0 3 * * *`。
- `*/15 * * * *` 处理滞留预占、终止占用过期且无预占的浏览器尾节点运行，并重试最多 50 条待结算记录。此任务不清理 R2。
- `0 3 * * *` 在每天 03:00 UTC 执行维护任务，同时执行结算恢复，按预算重试延迟 R2 删除队列（含已注销账号的前缀清理），清理过期验证码、交接记录和历史计数器，并回收 `tmp/` 中超过 24 小时且未被已提交资产或有效会话锁引用的孤儿对象。
- 所有定时任务关闭时，已登录的管理员可在 `/admin` 的「兑换码管理 → 积分结算恢复」查看积压并重试。页面从同源发送 `POST /api/admin/billing/retry`。该入口执行相同的结算恢复，并返回处理条数及最老待结算记录的等待时间。批次失败返回 HTTP 503。

在 Worker 的 **Settings → Trigger Events → View events** 查看最近的触发记录。可对 Worker 日志中的 `[BillingRetry] Pending settlements need attention` 配置告警，用于发现单笔恢复失败或等待至少一小时的待结算记录。[Cloudflare 定时任务文档](https://developers.cloudflare.com/workers/configuration/cron-triggers/#view-past-events)

---

### Step 4: 执行全量数据库迁移
将项目数据架构与内置独立岗位、流水线同步到远程 D1 数据库：

先用 `npx wrangler d1 migrations list nanomesh-db --remote` 查看待应用项，并将示例名称替换为配置中的数据库名称。

```bash
npx wrangler d1 migrations apply nanomesh-db --remote
```

---

### Step 5: 设置生产环境机密密钥 (Secrets)
通过 Wrangler CLI 向 Cloudflare 安全注入密钥（绝不要将密码提交到 Git）：

```bash
# 管理员控制台登录强密码 (必填)
npx wrangler secret put ADMIN_PASSWORD

# 用户身份认证与会话签发 JWT 密钥 (至少 32 字符随机串, 必填)
npx wrangler secret put JWT_SECRET

# 仅在短效 JWT 节点未配置独立密钥时需要全局密钥
# npx wrangler secret put HEAVY_JWT_SECRET

# Cloudflare Turnstile 密钥 (必填)
npx wrangler secret put TURNSTILE_SECRET_KEY

# Resend 邮件服务 API Key (用于发送邮箱注册验证码, 必填)
npx wrangler secret put RESEND_API_KEY

# Cloudflare 账户与 R2 S3 鉴权凭证 (用于轻节点模型上传与多模态素材传输, 必填)
# (注：系统已支持 Cloudflare_Account_ID 与全大写 CLOUDFLARE_ACCOUNT_ID 双向容错兼容)
npx wrangler secret put Cloudflare_Account_ID
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY

# 敏感数据持久化专用盐值 (用于礼品卡哈希与账号注销墓碑哈希派生，至少 32 字符随机串, 生产环境必填)
# (重要：切勿与 JWT_SECRET 复用！独立盐值可确保日常轮转 JWT 密钥时，现有兑换码和注销标记仍可继续识别。未配置 PERSISTENT_DATA_SALT 时仍兼容回退读取旧版 GIFT_CARD_SALT。)
npx wrangler secret put PERSISTENT_DATA_SALT

# 可选：OAuth 第三方登录凭据（在对应平台配置回调地址：
#   GitHub: ${FRONTEND_URL}/api/auth/callback/github
#   Google: ${FRONTEND_URL}/api/auth/callback/google）
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

---

### Step 6: 构建与一键部署
```bash
npm run deploy
```
部署后打开本次配置的 Worker 地址或自定义域名。

---

### Step 7: (推荐) 配置 Cloudflare WAF 全网全局频控 (Rate Limiting)
Worker 对部分 API 操作实施限流。需要额外的流量控制时，可在 Cloudflare 控制台配置 WAF，并按实际用量调整以下示例。
- **入口路径**：`/api/chat*` 及 `/api/auth/*`
- **限频规则**：限制同一 IP 每 10 秒不超过 20 次请求，超出时执行 Cloudflare 托管质询（Managed Challenge）或拦截。

---

## 三、 三级算力节点自托管实战手册

登录你的 NanoMesh 站点，访问 `/admin`（输入你在 Step 5 配置的 `ADMIN_PASSWORD`），进入统一节点治理面板。

启用部署所需的模型和模板，确认每个必需岗位都有胜任模型。在节点管理中配置模型的积分费率，并另行核对供应商费用。

### 1. 轻节点 (Light Node - Browser WebGPU)

1. 在 `/admin` 的「算力节点管理」点击「声明算力节点」，在「部署层级 (Target Layer)」选择「轻节点 (Browser / WebGPU)」。
2. 填写唯一的 NanoMesh 模型 ID。在端点栏填写 Hugging Face 模型仓库 ID，例如 `onnx-community/SmolLM2-135M-Instruct-ONNX-GQA`。
3. 选择包含任务所需 Transformers.js 配置、分词器或处理器及 ONNX 文件的仓库。按实际能力填写输入、输出模态和能力标签。
4. 通用浏览器模型可填写完整的 40 位 Hugging Face 提交 SHA。内置 Janus 文生图使用 [`local-image-generation.js`](public/local-image-generation.js) 固定的版本。
5. 保存并启用模型后，检查它是否出现在目标岗位的胜任模型列表。

浏览器下载尚未缓存的模型文件并在本地推理。Worker 协调执行、续接和结果保存。独立的模型上传接口可通过公开链接提供 `models/light/` 下的文件。浏览器节点注册使用 Hugging Face 仓库 ID。托管权重前请核对 [NOTICE](NOTICE) 和上游许可中的再分发条款。

---

### 2. 中节点 (Medium Node - Workers AI Edge)
Worker 通过 Workers AI 绑定调用模型。当前可用模型请查阅 [Workers AI 模型目录](https://developers.cloudflare.com/workers-ai/models/)。
1. 点击「声明算力节点」，在「部署层级」选择「中节点 (Edge / Cloudflare)」。
2. 在「协议格式」选择「Cloudflare Workers AI」。
3. 在「调用端点」填写完整模型 ID。例如种子配置中的 `@cf/qwen/qwen2.5-coder-32b-instruct`（代码）或 `@cf/openai/whisper`（转录）。部署时请核对目录、许可和账号可用性。
4. 在「鉴权模式」选择「无鉴权 / 内部调用 (none)」。
5. 填写模型的输入、输出模态和能力标签，保存为启用状态，再检查模型是否出现在目标岗位的胜任模型列表。

---

### 3. 重节点 (Heavy Node - 自备 VPS / 商业 API)
空库先执行全部迁移，再创建账号或开放服务。迁移 `0039` 会停用并清空新安装中预置重节点的地址。已有用户、运行记录或自定义地址、密钥的实例保留原配置，升级时请在「算力节点管理」核对端点。

使用外部模型时，在 `/admin` 选择「声明算力节点」或编辑停用的示例，选择「重节点 (Dedicated / Cloud API)」。填入你控制或授权的 HTTPS 地址，核对协议、凭据、模态和价格后再启用。替换前将旧节点的「节点状态」设为「停用下线」并保存。已冻结的运行保留原端点，待其结束后再关闭旧服务。

#### 形态 A：接入商业大模型 API（如 Google AI Studio / DeepSeek）
1. **接口协议格式**：
   - 接入 Google Gemini 时选择 `Google AI Studio (Gemini REST)`，填入显式模型地址 `https://generativelanguage.googleapis.com/v1beta/models/<远程模型名>`（仅当节点 `model_id` 与远程 Gemini 模型名完全一致时才可填写基础路径 `.../v1beta/models`）。NanoMesh 会按当前流式/非流式或生图模式自动规范追加 `:generateContent` 或 `:streamGenerateContent?alt=sse`，并仅通过 `x-goog-api-key` 发送密钥。
   - 若使用 DeepSeek / OpenAI 兼容接口：选择 `OpenAI 兼容协议 (/v1/chat/completions)`，终端地址填入如 `https://api.deepseek.com/v1/chat/completions`；
2. **鉴权方式**：选择 `静态 API Key (Bearer / x-goog-api-key)`；
3. 填入 API Key。管理页面查看节点时会遮罩已配置的密钥。
4. 保存后，该节点即可作为复杂任务的保底算力。

#### 形态 B：接入自家 VPS / 私网 GPU 服务器
若你拥有一台自建 GPU 服务器（例如装有 vLLM、Ollama 或 FastAPI 的云主机）：
1. **接口协议格式**：选择 `OpenAI 兼容协议 (/v1/chat/completions)`；
2. **终端调用地址**：填写你的 VPS 域名（如 `https://gpu.yourdomain.com/v1/chat/completions`）；
   *(注意：NanoMesh 内置 SSRF 防御守卫，禁止填写 `127.0.0.1` 或内网私有 IP)*
3. **鉴权方式**：选择 `防重放防篡改短效 JWT 凭据 (jwt_ephemeral)`；
4. **认证凭据**：填入该节点的私有通信密钥（或在 Step 5 配置全局 `HEAVY_JWT_SECRET`）；
5. NanoMesh 通过 `Authorization: Bearer <token>` 发送签名 JWT。令牌有效期为 60 秒，携带请求体的 SHA-256 摘要和唯一的 `jti`。接收网关负责校验签名、过期时间和请求体摘要，并在令牌有效期内拒绝重复使用的 `jti`。

---

## 四、 管理员后台与线性工作流编排

访问 `/admin` 控制台，进入 **“工序胜任度矩阵与流水线拼装”** 模块：

### 1. 岗位胜任度矩阵

矩阵统计输入输出模态和能力标签符合岗位要求的启用模型。两个或更多模型可提供备选，一个模型表示只有单个候选，零个模型时需先更新节点配置再启用依赖该岗位的模板。端点是否可用需通过实际请求验证。候选失败或超时后，可以尝试符合条件的备选模型。

### 2. 线性模板编排

管理员选择不同的已注册岗位并排序。保存时校验相邻岗位的输出与输入模态是否有交集。启用时，每个岗位还需要至少一个胜任的启用模型。模板记录推导出的头尾模态，每次请求由仲裁根据实际输入与注册表判断能否执行。

---

## 五、 本地开发与全量测试套件

### 本地 Worker 配置

若尚未配置，从仓库根目录复制示例为 `wrangler.toml`。设置 `ENVIRONMENT = "development"`，并将 `FRONTEND_URL` 填为实际打开的本地来源，例如 `http://localhost:8787`。`.dev.vars` 存放本地专用的 `ADMIN_PASSWORD`、`JWT_SECRET` 等密钥。测试账号流程时使用 Turnstile 测试凭据，并根据流程配置邮件发件人。

```bash
npx wrangler d1 migrations apply nanomesh-db --local
npm run dev
```

数据库名称以本地配置为准。下列自动化套件使用模拟推理。

在本地开发调试或提交 PR 之前，可运行本地全量自动化测试：

```bash
# 运行单元、Worker 集成、内存 SQLite、多轮意图与资产召回套件
npm test

# 运行 TypeScript 严格类型检查（源码与测试套件）
npm run typecheck
npm run typecheck:test

# 执行代码风格、静态规则与浏览器依赖安全公告检查
npm run format:check
npm run lint
node scripts/check-browser-dependencies.mjs --advisories

# 启动本地边缘仿真开发服务器
npm run dev
```

### 各套件验证什么

- `tests/unit_test.ts` 使用可控输入验证模型筛选、模板温饱规则、岗位选模、评分、工作台前端辅助逻辑和缓存签名。
- `tests/integration_test.ts` 通过 Worker 路由发起请求，模拟 D1、R2、AI 和上游响应，覆盖浏览器、Edge、VPS 作为首尾节点的九种组合，以及浏览器交接、云端续接和 SSE 完成。
- `tests/sqlite_state_closure_test.ts` 将仓库迁移应用到内存 SQLite，验证真实唯一约束、事务、并发更新、结算重试、会话占用、安全响应头和冻结计划续接。该套件使用模拟 R2 和推理。
- `tests/intent_test.ts`、`tests/recall_test.ts` 与 `tests/intent_eval.ts --verify` 分别验证 Stage 0A 历史资产召回排序、Stage 0B/0C 多轮意图仲裁规则，以及合成评测记录的离线回放一致性。

发布媒体处理或推理相关改动前，分别记录浏览器和真实节点的检查结果。调度矩阵验证指派和续接；WebGPU 模型加载、PDF 渲染、Workers AI 推理和 VPS 网关各自需要对应环境的实测。
