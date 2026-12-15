// Decision fields transcribed from the paired Workers AI runs on 2026-12-14.
// IDs are fixture row numbers. Keep this data independent of the gold labels.
// Only asset decisions are scored. Branches are retained where the operation selects one.
import assert from "node:assert/strict";
import {
  needsReview,
  preparePass,
  reviewPool,
  reviewAccepted,
  mountedIds,
  type Assessment,
  type Pass
} from "../src/orchestration/intentReview";
import type { IntentState } from "../src/orchestration/types";
type Row = [
  IntentState,
  Assessment["coverage"],
  number[],
  number[]?,
  number[]?,
  number[]?,
  string?
];
// Operation, coverage, bound, outside required, outside possible, uncertain, destination.
const first: Record<string, Row> = {
  D01: ["REBIND_ROOT", "SUFFICIENT", [1]],
  D09: ["SWITCH_BRANCH", "SUFFICIENT", [12, 3], [], [], [], "flat"],
  D14: ["CROSS_FUSION", "SUFFICIENT", [10, 4], [], [], [], "cats"],
  D15: ["REBIND_ROOT", "AMBIGUOUS", [9], [1]],
  D16: ["REBIND_ROOT", "AMBIGUOUS", [20]],
  D17: ["DETACH_RESET", "NONE", []],
  D18: ["DETACH_RESET", "NONE", []],
  "D-a": ["REBIND_ROOT", "SUFFICIENT", [6], [], [], [1]],
  "D-b": ["CROSS_FUSION", "SUFFICIENT", [6], [], [], [], "music"],
  "D-c": ["REBIND_ROOT", "AMBIGUOUS", [], [], [], [6, 11]],
  F14: ["REBIND_ROOT", "SUFFICIENT", [], [1]],
  F15: ["REBIND_ROOT", "AMBIGUOUS", [50]],
  F17: ["ANCHOR_TAIL", "NONE", []],
  F18: ["DETACH_RESET", "NONE", []],
  T02: ["CROSS_FUSION", "SUFFICIENT", [11, 4], [], [], [], "trip"],
  T08: ["REBIND_ROOT", "SUFFICIENT", [10]],
  T10: ["REBIND_ROOT", "SUFFICIENT", [14], [], [15]],
  T12: ["REBIND_ROOT", "SUFFICIENT", [24]],
  T13: ["REBIND_ROOT", "SUFFICIENT", [], [1]],
  T14: ["DETACH_RESET", "AMBIGUOUS", [22], [], [], [18]],
  T17: ["DETACH_RESET", "NONE", []],
  T18: ["ANCHOR_TAIL", "NONE", []],
  "T-a": ["REBIND_ROOT", "SUFFICIENT", [6]],
  "T-b": ["SWITCH_BRANCH", "SUFFICIENT", [1], [], [], [], "trip"],
  "T-c": ["REBIND_ROOT", "AMBIGUOUS", [], [], [], [3, 6]],
  "D-x1": ["REBIND_ROOT", "SUFFICIENT", [4]],
  "D-x2": ["DETACH_RESET", "NONE", []],
  "D-x3": ["REBIND_ROOT", "SUFFICIENT", [], [], [], [11, 6]],
  "D-x4": ["REBIND_ROOT", "SUFFICIENT", [], [7]],
  "T-x1": ["REBIND_ROOT", "SUFFICIENT", [], [3]],
  "T-x2": ["DETACH_RESET", "NONE", []],
  "T-x3": ["REBIND_ROOT", "SUFFICIENT", [24]],
  "T-x4": ["DETACH_RESET", "SUFFICIENT", [1]]
};
const second: Record<string, Row> = {
  "D15+": ["REBIND_ROOT", "SUFFICIENT", [1]],
  D16: ["REBIND_ROOT", "SUFFICIENT", [20]],
  "D-a": ["REBIND_ROOT", "SUFFICIENT", [6]],
  "D-c": ["REBIND_ROOT", "AMBIGUOUS", [], [], [], [6, 11]],
  "F14+": ["REBIND_ROOT", "SUFFICIENT", [1]],
  F15: ["REBIND_ROOT", "SUFFICIENT", [50]],
  "T10+": ["REBIND_ROOT", "SUFFICIENT", [15, 14]],
  "T13+": ["REBIND_ROOT", "SUFFICIENT", [1]],
  T14: ["REBIND_ROOT", "SUFFICIENT", [22]],
  "T-c": ["REBIND_ROOT", "AMBIGUOUS", [], [], [], [3, 6, 11]],
  "D-x3": ["REBIND_ROOT", "SUFFICIENT", [11], [], [], [6]],
  "D-x4+": ["REBIND_ROOT", "SUFFICIENT", [7]],
  "T-x1+": ["REBIND_ROOT", "AMBIGUOUS", [3]],
  "T-x4": ["REBIND_ROOT", "SUFFICIENT", [1], [4]]
};
function assessment(
  pass: Pass,
  [op, coverage, raw, required = [], possible = [], uncertain = [], target]: Row
): Assessment {
  const id = (i: number) => "a" + i;
  for (const n of [...raw, ...uncertain]) assert(pass.pool.some((a) => a.asset_id === id(n)));
  for (const n of [...required, ...possible])
    assert(pass.outside.some((a) => a.asset_id === id(n)));
  return {
    decision: {
      intent_op: op,
      target_branch_id: op === "DETACH_RESET" ? null : (target ?? pass.turn.active),
      asset_bindings: pass.pool.map((a) => ({
        asset_id: a.asset_id,
        bind_mode: raw.map(id).includes(a.asset_id)
          ? "RAW_MEDIA"
          : uncertain.map(id).includes(a.asset_id)
            ? "UNCERTAIN"
            : "DROP"
      })),
      source_branch_ids: [],
      delivery_confidence: "clear",
      needs_wider_recall: coverage === "MISSING"
    },
    coverage,
    required: required.map(id),
    possible: possible.map(id),
    margins: {}
  };
}
export function replay(cases: { id: string; pass: Pass; expected: string[]; coverage: string }[]) {
  let reviews = 0,
    expansions = 0;
  const unresolved: string[] = [],
    clarifications: string[] = [];
  for (const c of cases.filter((x) => !x.id.endsWith("+") && !x.id.endsWith("-review"))) {
    const f = assessment(c.pass, first[c.id]);
    let final: Assessment | null = f;
    const gate = needsReview(c.pass, f);
    if (gate.inconsistent) {
      reviews++;
      if (gate.expand) expansions++;
      const next = reviewPool(c.pass, f);
      assert(next);
      const key = c.id + (gate.expand ? "+" : "");
      const pass = preparePass(c.pass.turn, next);
      assert.deepEqual(pass.input, cases.find((x) => x.id === key)?.pass.input, key);
      const result = assessment(pass, second[key]);
      final = reviewAccepted(f, pass, result) ? result : null;
    }
    if (!final) clarifications.push(c.id);
    const ok = final
      ? c.coverage !== "AMBIGUOUS" &&
        mountedIds(final).sort().join() === c.expected.slice().sort().join()
      : c.coverage === "AMBIGUOUS";
    if (!ok) unresolved.push(c.id);
    console.log(
      c.id,
      gate.expand ? "expand" : gate.inconsistent ? "review" : "direct",
      final ? mountedIds(final).join(",") || "no files" : "clarify",
      ok ? "OK" : "unresolved"
    );
  }
  console.log({ reviews, expansions, clarifications, unresolved });
  assert.equal(reviews, Object.keys(second).length);
  assert.deepEqual(unresolved, ["D-x3", "T-x1", "T-x4"]);
}
