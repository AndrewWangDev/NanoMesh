import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { buildHistoryCandidates, RECALL_MODEL } from "../src/orchestration/assetRecall";
import { classifyMultiRoundIntent } from "../src/orchestration/intent";
import {
  FLASH,
  REVIEW,
  preparePass,
  prepareReviewPass,
  parseAnswers,
  reviewPool,
  reviewAccepted,
  needsReview,
  type Turn,
  type Pass
} from "../src/orchestration/intentReview";
import { history } from "./recall_samples";
import { fixedCases } from "./intent_eval";
import { verifyPairs } from "./intent_pairs";

function replies(input: Pass["input"], overrides: Record<string, string> = {}) {
  const answers: Record<string, { choice: string }> = {};
  for (const k of Object.keys(input.questions)) {
    const defaultChoice =
      k.startsWith("bind_") || k.startsWith("file_")
        ? "DROP"
        : k.startsWith("inspect_")
          ? "IRRELEVANT"
          : k === "history_coverage"
            ? "NONE"
            : k === "intent_op"
              ? "ANCHOR_TAIL"
              : "music";
    const shared: Record<string, string> = {
      reference_group:
        overrides.history_coverage && overrides.history_coverage !== "NONE" ? "CONTENT" : "NONE",
      reference_range: "INDIVIDUAL",
      summary_dependency:
        !overrides.intent_op || overrides.intent_op === "ANCHOR_TAIL"
          ? "ACTIVE_SUMMARY"
          : "NO_SUMMARY"
    };
    answers[k] = { choice: overrides[k] ?? shared[k] ?? defaultChoice };
  }
  return { answers };
}

