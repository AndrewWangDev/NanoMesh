// Explicitly opt in with --live. This runner only uses the synthetic histories below.
// No application bindings, secrets, deployment, or user requests.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHistoryCandidates,
  describeAsset,
  rankHistory,
  semanticRank,
  validateVectors,
  RECALL_MODEL,
  recallCrossBranchCandidates
} from "../src/orchestration/assetRecall";
import { recallCrossBranchCandidates as baseline } from "./recall_baseline";
import { history, samples } from "./recall_samples";

async function compare() {
  const groups = (["design", "field", "travel"] as const).map((name) => {
    const options = history(name),
      assets = buildHistoryCandidates(options);
    return {
      name,
      options,
      assets,
      labels: samples[name],
      descriptions: assets.map(describeAsset)
    };
  });
  const texts = [
    ...new Set(
      groups.flatMap((g) => [
        ...g.descriptions,
        ...g.labels.filter((l) => l[2].length).map((l) => l[1])
      ])
    )
  ];
  const smoke = groups.find((g) => g.name === "field")!;
  const smokeQuery = smoke.labels[0][1];
  const bound = [...texts, smokeQuery, ...smoke.descriptions].reduce(
    (n, t) => n + Buffer.byteLength(t, "utf8") + 16,
    0
  );
  console.log("Synthetic inputs:", texts.length, "UTF-8 bytes plus allowance:", bound);
  assert(bound <= 23000);
  if (!process.argv.includes("--live")) {
    console.log("Dry run only. Use --live for Workers AI.");
    return;
  }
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
  const vectors = new Map<string, number[]>();
  try {
    const proxy = await getPlatformProxy<{
      AI: { run(model: string, input: { text: string[] }): Promise<unknown> };
    }>({ configPath, envFiles: [], persist: false });
    try {
      for (let start = 0; start < texts.length; start += 40) {
        const batch = texts.slice(start, start + 40);
        const t = Date.now();
        const rows = validateVectors(
          await proxy.env.AI.run(RECALL_MODEL, { text: batch }),
          batch.length
        );
        console.log("BGE-M3", rows.length, "x", rows[0].length, Date.now() - t, "ms");
        rows.forEach((v, i) => vectors.set(batch[i], v));
      }
      // Exercise the actual single-query + 50 descriptors binding as well as
      // the identical vectors shared by all comparative runs below.
      const start = Date.now();
      const live = await recallCrossBranchCandidates(smokeQuery, smoke.options, proxy.env.AI);
      console.log(
        "Live Stage 0A",
        live.status,
        Date.now() - start,
        "ms",
        live.recalled.map((a) => a.asset_id).join(",")
      );
      assert.equal(live.status, "semantic");
      assert(live.recalled.some((a) => a.asset_id === "a1"));
    } finally {
      await proxy.dispose();
    }
  } finally {
    unlinkSync(configPath);
    if (!readdirSync(dir).length) rmdirSync(dir);
  }
  const names = ["A1", "A2", "A3", "A4", "A4-c10", "A4-c60"];
  type Metric = { cases: number; total: number; hits: number; complete: number; macro: number };
  const counts = new Map<string, Metric>();
  const inc = (key: string, hit: number, total: number) => {
    const row = counts.get(key) ?? { cases: 0, total: 0, hits: 0, complete: 0, macro: 0 };
    row.cases++;
    row.total += total;
    row.hits += hit;
    row.complete += Number(hit === total);
    row.macro += hit / total;
    counts.set(key, row);
  };
  for (const { name, options, assets, labels, descriptions } of groups) {
    for (const [id, query, expected, category] of labels) {
      const required = expected.map((n) => "a" + n);
      assert.equal(new Set(required).size, required.length);
      assert(required.every((x) => assets.some((a) => a.asset_id === x)));
      if (!required.length) {
        console.log(id, "no history needed; excluded from recall");
        continue;
      }
      const values = validateVectors(
        { data: [query, ...descriptions].map((t) => vectors.get(t)) },
        assets.length + 1
      );
      const rank = semanticRank(assets, values);
      const lists = [
        baseline(query, { ...options, candidateBudgetK: 8 }).recalled,
        rankHistory(query, assets, options, rank, "semantic"),
        rankHistory(query, assets, options, rank, "hybrid"),
        rankHistory(query, assets, options, rank),
        rankHistory(query, assets, options, rank, "recent", 10),
        rankHistory(query, assets, options, rank, "recent", 60)
      ];
      const actual = await recallCrossBranchCandidates(query, options, {
        async run(model, input) {
          assert.equal(model, RECALL_MODEL);
          assert.deepEqual(input.text, [query, ...descriptions]);
          return { data: values };
        }
      });
      assert.equal(actual.status, "semantic");
      assert.deepEqual(actual.recalled, lists[3].slice(0, 8));
      const ten = await recallCrossBranchCandidates(
        query,
        { ...options, candidateBudgetK: 10 },
        {
          async run() {
            return { data: values };
          }
        }
      );
      assert.deepEqual(ten.recalled, lists[3].slice(0, 10));
      const details: string[] = [];
      for (const k of [8, 10]) {
        if (k === 10) lists[0] = baseline(query, { ...options, candidateBudgetK: k }).recalled;
        for (const [i, list] of lists.entries()) {
          const selected = new Set(list.slice(0, k).map((x) => x.asset_id));
          const hit = required.filter((x) => selected.has(x)).length;
          for (const bucket of ["all", name, category, ...(name === "travel" ? [] : ["initial"])])
            inc(bucket + "@" + k + " " + names[i], hit, required.length);
          if (i < 4) details.push(String(hit));
        }
      }
      console.log(
        id,
        category,
        required.join(","),
        "@8",
        details.slice(0, 4).join(""),
        "@10",
        details.slice(4).join("")
      );
    }
  }
  for (const [key, r] of counts)
    if (key.match(/^(all|design|field|travel|initial)@/) || key.match(/@8 A[1234]$/))
      console.log(
        key,
        "macro%",
        ((100 * r.macro) / r.cases).toFixed(2),
        "full",
        r.complete + "/" + r.cases,
        "assets",
        r.hits + "/" + r.total
      );
}
compare().catch((e) => {
  console.error(
    String(e.message)
      .replace(/[A-Za-z0-9_-]{28,}/g, "[redacted]")
      .slice(0, 500)
  );
  process.exitCode = 1;
});
