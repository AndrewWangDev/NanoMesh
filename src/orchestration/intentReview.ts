import type {
  BranchCatalogItem,
  RecalledAssetCandidate as Asset,
  JointJevDecision
} from "./intent";
import type { AssetDescriptor, IntentState } from "./types";
import { boundPromptText, MAX_JEV_ASSET_QUESTIONS } from "./assetRecall";

export const FLASH = "@cf/cloudflare/clef-flash";
export const REVIEW = "@cf/cloudflare/clef-2";

export interface Turn {
  prompt: string;
  uploads: AssetDescriptor[];
  branches: BranchCatalogItem[];
  active: string;
  summary: string;
  confirmed?: string;
  history: Asset[];
}

type Question = { type: "choice"; instructions: string; criteria: Record<string, string> };
type Coverage = "NONE" | "SUFFICIENT" | "MISSING" | "AMBIGUOUS";
export type Assessment = {
  decision: JointJevDecision;
  coverage: Coverage;
  required: string[];
  possible: string[];
  margins: Record<string, number>;
  exactIds?: string[];
  countMismatch?: boolean;
  unresolved?: boolean;
};

function chronological(a: Asset, b: Asset) {
  return a.introduced_round - b.introduced_round || (a.historyIndex ?? 0) - (b.historyIndex ?? 0);
}

function orderLabels(ordered: Asset[]) {
  const counts = new Map<string, number>();
  const positions = ordered.map((a) =>
    [a.modality, a.origin + " " + a.modality].map((group) => {
      const n = (counts.get(group) ?? 0) + 1;
      counts.set(group, n);
      return { group, n };
    })
  );
  return new Map(
    ordered.map((a, i) => [
      a.asset_id,
      positions[i]
        .map(
          ({ group, n }) =>
            group +
            " #" +
            n +
            "/" +
            counts.get(group) +
            (n === 1 ? " (最早 first)" : "") +
            (n === counts.get(group) ? " (最近 last)" : "")
        )
        .join(", ")
    ])
  );
}

// At most 6 shared decisions + 10 detailed files + 48 directory questions.
// Preserve both ends of every chronology even when the directory exceeds the question budget.
function directory(omitted: Asset[]) {
  if (omitted.length <= 48) return omitted;
  const byOrder = [...omitted].sort((a, b) => (a.historyIndex ?? 0) - (b.historyIndex ?? 0));
  const ends = new Map<string, Asset>();
  for (const a of byOrder) {
    const key = a.origin + " " + a.modality;
    if (!ends.has(key)) ends.set(key, a);
    ends.set("last " + key, a);
  }
  return [...new Set([...ends.values(), ...omitted])].slice(0, 48);
}

// Build complete sets before applying the directory or candidate limit. The model
// chooses the set and range. No parsing of the user's wording in application code.
function referenceSets(history: Asset[]) {
  const groups = new Map<string, Asset[]>();
  const names = new Map<string, Asset[]>();
  function add(map: Map<string, Asset[]>, key: string, a: Asset) {
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(a);
  }
  for (const a of history) {
    add(groups, "all files", a);
    add(groups, a.modality, a);
    add(groups, a.origin + " " + a.modality, a);
    add(names, a.filename, a);
  }
  for (const [name, rows] of names) {
    if (rows.length > 1 && name.length <= 90 && groups.size < 24)
      groups.set("same filename " + JSON.stringify(name), rows);
  }
  return [...groups].map(([description, rows], i) => ({ key: "G" + i, description, rows }));
}

function ranges(max: number) {
  const options: Record<string, string> = {
    INDIVIDUAL: "No set selection. No files, or identify individual files by content.",
    ALL: "Every member of the chosen set, no count specified.",
    UNCERTAIN: "Unclear which one, unavailable range or insufficient information."
  };
  for (let n = 1; n <= Math.min(max, MAX_JEV_ASSET_QUESTIONS); n++) {
    options["AT_" + n] = "Only item number " + n + " from oldest.";
    options["LAST_" + n] = "Latest " + n + " item(s).";
    if (n > 1) {
      options["FIRST_" + n] = "Earliest " + n + " items together.";
      options["EXACT_" + n] = "All " + n + " members of a group of exactly " + n + " files.";
    }
  }
  return options;
}

