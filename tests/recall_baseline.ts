// Frozen Stage 0A baseline from 50b67039. Used only by the offline comparison.
import type {
  BranchCatalogItem,
  MultiRoundIntentAssetOptions,
  RecalledAssetCandidate
} from "../src/orchestration/intent";
import type { SessionAssetLedgerItem, AssetDescriptor } from "../src/orchestration/types";

const DEFAULT_CANDIDATE_BUDGET_K = 8;
export const MAX_JEV_ASSET_QUESTIONS = 10;

function normalizeModalityTag(m: string | undefined): string {
  if (!m) return "text_doc";
  return m === "pdf" ? "text_doc" : m;
}

function extractSearchTerms(text: string): string[] {
  const lower = (text || "").slice(0, 4096).toLowerCase();
  const terms = new Set<string>();
  const words = lower.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fa5]{2,}/g) || [];
  for (const w of words) {
    terms.add(w);
    if (terms.size >= 256) break;
    if (/^[\u4e00-\u9fa5]{3,}$/.test(w)) {
      for (let i = 0; i <= w.length - 2; i++) {
        terms.add(w.slice(i, i + 2));
        if (terms.size >= 256) break;
      }
    }
    if (terms.size >= 256) break;
  }
  return Array.from(terms);
}

function scoreCandidateRelevance(
  prompt: string,
  terms: string[],
  item: RecalledAssetCandidate,
  branchMap: Map<string, BranchCatalogItem>,
  activeBranchId: string,
  maxRound: number
): number {
  const branch = branchMap.get(item.branch_id);
  const haystack = [
    item.filename,
    item.modality,
    item.origin === "generated" ? "generated 生成 产出 效果图 海报 图片" : "upload 上传 原件",
    item.summary_snippet || "",
    branch?.topic || "",
    (branch?.last_summary || "").slice(0, 160)
  ]
    .join(" ")
    .toLowerCase();

  let score = 0;
  for (const term of terms) {
    if (haystack.includes(term)) score += term.length >= 4 ? 4 : 2.5;
  }

  const lowerPrompt = prompt.toLowerCase();
  if (
    item.modality === "image" &&
    /(图|画|海报|照片|视觉|配色|logo|设计|image|pic|photo|poster)/i.test(lowerPrompt)
  ) {
    score += 3;
  }
  if (
    item.modality === "audio" &&
    /(音|语音|录音|音频|听|口述|会议|audio|voice|speech)/i.test(lowerPrompt)
  ) {
    score += 3;
  }
  if (
    item.modality === "text_doc" &&
    /(文档|表格|csv|pdf|报告|预算|合同|doc|file|sheet)/i.test(lowerPrompt)
  ) {
    score += 3;
  }
  if (item.origin === "generated" && /(生成|刚才|上一张|那张|画的|效果图|改)/i.test(lowerPrompt)) {
    score += 2.5;
  }

  const roundDelta = Math.max(0, maxRound - (item.introduced_round || 1));
  score += Math.max(0, 2 - roundDelta * 0.4);
  if (item.branch_id === activeBranchId) {
    score += 1.5;
  }
  return score;
}

/**
 * Stage 0A: Local zero-latency cross-branch candidate retrieval.
 * Simultaneously evaluates active branch and all historical branches under bounded budget K (<= 10).
 */
export function recallCrossBranchCandidates(
  currentPrompt: string,
  assetOptions?: MultiRoundIntentAssetOptions
): {
  allHistorical: RecalledAssetCandidate[];
  recalled: RecalledAssetCandidate[];
} {
  const activeBranchId = assetOptions?.activeBranchId || "main";
  const branchCatalog = assetOptions?.branchCatalog || [];
  const branchMap = new Map<string, BranchCatalogItem>();
  branchCatalog.forEach((b) => branchMap.set(b.branch_id, b));
  const perceptualCache = assetOptions?.perceptualCache || {};
  const budgetK = Math.max(
    4,
    Math.min(MAX_JEV_ASSET_QUESTIONS, assetOptions?.candidateBudgetK ?? DEFAULT_CANDIDATE_BUDGET_K)
  );

  const seenIds = new Set<string>();
  const allHistorical: RecalledAssetCandidate[] = [];

  const registerItem = (
    raw: Partial<SessionAssetLedgerItem> & Partial<AssetDescriptor> & { asset_id: string }
  ) => {
    if (!raw.asset_id || seenIds.has(raw.asset_id)) return;
    seenIds.add(raw.asset_id);
    const cacheEntry = raw.source_digest ? perceptualCache[raw.source_digest] : undefined;
    const cachedText = raw.cached_perceptual_text || cacheEntry?.extracted_text || "";
    const snippet =
      raw.summary_snippet ||
      cacheEntry?.summary_snippet ||
      (cachedText ? cachedText.slice(0, 120).replace(/\s+/g, " ") : "");
    allHistorical.push({
      asset_id: raw.asset_id,
      filename: raw.filename || "attachment",
      modality: normalizeModalityTag(raw.modality),
      origin: raw.origin === "generated" ? "generated" : "upload",
      branch_id: raw.branch_id || activeBranchId,
      introduced_round: raw.introduced_round || 1,
      source_digest: raw.source_digest,
      summary_snippet: snippet || undefined,
      has_cached_text: cachedText.trim().length > 0,
      recall_score: 0
    });
  };

  for (const ledgerItem of assetOptions?.sessionAssetLedger || []) {
    registerItem(ledgerItem);
  }
  for (const manifestAsset of assetOptions?.assets || []) {
    if (!manifestAsset.is_new) {
      registerItem(manifestAsset);
    }
  }

  if (allHistorical.length === 0) {
    return { allHistorical: [], recalled: [] };
  }

  const maxRound = Math.max(...allHistorical.map((a) => a.introduced_round || 1));
  const terms = extractSearchTerms(currentPrompt);
  for (const item of allHistorical) {
    item.recall_score = scoreCandidateRelevance(
      currentPrompt,
      terms,
      item,
      branchMap,
      activeBranchId,
      maxRound
    );
  }

  if (allHistorical.length <= budgetK) {
    return {
      allHistorical,
      recalled: [...allHistorical].sort((a, b) => b.recall_score - a.recall_score)
    };
  }

  // Reserve up to 3 slots for latest active-branch assets; fill rest globally across ALL branches
  const selectedIds = new Set<string>();
  const recalled: RecalledAssetCandidate[] = [];
  const activeBranchItems = allHistorical
    .filter((a) => a.branch_id === activeBranchId)
    .sort((a, b) => b.introduced_round - a.introduced_round || b.recall_score - a.recall_score);

  for (const item of activeBranchItems.slice(0, Math.min(3, Math.floor(budgetK / 3)))) {
    selectedIds.add(item.asset_id);
    recalled.push(item);
  }

  const globalRanked = [...allHistorical].sort(
    (a, b) => b.recall_score - a.recall_score || b.introduced_round - a.introduced_round
  );
  for (const item of globalRanked) {
    if (recalled.length >= budgetK) break;
    if (!selectedIds.has(item.asset_id)) {
      selectedIds.add(item.asset_id);
      recalled.push(item);
    }
  }

  return { allHistorical, recalled };
}
