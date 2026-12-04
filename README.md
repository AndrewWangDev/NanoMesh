<div align="center">
  <img src="docs/readme/hero.svg" alt="NanoMesh — One workflow. Three compute tiers." width="100%" />
  <p><strong>Capability-aware, multimodal AI orchestration from browser to edge to cloud.</strong></p>
  <p>
    <a href="https://nano.andrewwangdev.com"><strong>Live workspace</strong></a> ·
    <a href="#see-it-in-action">Product tour</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="DEPLOY.md">Self-hosting</a> ·
    <a href="README_zh.md">简体中文</a>
  </p>
  <a href="https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml"><img alt="CI Quality Gate" src="https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml/badge.svg?branch=master" /></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" /></a>
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/edge-Cloudflare_Workers-F38020?style=flat-square&amp;logo=cloudflare&amp;logoColor=white" />
  <img alt="WebGPU and Wasm" src="https://img.shields.io/badge/runtime-WebGPU_%2F_Wasm-7774d8?style=flat-square" />
</div>

NanoMesh is a self-hostable AI workspace and orchestration engine. Submit a prompt with images, documents or audio; NanoMesh selects a compatible workflow, resolves each functional role to an eligible model, and streams the execution onto a visual canvas. Models are registered independently of workflows, so a compatible model can be substituted without redesigning the entire pipeline.

The orchestrator combines **browser inference**, **Cloudflare Workers AI**, and **remote model APIs** with durable multi-turn state. It is designed for tasks that benefit from specialized perception, analysis and synthesis—not just sending every request to one model.

## See it in action