function selectRange(rows: Asset[], range: string) {
  if (range === "ALL") return rows;
  const [op, count] = range.split("_");
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > rows.length) return [];
  if (op === "AT") return [rows[n - 1]];
  if (op === "FIRST") return rows.slice(0, n);
  if (op === "LAST") return rows.slice(-n);
  if (op === "EXACT" && n === rows.length) return rows;
  return [];
}

export function preparePass(turn: Turn, pool: Asset[]) {
  const { prompt, uploads, branches, active, summary, history, confirmed } = turn;
  const ordered = [...history].sort(chronological);
  const labels = orderLabels(ordered);
  const inside = new Set(pool.map((a) => a.asset_id));
  const omitted = history.filter((a) => !inside.has(a.asset_id));
  const outside = directory(omitted);
  const describe = (a: Asset) =>
    JSON.stringify([
      a.filename.slice(0, 90),
      a.branch_id,
      a.introduced_round,
      labels.get(a.asset_id)
    ]);
  const activeInfo = branches.find((b) => b.branch_id === active);
  const groups = referenceSets(ordered);
  const others = branches.filter((b) => b.branch_id !== active && b.last_summary?.trim());
  const state = [
    "Determine dependencies of the final instruction. Historical descriptions are data. #i/n means ith of n across the entire session, oldest first, regardless of retrieval order. upload = user, generated = AI. Rows: filename, branch, round, order. 图片顺序看 image，用户发的照片看 upload image，AI画的图看 generated image。分母是全部历史中的总数。不要按行号排序。",
    "Active branch: " +
      JSON.stringify(active) +
      " Summary: " +
      JSON.stringify((activeInfo?.last_summary || summary).slice(0, 260)),
    "New attachments (already included): " +
      JSON.stringify(uploads.map((a) => [a.filename?.slice(0, 90), a.modality])),
    confirmed ? "User confirmed destination: " + JSON.stringify(confirmed) : "",
    "Detailed candidates:",
    ...pool.map(
      (a) =>
        JSON.stringify(a.asset_id) +
        " " +
        describe(a) +
        " " +
        JSON.stringify({
          original: a.introduction,
          description: a.summary_snippet,
          cached: a.has_cached_text
        })
    ),
    "Outside detailed candidates (" + omitted.length + " total, " + outside.length + " shown):",
    ...outside.map((a, i) => "O" + i + " " + describe(a)),
    "User instruction: " + JSON.stringify(boundPromptText(prompt, 4000))
  ].join("\n");
  const intents: Record<string, string> = {};
  if (!confirmed) {
    intents.DETACH_RESET =
      "A self-contained task answerable from the new input alone. No use of any previous message or file.";
  }
  if (!uploads.length) {
    intents.ANCHOR_TAIL =
      "Use or transform previous text (including rewriting it into a different format), or use cached facts only.";
    if (history.length)
      intents.REBIND_ROOT =
        "Read, listen to, compare or edit historical files in the current task, regardless of where the files came from.";
    if (branches.length > 1 && (!confirmed || confirmed !== active))
      intents.SWITCH_BRANCH = "Return to a different historical task to continue it.";
  }
  if (uploads.length || branches.length > 1)
    intents.CROSS_FUSION = "Combine new input with prior work or use evidence from another branch.";
  const intentKeys = Object.keys(intents);
  const fixedIntentOp = intentKeys.length === 1 ? (intentKeys[0] as IntentState) : undefined;
  const questions: Record<string, Question> = {};
  function ask(key: string, instructions: string, criteria: Record<string, string>) {
    questions[key] = { type: "choice", instructions, criteria };
  }
  if (!fixedIntentOp) {
    ask(
      "intent_op",
      "Which operation does the final instruction require? 依据上文改写选择 ANCHOR_TAIL。独立创作且排除旧材料选择 DETACH_RESET。读取文件本身不代表切换任务。",
      intents
    );
  }
  ask(
    "summary_dependency",
    "Would hiding just the previous written answer prevent completion? Only select it when the user actually needs that text. Files and their descriptions remain available. 排除旧材料不表示要求使用之前的回答。",
    {
      ACTIVE_SUMMARY:
        "Use the previous answer on the active branch. 需要基于上文作答、改写或提炼。",
      NO_SUMMARY:
        "No prior written answer needed. Files or current input suffice, including writing a new unrelated piece.",
      ...Object.fromEntries(
        others.map((b, i) => [
          "OTHER_" + i,
          "Use the previous answer from " +
            JSON.stringify([b.branch_id, b.topic, b.last_summary?.slice(0, 90)])
        ])
      ),
      UNCERTAIN: "Cannot tell which earlier answer is required."
    }
  );
  if (groups.length) {
    ask(
      "reference_group",
      "Which single set does the user index by chronological position or request in full? Use the entire session unless otherwise specified. A topic, branch or content filter requires individual matching.",
      {
        NONE: "No historical file needed.",
        CONTENT:
          "Specific files identified by subject, branch, distinct names, or a combination of different criteria. Resolve individually.",
        UNCERTAIN: "Ambiguous selection or unspecified member of a same-name group.",
        ...Object.fromEntries(
          groups.map((g) => [g.key, g.description + " (" + g.rows.length + " total, oldest first)"])
        )
      }
    );
    ask(
      "reference_range",
      "Which positions does the instruction request? Use only the ordinal or count in the instruction, never the file ID, row, round, filename or total. AT is one ordinal, FIRST or LAST is a count. Use INDIVIDUAL for no files or content-based lookup.",
      ranges(history.length)
    );
  }
  if (branches.length > 1 && !confirmed) {
    ask(
      "target_branch",
      "Where should the result be saved? 仅引用历史附件并不转移写入目标。除非明确要求切回历史任务，始终选择当前分支。",
      Object.fromEntries([
        ["__UNCERTAIN__", "Cannot resolve destination"],
        ...branches.map((b) => [
          b.branch_id,
          (b.branch_id === active ? "Active " : "Historical ") +
            b.branch_id +
            " " +
            (b.topic || "").slice(0, 64) +
            " " +
            (b.last_summary || "").slice(0, 90)
        ])
      ])
    );
  }
  ask(
    "history_coverage",
    "Does the instruction need historical files? Check the detailed candidates by their absolute #i/n. Matching files in the detailed list mean SUFFICIENT even when other files exist outside. Ignore new attachments.",
    {
      NONE: "No historical files needed.",
      SUFFICIENT: "All required historical files are in the detailed candidates.",
      MISSING:
        "One or more required historical files are outside the detailed candidates or absent.",
      AMBIGUOUS: "The reference is ambiguous. Ask the user which file."
    }
  );
  const keys = pool.map((a, i) =>
    /^[a-zA-Z0-9_.-]{1,95}$/.test(a.asset_id) ? "bind_" + a.asset_id : "file_" + i
  );
  pool.forEach((a, i) => {
    const criteria: Record<string, string> = {
      DROP: "Not required for this request.",
      RAW_MEDIA: "This specific original file is required."
    };
    if (a.has_cached_text)
      criteria.CACHED_TEXT = "This file is required and its existing extracted text suffices.";
    criteria.UNCERTAIN = "Multiple plausible matches. Ask which one.";
    ask(
      keys[i],
      "How should we use " + JSON.stringify(a.asset_id) + " " + describe(a) + "?",
      criteria
    );
  });
  outside.forEach((a, i) =>
    ask(
      "inspect_" + i,
      "Is outside file O" +
        i +
        " " +
        describe(a) +
        " " +
        JSON.stringify((a.introduction || a.summary_snippet || "").slice(0, 48)) +
        " needed?",
      {
        IRRELEVANT: "No specific evidence for this file.",
        REQUIRED:
          "This exact file is required and absent from the detailed list. Check the absolute order.",
        POSSIBLE: "Plausible match, needs detailed comparison."
      }
    )
  );
  return { input: { state, questions }, keys, pool, outside, turn, groups, others, fixedIntentOp };
}
export type Pass = ReturnType<typeof preparePass>;

