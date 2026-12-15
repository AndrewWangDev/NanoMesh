import type { MultiRoundIntentAssetOptions, RecalledAssetCandidate } from "./intent";
import { cosineSimilarity } from "./scoring";

export const MAX_JEV_ASSET_QUESTIONS = 10;
export const RECALL_MODEL = "@cf/baai/bge-m3";
const DEFAULT_K = 8;
const MAX_BATCH_ITEMS = 51; // Includes the query. One bounded synchronous request per turn.
const MAX_BATCH_BYTES = 48_000;
const EMBEDDING_TIMEOUT_MS = 6500;
// Selected on the design and field fixtures before evaluating the travel holdout.
const RRF_K = 4;

type Candidate = RecalledAssetCandidate;
type Options = MultiRoundIntentAssetOptions;
type Embedder = { run(model: string, input: { text: string[] }): Promise<unknown> };
type Rank = Map<string, number>;

export function boundPromptText(text: string, maxChars: number) {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  let headEnd = half;
  if (headEnd > 0 && headEnd < text.length) {
    const code = text.charCodeAt(headEnd - 1);
    if (code >= 0xd800 && code <= 0xdbff) headEnd--;
  }
  let tailStart = text.length - half;
  if (tailStart > 0 && tailStart < text.length) {
    const code = text.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) tailStart++;
  }
  return text.slice(0, headEnd) + "\n...\n" + text.slice(tailStart);
}

function excerpt(text = "", limit = 160) {
  return text
    .slice(0, limit * 2)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

// Match the same general-purpose entries consumed during manifest hydration.
export function objectiveCache(cache: NonNullable<Options["perceptualCache"]>, digest?: string) {
  if (!digest) return undefined;
  const direct = cache[digest];
  if (direct?.extracted_text && (!direct.task_scope || direct.task_scope === "objective_full"))
    return direct;
  return Object.values(cache)
    .filter(
      (e) =>
        e?.source_digest === digest &&
        e.extracted_text &&
        (!e.task_scope || e.task_scope === "objective_full")
    )
    .sort((a, b) => b.updated_at - a.updated_at)[0];
}

export function buildHistoryCandidates(options: Options): Candidate[] {
  const seen = new Set<string>();
  const result: Candidate[] = [];
  // An authoritative empty ledger must not be supplemented from the client.
  const history = options.sessionAssetLedger ?? (options.assets ?? []).filter((a) => !a.is_new);
  for (const a of history) {
    if (!a.asset_id || a.asset_id === "virtual-text-asset" || seen.has(a.asset_id)) continue;
    seen.add(a.asset_id);
    const objective = objectiveCache(options.perceptualCache ?? {}, a.source_digest);
    const cached = a.cached_perceptual_text || objective?.extracted_text || "";
    const commit = a.introduced_commit_id
      ? options.sessionCommits?.[a.introduced_commit_id]
      : undefined;
    // A rerun can replace output_summary on the original commit. Only the original
    // instruction is shared by its different revisions.
    const snippet =
      objective?.summary_snippet ||
      a.summary_snippet ||
      cached ||
      (a.modality === "text_doc" ? a.in_memory_text : "");
    result.push({
      asset_id: a.asset_id,
      filename: a.filename || "attachment",
      modality: String(a.modality) === "pdf" ? "text_doc" : a.modality || "text_doc",
      origin: a.origin === "generated" ? "generated" : "upload",
      branch_id: a.branch_id || options.activeBranchId || "main",
      introduced_round: a.introduced_round || 1,
      source_digest: a.source_digest,
      summary_snippet: excerpt(snippet, 120) || undefined,
      introduction: excerpt(commit?.user_prompt) || undefined,
      has_cached_text: !!cached.trim(),
      recall_score: 0
    });
  }
  // Compute order before ranking. The ledger is chronological, but multiple
  // uploads may share the same timestamp. Commit arrays preserve their order.
  const positions = new Map<string, number>();
  for (const c of Object.values(options.sessionCommits ?? {})) {
    if (Array.isArray(c.introduced_asset_ids))
      c.introduced_asset_ids.forEach((id, i) => positions.set(id, i));
    if (Array.isArray(c.generated_asset_ids))
      c.generated_asset_ids.forEach((id, i) => positions.set(id, i));
  }
  [...result]
    .sort(
      (a, b) =>
        a.introduced_round - b.introduced_round ||
        Number(a.origin === "generated") - Number(b.origin === "generated") ||
        (positions.get(a.asset_id) ?? -1) - (positions.get(b.asset_id) ?? -1)
    )
    .forEach((a, i) => {
      a.historyIndex = i;
    });
  return result;
}

export function describeAsset(a: Candidate) {
  return [excerpt(a.filename, 100), a.modality, a.origin, a.introduction, a.summary_snippet]
    .filter(Boolean)
    .join(" | ");
}

// Match observed text, never infer a modality from a word in the query.
function terms(text: string) {
  const result = new Set<string>();
  for (const word of text
    .normalize("NFKC")
    .toLowerCase()
    .match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) || []) {
    if (/^\p{Script=Han}/u.test(word) && word.length > 1) {
      for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1));
    } else result.add(word);
  }
  return result;
}

