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

NanoMesh is a self-hostable AI workspace and orchestration engine. Submit a prompt with images, documents or audio. NanoMesh selects a compatible workflow, assigns an eligible model to each role, and streams execution progress to the canvas. Each workflow can use any model that meets its roles' requirements.

The orchestrator combines **browser inference**, **Cloudflare Workers AI**, and **remote model APIs** with durable multi-turn state. Specialized models collaborate across perception, reasoning, and synthesis.

## See it in action

[![NanoMesh conversation and live execution canvas](docs/images/EN_Picture_Chat.png)](https://nano.andrewwangdev.com)

*Real-time workflow visualization and model execution.*

<details>
<summary>View the workspace home screen</summary>

![NanoMesh workspace home](docs/images/EN_Picture_MainPage.png)

</details>

## Why NanoMesh?

| Capability | What it enables |
| :--- | :--- |
| **Role-first orchestration** | Define input/output modalities and capability tags once; resolve eligible models per role. Templates remain separate from model endpoints. |
| **Three-tier execution** | Run compatible workloads locally with WebGPU/Wasm, on Workers AI, or on a remote inference endpoint. |
| **Visible execution plans** | Inspect the selected template, model assignments, edge asset flow, per-node inputs/outputs, read-only Git session tree, historical commit DAGs and asset details. Change the template, choose an eligible model or edit a role prompt, then rerun the same round with its frozen inputs. |
| **Multimodal workflows** | Supports ordered multi-stage workflows with parallel execution patterns for perception, text analysis, and image generation. Parse supported documents in the browser. |
| **Multi-turn task state** | Context-aware multi-turn execution with selective evidence retrieval. Refine a result, revisit source media, combine evidence, or switch task branches. |
| **Recoverable delivery** | Recover interrupted results and return to saved conversations. |

## Architecture

![NanoMesh runtime architecture: one orchestration engine, three execution tiers, and durable state](docs/readme/architecture.svg)

| Execution tier | Runtime | Typical work |
| :--- | :--- | :--- |
| **Browser** | WebGPU / Wasm, Transformers.js | Compatible compact text or multimodal models; execution returns through the browser handover protocol. |
| **Edge** | Cloudflare Workers AI | Native inference, perception, embeddings and routing classification. |
| **Cloud / VPS** | OpenAI-compatible or Google AI adapters | Remote synthesis and other registered specialist workloads. |

The Worker coordinates orchestration. D1 stores workflow metadata, run state, revisions, history, cache and billing records. R2 stores uploaded and generated assets. A handover and continuation protocol connects browser inference to the running workflow.

### How a model is selected

1. **Filter** active, context-compatible models and templates that can consume the request's modalities.
2. **Resolve roles** by input/output compatibility and ordered capability tags; use the defined downgrade path when needed.
3. **Rank** eligible models using semantic anchors, rating, context headroom, tier preference and deterministic session jitter.
4. **Execute** a resolved plan with primary and eligible standby models; stream events, then commit the authoritative result.

Each workflow selects compute tiers based on role requirements and model availability.

[Read the engineering notes →](docs/engineering.md)

## Try a workflow

Sign in to the [live workspace](https://nano.andrewwangdev.com) and try one of the prompts below. Use a non-sensitive file for uploads. On a self-hosted instance, explore workflows with your configured models and templates.

| Task | Example prompt |
| :--- | :--- |
| Document analysis | Attach a PDF and ask “Extract the key facts and list three action items.” |
| Visual understanding | Attach a diagram and ask “Describe the components and their relationships.” |
| Image generation | “Generate a simple illustration of a modular AI system.” |
| Conversation follow-up | Ask “Turn your last answer into a three-column table and keep the key facts.” |

Open the canvas to follow the workflow and see which models are running. To refine the same round, change its template, model or role prompt on the canvas. To start a follow-up, use the prompt box.

## Built for recoverable execution

- Resumable execution with automatic reconciliation of committed results.
- Validated media delivery with bounded execution and fallback recovery.
- Reliable billing with idempotent settlement and automated recovery.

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

## Engineering & verification

```bash
npm test                                                # unit, Worker integration, real SQLite, intent & asset-recall suites
npm run typecheck:all
npm run lint
npm run format:check
node scripts/check-browser-dependencies.mjs --advisories
```

| Latest verified baseline (`599fbb0`, local gate) | Result |
| :--- | :--- |
| Unit test suites | 37 / 37 |
| Worker integration scenarios | 30 / 30 |
| Real D1 SQLite migrations | 40 applied successfully |
| Multi-turn intent & asset recall suites | Passed (unit, recall & offline eval verification) |
| Browser dependency inventory | 20 entries verified |
| Typecheck, lint, formatting and dependency gate | Passed |

Live branch status: [GitHub Actions CI Quality Gate](https://github.com/AndrewWangDev/NanoMesh/actions/workflows/ci.yml)

| Code guide | Start here |
| :--- | :--- |
| Routing, intent arbitration and competence | [`src/orchestration/`](src/orchestration/) |
| Durable run state and recovery | [`src/api/session.ts`](src/api/session.ts) |
| Per-run history | [`src/api/history.ts`](src/api/history.ts) |
| Browser execution and workbench | [`public/app.js`](public/app.js) · [`public/local-runner.js`](public/local-runner.js) · [`public/workspace-view.js`](public/workspace-view.js) · [`public/dag-edges.js`](public/dag-edges.js) · [`public/history-dag.js`](public/history-dag.js) · [`public/asset-inspector.js`](public/asset-inspector.js) |
| Test harness | [`tests/`](tests/) |

## License & community

[MIT](LICENSE) · [Third-party attribution and model notices](NOTICE) · [Contributing](.github/CONTRIBUTING.md) · [Security policy](.github/SECURITY.md). Third-party models and services are subject to their respective licenses and terms.

Built by [Andrew Wang Dev](https://andrewwangdev.com).
