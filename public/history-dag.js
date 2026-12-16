// Pure read-only helpers for matching historical commits to run traces,
// preserving revision/conflict copies, and tracing confirmed asset origins.
// Never mutates input objects or global business state.

function legacyRoundContentKey(round) {
  return JSON.stringify([
    Number(round?.roundIndex) || 0,
    Number(round?.revision) || 1,
    round?.userPrompt || '',
    round?.assistantOutput || '',
    Boolean(round?.isFastFailed)
  ]);
}

function roundCacheKey(round) {
  if (typeof round?.runId === 'string' && round.runId) {
    return `run:${round.runId}`;
  }
  if (round?.historyLegacyKey) {
    return `legacy-position:${round.historyLegacyKey}`;
  }
  return `legacy:${legacyRoundContentKey(round)}`;
}

function hasUsableNodes(round) {
  return Array.isArray(round?.nodes) && round.nodes.length > 0;
}

/**
 * Mirrors restoreConversationFromHistory's failed-round detection without
 * mutating inputs.
 */
export function isHistoryRoundFailed(round) {
  if (!round || typeof round !== 'object') return false;
  if (
    round.isFastFailed ||
    round.failed === true ||
    round.status === 'failed' ||
    round.status === 'error' ||
    round.status === 'aborted' ||
    (Boolean(round.error) && !String(round.assistantOutput || '').trim())
  ) {
    return true;
  }
  if (Array.isArray(round.nodes)) {
    return round.nodes.some(
      (n) =>
        n &&
        (n.role_id === 'role_edge_firewall' ||
          n.role_id === 'role_unreachable' ||
          n.status === 'blocked' ||
          n.status === 'unreachable' ||
          n.status === 'failed' ||
          n.status === 'error')
    );
  }
  return false;
}

/**
 * Creates a strictly (accountId, sessionId)-scoped in-memory read cache.
 */
export function createSessionHistoryCache(accountId, sessionId) {
  return {
    accountId: typeof accountId === 'string' ? accountId : '',
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    roundsByKey: new Map(),
    rounds: [],
    cloudRunIds: new Set(),
    conflictCopiesByRunId: new Map(),
    nextBefore: null,
    loadedPages: 0,
    exhausted: false
  };
}

/**
 * Merges fetched history rounds and local pending/conflict entries into a
 * session cache. Deduplicates by runId, preserves both local & cloud copies
 * when a history_run_conflict exists, and never mutates caller arrays.
 */
export function mergeRoundsIntoHistoryCache(
  cache,
  {
    rounds = [],
    pendingEntries = [],
    source = 'cloud',
    nextBefore,
    replaceCursor = false,
    markPageLoaded = false
  } = {}
) {
  const base =
    cache && typeof cache === 'object' && cache.roundsByKey instanceof Map
      ? cache
      : createSessionHistoryCache('', '');

  const isCloudBatch = source !== 'local';
  const roundsByKey = new Map(base.roundsByKey);
  const baseCloudRunIds = new Set(base.cloudRunIds instanceof Set ? base.cloudRunIds : []);
  const cloudRunIds = new Set(baseCloudRunIds);
  const conflictCopiesByRunId = new Map(base.conflictCopiesByRunId);

  const incomingItems = [];
  if (Array.isArray(rounds)) {
    for (const r of rounds) {
      if (r && typeof r === 'object') {
        incomingItems.push({ round: r, isCloud: isCloudBatch });
      }
    }
  }

  if (Array.isArray(pendingEntries)) {
    for (const entry of pendingEntries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.historyConflict && entry.round && typeof entry.round === 'object') {
        const rid = typeof entry.round.runId === 'string' ? entry.round.runId : '';
        if (rid) {
          const prev = conflictCopiesByRunId.get(rid) || {};
          const existingInCache = roundsByKey.get(`run:${rid}`) || null;
          const verifiedExistingCloud =
            existingInCache && existingInCache !== entry.round && baseCloudRunIds.has(rid)
              ? existingInCache
              : null;
          conflictCopiesByRunId.set(rid, {
            localRound: entry.round,
            cloudRound: entry.conflictingCloudRound || prev.cloudRound || verifiedExistingCloud
          });
        }
        if (entry.conflictingCloudRound && typeof entry.conflictingCloudRound === 'object') {
          incomingItems.push({ round: entry.conflictingCloudRound, isCloud: true });
        } else {
          incomingItems.push({ round: entry.round, isCloud: false });
        }
      } else if (entry.round && typeof entry.round === 'object') {
        incomingItems.push({ round: entry.round, isCloud: false });
      }
    }
  }

  // Track archived legacy entries so unkeyed duplicates are skipped consistently with mergeHistoryRounds.
  const archivedLegacyContents = new Set();
  for (const r of roundsByKey.values()) {
    if (r?.historyLegacyKey && !r.runId) {
      archivedLegacyContents.add(legacyRoundContentKey(r));
    }
  }
  for (const { round: r } of incomingItems) {
    if (r?.historyLegacyKey && !r.runId) {
      archivedLegacyContents.add(legacyRoundContentKey(r));
    }
  }

  for (const { round, isCloud } of incomingItems) {
    if (!round.runId && !round.historyLegacyKey && archivedLegacyContents.has(legacyRoundContentKey(round))) {
      continue;
    }
    const key = roundCacheKey(round);
    const existing = roundsByKey.get(key);
    const rid = typeof round.runId === 'string' ? round.runId : '';
    if (!existing) {
      roundsByKey.set(key, round);
    } else if (isCloud && rid && !cloudRunIds.has(rid)) {
      // A confirmed cloud copy supersedes a local-only placeholder for the same runId.
      roundsByKey.set(key, round);
    } else if (
      !hasUsableNodes(existing) &&
      hasUsableNodes(round) &&
      (!rid || isCloud || !cloudRunIds.has(rid))
    ) {
      roundsByKey.set(key, round);
    }
    // Only confirmed cloud rounds may be registered as cloudRunIds or linked as conflict cloud copies.
    if (isCloud && rid) {
      cloudRunIds.add(rid);
      if (conflictCopiesByRunId.has(rid)) {
        const conflict = conflictCopiesByRunId.get(rid);
        if (conflict && conflict.localRound !== round && !conflict.cloudRound) {
          conflictCopiesByRunId.set(rid, {
            localRound: conflict.localRound,
            cloudRound: round
          });
        }
      }
    }
  }

  const sortedRounds = Array.from(roundsByKey.values()).sort(
    (a, b) =>
      (Number(a.roundIndex) || 0) - (Number(b.roundIndex) || 0) ||
      (Number(a.revision) || 1) - (Number(b.revision) || 1) ||
      (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)
  );

  let resolvedNextBefore = base.nextBefore;
  let resolvedExhausted = base.exhausted;
  if (replaceCursor && nextBefore !== undefined) {
    resolvedNextBefore = nextBefore;
    resolvedExhausted = nextBefore === null;
  }

  return {
    accountId: base.accountId,
    sessionId: base.sessionId,
    roundsByKey,
    rounds: sortedRounds,
    cloudRunIds,
    conflictCopiesByRunId,
    nextBefore: resolvedNextBefore,
    loadedPages: base.loadedPages + (markPageLoaded ? 1 : 0),
    exhausted: resolvedExhausted
  };
}