function rankByValue(scores: Array<[string, number]>): Rank {
  scores.sort((a, b) => b[1] - a[1]);
  const ranks: Rank = new Map();
  let position = 1;
  scores.forEach(([id, value], i) => {
    if (i && scores[i - 1][1] !== value) position = i + 1;
    ranks.set(id, position);
  });
  return ranks;
}

function lexicalRank(prompt: string, assets: Candidate[]) {
  // Bound tokenization even on oversized requests. Keep the full directive
  // untouched for arbitration and execution.
  const query = (prompt.length > 8192 ? prompt.slice(0, 4096) + " " + prompt.slice(-4096) : prompt)
    .normalize("NFKC")
    .toLowerCase();
  const words = terms(query);
  const scores: Array<[string, number]> = [];
  for (const a of assets) {
    const name = a.filename.normalize("NFKC").toLowerCase();
    const tokens = terms([name, a.introduction, a.summary_snippet].filter(Boolean).join(" "));
    let overlap = 0;
    for (const w of tokens) if (words.has(w)) overlap++;
    const score =
      name && name !== "attachment" && query.includes(name)
        ? 1
        : overlap / Math.max(1, words.size + tokens.size);
    if (score) scores.push([a.asset_id, score]);
  }
  return rankByValue(scores);
}

function recentRank(assets: Candidate[], options: Options) {
  const active = options.activeBranchId || "main";
  const validIds = new Set(assets.map((a) => a.asset_id));
  const lastUse = new Map<string, number>();
  const remember = (id: unknown, round: number) => {
    if (typeof id !== "string" || !validIds.has(id)) return;
    lastUse.set(id, Math.max(round, lastUse.get(id) || 0));
  };
  for (const a of assets)
    if (a.branch_id === active && a.origin === "upload") remember(a.asset_id, a.introduced_round);
  for (const c of Object.values(options.sessionCommits || {})) {
    if (c.branch_id !== active) continue;
    if (Array.isArray(c.generated_asset_ids)) {
      for (const id of c.generated_asset_ids) remember(id, c.round_index);
    }
    if (Array.isArray(c.mounted_assets)) {
      for (const m of c.mounted_assets) remember(m?.asset_id, c.round_index);
    }
  }
  for (const a of assets) {
    if (a.branch_id === active && a.origin === "generated" && !options.sessionCommits)
      remember(a.asset_id, a.introduced_round);
  }
  return rankByValue([...lastUse]);
}