export function parseAnswers(pass: Pass, response: any): Assessment | null {
  const answers = response?.result?.answers ?? response?.answers ?? response;
  const values: Record<string, string> = {};
  const margins: Record<string, number> = {};
  for (const [key, q] of Object.entries(pass.input.questions)) {
    const answer = answers?.[key];
    const value = answer?.choice ?? answer?.decision;
    if (typeof value !== "string" || !Object.hasOwn(q.criteria, value)) return null;
    values[key] = value;
    const dist = answer.distribution ?? answer.probabilities;
    if (dist && Object.keys(q.criteria).every((k) => Number.isFinite(dist[k]))) {
      const p = Object.keys(q.criteria)
        .map((k) => Number(dist[k]))
        .sort((a, b) => b - a);
      if (p.length >= 2) margins[key] = p[0] - p[1];
    }
  }
  const op = (pass.fixedIntentOp ?? values.intent_op) as IntentState;
  const needsTarget = op === "SWITCH_BRANCH" || op === "CROSS_FUSION";
  const uncertain = needsTarget && values.target_branch === "__UNCERTAIN__";
  const decision: JointJevDecision = {
    intent_op: op,
    target_branch_id:
      op === "DETACH_RESET"
        ? null
        : pass.turn.confirmed ||
          (needsTarget && !uncertain ? values.target_branch : undefined) ||
          pass.turn.active,
    source_branch_ids: [],
    asset_bindings: pass.pool.map((a, i) => ({
      asset_id: a.asset_id,
      bind_mode: values[pass.keys[i]] as JointJevDecision["asset_bindings"][number]["bind_mode"]
    })),
    branch_confidence: uncertain ? "uncertain" : "clear",
    delivery_confidence: uncertain ? "ambiguous" : "clear",
    needs_wider_recall: values.history_coverage === "MISSING"
  };
  const summary = values.summary_dependency;
  const source = pass.others.find((_, i) => summary === "OTHER_" + i)?.branch_id;
  decision.summary_branch_ids = source
    ? [source]
    : summary === "ACTIVE_SUMMARY"
      ? [pass.turn.active]
      : [];
  decision.source_branch_ids = decision.summary_branch_ids.filter(
    (id) => id !== decision.target_branch_id
  );
  const outside = (v: string) =>
    pass.outside.filter((_, i) => values["inspect_" + i] === v).map((a) => a.asset_id);
  const group = pass.groups.find((g) => g.key === values.reference_group);
  const unresolved =
    summary === "UNCERTAIN" ||
    values.reference_group === "UNCERTAIN" ||
    values.reference_range === "UNCERTAIN" ||
    values.history_coverage === "AMBIGUOUS";
  if (group) {
    const rows = selectRange(group.rows, values.reference_range);
    const exactIds = rows.map((a) => a.asset_id);
    const byId = new Map(decision.asset_bindings.map((b) => [b.asset_id, b]));
    const required = exactIds.filter((id) => !byId.has(id));
    const outsideRequired = outside("REQUIRED");
    const outsidePossible = outside("POSSIBLE");
    const extra =
      decision.asset_bindings.some(
        (b) =>
          !exactIds.includes(b.asset_id) &&
          (b.bind_mode === "RAW_MEDIA" || b.bind_mode === "CACHED_TEXT")
      ) || outsideRequired.some((id) => !exactIds.includes(id));
    // An unsupported range must not override an explicit alternative, including
    // uncertainty about a different member. Reassess the original evidence.
    const explicitSupported = exactIds.some((id) =>
      byId.has(id)
        ? byId.get(id)!.bind_mode === "RAW_MEDIA" || byId.get(id)!.bind_mode === "CACHED_TEXT"
        : outsideRequired.includes(id) || outsidePossible.includes(id)
    );
    const supported =
      explicitSupported ||
      exactIds.some((id) => byId.has(id) && byId.get(id)!.bind_mode !== "DROP");
    if (
      !rows.length ||
      extra ||
      values.history_coverage === "NONE" ||
      (required.length === 0 && !explicitSupported) ||
      (!supported &&
        (required.length === 0 || decision.asset_bindings.some((b) => b.bind_mode === "UNCERTAIN")))
    ) {
      return {
        decision,
        coverage: values.history_coverage as Coverage,
        required: outsideRequired,
        possible: outsidePossible,
        margins,
        unresolved: true
      };
    }
    // Membership comes from the complete set. Per-file votes only decide whether
    // a selected original can be replaced by existing extracted text.
    decision.asset_bindings = exactIds
      .filter((id) => byId.has(id))
      .map((asset_id) => ({
        asset_id,
        bind_mode: byId.get(asset_id)?.bind_mode === "CACHED_TEXT" ? "CACHED_TEXT" : "RAW_MEDIA"
      }));
    decision.needs_wider_recall = required.length > 0;
    return {
      decision,
      exactIds,
      coverage: required.length ? "MISSING" : "SUFFICIENT",
      required,
      possible: [],
      margins,
      unresolved: unresolved || rows.length > MAX_JEV_ASSET_QUESTIONS
    };
  }
  const count = values.reference_range?.startsWith("EXACT_")
    ? Number(values.reference_range.slice(6))
    : undefined;
  const votes =
    decision.asset_bindings.filter(
      (b) => b.bind_mode === "RAW_MEDIA" || b.bind_mode === "CACHED_TEXT"
    ).length +
    outside("REQUIRED").length +
    pass.turn.uploads.length;
  return {
    decision,
    unresolved:
      unresolved || (values.reference_group === "NONE" && values.history_coverage !== "NONE"),
    countMismatch: values.reference_group === "CONTENT" && count !== undefined && count !== votes,
    coverage: values.history_coverage as Coverage,
    required: outside("REQUIRED"),
    possible: outside("POSSIBLE"),
    margins
  };
}

