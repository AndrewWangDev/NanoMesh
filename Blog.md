# Building NanoMesh with browser, edge and remote inference

NanoMesh sends different stages of a multimodal task to models that can do the work. For example, a workflow can extract details from a document or image, collect the evidence, and pass it to a text model for synthesis. The canvas shows the resulting template, model assignments and progress.

[Open the workspace](https://nano.andrewwangdev.com) · [Repository](https://github.com/AndrewWangDev/NanoMesh) · [Engineering notes](docs/engineering.md) · [中文工程说明](docs/engineering.zh-CN.md)

## Choosing models for each stage

The Worker selects an eligible template from the enabled registry. It checks whether the workflow can consume the supplied modalities, then selects models using each role's input/output requirements, capability tags and ranking signals. The execution plan records eligible standby candidates and the model settings required for continuation.

- Compatible browser models use WebGPU or Wasm. The browser downloads uncached files and returns the node result to the Worker.
- Workers AI supplies models through a binding on the orchestration Worker.
- Remote roles call configured inference endpoints through the applicable adapter.

A single workflow can use one or several of these targets. The selection depends on the task and the deployment's available models.

## Moving documents, media and results

The browser can extract text from supported document formats before submission. When it uses a pre-signed upload URL, the browser sends the file directly to R2. The Worker also supports an authenticated upload path. The request envelope carries the instruction and asset references, and the Worker assigns relevant inputs to each role. Image and audio workflows can include parallel preparation stages whose results are gathered for later stages.

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as NanoMesh Worker
    participant R as R2
    participant M as Model
    B->>W: Submit instruction and assets
    W->>R: Read required stored assets
    W-->>B: Stream plan and node events
    alt Browser node
        W-->>B: Hand over node work
        B->>W: Continue or commit the local result
    else Workers AI or remote node
        W->>M: Send inputs for this role
        M-->>W: Return text or media
    end
    W-->>B: Return execution result and state
```

Cache reuse follows the execution identity, including the role, model and effective input. Eligible runs can reuse a prior text result. Image output is validated before delivery. See the [engineering notes](docs/engineering.md#3-execution-and-streaming-contract) for the SSE fields, handover and commit semantics.

## Following up with the right evidence

A follow-up can operate on the last successful result, re-examine a source asset, switch branches, combine evidence or start an independent topic. The resolver jointly selects the operation, the relevant branch and historical asset bindings. For example, translating a summary typically uses the saved text. A question about an omitted detail in a poster can bring the poster back into scope for inspection.

Canvas reruns reuse the frozen round input. A new follow-up uses the latest successful session state. History saves are keyed by account, session and run. Older entries load by cursor, and a disconnected client can query the result of its run to recover a committed output.

## What the implementation makes measurable

Browser execution shifts compatible inference to the user's device, with model download and device compatibility as trade-offs. Branch-aware follow-ups select the evidence needed for each request. Role-level candidate selection allows the execution to try a compatible standby when the current candidate fails within the supported conditions.

The [engineering notes](docs/engineering.md#7-reproducing-the-regression-evidence) describe the local tests and CI evidence. They cover arbitration, the nine browser/edge/remote scheduling combinations and SQLite state transitions.

[Deploy your own instance](DEPLOY.md) · [Read the engineering notes](docs/engineering.md) · [Third-party notices](NOTICE)
