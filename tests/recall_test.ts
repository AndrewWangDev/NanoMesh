import assert from "node:assert/strict";
import {
  buildHistoryCandidates,
  describeAsset,
  recallCrossBranchCandidates,
  RECALL_MODEL,
  validateVectors
} from "../src/orchestration/assetRecall";
import { classifyMultiRoundIntent } from "../src/orchestration/intent";
import { history, samples } from "./recall_samples";

export async function testHistoryRecall() {
  let calls = 0;
  const ai = {
    async run(model: string, { text }: { text: string[] }) {
      calls++;
      assert.equal(model, RECALL_MODEL);
      return { data: text.map((_, i) => (i === 0 || i === 1 ? [1, 0] : [0, 1])) };
    }
  };
  for (const n of [0, 1, 3, 8, 9, 10, 12, 20, 50]) {
    const before = calls;
    const opts = history("field", n);
    const result = await recallCrossBranchCandidates("做一个比较", opts, ai);
    assert.equal(calls - before, Number(n > 8));
    assert.equal(result.status, n > 8 ? "semantic" : "all");
    assert.equal(result.recalled.length, Math.min(8, n));
    assert.equal(result.directory.length, Math.max(0, n - 8));
    assert.equal(new Set([...result.recalled, ...result.directory].map((a) => a.asset_id)).size, n);
    if (n > 8) assert(result.recalled.some((a) => a.asset_id === "a1"));
  }
  const hist = history("design");
  const count = calls;
  const bypass = await classifyMultiRoundIntent(
    { AI: ai } as any,
    "fresh",
    false,
    undefined,
    false,
    hist
  );
  assert.equal(bypass.intent, "DETACH_RESET");
  assert.equal(calls, count);
  const opts = history("design", 8);
  const empty = await recallCrossBranchCandidates(
    "x",
    { sessionAssetLedger: [], assets: [{ asset_id: "forged" } as any] },
    ai
  );
  assert.equal(empty.allHistorical.length, 0);
  const candidates = buildHistoryCandidates(opts);
  const image = candidates.find((a) => a.asset_id === "a4")!;
  assert.match(describeAsset(image), /三花猫/);
  const original = opts.sessionCommits!.c4;
  original.revision = 2;
  original.output_summary = "DIFFERENT_REVISION";
  original.generated_asset_ids = ["replacement"];
  const previous = opts.sessionAssetLedger![3];
  previous.source_digest = "same";
  opts.sessionAssetLedger!.push({ ...previous, asset_id: "replacement" }, previous);
  opts.perceptualCache = {
    same: {
      source_digest: "same",
      task_scope: "focused_or_custom",
      summary_snippet: "CUSTOM",
      extracted_text: "CUSTOM",
      modality: "image",
      model_id: "m",
      role_id: "r",
      updated_at: 1
    }
  };
  const revised = buildHistoryCandidates(opts);
  assert.equal(revised.length, 9);
  assert.equal(revised[3].has_cached_text, false);
  assert.doesNotMatch(describeAsset(revised[3]), /CUSTOM|DIFFERENT_REVISION/);
  opts.perceptualCache.same.task_scope = "objective_full";
  opts.perceptualCache.same.extracted_text = "COMMON";
  opts.perceptualCache.same.summary_snippet = "COMMON";
  assert.match(describeAsset(buildHistoryCandidates(opts)[3]), /COMMON/);

  const oversized = history("field");
  oversized.sessionAssetLedger!.push({ ...oversized.sessionAssetLedger![0], asset_id: "extra" });
  const over = await recallCrossBranchCandidates("shipment_04.csv", oversized, ai);
  assert.equal(over.status, "budget");
  assert.equal(over.allHistorical.length, 51);
  assert(over.recalled.some((a) => a.asset_id === "a6"));
  assert.equal(calls, count);
  for (const invalid of [
    undefined,
    [],
    [[1], [2, 3]],
    [
      [0, 0],
      [1, 0]
    ],
    [
      [1, NaN],
      [1, 0]
    ]
  ]) {
    assert.throws(() => validateVectors({ data: invalid }, 2));
  }
  for (const run of [
    async () => ({ data: [[0]] }),
    async () => {
      throw new Error("unavailable");
    }
  ]) {
    const r = await recallCrossBranchCandidates("Q1_final.csv", hist, { run });
    assert.equal(r.status, "failed");
    assert(r.recalled.some((a) => a.asset_id === "a3"));
    assert.equal(r.allHistorical.length, 20);
  }
  // With no text overlap and identical recency, words that used to trip
  // modality regexes must not change the ranking in either direction.
  const equal = history("design", 12);
  equal.activeBranchId = "outside";
  equal.sessionAssetLedger!.forEach((a, i) => {
    a.summary_snippet = "";
    a.filename = "x" + i;
    a.introduced_commit_id = undefined;
  });
  const rankings = await Promise.all(
    ["解释程序的意图", "听起来不错", "帮我改个字", "topic", "抽象"].map(async (q) =>
      (
        await recallCrossBranchCandidates(q, equal, {
          run: async (_m, input) => ({ data: input.text.map(() => [1, 1]) })
        })
      ).recalled.map((a) => a.asset_id)
    )
  );
  rankings.forEach((ids) => assert.deepEqual(ids, rankings[0]));

  const seen: string[] = [];
  const mock = {
    AI: {
      run: async (model: string, input: any) => {
        seen.push(model);
        if (model === RECALL_MODEL) return ai.run(model, input);
        const answers: Record<string, unknown> = {
          intent_op: { choice: "ANCHOR_TAIL" },
          summary_dependency: { choice: "ACTIVE_SUMMARY" },
          reference_group: { choice: "NONE" },
          reference_range: { choice: "INDIVIDUAL" },
          history_coverage: { choice: "NONE" },
          target_branch: { choice: "music" }
        };
        for (const k of Object.keys(input.questions))
          if (k.startsWith("bind_")) answers[k] = { choice: "DROP" };
          else if (k.startsWith("inspect_")) answers[k] = { choice: "IRRELEVANT" };
        return { answers };
      }
    }
  };
  const decision = await classifyMultiRoundIntent(mock as any, "继续", true, "ok", true, hist);
  assert.deepEqual(seen, [RECALL_MODEL, "@cf/cloudflare/clef-flash"]);
  assert.equal(decision.intent, "ANCHOR_TAIL");
  assert.equal(decision.candidatePoolSize, 8);
  for (const group of ["design", "field", "travel"] as const) {
    const ids = new Set(buildHistoryCandidates(history(group)).map((a) => a.asset_id));
    for (const [id, , required] of samples[group])
      assert(
        required.every((n) => ids.has("a" + n)),
        id
      );
  }

  // Oversized prompts stay within the Stage 0A embedding batch budget while preserving both ends.
  const longHead = "HEAD_CONTEXT_MARKER ";
  const longTail = " TAIL_DIRECTIVE_MARKER";
  const oversizedPrompt = longHead + "中".repeat(25_000) + longTail;
  let capturedQuery = "";
  const longRes = await recallCrossBranchCandidates(oversizedPrompt, history("field", 12), {
    async run(model: string, { text }: { text: string[] }) {
      assert.equal(model, RECALL_MODEL);
      capturedQuery = text[0];
      return { data: text.map((_, i) => (i === 0 || i === 1 ? [1, 0] : [0, 1])) };
    }
  });
  assert.equal(longRes.status, "semantic");
  assert(capturedQuery.length <= 4105);
  assert(capturedQuery.includes("HEAD_CONTEXT_MARKER"));
  assert(capturedQuery.includes("TAIL_DIRECTIVE_MARKER"));

  // Non-array commit fields must not throw, and non-history / virtual-text-asset IDs must not displace recency ranks.
  const dirtyOpts = history("design", 8);
  dirtyOpts.activeBranchId = "music";
  dirtyOpts.sessionAssetLedger!.forEach((a) => {
    a.branch_id = "flat";
    a.introduced_round = 1;
  });
  dirtyOpts.sessionCommits = {
    c_clean: {
      commit_id: "c_clean",
      branch_id: "music",
      round_index: 5,
      user_prompt: "use a2",
      output_summary: "",
      mounted_assets: [{ asset_id: "a2", bind_mode: "RAW_MEDIA" }],
      introduced_asset_ids: [],
      generated_asset_ids: [],
      revision: 1,
      created_at: 1
    } as any
  };
  const baselineDirty = await recallCrossBranchCandidates("unrelated", dirtyOpts, undefined);
  dirtyOpts.sessionCommits.c_corrupt = {
    commit_id: "c_corrupt",
    branch_id: "music",
    round_index: 9,
    user_prompt: "corrupt",
    output_summary: "",
    mounted_assets: [
      { asset_id: "virtual-text-asset", bind_mode: "CACHED_TEXT" },
      { asset_id: "ghost-deleted-asset", bind_mode: "RAW_MEDIA" }
    ],
    introduced_asset_ids: null,
    generated_asset_ids: null,
    revision: 1,
    created_at: 2
  } as any;
  dirtyOpts.sessionCommits.c_null = {
    commit_id: "c_null",
    branch_id: "music",
    round_index: 10,
    user_prompt: "null arrays",
    output_summary: "",
    mounted_assets: null,
    introduced_asset_ids: undefined,
    generated_asset_ids: "not-an-array",
    revision: 1,
    created_at: 3
  } as any;
  const afterDirty = await recallCrossBranchCandidates("unrelated", dirtyOpts, undefined);
  assert.equal(afterDirty.recalled[0].asset_id, "a2");
  assert.equal(afterDirty.recalled[0].recall_score, baselineDirty.recalled[0].recall_score);

  console.log(
    "  [PASS] Stage 0A budgets, branch history, revision isolation, lexical fallback, Flash only"
  );
}