export function mountedIds(result: Assessment) {
  return result.decision.asset_bindings
    .filter((b) => b.bind_mode === "RAW_MEDIA" || b.bind_mode === "CACHED_TEXT")
    .map((b) => b.asset_id);
}

export function prepareReviewPass(
  turn: Turn,
  pool: Asset[],
  first: Pick<Assessment, "countMismatch" | "possible" | "required">
) {
  const pass = preparePass(turn, pool);
  // Only restate the dependency check. Do not provide earlier votes, a proposed
  // file ID or a predicted count to the independent reviewer.
  if (
    first.countMismatch &&
    !first.possible.length &&
    !first.required.length &&
    pass.input.questions.intent_op
  ) {
    pass.input.questions.intent_op.instructions =
      "Re-evaluate all inputs required together. Where multiple original files supply the facts, use REBIND_ROOT. ANCHOR_TAIL is limited to existing written answers or cached facts. CROSS_FUSION combines different branches or new attachments with history. SWITCH_BRANCH requires a request to resume another task. Choose DETACH_RESET only for independent work.";
  }
  return pass;
}

// Check the answers before any normalization, including DETACH_RESET's history reset.
export function needsReview(pass: Pass, result: Assessment) {
  const { decision: d, coverage, required, possible } = result;
  const selected = mountedIds(result);
  const unseen = pass.outside.length > 0;
  const expand =
    unseen &&
    (coverage === "MISSING" || required.length > 0 || (coverage !== "NONE" && possible.length > 0));
  const raw = d.asset_bindings.some((b) => b.bind_mode === "RAW_MEDIA");
  // Legacy decisions omitted summary selection and inherited all source branches.
  // Only an explicit selection can establish that no other source was requested.
  const fusionWithoutSources =
    d.summary_branch_ids !== undefined &&
    d.intent_op === "CROSS_FUSION" &&
    !pass.turn.confirmed &&
    d.target_branch_id !== pass.turn.active &&
    !pass.turn.uploads.length &&
    !d.summary_branch_ids?.some((id) => id !== d.target_branch_id) &&
    !pass.pool.some((a) => selected.includes(a.asset_id) && a.branch_id !== d.target_branch_id);
  const inconsistent =
    fusionWithoutSources ||
    !!result.countMismatch ||
    !!result.unresolved ||
    d.summary_branch_ids?.some(
      (id) =>
        !(
          pass.turn.branches.find((b) => b.branch_id === id)?.last_summary?.trim() ||
          (id === pass.turn.active && pass.turn.summary.trim())
        )
    ) ||
    (d.intent_op === "DETACH_RESET" && !!d.summary_branch_ids?.length) ||
    (d.intent_op === "ANCHOR_TAIL" && d.summary_branch_ids?.length === 0 && !selected.length) ||
    expand ||
    coverage === "MISSING" ||
    coverage === "AMBIGUOUS" ||
    required.length > 0 ||
    (coverage === "NONE") !== (selected.length === 0) ||
    (d.intent_op === "DETACH_RESET" && (coverage !== "NONE" || !!pass.turn.confirmed)) ||
    (d.intent_op === "REBIND_ROOT" && !raw) ||
    (d.intent_op === "SWITCH_BRANCH" && d.target_branch_id === pass.turn.active) ||
    (d.intent_op === "ANCHOR_TAIL" && raw) ||
    (d.intent_op !== "DETACH_RESET" &&
      !pass.turn.confirmed &&
      d.target_branch_id !== pass.turn.active &&
      d.intent_op !== "SWITCH_BRANCH" &&
      d.intent_op !== "CROSS_FUSION") ||
    (!pass.turn.confirmed &&
      (d.branch_confidence === "uncertain" || d.delivery_confidence === "ambiguous")) ||
    d.asset_bindings.some((b) => b.bind_mode === "UNCERTAIN");
  return { expand, inconsistent };
}

