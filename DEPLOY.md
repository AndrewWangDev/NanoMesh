# NanoMesh self-hosting guide

Deploy NanoMesh in your own Cloudflare account and configure models, templates and inference endpoints in `/admin`.

---

## Table of Contents
- [1. Architecture & Ecosystem Positioning](#1-architecture--ecosystem-positioning)
- [2. Deploy on Cloudflare](#2-deploy-on-cloudflare)
- [3. Tri-Tier Compute Node Self-Hosting Manual](#3-tri-tier-compute-node-self-hosting-manual)
  - [3.1 Light Node (Browser WebGPU)](#31-light-node-browser-webgpu)
  - [3.2 Medium Node (Workers AI Edge)](#32-medium-node-workers-ai-edge)
  - [3.3 Heavy Node (Self-Hosted VPS / Commercial API)](#33-heavy-node-self-hosted-vps--commercial-api)
- [4. Admin Console & Linear Pipeline Orchestration](#4-admin-console--linear-pipeline-orchestration)
- [5. Local Development & Automated Test Suites](#5-local-development--automated-test-suites)

---

## 1. Architecture & Ecosystem Positioning

- **Browser** runs compatible models with WebGPU or Wasm on the user's device.
- **Workers AI** runs supported models through the Worker binding.
- **Remote endpoints** connect your own HTTPS inference gateway or a commercial provider using a supported adapter.

The Worker coordinates workflows. D1 stores workflow state and accounting records, and R2 stores uploaded and generated media. Costs depend on the configured services and usage.

---

## 2. Deploy on Cloudflare

### Prerequisites

- [Node.js 22.12.0 or later](https://nodejs.org/) and npm.
- A [Cloudflare account](https://dash.cloudflare.com/) with Workers, D1, R2 and Workers AI.
- A Turnstile widget for your site and a verified Resend sender for email verification.

### Step 1: Clone, install and sign in

```bash
git clone https://github.com/AndrewWangDev/NanoMesh.git
cd NanoMesh
npm ci
npx wrangler login
```

Use the Wrangler version installed from the lockfile.

---

### Step 2: Provision Cloudflare Edge Infrastructure
Run the following commands to provision a D1 SQLite database and an R2 object storage bucket:

```bash
# 1. Create the D1 database (recommended name: nanomesh-db)
npx wrangler d1 create nanomesh-db

# Record the output database_id from your terminal:
# [[d1_databases]]
# binding = "DB"
# database_name = "nanomesh-db"
# database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"

# 2. Create the R2 asset bucket (recommended name: nanomesh-assets)
npx wrangler r2 bucket create nanomesh-assets
```

---

### Step 3: Configure `wrangler.toml`
Use [`wrangler.toml.example`](wrangler.toml.example) as the starting configuration. Copy it to `wrangler.toml` with `cp wrangler.toml.example wrangler.toml` in Bash or `Copy-Item wrangler.toml.example wrangler.toml` in PowerShell. For an existing installation, merge the relevant settings into your configuration.

- Set the Worker name, D1 database name and ID, and R2 bucket name to match your resources. Keep the `DB`, `R2`, `AI` and `ASSETS` bindings and `run_worker_first = true`.
- Configure `TURNSTILE_SITE_KEY`, `RESEND_FROM_EMAIL`, `FRONTEND_URL`, and `R2_BUCKET_NAME` (must match `[[r2_buckets]].bucket_name` when customized, defaulting to `nanomesh-assets`, so S3 presigned upload/download URLs target the right bucket) for your site.
- For a custom-domain-only deployment, set `workers_dev = false` after binding the domain and review preview URLs separately.

### Billing recovery and daily maintenance schedules

- The sample enables both `*/15 * * * *` and `0 3 * * *`.
- `*/15 * * * *` reconciles stranded reservations, closes expired browser tail runs without reservations and retries up to 50 pending settlements. It leaves R2 untouched.
- `0 3 * * *` runs daily maintenance at 03:00 UTC. It also runs billing recovery and processes a bounded batch of deferred R2 deletion queues (including deleted-account prefix purges), clears expired verification codes, handshakes and stale counters, and sweeps orphaned `tmp/` objects older than 24 hours unless referenced by committed assets or active session locks.
- With all schedules disabled, a signed-in administrator can open **Gift Codes → Billing recovery** in `/admin` to inspect the queue and retry. The page sends `POST /api/admin/billing/retry` on the same origin. It runs the same billing recovery and returns counts and the age of the oldest pending settlement. A batch failure returns HTTP 503.

Check recent invocations in the Worker’s **Settings → Trigger Events → View events**. Set a log alert for `[BillingRetry] Pending settlements need attention` to detect item failures or a settlement pending for at least one hour. [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/#view-past-events)

---

### Step 4: Apply Database Migrations
Synchronize the schema and built-in roles and templates to the remote D1 database:

Review the pending migrations with `npx wrangler d1 migrations list nanomesh-db --remote`. Use the database name from your configuration.

```bash
npx wrangler d1 migrations apply nanomesh-db --remote
```

---

### Step 5: Configure Production Secrets
Inject sensitive keys securely via the Wrangler CLI (never commit plaintext secrets to Git):

```bash
# Strong password for the /admin dashboard (Required)
npx wrangler secret put ADMIN_PASSWORD

# JWT signing secret for user authentication and sessions (>= 32 random characters, Required)
npx wrangler secret put JWT_SECRET

# Only for short-lived JWT nodes without a node-specific secret
# npx wrangler secret put HEAVY_JWT_SECRET

# Cloudflare Turnstile secret key (Required)
npx wrangler secret put TURNSTILE_SECRET_KEY

# Resend API key for outbound verification emails (Required)
npx wrangler secret put RESEND_API_KEY

# Cloudflare Account ID and R2 S3 API credentials for asset uploads (Required)
# (Note: Supports both Cloudflare_Account_ID and uppercase CLOUDFLARE_ACCOUNT_ID)
npx wrangler secret put Cloudflare_Account_ID
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY

# Dedicated persistent data salt for gift card and tombstone hashes (>= 32 random characters, Required in production)
# (Important: Never reuse JWT_SECRET. An independent salt ensures that routine JWT key rotations do not invalidate stored gift cards or account deletion cooldowns. Legacy GIFT_CARD_SALT is still accepted as a fallback when PERSISTENT_DATA_SALT is unset.)
npx wrangler secret put PERSISTENT_DATA_SALT

# Optional: OAuth sign-in providers (configure callback URLs in each provider app as:
#   GitHub: ${FRONTEND_URL}/api/auth/callback/github
#   Google: ${FRONTEND_URL}/api/auth/callback/google)
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

---

### Step 6: Build and Deploy
```bash
npm run deploy
```
After deployment, open the configured Worker URL or custom domain.

---

### Step 7: (Recommended) Configure Cloudflare WAF Rate Limiting
The Worker rate-limits supported API operations. The following Cloudflare WAF settings are examples to adjust for your deployment.
- **Target Paths**: `/api/chat*` and `/api/auth/*`
- **Rate Limit**: Maximum 20 requests per 10 seconds per IP, triggering a Managed Challenge or block when exceeded.

---

## 3. Tri-Tier Compute Node Self-Hosting Manual

Navigate to `/admin` on your deployed site and sign in with the `ADMIN_PASSWORD` configured in Step 5 to access the centralized node registry.

Enable the models and templates your deployment will use, and verify that each required role has an eligible model. Configure each model's credit rate in the registry and account for any provider charges separately.

### 3.1 Light Node (Browser WebGPU)

1. In `/admin`, click **Add compute node** and select **Browser (WebGPU)** under **Compute tier**.
2. Set a unique NanoMesh model ID. For the endpoint, enter a Hugging Face model repository ID such as `onnx-community/SmolLM2-135M-Instruct-ONNX-GQA`.
3. Use a repository with the Transformers.js configuration, tokenizer or processor, and ONNX files required for the task. Set the model's actual input and output modalities and capability tags.
4. General browser models can specify a full 40-character Hugging Face commit SHA. The built-in Janus image-generation path uses the revision in [`local-image-generation.js`](public/local-image-generation.js).
5. Save and enable the model, then check its eligibility for the intended role.

The browser downloads uncached model files and runs inference locally. The Worker coordinates execution, continuation and result persistence. The separate model upload API serves files under `models/light/` via a public download URL. Browser node registration uses a Hugging Face repository ID. Before hosting weights, verify their redistribution terms in [NOTICE](NOTICE) and the upstream license.

---

### 3.2 Medium Node (Workers AI Edge)
The Worker calls models through its Workers AI binding. Check availability in the [Workers AI model catalog](https://developers.cloudflare.com/workers-ai/models/).
1. Click **Add compute node** and select **Edge (Cloudflare)** under **Compute tier**.
2. Set **API format** to **Cloudflare Workers AI**.
3. Enter a full model ID in **Endpoint**. Seed examples include `@cf/qwen/qwen2.5-coder-32b-instruct` for code and `@cf/openai/whisper` for transcription. Check the catalog, license and account availability before enabling a model.
4. Set **Authentication** to **None / internal**.
5. Set the model’s input and output modalities and capability tags, save it as active, and verify its eligibility for the intended role.

---

### 3.3 Heavy Node (Self-Hosted VPS / Commercial API)
Apply all migrations before creating accounts or accepting traffic. Migration `0039` disables the sample Heavy node and clears its endpoint on fresh installations. It preserves instances with users or run records and nodes with custom endpoints or credentials. Review existing endpoints when upgrading.

In `/admin`, choose **Add compute node** or edit the disabled example. Select **Dedicated / Cloud API**, supply an authorized HTTPS endpoint and check the API format, credentials, modalities and prices before activating. To replace a node, set **Node status** to **Disabled / awaiting credentials** and save. Keep the previous endpoint available until frozen runs finish.

#### Pattern A: Commercial Model APIs (e.g., Google AI Studio, DeepSeek)
1. **Protocol Adapter**:
   - For Google Gemini, select `Google AI Studio (Gemini REST)` and enter the explicit model URL `https://generativelanguage.googleapis.com/v1beta/models/<remote-model-name>` (or base `.../v1beta/models` only when `model_id` matches the exact remote Gemini model name). NanoMesh automatically appends `:generateContent` or `:streamGenerateContent?alt=sse` for the active execution mode and sends the API key via `x-goog-api-key`.
   - For DeepSeek / OpenAI-compatible APIs: Select `OpenAI-compatible (/v1/chat/completions)` with your provider's endpoint URL.
2. **Authentication Type**: Select `API key (Bearer / x-goog-api-key)`.
3. Enter your API key. The admin view masks the stored value.
4. Save the configuration to register the node as an execution target.

#### Pattern B: Private VPS / Dedicated GPU Server
If you operate an on-premises GPU workstation or cloud instance (running vLLM, Ollama, or FastAPI):
1. **Protocol Adapter**: Select `OpenAI-compatible (/v1/chat/completions)`.
2. **Endpoint URL**: Enter your server's public FQDN (e.g., `https://gpu.yourdomain.com/v1/chat/completions`).  
   *(Note: The built-in SSRF firewall strictly rejects loopback, RFC1918 private IPs, and cloud metadata endpoints).*
3. **Authentication Type**: Select `Short-lived JWT`.
4. **Credentials**: Enter the node-specific communication secret (or use the global `HEAVY_JWT_SECRET`).
5. NanoMesh sends a signed JWT in `Authorization: Bearer <token>`. The token expires after 60 seconds and contains a SHA-256 request-body digest and a unique `jti`. Configure your gateway to verify the signature, expiry and body digest, and to reject reused `jti` values within the token lifetime.

---

## 4. Admin Console & Linear Pipeline Orchestration

Access the `/admin` console to manage the **Competence Matrix and Pipeline Splicer**:

### 4.1 Competence Matrix Diagnostics

The matrix counts enabled models that match each role's modalities and capability tags. Two or more eligible models can provide standby candidates, one gives a single candidate, and zero requires a configuration change to enable templates that use the role. Use a test request to check endpoint availability. During execution, eligible standbys can run after a candidate fails or times out.

### 4.2 Linear Pipeline Splicer

Order distinct registered roles to create a template. The editor checks for a shared output and input modality between adjacent roles. Enabling a template also requires an eligible enabled model for each role. The template stores its inferred head and tail modalities. Arbitration checks the actual inputs and registry for each request.

---

## 5. Local Development & Automated Test Suites

### Local Worker setup

From the repository root, copy the sample to `wrangler.toml` if you do not already have a local configuration. Use `ENVIRONMENT = "development"` and set `FRONTEND_URL` to the local origin you intend to open, for example `http://localhost:8787`. Put local-only credentials such as `ADMIN_PASSWORD` and `JWT_SECRET` in `.dev.vars`. For account flows, use Turnstile test keys and configure an email sender if the flow requires it.

```bash
npx wrangler d1 migrations apply nanomesh-db --local
npm run dev
```

Use your configured database name. For the automated suites below, inference is simulated.

Run the local automated test suite before opening pull requests or deploying changes:

```bash
# Run unit, Worker integration, real in-memory SQLite, intent & asset-recall suites
npm test

# Run TypeScript static type check (source and test suites)
npm run typecheck
npm run typecheck:test

# Check code formatting, static lint rules and browser dependency advisories
npm run format:check
npm run lint
node scripts/check-browser-dependencies.mjs --advisories

# Start local Miniflare edge simulation server
npm run dev
```

### What each suite verifies

- `tests/unit_test.ts` checks model filtering, template eligibility, role selection, scoring, workbench UI helpers and cache signatures with controlled inputs.
- `tests/integration_test.ts` sends requests through the Worker with simulated D1, R2, AI and upstream responses. It exercises all nine browser/Edge/VPS head–tail combinations, browser handover, cloud resumption and SSE completion.
- `tests/sqlite_state_closure_test.ts` applies the repository migrations to an in-memory SQLite database. It exercises actual unique constraints, transactions, concurrent updates, billing retries, session ownership, security headers and frozen-plan continuation. R2 and inference are simulated.
- `tests/intent_test.ts`, `tests/recall_test.ts`, and `tests/intent_eval.ts --verify` verify Stage 0A historical asset recall ranking, Stage 0B/0C multi-turn intent arbitration rules, and offline replay integrity of recorded synthetic evaluation choices.

Before shipping changes to media handling or inference, record browser and live-node checks separately. The scheduling matrix tests dispatch and continuation; WebGPU model loading, PDF rendering, Workers AI inference and the VPS gateway each require their corresponding runtime.
