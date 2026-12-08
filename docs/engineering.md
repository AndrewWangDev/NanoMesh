# NanoMesh engineering notes

[Product overview](../README.md) · [中文工程说明](engineering.zh-CN.md) · [Deployment](../DEPLOY.md)

These notes describe the repository implementation. The regression evidence below is tied to [`726a13bd`](https://github.com/AndrewWangDev/NanoMesh/tree/726a13bd39b6da3624454bcb0752994ca89ad845). Active models and endpoint availability depend on each deployment.

## 1. Request and asset model

The browser assembles a `UnifiedProtocolEnvelope` carrying the session identifier, round index, instruction, asset manifest, output constraints and estimated input length. Supported canonical asset modalities are `text`, `image`, `audio` and `text_doc`; legacy `pdf` is normalized at the API boundary. Browser document parsing can provide extracted text, while media requiring durable storage uses R2. PDF text extraction reads up to 40 pages. If the resulting text is too short, the browser can render up to the first three pages as images.

A registered `DAGRole` defines the role identifier, input/output modalities, ordered requisition tags, optional original-media requirement and compensation prompts. A `DAGTemplate` carries an ordered role sequence and status. `ModelMetadata` holds provider, endpoint, input/output types, tags, context capacity, rating, scenario anchors, inference target and adapter configuration. The browser model revision is part of the frozen model identity.

Source: [`types.ts`](../src/orchestration/types.ts), [`public/app.js`](../public/app.js), [`public/local-runner.js`](../public/local-runner.js).

## 2. Routing and model arbitration

![Orchestration engine and runtime tiers](readme/architecture.svg)

**Hard filtering.** `hardFilterModels` excludes inactive models, models below the effective rating threshold, models with insufficient estimated context capacity, and browser models when browser inference is disabled. Template filtering checks the input supply of ordered roles and whether all input media modalities can be consumed. For single-node templates, the supplied physical media modalities must match the role's required physical media modalities. Text requirements are checked separately. Original-media claims are resolved when instantiating a plan; a role explicitly requiring an original can re-read it where supported. The route is not inferred solely from a file extension or provider name.

**Competence resolution.** Role input and output sets must fit the model's declared capabilities. Requisition tags are evaluated in priority order, not as one intersection of every fallback tag. If no tag-based candidate exists, the implementation can fall back to modality-only compatibility and apply a compensation prompt. Template relevance is scored through Workers AI; the fast-fail sentinel handles requests that do not meet the capability/confidence criteria.

**Ranking.** The runtime uses `@cf/baai/bge-m3` through the Workers AI binding for semantic scoring. When no embedding is available, the semantic bonus contributes zero. It combines generalist prior, gated semantic similarity, rating, context headroom, tier affinity and session hash jitter:

$$
S = \mu_0 + 1.25\max(0,s-0.65) + 0.25\frac{R_m}{5} + 0.15F + A_{tier} + J_{session}
$$

| Term | Implemented behavior |
| :--- | :--- |
| $\mu_0$ | Generalist prior (configured value, default 0.25); zero for specialists |
| $s$ | Maximum positive cosine similarity to the model's registered scenario anchors; embedding generation uses `@cf/baai/bge-m3` |
| $R_m$ | Effective rating used by the scoring function, clamped to its supported range |
| $F$ | Context fit ratio, bounded to 0–1 |
| $A_{tier}$ | Browser +0.15, edge +0.10, other tiers 0 |
| $J_{session}$ | Deterministic session/model hash jitter, 0–0.049 |

The production implementation has `concurrency_penalty = 0`: it does not use transactionally updated global live connection counters in model scoring. The ranked list supplies the primary model and up to two eligible standbys. Frozen plans preserve model assignment and compatible revision semantics. The cost or latency of a route depends on the actual chosen models; a tier preference is not a measured optimality guarantee.

Source: [`subsistence.ts`](../src/orchestration/subsistence.ts), [`competence.ts`](../src/orchestration/competence.ts), [`scoring.ts`](../src/orchestration/scoring.ts), [`dispatcher.ts`](../src/orchestration/dispatcher.ts).

## 3. Execution and streaming contract

Administrators define ordered stages in templates. At runtime, NanoMesh can run supported parallel evidence-preparation stages, combine their results and pass them to subsequent stages. Browser inference hands the result back through the continuation or commit API.

| SSE event | Role in the protocol |
| :--- | :--- |
| `dag_plan` | Resolved template, node topology and model assignments |
| `node_start` / `node_complete` | Node progress, selected model/tier and completion |
| `client_exec_request` | Handover for browser inference |
| `text_chunk` / `asset_chunk` | Text and media delivery |
| `dag_complete` | End of the server stream for this segment. Check flags for a safety block, unreachable route, or clarification. `tail_requires_client_commit` indicates a pending browser commit. `state_committed: false` means the authoritative result still needs confirmation or commit recovery. |
| `dag_error` | Error/rollback path |
| `security_blocked` / `capability_unreachable` | Safety or capability boundary |

The node cache uses deterministic execution identity; low-temperature text results can be reused when eligible. Image generation bypasses pure-text result caching. Browser model endpoint/revision identity is preserved to avoid cache or plan reuse across incompatible versions.

## 4. Multi-turn state and revisions

The session ledger retains asset identity, branch lineage, commits, revisions and the latest authoritative result summary. Follow-up intent classification can select:

| Operation | Intended effect |
| :--- | :--- |
| `ANCHOR_TAIL` | Continue using the current successful result as the context base |
| `REBIND_ROOT` | Revisit needed source media on the current branch |
| `CROSS_FUSION` | Combine new media and relevant historical evidence |
| `DETACH_RESET` | Start an independent task context |
| `SWITCH_BRANCH` | Select a different historical branch |

The resolver selects the branch summaries and assets that carry forward. A canvas rerun reuses its frozen input and context. A new follow-up uses the latest successful session state. Browsing older history leaves that state in place.

## 5. Failure recovery and durability

![Read-only result reconciliation](readme/result-recovery.svg)

| Boundary | Design |
| :--- | :--- |
| Run-result recovery | On unexpected EOF, query the owning session/run (or client operation ID before a plan ID arrives). Restore committed output/media or keep pending confirmation; do not automatically resend the inference. Retry Save uses the same result recovery. |
| Run-keyed history | Unique `(user_id, session_id, run_id)` identity; stable business-content comparison makes retries idempotent. Conflicts return 409 and preserve a downloadable local copy. Legacy history is retained; older pages use cursors rather than truncating a complete session. |
| History limits | New sessions are capped at 200 per user; existing sessions may append at the cap. Each round is limited to 512 KiB. On HTTP 413, the client keeps the pending record and existing history. |
| Image delivery | A valid image is required for an image-producing candidate. Validate type/size and obvious truncation, register STAGING, write R2, then emit the accepted artifact. An invalid or timed-out candidate can use an eligible standby; explicit user cancellation stops the run. |
| Image budget | Server image candidate: 45s initial-response/idle budget and a shared 90s total budget including publication; decoded image limit 15 MiB. The abort race permits failover without waiting indefinitely for a late R2 operation; late output is not accepted as the completed result. These are configured limits, not latency promises. |
| Billing | Reservations and phase settlement are guarded for idempotence. Recovery runs in bounded batches (50 queued settlements per batch) through a billing-only Cron or an authenticated same-origin admin action. Queue status is read-only. The attachment-cleanup schedule is separate. |

Source: [`session.ts`](../src/api/session.ts), [`history.ts`](../src/api/history.ts), [`dispatcher.ts`](../src/orchestration/dispatcher.ts), [`admin.ts`](../src/api/admin.ts).

## 6. Security and operations

- Server-side authentication and resource-ownership checks protect session and asset APIs. History requests carry an account fence; this is not a claim of complete isolation of every stale in-memory browser tab across account switches.
- The browser sanitizes rendered Markdown (DOMPurify 3.5.1 at this baseline) and has an escaped-text fallback. The main page uses a restrictive script CSP. Dependency inventory and advisory checks run in CI.
- Browser inference runs on the user's device. The browser connects to the Worker for orchestration, continuation and session persistence, and downloads uncached model files from the configured source. Remote inference calls the provider selected for the role. Model availability and per-run credit charges follow the deployment's enabled models and configured rates. [Deployment guide](../DEPLOY.md)
- Isolate-local rate limiting is not a globally synchronized quota. Billing recovery, log/attachment retention and cloud model credentials require deployment-specific configuration.
- The sample billing-only schedule does not clean R2. Enable daily maintenance only when its retention side effects are desired.

## 7. Reproducing the regression evidence

Run the documented commands in the repository root. `tests/unit_test.ts` exercises logic and browser VM flows; `tests/integration_test.ts` simulates Worker dependencies (including nine browser/edge/VPS scheduling combinations); `tests/sqlite_state_closure_test.ts` applies real SQLite migrations and exercises state contracts while substituting external dependencies. The [CI run](https://github.com/AndrewWangDev/NanoMesh/actions/runs/47332644109) passed 27 unit suites, 28 integration scenarios, 39 migrations and dependency/static checks. Production throughput, latency, hardware compatibility and authenticated live workflows require runtime measurements.

[Earlier technical README](https://github.com/AndrewWangDev/NanoMesh/blob/ea6936c41a8701d75eb64e1118346ddf25ce8ba8/README.md#english) contains historical protocol examples. Use the current source and these notes for implementation semantics.