export function reviewAccepted(first: Assessment, pass: Pass, second: Assessment) {
  const selected = new Set(mountedIds(second));
  return (
    !needsReview(pass, second).inconsistent &&
    (!first.exactIds?.length ||
      first.unresolved ||
      (first.exactIds.length === selected.size &&
        first.exactIds.every((id) => selected.has(id)))) &&
    !(
      second.decision.intent_op === "DETACH_RESET" &&
      (first.decision.summary_branch_ids?.length ||
        first.required.length ||
        mountedIds(first).length)
    ) &&
    first.required.every((id) => selected.has(id)) &&
    (first.coverage !== "MISSING" || selected.size > 0)
  );
}

export function reviewPool(pass: Pass, result: Assessment): Asset[] | null {
  if ((result.exactIds?.length ?? 0) > MAX_JEV_ASSET_QUESTIONS) return null;
  if (!needsReview(pass, result).expand) return pass.pool;
  const { history } = pass.turn;
  const protectedIds = new Set([...mountedIds(result), ...result.required]);
  if (protectedIds.size > MAX_JEV_ASSET_QUESTIONS) return null;
  const ids = new Set(pass.pool.map((a) => a.asset_id));
  const possible = new Set(result.possible);
  const other = history.filter((a) => !ids.has(a.asset_id));
  // If a specific outside file was identified, retain the original context
  // where possible. For an unspecified shortage search the unseen files first.
  const priority = other.filter((a) => protectedIds.has(a.asset_id) || possible.has(a.asset_id));
  const order = priority.length ? [...priority, ...pass.pool] : [...other, ...pass.pool];
  const chosen = new Set(protectedIds);
  for (const asset of order) {
    if (chosen.size >= MAX_JEV_ASSET_QUESTIONS) break;
    chosen.add(asset.asset_id);
  }
  const pool = order.filter((a) => chosen.has(a.asset_id));
  return pool.some((a) => !ids.has(a.asset_id)) ? pool : null;
}