export function validateVectors(raw: unknown, count: number) {
  const rows = (raw as { data?: unknown })?.data;
  if (
    !Array.isArray(rows) ||
    rows.length !== count ||
    !rows.every(
      (v) =>
        Array.isArray(v) &&
        v.length > 0 &&
        v.length === rows[0].length &&
        v.every(Number.isFinite) &&
        v.some((x) => x !== 0)
    )
  )
    throw new Error("Invalid embedding batch");
  return rows as number[][];
}

export function semanticRank(assets: Candidate[], vectors: number[][]) {
  // An orthogonal or opposite vector has no positive evidence. In particular, a
  // large tie at zero must not award the second-place vote to every distractor.
  const scores: Array<[string, number]> = [];
  assets.forEach((a, i) => {
    const sim = cosineSimilarity(vectors[0], vectors[i + 1]);
    if (sim > 0) scores.push([a.asset_id, sim]);
  });
  return rankByValue(scores);
}

export function rankHistory(
  prompt: string,
  assets: Candidate[],
  options: Options,
  semantic: Rank,
  mode: "semantic" | "hybrid" | "recent" = "recent",
  k = RRF_K
) {
  const rankings = [semantic];
  if (mode !== "semantic") rankings.push(lexicalRank(prompt, assets));
  if (mode === "recent") rankings.push(recentRank(assets, options));
  return assets
    .map((a) => {
      let score = 0;
      for (const list of rankings) {
        const r = list.get(a.asset_id);
        if (r !== undefined) score += 1 / (k + r);
      }
      // Keep the RRF order while expressing each list's maximum contribution
      // as four points. Stage 0C preserves this order for unexamined files.
      return { ...a, recall_score: score * (k + 1) * 4 };
    })
    .sort(
      (a, b) =>
        b.recall_score - a.recall_score ||
        b.introduced_round - a.introduced_round ||
        (a.asset_id < b.asset_id ? -1 : a.asset_id > b.asset_id ? 1 : 0)
    );
}

async function getRank(prompt: string, assets: Candidate[], ai?: Embedder) {
  if (!ai || !prompt.trim()) return { rank: new Map<string, number>(), status: "unavailable" };
  if (assets.length + 1 > MAX_BATCH_ITEMS)
    return { rank: new Map<string, number>(), status: "budget" };
  const text = [boundPromptText(prompt, 4096), ...assets.map(describeAsset)];
  if (new TextEncoder().encode(text.join("\n")).length > MAX_BATCH_BYTES)
    return { rank: new Map<string, number>(), status: "budget" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      ai.run(RECALL_MODEL, { text }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Embedding timeout")), EMBEDDING_TIMEOUT_MS);
      })
    ]);
    return {
      rank: semanticRank(assets, validateVectors(response, text.length)),
      status: "semantic"
    };
  } catch {
    return { rank: new Map<string, number>(), status: "failed" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function recallCrossBranchCandidates(
  currentPrompt: string,
  options: Options = {},
  ai?: Embedder
) {
  const inputK = options.candidateBudgetK;
  const k = Number.isInteger(inputK)
    ? Math.min(MAX_JEV_ASSET_QUESTIONS, Math.max(4, inputK!))
    : DEFAULT_K;
  const history = buildHistoryCandidates(options);
  const query = currentPrompt.trim();
  if (query.length > 8192)
    console.warn("[Stage 0A] Lexical lookup limited to first and last 4096 characters");
  const { rank, status } =
    history.length <= k
      ? { rank: new Map<string, number>(), status: "all" }
      : await getRank(query, history, ai);
  if (status !== "all" && status !== "semantic") {
    console.warn(
      "[Stage 0A] Using text and recency ranking for all assets",
      status,
      history.length
    );
  }
  const allHistorical = rankHistory(query, history, options, rank);
  const recalled = allHistorical.slice(0, k);
  const directory = allHistorical
    .slice(k)
    .map(({ asset_id, filename, branch_id, introduced_round, origin, modality }) => ({
      asset_id,
      filename,
      branch_id,
      introduced_round,
      origin,
      modality
    }));
  return { allHistorical, recalled, directory, status };
}