/**
 * Matches a committed turn to its recorded history run(s) by baseRunId / runId / revision.
 * Defaults ONLY to an exact successful match for the commit's target revision;
 * when the exact revision is missing, sets missingExactRevision = true and defaultRun = null
 * so the caller never silently substitutes an older or failed revision.
 */
export function resolveCommitHistoryRuns(commit, cache) {
  const commitId =
    typeof commit?.commitId === 'string' && commit.commitId
      ? commit.commitId
      : typeof commit?.commit_id === 'string' && commit.commit_id
        ? commit.commit_id
        : '';
  const rawRev = Number(commit?.revision);
  const targetRevision = Number.isFinite(rawRev) && rawRev > 0 ? Math.floor(rawRev) : 1;

  const empty = {
    commitId,
    targetRevision,
    exactMatch: null,
    defaultRun: null,
    latestSuccessfulRun: null,
    candidates: [],
    conflictCopies: [],
    missingExactRevision: true,
    hasAnyRun: false
  };

  if (!commitId || !cache || !Array.isArray(cache.rounds)) {
    return empty;
  }

  const conflictMap =
    cache.conflictCopiesByRunId instanceof Map ? cache.conflictCopiesByRunId : new Map();
  const cloudRunIds = cache.cloudRunIds instanceof Set ? cache.cloudRunIds : null;

  const candidates = [];
  const conflictCopies = [];
  const seenCandidateKeys = new Set();

  const pushCandidate = (round, variant = 'normal') => {
    if (!round || typeof round !== 'object') return;
    const rid = typeof round.runId === 'string' ? round.runId : '';
    const revNum = Number(round.revision);
    const revision = Number.isFinite(revNum) && revNum > 0 ? Math.floor(revNum) : 1;
    const key = rid ? `${rid}::${variant}` : `${roundCacheKey(round)}::${variant}`;
    if (seenCandidateKeys.has(key)) return;
    seenCandidateKeys.add(key);

    const entry = {
      key,
      runId: rid,
      baseRunId: typeof round.baseRunId === 'string' && round.baseRunId ? round.baseRunId : rid,
      revision,
      failed: isHistoryRoundFailed(round),
      isConflictLocal: variant === 'conflict_local',
      isConflictCloud: variant === 'conflict_cloud',
      hasNodes: hasUsableNodes(round),
      displayDetailsIncomplete: Boolean(round.displayDetailsIncomplete),
      timestamp: Number(round.timestamp) || 0,
      round
    };
    candidates.push(entry);
    if (variant === 'conflict_local' || variant === 'conflict_cloud') {
      conflictCopies.push(entry);
    }
  };

  for (const round of cache.rounds) {
    if (!round || typeof round !== 'object') continue;
    const belongs = round.baseRunId === commitId || round.runId === commitId;
    if (!belongs) continue;

    const rid = typeof round.runId === 'string' ? round.runId : '';
    const conflict = rid ? conflictMap.get(rid) : null;
    if (conflict) {
      const cloudRound =
        conflict.cloudRound ||
        (cloudRunIds && cloudRunIds.has(rid) && conflict.localRound !== round ? round : null);
      if (cloudRound) {
        pushCandidate(cloudRound, 'conflict_cloud');
      }
      if (conflict.localRound) {
        pushCandidate(conflict.localRound, 'conflict_local');
      }
    } else {
      pushCandidate(round, 'normal');
    }
  }

  // Also check conflict entries that belong to this commit even if only present in conflictMap.
  for (const [, conflict] of conflictMap.entries()) {
    const localR = conflict?.localRound;
    const cloudR = conflict?.cloudRound;
    const sample = cloudR || localR;
    if (!sample) continue;
    if (sample.baseRunId === commitId || sample.runId === commitId) {
      if (cloudR) pushCandidate(cloudR, 'conflict_cloud');
      if (localR) pushCandidate(localR, 'conflict_local');
    }
  }

  candidates.sort((a, b) => {
    if (a.revision !== b.revision) return a.revision - b.revision;
    const rank = (c) => (c.isConflictCloud ? 0 : c.isConflictLocal ? 2 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.timestamp - b.timestamp;
  });

  // Exact match: non-failed run with targetRevision (prefer normal/cloud copy over conflict_local).
  const exactNormalOrCloud = candidates.find(
    (c) => !c.failed && c.revision === targetRevision && !c.isConflictLocal
  );
  const exactLocalConflict = candidates.find(
    (c) => !c.failed && c.revision === targetRevision && c.isConflictLocal
  );
  const exactMatch = exactNormalOrCloud || exactLocalConflict || null;

  const successfulCandidates = candidates.filter((c) => !c.failed);
  const latestSuccessfulRun =
    successfulCandidates.length > 0 ? successfulCandidates[successfulCandidates.length - 1] : null;

  return {
    commitId,
    targetRevision,
    exactMatch,
    defaultRun: exactMatch,
    latestSuccessfulRun,
    candidates,
    conflictCopies,
    missingExactRevision: !exactMatch,
    hasAnyRun: candidates.length > 0
  };
}

/**
 * Resolves the confirmed origin commit of an asset using ONLY explicit
 * commit source_refs or assetVault[assetId].introducedCommitId.
 * Never guesses by filename, branch head, or recency.
 */
export function resolveAssetOriginCommit(assetId, currentCommitId, commitRow, gs) {
  if (typeof assetId !== 'string' || !assetId) return null;
  const commits = gs?.commits && typeof gs.commits === 'object' ? gs.commits : null;
  if (!commits) return null;

  const buildResult = (cid, source) => {
    if (typeof cid !== 'string' || !cid || cid === currentCommitId) return null;
    const target = commits[cid];
    if (!target || typeof target !== 'object') return null;
    const rawRound = Number(target.round_index);
    const roundIndex = Number.isFinite(rawRound) && rawRound > 0 ? Math.floor(rawRound) : null;
    const rawRev = Number(target.revision);
    const revision = Number.isFinite(rawRev) && rawRev > 0 ? Math.floor(rawRev) : 1;
    return {
      commitId: cid,
      roundIndex,
      revision,
      branchId: typeof target.branch_id === 'string' ? target.branch_id : '',
      source
    };
  };

  // 1. Explicit source_refs on the current commit
  const rawCommit = commitRow?._rawCommit || (currentCommitId ? commits[currentCommitId] : null);
  const sourceRefs = Array.isArray(rawCommit?.source_refs) ? rawCommit.source_refs : [];
  for (const ref of sourceRefs) {
    if (!ref || typeof ref !== 'object') continue;
    if (ref.bind_mode === 'DROP') continue;
    if (ref.asset_id === assetId && typeof ref.commit_id === 'string' && ref.commit_id) {
      const found = buildResult(ref.commit_id, 'source_ref');
      if (found) return found;
    }
  }

  // 2. Confirmed assetVault introducedCommitId / introduced_commit_id
  const vault = gs?.assetVault && typeof gs.assetVault === 'object' ? gs.assetVault : null;
  const meta = vault ? vault[assetId] : null;
  if (meta && typeof meta === 'object') {
    const introCid =
      (typeof meta.introducedCommitId === 'string' && meta.introducedCommitId) ||
      (typeof meta.introduced_commit_id === 'string' && meta.introduced_commit_id) ||
      '';
    if (introCid) {
      const found = buildResult(introCid, 'asset_vault');
      if (found) return found;
    }
  }

  return null;
}
