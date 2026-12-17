# NanoMesh engineering notes

[Product overview](../README.md) · [中文工程说明](engineering.zh-CN.md) · [Deployment](../DEPLOY.md)

These notes describe the repository implementation. The local regression evidence below is verified at [`599fbb0`](https://github.com/AndrewWangDev/NanoMesh/tree/599fbb02280583c2d4e824500a83cdba2256e6e4); live branch checks run in [GitHub Actions CI](https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml). Active models and endpoint availability depend on each deployment.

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
| `dag_plan` | Resolved template, node topology, planned `bound_assets` and model assignments |
| `node_start` / `node_status` | Node start with `claimed_inputs` and in-flight execution status updates |
| `node_failover` | Standby candidate takeover after a primary candidate failure or timeout |
| `node_complete` | Completed node identity, actual model/cache source, and confirmed `actual_inputs` / `actual_outputs` |
| `client_exec_request` / `dag_handover` | Handover payload and `claimed_inputs` for browser inference |
| `dag_resume` | Cloud continuation after browser execution, optionally carrying server-confirmed `completed_browser_node` |
| `text_chunk` / `asset_chunk` | Streaming text and media delivery (`asset_chunk` carries producer `node_id` and lifecycle `asset_status`: `local_uploaded`, `staging`, or `committed`) |
| `billing_status` | Phase settlement or reservation status updates |
| `clarification_required` | Ambiguous multi-turn reference or branch disambiguation prompt |
| `dag_complete` | End of the server stream for this segment. Check flags for a safety block, unreachable route, or clarification. `tail_requires_client_commit` indicates a pending browser commit. `state_committed: false` means the authoritative result still needs confirmation or commit recovery. |
| `dag_error` | Error/rollback path |
| `security_blocked` / `capability_unreachable` | Safety or capability boundary |

The node cache uses deterministic execution identity; low-temperature text results can be reused when eligible. Image generation bypasses pure-text result caching. Browser model endpoint/revision identity is preserved to avoid cache or plan reuse across incompatible versions. Claimed inputs (`claimed_inputs`) and confirmed post-truncation execution inputs/outputs (`actual_inputs`, `actual_outputs`) are recorded separately so failover, cache hits and document truncation remain accurately attributed.

## 4. Multi-turn state and revisions

The session ledger retains asset identity, branch lineage, commits, revisions and the latest authoritative result summary. Multi-turn arbitration runs in three stages before template execution:

1. **Stage 0A — Historical asset recall ([`assetRecall.ts`](../src/orchestration/assetRecall.ts)).** Ranks session assets in one bounded synchronous call using `@cf/baai/bge-m3` embeddings, filename/text matching and current-branch recency combined via Reciprocal Rank Fusion (RRF).
2. **Stage 0B / 0C — Joint intent & asset review ([`intent.ts`](../src/orchestration/intent.ts), [`intentReview.ts`](../src/orchestration/intentReview.ts)).** `@cf/cloudflare/clef-flash` evaluates the operation, target branch and asset bindings; when candidate coverage is incomplete, ambiguous or low-margin, `@cf/cloudflare/clef-2` reviews or expands candidates before requesting user clarification (`clarification_required`) or falling back to structured Llama classification.

Offline synthetic evaluation datasets and reproducible logs are tracked in [`tests/recall_results.md`](../tests/recall_results.md) and [`tests/intent_results.md`](../tests/intent_results.md) (development benchmarks, not production accuracy estimates). Follow-up intent classification can select:

| Operation | Intended effect |
| :--- | :--- |
| `ANCHOR_TAIL` | Continue using the current successful result as the context base |
| `REBIND_ROOT` | Revisit needed source media on the current branch |
| `CROSS_FUSION` | Combine new media and relevant historical evidence |
| `DETACH_RESET` | Start an independent task context |
| `SWITCH_BRANCH` | Select a different historical branch |

The resolver selects the branch summaries and assets that carry forward. A canvas rerun reuses its frozen input and context. A new follow-up uses the latest successful session state. In the browser workbench ([`workspace-view.js`](../public/workspace-view.js), [`dag-edges.js`](../public/dag-edges.js), [`history-dag.js`](../public/history-dag.js), [`asset-inspector.js`](../public/asset-inspector.js)), switching to the read-only Git session tree, viewing directed edge asset labels, inspecting historical commit DAGs (with bounded pagination), or opening asset details leaves the active branch, frozen rerun plan and input draft unchanged.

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

- Server-side authentication and resource-ownership checks protect session and asset APIs. History requests carry an account fence (`X-History-Account`), and logout or account switching clears and isolates local browser state.
- Cookie-authenticated write requests pass a unified CSRF origin and Fetch Metadata guard (`Origin`, `Sec-Fetch-Site`, or `Referer`) that rejects requests with missing or mismatched origin signals while keeping pure non-browser Bearer clients compatible. Non-multipart write endpoints enforce exact JSON `Content-Type`.
- The browser sanitizes rendered Markdown (DOMPurify 3.5.1 at this baseline) with an escaped-text fallback, restricting untrusted Markdown image URL resolution and external resource references in inline styles. The main and admin pages enforce strict script CSPs (no `'unsafe-inline'`), and HTML responses append `Cache-Control: no-transform` (preserving existing cache directives) so edge HTML rewriting does not inject inline scripts. Dependency inventory and advisory checks run in CI.
- Browser inference runs on the user's device. The browser connects to the Worker for orchestration, continuation and session persistence, and downloads uncached model files from the configured source. Remote inference calls the provider selected for the role. Model availability and per-run credit charges follow the deployment's enabled models and configured rates. [Deployment guide](../DEPLOY.md)
- Isolate-local rate limiting is not a globally synchronized quota. Billing recovery, log/attachment retention and cloud model credentials require deployment-specific configuration.
- Billing recovery (`*/15 * * * *`, no R2 calls) and daily maintenance (`0 3 * * *`, deferred R2 deletions, expired tokens/counters, and orphaned `tmp/` objects older than 24 hours) are separate schedules. Both are enabled in `wrangler.toml.example`; omit `0 3 * * *` if you prefer to run billing recovery without automated R2 cleanup.

## 7. Reproducing the regression evidence

Run the documented commands in the repository root (`npm test`, `npm run typecheck:all`, `npm run lint`, `npm run format:check`, and `node scripts/check-browser-dependencies.mjs --advisories`). `npm test` runs six scripts: `tests/unit_test.ts` (core orchestration logic and browser VM flows), `tests/integration_test.ts` (simulated Worker dependencies, including nine browser/edge/VPS scheduling combinations), `tests/sqlite_state_closure_test.ts` (real in-memory SQLite migrations and state contracts with simulated R2/inference), `tests/intent_test.ts` (multi-turn intent arbitration rules), `tests/recall_test.ts` (Stage 0A recall ranking), and `tests/intent_eval.ts --verify` (offline verification of recorded Stage 0B/0C choices). Local verification at `599fbb0` passed 37 unit suites, 30 integration scenarios, 40 migrations, all three intent/recall suites, 20 browser dependency entries, and static/advisory checks; ongoing branch status is tracked by [GitHub Actions CI](https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml). Production throughput, latency, hardware compatibility and authenticated live workflows require runtime measurements.

[Earlier technical README](https://github.com/AndrewWangDev/NanoMesh/blob/ea6936c41a8701d75eb64e1118346ddf25ce8ba8/README.md#english) contains historical protocol examples. Use the current source and these notes for implementation semantics.