[![NanoMesh conversation and live execution canvas](docs/images/EN_Picture_Chat.png)](https://nano.andrewwangdev.com)

*The actual NanoMesh interface: conversation, resolved workflow, node execution and model choices. Repository screenshot; open the live workspace for the current build.*

<details>
<summary>View the workspace home screen</summary>

![NanoMesh workspace home](docs/images/EN_Picture_MainPage.png)

</details>

## Why NanoMesh?

| Capability | What it enables |
| :--- | :--- |
| **Role-first orchestration** | Define input/output modalities and capability tags once; resolve eligible models per role. Templates remain separate from model endpoints. |
| **Three-tier execution** | Run compatible workloads locally with WebGPU/Wasm, on Workers AI, or on a remote inference endpoint. |
| **Visible execution plans** | Inspect the selected template, model assignments, per-node progress and outputs. Change the template, choose an eligible model or edit a role prompt, then rerun the same round with its frozen inputs. |
| **Multimodal workflows** | Route perception, text analysis and supported image generation through registered, compatible roles. Parse supported documents in the browser. |
| **Multi-turn task state** | Refine a previous result, revisit source media, combine new evidence or switch to another branch without blindly forwarding the entire conversation. |
| **Recoverable delivery** | Confirm interrupted runs by run ID, preserve committed history, bound image candidate execution and retain pending settlement recovery. |

## Architecture

![NanoMesh runtime architecture: one orchestration engine, three execution tiers, and durable state](docs/readme/architecture.svg)

| Execution tier | Runtime | Typical work |
| :--- | :--- | :--- |
| **Browser** | WebGPU / Wasm, Transformers.js | Compatible compact text or multimodal models; execution returns through the browser handover protocol. |
| **Edge** | Cloudflare Workers AI | Native inference, perception, embeddings and routing classification. |
| **Cloud / VPS** | OpenAI-compatible or Google AI adapters | Remote synthesis and other registered specialist workloads. |

The Worker owns orchestration. D1 stores workflow metadata, run state, revisions, history, cache and billing records; R2 stores uploaded and generated assets. Browser execution is coordinated through handover and continuation, rather than exposed as a separate public inference server.

### How a model is selected

1. **Filter** active, context-compatible models and templates that can consume the request's modalities.
2. **Resolve roles** by input/output compatibility and ordered capability tags; use the defined downgrade path when needed.
3. **Rank** eligible models using semantic anchors, rating, context headroom, tier preference and deterministic session jitter.
4. **Execute** a resolved plan with primary and eligible standby models; stream events, then commit the authoritative result.

A browser, edge or remote model can fill a compatible role. The router does not assume that every workflow traverses all three tiers.

[Read the engineering notes →](docs/engineering.md)

## Try a workflow

Open the [live workspace](https://nano.andrewwangdev.com), sign in, and submit a small non-sensitive example. These prompts illustrate supported workflow patterns; the selected template and model depend on the deployment's active registry.

| Task | Example prompt | Inspect |
| :--- | :--- | :--- |
| Document analysis | Attach a short PDF: “Extract the key facts and list three action items.” | Client parsing, resolved role sequence, output. |
| Visual understanding | Attach a diagram: “Describe the components and their relationships.” | Media-consuming role and selected vision model. |
| Image generation | “Generate a simple illustration of a modular AI system.” | Image-capable role, delivered image and history reload. |
| Conversation follow-up | In the prompt box, ask “Keep the facts; rewrite the result as a three-column table.” | A new round using the latest successful summary. |

Use the canvas to inspect the actual model and tier. Reload the conversation to inspect saved output and media. For a self-hosted instance, `/admin` exposes the node registry, role competence matrix and ordered workflow template editor.

## Built for recoverable execution

![Interrupted-stream result recovery and commit reconciliation](docs/readme/result-recovery.svg)

- **Run identity:** history records are appended per run; duplicate writes are idempotent and conflicting payloads preserve both copies.
- **Result reconciliation:** incomplete SSE is not treated as successful output. A read-only lookup restores the committed result or retains a pending confirmation state without automatically re-running inference.
- **Media integrity:** image-producing candidates bypass text-only result caching; validated output is staged before delivery. A candidate deadline includes the publish stage; late results cannot become the accepted output.
- **Settlement recovery:** a dedicated billing schedule or same-origin administrator action can recover pending settlements independently of attachment cleanup.

## Self-hosting

**Requirements:** Node.js 22.12+, Cloudflare Workers, D1, R2 and Workers AI; configure the authentication, mail and storage credentials described in the deployment guide.

```bash
git clone https://github.com/AndrewWangDev/NanoMesh.git
cd NanoMesh
npm ci
cp wrangler.toml.example wrangler.toml
```

Follow [DEPLOY.md](DEPLOY.md) to provision resources, replace binding IDs, configure secrets and apply the complete D1 migration set. From the repository root:

```bash
npm run dev       # local development after configuration
npm run deploy    # deploy your configured Worker
```

The sample enables billing recovery every 15 minutes. Attachment cleanup is a separate daily maintenance schedule; review retention requirements before enabling it. When all schedules are off, use the administrator's billing recovery panel.

## Engineering & verification

```bash
npm test                  # unit + simulated Worker integration + real in-memory SQLite
npm run typecheck:all
npm run lint
npm run format:check
```

| Latest verified code baseline | Result |
| :--- | :--- |
| Unit test suites | 27 / 27 |
| Worker integration scenarios | 28 / 28 |
| Real D1 SQLite migrations | 39 applied successfully |
| Browser dependency inventory | 15 entries verified |
| Typecheck, lint, formatting and dependency gate | Passed |

[CI evidence at `ea6936c4` (2026-12-04)](https://github.com/AndrewWangDev/NanoMesh/actions/runs/47271788746). Integration tests simulate external compute and storage; these counts are regression evidence, not production throughput or latency benchmarks.

| Code guide | Start here |
| :--- | :--- |
| Routing and competence | [`src/orchestration/`](src/orchestration/) |
| Durable run state and recovery | [`src/api/session.ts`](src/api/session.ts) |
| Per-run history | [`src/api/history.ts`](src/api/history.ts) |
| Browser execution and canvas | [`public/app.js`](public/app.js) · [`public/local-runner.js`](public/local-runner.js) |
| Test harness | [`tests/`](tests/) |

**Scope:** the current template editor and scheduler support ordered multi-stage pipelines with supported parallel execution patterns. Arbitrary graph construction is not advertised. Local inference does not imply an entirely offline system; model downloads, orchestration, persistence and selected remote tasks may require network access. Actual model support and costs depend on configuration.

## License

[MIT](LICENSE) · [Third-party attribution and model notices](NOTICE). Models and provider services retain their own licenses and terms. NanoMesh is the orchestration layer, not a grant of rights to third-party weights or services.

Built by [Andrew Wang Dev](https://andrewwangdev.com).
