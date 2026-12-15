import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveRecalledTurn } from "../src/orchestration/intent";
import { FLASH, REVIEW, type Pass, parseAnswers } from "../src/orchestration/intentReview";
import type { fixedCases } from "./intent_eval";
import type { Env } from "../src/types";

type Choices = Record<string, string>;
type Pair = { hash: string; F: Choices; C: Choices };
type Sample = ReturnType<typeof fixedCases>[number];
const pairs = JSON.parse(readFileSync("tests/intent_choices.json", "utf8")) as Record<string, Pair>;
function hash(input: Pass["input"]) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
// Only default DROP/IRRELEVANT votes were omitted when storing the synthetic responses.
function response(input: Pass["input"], choices: Choices) {
  assert(Object.keys(choices).every((k) => Object.hasOwn(input.questions, k)));
  const answers = Object.fromEntries(
    Object.keys(input.questions).map((k) => [
      k,
      {
        choice:
          choices[k] ??
          (k.startsWith("bind_") ? "DROP" : k.startsWith("inspect_") ? "IRRELEVANT" : undefined)
      }
    ])
  );
  return { answers };
}
function gold(c: Sample) {
  const id = c.id.replace("+", "").replace("-review", "");
  const intent = ["F17", "T18", "T-x2"].includes(id)
    ? "ANCHOR_TAIL"
    : id === "T-b"
      ? "SWITCH_BRANCH"
      : id === "D-b"
        ? "CROSS_FUSION"
        : c.expected.length
          ? "REBIND_ROOT"
          : "DETACH_RESET";
  return {
    intent,
    target: intent === "DETACH_RESET" ? undefined : id === "T-b" ? "trip" : c.pass.turn.active,
    summaries: intent === "ANCHOR_TAIL" ? [c.pass.turn.active] : [],
    files: c.expected,
    clarify: c.coverage === "AMBIGUOUS"
  };
}
export async function verifyPairs(cases: Sample[]) {
  const misses: { F: string[]; C: string[] } = { F: [], C: [] };
  for (const c of cases) {
    const p = pairs[c.id];
    assert.equal(hash(c.pass.input), p.hash, c.id + " changed model input");
    for (const model of ["F", "C"] as const) {
      const result = parseAnswers(c.pass, response(c.pass.input, p[model]));
      assert(result, c.id);
      if (c.id.endsWith("+") || c.id.endsWith("-review")) continue;
      const g = gold(c);
      const d = result.decision;
      const files = d.asset_bindings
        .filter((b) => b.bind_mode === "RAW_MEDIA" || b.bind_mode === "CACHED_TEXT")
        .map((b) => b.asset_id)
        .concat(result.required);
      const ok = g.clarify
        ? p[model].history_coverage === "AMBIGUOUS" ||
          p[model].reference_group === "UNCERTAIN" ||
          p[model].reference_range === "UNCERTAIN"
        : d.intent_op === g.intent &&
          (d.target_branch_id ?? undefined) === g.target &&
          d.summary_branch_ids?.join() === g.summaries.join() &&
          result.coverage === c.coverage &&
          !result.unresolved &&
          !result.countMismatch &&
          !d.asset_bindings.some((b) => b.bind_mode === "UNCERTAIN") &&
          files.sort().join() === g.files.slice().sort().join();
      if (!ok) misses[model].push(c.id);
    }
  }
  console.log("Fixed first pass, after set selection, before review. Misses", misses);
  const missing: string[] = [],
    failed: string[] = [];
  let reviews = 0,
    expanded = 0;
  for (const c of cases.filter((x) => !x.id.endsWith("+") && !x.id.endsWith("-review"))) {
    const calls: string[] = [];
    const env = {
      AI: {
        async run(model: string, input: Pass["input"]) {
          calls.push(model);
          const key = [c.id, c.id + "+", c.id + "-review"].find(
            (id) => pairs[id]?.hash === hash(input)
          );
          if (!key) {
            missing.push(c.id);
            throw new Error("unmeasured review input");
          }
          if (key.endsWith("+")) expanded++;
          return response(input, model === FLASH ? pairs[key].F : pairs[key].C);
        }
      }
    } as unknown as Env;
    const result = await resolveRecalledTurn(env, c.pass.turn, c.pass.pool);
    if (missing.includes(c.id)) continue;
    if (calls.length > 1) reviews++;
    assert.deepEqual(calls, calls.length === 1 ? [FLASH] : [FLASH, REVIEW]);
    const g = gold(c);
    if (c.group === "focus") {
      assert.equal(calls.length, ["T-x1", "T-x4"].includes(c.id) ? 2 : 1);
      assert.deepEqual(result.sourceBranchIds, ["T-x1", "T-x4"].includes(c.id) ? ["trip"] : []);
      assert.deepEqual(
        result.assetBindings?.filter((b) => b.bind_mode !== "DROP"),
        g.files.map((asset_id) => ({ asset_id, bind_mode: "RAW_MEDIA" }))
      );
    }
    const files = (result.assetBindings ?? [])
      .filter((b) => b.bind_mode !== "DROP" && b.asset_id !== "new")
      .map((b) => b.asset_id);
    const ok = g.clarify
      ? !!result.clarification && !files.length
      : !result.clarification &&
        result.intent === g.intent &&
        result.targetBranchId === g.target &&
        JSON.stringify(result.mountBranchSummaries) === JSON.stringify(g.summaries) &&
        (c.pass.turn.uploads.length === 0 ||
          result.assetBindings?.some((b) => b.asset_id === "new" && b.bind_mode === "RAW_MEDIA")) &&
        (c.group === "focus"
          ? files.join() === g.files.join()
          : files.slice().sort().join() === g.files.slice().sort().join());
    if (!ok) failed.push(c.id);
    console.log(
      c.id,
      ok ? "OK" : "FAIL",
      calls.length,
      result.clarification ? "clarify" : result.intent,
      result.targetBranchId,
      files,
      result.mountBranchSummaries
    );
  }
  console.log({ reviews, expanded, failed, missing });
  assert.deepEqual(missing, []);
  assert.deepEqual(failed, []);
}