function testOrderAndBudget() {
  const opts = history("design");
  const rows = opts.sessionAssetLedger!;
  rows[5].introduced_round = 1;
  rows[5].introduced_commit_id = "c1";
  opts.sessionCommits!.c1.introduced_asset_ids = ["a6", "a1"];
  delete opts.sessionCommits!.c6;
  const all = buildHistoryCandidates(opts).reverse();
  const turn: Turn = {
    prompt: "第一张",
    active: "music",
    branches: opts.branchCatalog!,
    uploads: [],
    summary: "",
    history: all
  };
  const pass = preparePass(turn, all.slice(0, 8));
  const a6 = pass.outside.findIndex((a) => a.asset_id === "a6");
  const a1 = pass.outside.findIndex((a) => a.asset_id === "a1");
  assert.match(pass.input.questions["inspect_" + a6].instructions, /upload image #1\//);
  assert.match(pass.input.questions["inspect_" + a1].instructions, /upload image #2\//);
  assert.match(pass.input.questions.bind_a20.instructions, /generated image #5\/5/);
  const decision = parseAnswers(
    pass,
    replies(pass.input, {
      intent_op: "REBIND_ROOT",
      history_coverage: "SUFFICIENT",
      ["inspect_" + a6]: "REQUIRED"
    })
  )!;
  assert(needsReview(pass, decision).expand);
  const next = reviewPool(pass, decision)!;
  assert.equal(next[0].asset_id, "a6");
  assert.deepEqual(next.slice(1), pass.pool);
  assert.match(preparePass(turn, next).input.questions.bind_a6.instructions, /upload image #1\//);
  const possible = parseAnswers(
    pass,
    replies(pass.input, {
      intent_op: "REBIND_ROOT",
      history_coverage: "SUFFICIENT",
      bind_a20: "RAW_MEDIA",
      ["inspect_" + a6]: "POSSIBLE"
    })
  )!;
  assert(reviewPool(pass, possible)!.some((a) => a.asset_id === "a6"));
  const unknown = parseAnswers(
    pass,
    replies(pass.input, { history_coverage: "MISSING", bind_a20: "RAW_MEDIA" })
  )!;
  const wider = reviewPool(pass, unknown)!;
  assert.equal(wider.length, 10);
  assert(wider.some((a) => a.asset_id === "a20"));
  assert(wider.some((a) => !pass.pool.includes(a)));
  const full = preparePass(turn, all.slice(0, 10));
  const required = Object.fromEntries(full.keys.map((k) => [k, "RAW_MEDIA"]));
  const overflow = parseAnswers(
    full,
    replies(full.input, {
      ...required,
      intent_op: "REBIND_ROOT",
      history_coverage: "MISSING",
      inspect_0: "REQUIRED"
    })
  )!;
  assert.equal(reviewPool(full, overflow), null);
  const malformed = replies(pass.input);
  delete malformed.answers.history_coverage;
  assert.equal(parseAnswers(pass, malformed), null);
  assert.equal(parseAnswers(pass, replies(pass.input, { bind_a20: "CACHED_TEXT" })), null);
  const many = Array.from({ length: 100 }, (_, i) => ({
    ...all[0],
    asset_id: "file/" + i,
    historyIndex: i,
    introduced_round: i + 1
  })).reverse();
  const bounded = preparePass({ ...turn, history: many }, many.slice(0, 10));
  assert.equal(bounded.outside.length, 48);
  assert(bounded.outside.some((a) => a.asset_id === "file/0"));
  assert(Object.keys(bounded.input.questions).length <= 64);
  assert(Object.keys(bounded.input.questions).every((k) => /^[a-zA-Z0-9_.-]{1,100}$/.test(k)));
  const group = bounded.groups.find((g) => g.description === "all files")!;
  const selected = (range: string) =>
    parseAnswers(
      bounded,
      replies(bounded.input, {
        intent_op: "REBIND_ROOT",
        history_coverage: "SUFFICIENT",
        reference_group: group.key,
        reference_range: range
      })
    )!;
  const ninth = selected("AT_9");
  assert(!bounded.outside.some((a) => a.asset_id === "file/8"));
  assert.deepEqual(ninth.required, ["file/8"]);
  assert(reviewPool(bounded, ninth)?.some((a) => a.asset_id === "file/8"));
  assert.equal(reviewPool(bounded, selected("ALL")), null);
  const wrongCount = selected("EXACT_2");
  assert(needsReview(bounded, wrongCount).inconsistent);
  const noFiles = preparePass({ ...turn, history: [], summary: "summary" }, []);
  const conflict = parseAnswers(
    noFiles,
    replies(noFiles.input, { intent_op: "DETACH_RESET", summary_dependency: "ACTIVE_SUMMARY" })
  )!;
  assert(needsReview(noFiles, conflict).inconsistent);
  const reset = parseAnswers(noFiles, replies(noFiles.input, { intent_op: "DETACH_RESET" }))!;
  assert(!reviewAccepted(conflict, noFiles, reset));
  const inherit = parseAnswers(noFiles, replies(noFiles.input))!;
  assert(reviewAccepted(conflict, noFiles, inherit));
  assert(needsReview({ ...noFiles, turn: { ...noFiles.turn, summary: "" } }, inherit).inconsistent);
  const other = preparePass(
    {
      ...turn,
      summary: "active",
      branches: [{ branch_id: "music" }, { branch_id: "flat", last_summary: "old" }]
    },
    pass.pool
  );
  const returned = parseAnswers(
    other,
    replies(other.input, {
      intent_op: "SWITCH_BRANCH",
      target_branch: "flat",
      summary_dependency: "OTHER_0"
    })
  )!;
  assert(!needsReview(other, returned).inconsistent);
  assert.deepEqual(returned.decision.summary_branch_ids, ["flat"]);
  const forwarded = parseAnswers(
    other,
    replies(other.input, {
      intent_op: "CROSS_FUSION",
      target_branch: "flat",
      summary_dependency: "ACTIVE_SUMMARY"
    })
  )!;
  assert.deepEqual(forwarded.decision.source_branch_ids, ["music"]);
  assert.deepEqual(forwarded.decision.summary_branch_ids, ["music"]);

  // Group selection must never silently clear AMBIGUOUS coverage or all-UNCERTAIN bindings.
  const sameNamePool = all.filter((a) =>
    ["a6", "a11", "a1", "a2", "a4", "a5", "a7", "a8"].includes(a.asset_id)
  );
  const groupPass = preparePass({ ...turn, prompt: "两张 draft.png 里的哪张？" }, sameNamePool);
  const draftGroup = groupPass.groups.find((g) => g.description.includes("draft.png"))!;
  const groupAmbiguous = parseAnswers(
    groupPass,
    replies(groupPass.input, {
      intent_op: "REBIND_ROOT",
      reference_group: draftGroup.key,
      reference_range: "EXACT_2",
      history_coverage: "AMBIGUOUS",
      bind_a6: "RAW_MEDIA",
      bind_a11: "RAW_MEDIA"
    })
  )!;
  assert.equal(groupAmbiguous.unresolved, true);
  assert(needsReview(groupPass, groupAmbiguous).inconsistent);

  const groupAllUncertain = parseAnswers(
    groupPass,
    replies(groupPass.input, {
      intent_op: "REBIND_ROOT",
      reference_group: draftGroup.key,
      reference_range: "EXACT_2",
      history_coverage: "SUFFICIENT",
      bind_a6: "UNCERTAIN",
      bind_a11: "UNCERTAIN"
    })
  )!;
  assert.equal(groupAllUncertain.unresolved, true);
  assert(groupAllUncertain.decision.asset_bindings.some((b) => b.bind_mode === "UNCERTAIN"));
  assert(needsReview(groupPass, groupAllUncertain).inconsistent);

  const groupPartialSupported = parseAnswers(
    groupPass,
    replies(groupPass.input, {
      intent_op: "REBIND_ROOT",
      reference_group: draftGroup.key,
      reference_range: "EXACT_2",
      history_coverage: "SUFFICIENT",
      bind_a6: "UNCERTAIN",
      bind_a11: "RAW_MEDIA"
    })
  )!;
  assert.equal(groupPartialSupported.unresolved, false);
  assert(!needsReview(groupPass, groupPartialSupported).inconsistent);

  // Oversized prompts are head+tail bounded inside Stage 0B/0C state.
  const hugePrompt = "START_KEY " + "x".repeat(20_000) + " END_KEY";
  const boundedPromptPass = preparePass({ ...turn, prompt: hugePrompt }, pass.pool);
  assert(boundedPromptPass.input.state.includes("START_KEY"));
  assert(boundedPromptPass.input.state.includes("END_KEY"));
  assert(boundedPromptPass.input.state.length < 12_000);

  // Confirmed destination prunes invalid DETACH_RESET / same-branch SWITCH_BRANCH options.
  const confirmedActive = preparePass({ ...turn, confirmed: "music" }, pass.pool);
  assert(!("DETACH_RESET" in confirmedActive.input.questions.intent_op.criteria));
  assert(!("SWITCH_BRANCH" in confirmedActive.input.questions.intent_op.criteria));

  const confirmedOther = preparePass({ ...turn, confirmed: "flat" }, pass.pool);
  assert(!("DETACH_RESET" in confirmedOther.input.questions.intent_op.criteria));
  assert("SWITCH_BRANCH" in confirmedOther.input.questions.intent_op.criteria);

  const confirmedWithUpload = preparePass(
    {
      ...turn,
      confirmed: "flat",
      uploads: [
        {
          asset_id: "new1",
          source_digest: "new1",
          modality: "image",
          filename: "new.png",
          mime_type: "image/png",
          file_size: 64,
          consumed: false,
          is_new: true
        }
      ]
    },
    pass.pool
  );
  assert.equal(confirmedWithUpload.fixedIntentOp, "CROSS_FUSION");
  assert.equal(confirmedWithUpload.input.questions.intent_op, undefined);
  const parsedFixed = parseAnswers(
    confirmedWithUpload,
    replies(confirmedWithUpload.input, {
      history_coverage: "NONE",
      summary_dependency: "NO_SUMMARY"
    })
  )!;
  assert.equal(parsedFixed.decision.intent_op, "CROSS_FUSION");
  assert.equal(parsedFixed.decision.target_branch_id, "flat");
  const fixedReview = prepareReviewPass(confirmedWithUpload.turn, pass.pool, {
    countMismatch: true,
    required: [],
    possible: []
  });
  assert.equal(fixedReview.fixedIntentOp, "CROSS_FUSION");
}

export async function testIntentReview() {
  testOrderAndBudget();
  await verifyPairs(fixedCases());
  const opts = history("design");
  const calls: string[] = [];
  const passes: Pass["input"][] = [];
  let mode = "none";
  const env = {
    AI: {
      async run(model: string, input: any) {
        calls.push(model);
        if (model === RECALL_MODEL) return { data: input.text.map(() => [1, 0]) };
        if (model.includes("llama")) return { response: "{}" };
        passes.push(input);
        if (mode === "none") return replies(input);
        if (mode === "failure") return {};
        if (mode === "confirm")
          return replies(input, {
            intent_op: "REBIND_ROOT",
            history_coverage: "AMBIGUOUS",
            [Object.keys(input.questions).find((k) => k.startsWith("bind_"))!]: "UNCERTAIN"
          });
        if (mode === "branch")
          return replies(input, {
            intent_op: "SWITCH_BRANCH",
            target_branch: model === FLASH ? "__UNCERTAIN__" : "flat"
          });
        if (mode === "cached")
          return replies(input, {
            intent_op: "ANCHOR_TAIL",
            history_coverage: "SUFFICIENT",
            bind_a1: "CACHED_TEXT"
          });
        if (model === FLASH) {
          const k = Object.keys(input.questions).find(
            (k) =>
              k.startsWith("inspect_") && input.questions[k].instructions.includes("IMG_1280.jpg")
          );
          return replies(input, {
            intent_op: "REBIND_ROOT",
            history_coverage: "SUFFICIENT",
            [k!]: "REQUIRED"
          });
        }
        if (mode === "missing")
          return replies(input, { intent_op: "REBIND_ROOT", history_coverage: "MISSING" });
        if (mode === "drop") return replies(input, { intent_op: "DETACH_RESET" });
        return replies(input, {
          intent_op: "REBIND_ROOT",
          history_coverage: "SUFFICIENT",
          bind_a1: "RAW_MEDIA"
        });
      }
    }
  } as any;
  async function run(m: string, prompt: string, options = opts) {
    calls.length = passes.length = 0;
    mode = m;
    return classifyMultiRoundIntent(env, prompt, true, "summary", true, options);
  }
  const none = await run("none", "不用任何图片、海报、生成的照片或录音，继续写文字");
  assert.deepEqual(calls, [RECALL_MODEL, FLASH]);
  assert(!none.escalationUsed && !none.clarification);
  const expanded = await run("expand", "最早那一份");
  assert.deepEqual(calls, [RECALL_MODEL, FLASH, REVIEW]);
  assert(!passes[0].questions.bind_a1 && passes[1].questions.bind_a1);
  assert.equal(expanded.candidatePoolSize, 9);
  assert.deepEqual(
    expanded.assetBindings?.filter((a) => a.bind_mode !== "DROP"),
    [{ asset_id: "a1", bind_mode: "RAW_MEDIA" }]
  );
  assert.deepEqual(expanded.sourceBranchIds, ["flat"]);
  assert.equal(expanded.targetBranchId, "music");
  for (const m of ["missing", "drop"]) {
    const failed = await run(m, "最早那一份");
    assert(failed.clarification);
    assert.deepEqual(calls, [RECALL_MODEL, FLASH, REVIEW]);
  }
  const branch = await run("branch", "回到装修任务");
  assert.deepEqual(passes[0], passes[1]);
  assert.equal(branch.targetBranchId, "flat");
  const confirmed = { ...opts, resolvedClarificationTargetBranchId: "flat" };
  const stillUnclear = await run("confirm", "还用那一份", confirmed);
  assert(stillUnclear.clarification);
  assert.deepEqual(calls, [RECALL_MODEL, FLASH, REVIEW]);
  assert(!passes[0].questions.target_branch);
  const unavailable = await run("failure", "原来的", confirmed);
  assert(unavailable.clarification);
  assert.equal(unavailable.assetBindings?.length, 0);
  assert.deepEqual(calls, [RECALL_MODEL, FLASH, "@cf/meta/llama-3.1-8b-instruct-fast"]);

  // Confirmed destination backfills missing target_branch_id in Llama fallback (including fixedIntentOp).
  const fallbackConfirmed = await classifyMultiRoundIntent(
    {
      AI: {
        async run(model: string) {
          if (model === FLASH) throw new Error("flash unavailable");
          if (model.includes("llama")) {
            return {
              response: JSON.stringify({
                intent_op: "CROSS_FUSION",
                target_branch_id: null,
                summary_branch_ids: [],
                source_branch_ids: [],
                asset_bindings: [],
                delivery_confidence: "clear",
                needs_wider_recall: false
              })
            };
          }
          return { data: [] };
        }
      }
    } as any,
    "结合新图放到装修分支",
    true,
    "summary",
    true,
    {
      ...history("design", 8),
      resolvedClarificationTargetBranchId: "flat",
      assets: [
        {
          asset_id: "new_upload_1",
          source_digest: "new_upload_1",
          modality: "image",
          filename: "new.png",
          mime_type: "image/png",
          file_size: 128,
          consumed: false,
          is_new: true
        }
      ]
    }
  );
  assert.equal(fallbackConfirmed.intent, "CROSS_FUSION");
  assert.equal(fallbackConfirmed.targetBranchId, "flat");
  assert(!fallbackConfirmed.clarification);

  const cached = history("design", 8);
  cached.sessionAssetLedger![0].cached_perceptual_text = "source";
  const facts = await run("cached", "继续整理", cached);
  assert.equal(facts.assetBindings?.find((b) => b.asset_id === "a1")?.bind_mode, "CACHED_TEXT");
  assert.deepEqual(calls, [FLASH]);

  // Execute the actual sendChatMessage input logic, stopping before network and state writes.
  const js = readFileSync("public/app.js", "utf8");
  const start = js.indexOf("async function sendChatMessage(");
  const end = js.indexOf("    const clientOpId =", start);
  assert(start > 0 && end > start);
  const sandbox = {
    window: {
      _pendingClarificationContext: { originalPrompt: "原问题", stagedFiles: [{ assetId: "x" }] },
      _currentRoundFrozenInput: { userText: "frozen" },
      pendingModifiedRoleIds: new Set<string>()
    },
    user: { credits: 10 },
    selectedFiles: [] as any[],
    MAX_FILES: 5,
    isWorkflowExecuting: false,
    isAwaitingCommitResolution: false,
    document: { getElementById: () => ({ value: "第二份，旧分支里的那份" }) },
    localToast: () => {}
  };
  const send = runInNewContext(
    "(" +
      js.slice(start, end) +
      "return [userText,resolvedClarificationTargetBranchId,selectedFiles.length];})",
    sandbox
  );
  assert.deepEqual(Array.from(await send({ isSwitch: true })), ["frozen", undefined, 0]);
  sandbox.window.pendingModifiedRoleIds.add("role");
  assert.equal(await send({}), undefined);
  sandbox.window.pendingModifiedRoleIds.clear();
  assert.deepEqual(Array.from(await send({})), ["原问题\n第二份，旧分支里的那份", undefined, 1]);
  assert.deepEqual(Array.from(await send({ resolvedClarificationTargetBranchId: "flat" })), [
    "原问题\n第二份，旧分支里的那份",
    "flat",
    1
  ]);
  sandbox.document.getElementById = () => ({ value: "" });
  assert.deepEqual(Array.from(await send({ resolvedClarificationTargetBranchId: "flat" })), [
    "原问题",
    "flat",
    1
  ]);
  // Early-return validation errors must not mutate global selectedFiles with stagedFiles.
  sandbox.document.getElementById = () => ({ value: "补充说明" });
  sandbox.selectedFiles = [{ assetId: "u_uploading", uploadStatus: "uploading" } as any];
  assert.equal(await send({}), undefined);
  assert.deepEqual(
    sandbox.selectedFiles.map((f: any) => f.assetId),
    ["u_uploading"]
  );
  sandbox.selectedFiles = [{ assetId: "u_error", uploadStatus: "error" } as any];
  assert.equal(await send({}), undefined);
  assert.deepEqual(
    sandbox.selectedFiles.map((f: any) => f.assetId),
    ["u_error"]
  );
  sandbox.selectedFiles = [{ assetId: "u_ready", uploadStatus: "ready" } as any];
  assert.deepEqual(Array.from(await send({})), ["原问题\n补充说明", undefined, 2]);
  assert(js.includes("clarification-cancel-btn"));
  assert(js.includes("window._pendingClarificationContext = null"));
  console.log(
    "  [PASS] Stage 0B/0C chronology, coverage, review budget, clarification and frozen input"
  );
}
