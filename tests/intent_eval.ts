// Explicitly opt in with --live. This runner only uses the synthetic histories below.
// No application bindings, secrets, deployment, or user requests.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHistoryCandidates } from "../src/orchestration/assetRecall";
import {
  preparePass,
  prepareReviewPass,
  parseAnswers,
  FLASH,
  REVIEW
} from "../src/orchestration/intentReview";
import { history, samples } from "./recall_samples";

// Fixed pools independent of the decision model. The extra queries were run after gate selection.
const fixtures: [string, number[], string?, number[]?][] = [
  ["D01", [9, 6, 1, 7, 10, 20, 4, 8]],
  ["D09", [12, 13, 10, 3, 16, 6, 2, 8]],
  ["D14", [10, 17, 20, 5, 4, 7, 8, 2]],
  ["D15", [20, 9, 11, 19, 5, 2, 16, 17]],
  ["D15+", [1, 20, 9, 11, 19, 5, 2, 16, 17]],
  ["D16", [10, 5, 19, 20, 6, 7, 8, 1]],
  ["D17", [1, 2, 3, 4, 5, 6, 7, 8]],
  ["D18", [20, 5, 9, 10, 6, 7, 8, 1]],
  ["D-a", [1, 2, 3, 4, 5, 6, 7, 8], "请找出我上传的第二张图", [6]],
  ["D-b", [6, 11, 20, 9, 4, 5, 18, 2], "对比新附件和海边演出的那份原稿", [6]],
  [
    "D-c",
    [6, 11, 20, 9, 4, 5, 18, 2],
    "两张同名 draft.png 中任选之前我指定的那张，我没说是哪张",
    []
  ],
  ["F14", [50, 49, 48, 47, 46, 45, 44, 43]],
  ["F14+", [1, 50, 49, 48, 47, 46, 45, 44, 43]],
  ["F15", [41, 42, 43, 44, 45, 46, 47, 50]],
  ["F17", [50, 29, 39, 30, 4, 1, 2, 3]],
  ["F18", [50, 49, 48, 47, 46, 45, 44, 43]],
  ["T02", [24, 11, 8, 2, 4, 1, 16, 19]],
  ["T02-review", [24, 11, 8, 2, 4, 1, 16, 19]],
  ["T08", [22, 18, 5, 10, 4, 8, 15, 21]],
  ["T10", [13, 14, 24, 2, 8, 1, 17, 22]],
  ["T10+", [15, 13, 14, 24, 2, 8, 1, 17, 22]],
  ["T12", [19, 6, 11, 24, 4, 3, 2, 1]],
  ["T13", [24, 23, 22, 21, 20, 19, 18, 17]],
  ["T13+", [1, 24, 23, 22, 21, 20, 19, 18, 17]],
  ["T14", [5, 10, 18, 22, 21, 17, 12, 13]],
  ["T17", [17, 1, 4, 22, 6, 5, 2, 14]],
  ["T18", [17, 1, 4, 22, 6, 5, 2, 14]],
  ["T-a", [11, 19, 24, 6, 4, 1, 2, 3], "What did the second voice recording say?", [6]],
  ["T-b", [11, 19, 24, 6, 4, 1, 2, 3], "回到旅行分支，用第一张照片写游记", [1]],
  ["T-c", [1, 3, 4, 5, 6, 7, 11, 24], "我忘了是哪份 voice.m4a，请先问我确认", []]
];
export function fixedCases() {
  const extra: typeof fixtures = [
    ["D-x1", [14, 11, 2, 6, 8, 5, 12, 4], "请把最早由你生成的图打开", [4]],
    ["D-x2", [14, 11, 2, 6, 8, 5, 12, 4], "把之前提过的海报和语音都放一边，写一篇全新的日记", []],
    ["D-x3", [14, 11, 2, 6, 8, 5, 12, 4], "Compare the two files named draft.png.", [6, 11]],
    ["D-x4", [14, 11, 2, 6, 8, 5, 12, 4], "请重新听我第二次发来的音频", [7]],
    ["T-x1", [9, 22, 11, 6, 19, 24, 1, 12], "听一下第一条语音", [3]],
    ["T-x2", [9, 22, 11, 6, 19, 24, 1, 12], "请只根据上段文字写一个标题，标题中要有图像二字", []],
    ["T-x3", [9, 22, 11, 6, 19, 24, 1, 12], "最后录下的那段里顾客怎么说？", [24]],
    [
      "T-x4",
      [9, 22, 11, 6, 19, 24, 1, 12],
      "Could you compare my first two uploaded photos?",
      [1, 4]
    ]
  ];
  // Additional fixed pools include the directory choices returned by Flash.
  const expanded: typeof fixtures = [
    ["D-x4+", [7, 14, 11, 2, 6, 8, 5, 12, 4], extra[3][2], extra[3][3]],
    ["T-x1+", [3, 9, 22, 11, 6, 19, 24, 1, 12], extra[4][2], extra[4][3]],
    ["T-x4+", [4, 9, 22, 11, 6, 19, 24, 1, 12], extra[7][2], extra[7][3]]
  ];
  return [...fixtures, ...extra, ...expanded].map(([id, ids, q, gold]) => {
    const name = id.startsWith("D") ? "design" : id.startsWith("T") ? "travel" : "field";
    const sample = samples[name].find((l) => l[0] === id.replace("+", "").replace("-review", ""));
    const opts = history(name),
      all = buildHistoryCandidates(opts);
    const pool = ids.map((i) => all[i - 1]);
    const expected = (gold ?? sample![2]).map((i) => "a" + i);
    const coverage = id.endsWith("-c")
      ? "AMBIGUOUS"
      : !expected.length
        ? "NONE"
        : expected.some((x) => !pool.some((a) => a.asset_id === x))
          ? "MISSING"
          : "SUFFICIENT";
    const base = preparePass(
      {
        prompt: q ?? sample![1],
        history: all,
        active: opts.activeBranchId!,
        summary: "刚才的文字总结：本周完成了初步方案。",
        branches: opts.branchCatalog!,
        uploads:
          id === "D-b"
            ? [
                {
                  asset_id: "new",
                  source_digest: "new",
                  modality: "image",
                  filename: "new.png",
                  mime_type: "image/png",
                  file_size: 128,
                  consumed: false,
                  is_new: true
                }
              ]
            : []
      },
      pool
    );
    const pass = id.endsWith("-review")
      ? prepareReviewPass(base.turn, pool, { countMismatch: true, required: [], possible: [] })
      : base;
    assert.equal(new Set(pool).size, ids.length);
    const group = ["D-x3", "T-x1", "T-x1+", "T-x2", "T-x4", "T-x4+"].includes(id)
      ? "focus"
      : [
            "D-c",
            "T-c",
            "D-x1",
            "D-x2",
            "D-x4",
            "D-x4+",
            "T-x3",
            "T-b",
            "T17",
            "T18",
            "T-a",
            "D-a",
            "T10",
            "T10+"
          ].includes(id)
        ? "controls"
        : "remaining";
    return { id, pass, expected, coverage, group };
  });
}
async function compare() {
  const cases = fixedCases().filter(
    (c) =>
      process.argv.includes("--replay") ||
      process.argv.includes("--verify") ||
      process.argv.includes("--" + c.group) ||
      process.argv.includes("--id=" + c.id)
  );
  assert(cases.length, "Select --focus, --controls or --remaining");
  const bytes = cases.reduce((n, c) => n + Buffer.byteLength(JSON.stringify(c.pass.input)), 0);
  console.log("Synthetic pairs, bytes per model", cases.length, bytes);
  if (process.argv.includes("--replay")) {
    const { replay } = await import("./intent_replay");
    return replay(cases);
  }
  if (process.argv.includes("--verify")) {
    const { verifyPairs } = await import("./intent_pairs");
    return verifyPairs(cases);
  }
  assert(bytes < 450000);
  if (!process.argv.includes("--live")) return;
  const { getPlatformProxy } = await import("wrangler");
  const dir = mkdtempSync(join(tmpdir(), "nm-recall-"));
  const configPath = join(dir, "ai.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "nm-recall-local",
      compatibility_date: "2024-09-23",
      ai: { binding: "AI", remote: true }
    })
  );
  try {
    const proxy = await getPlatformProxy<{
      AI: { run(model: string, input: unknown): Promise<any> };
    }>({ configPath, envFiles: [], persist: false });
    try {
      for (const [i, c] of cases.entries()) {
        if (process.argv.includes("--probe") && i > 0) break;
        for (const model of i % 2 ? [REVIEW, FLASH] : [FLASH, REVIEW]) {
          const start = Date.now();
          const raw = await proxy.env.AI.run(model, c.pass.input);
          const ms = Date.now() - start;
          if (i === 0)
            console.log(
              "sample",
              model,
              JSON.stringify(raw.answers?.history_coverage),
              JSON.stringify(raw.usage)
            );
          const result = parseAnswers(c.pass, raw);
          assert(result, "Invalid decision " + c.id + " " + model);
          const { decision: d, coverage, required, possible, margins } = result;
          const mounted = d.asset_bindings
            .filter((x) => x.bind_mode !== "DROP" && x.bind_mode !== "UNCERTAIN")
            .map((x) => x.asset_id);
          const uncertain = d.asset_bindings
            .filter((x) => x.bind_mode === "UNCERTAIN")
            .map((x) => x.asset_id);
          const exact =
            coverage === c.coverage &&
            [...mounted, ...required].sort().join() === c.expected.slice().sort().join() &&
            (!uncertain.length || coverage === "AMBIGUOUS");
          console.log(
            "PAIR",
            JSON.stringify({
              id: c.id,
              model: model === FLASH ? "F" : "C",
              choices: Object.fromEntries(
                Object.entries(raw.answers as Record<string, { choice: string }>)
                  .filter(([, a]) => !["DROP", "IRRELEVANT"].includes(a.choice))
                  .map(([k, a]) => [k, a.choice])
              ),
              unresolved: result.unresolved,
              ms,
              tokens: raw.usage?.input_tokens,
              exact,
              expected: c.expected,
              label: c.coverage,
              op: d.intent_op,
              target: d.target_branch_id,
              coverage,
              mounted,
              required,
              possible,
              uncertain,
              margin: margins.history_coverage,
              mode: d.asset_bindings.filter((x) => x.bind_mode !== "DROP").map((x) => x.bind_mode),
              min: Math.min(...Object.values(margins))
            })
          );
        }
      }
    } finally {
      await proxy.dispose();
    }
  } finally {
    unlinkSync(configPath);
    if (!readdirSync(dir).length) rmdirSync(dir);
  }
}
if (process.argv[1]?.endsWith("intent_eval.ts"))
  compare().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
