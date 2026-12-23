// Pure read-only asset catalog, disambiguation, authorized URL resolution,
// and cross-view surface hit indexing. Never mutates inputs or global state.
import {
  resolveCommitHistoryRuns,
  resolveAssetOriginCommit
} from './history-dag.js?v=20261223-ui1';

const SAFE_DATA_MEDIA_RE =
  /^data:(?:image\/(?:png|jpeg|jpg|webp|gif)|audio\/(?:mpeg|mp3|wav|ogg|webm|mp4|aac|flac));base64,[A-Za-z0-9+/=\s]+$/i;

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function getAssetId(item) {
  if (!item || typeof item !== 'object') return '';
  const id = item.assetId || item.asset_id || item.id;
  return typeof id === 'string' && id.trim() ? id.trim() : '';
}

function getAssetFilename(item) {
  if (!item || typeof item !== 'object') return '';
  const name = item.filename || item.name;
  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : '';
}

function normalizeModality(rawModality, mimeType, filename) {
  const m = typeof rawModality === 'string' ? rawModality.trim().toLowerCase() : '';
  if (m === 'image' || m === 'audio' || m === 'text') return m;
  if (m === 'text_doc' || m === 'document' || m === 'pdf' || m === 'document_text') {
    return 'document';
  }
  const mime = typeof mimeType === 'string' ? mimeType.toLowerCase() : '';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (
    mime === 'application/pdf' ||
    mime.includes('markdown') ||
    mime.includes('csv') ||
    mime.includes('json') ||
    mime.startsWith('text/')
  ) {
    return 'document';
  }
  const lower = typeof filename === 'string' ? filename.toLowerCase() : '';
  if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(lower)) return 'image';
  if (/\.(mp3|wav|ogg|m4a|flac|webm|aac)$/i.test(lower)) return 'audio';
  if (/\.(pdf|txt|md|markdown|csv|json)$/i.test(lower)) return 'document';
  return 'unknown';
}

function normalizeOrigin(rawOrigin) {
  const o = typeof rawOrigin === 'string' ? rawOrigin.trim().toLowerCase() : '';
  if (o === 'generated') return 'generated';
  if (o === 'upload' || o === 'user_upload') return 'upload';
  return 'unknown';
}

function normalizeStatus(rawStatus) {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (s === 'committed' || s === 'staging' || s === 'local_uploaded') return s;
  return 'unverified';
}

const STATUS_RANK = {
  unverified: 0,
  local_uploaded: 1,
  staging: 2,
  committed: 3
};

function mergeStatus(a, b) {
  return (STATUS_RANK[b] || 0) > (STATUS_RANK[a] || 0) ? b : a;
}

/**
 * Computes minimal unique ID prefixes for any colliding filenames across a set
 * of assets. Non-colliding assets receive an empty string.
 */
export function computeSessionAssetPrefixes(assets, minLen = 6) {
  const idsByName = new Map();
  for (const item of safeArray(assets)) {
    const id = getAssetId(item);
    const name = getAssetFilename(item);
    if (!id || !name) continue;
    if (!idsByName.has(name)) idsByName.set(name, new Set());
    idsByName.get(name).add(id);
  }

  const prefixes = new Map();
  for (const idSet of idsByName.values()) {
    if (idSet.size <= 1) continue;
    const ids = Array.from(idSet);
    const maxLen = ids.reduce((acc, s) => Math.max(acc, s.length), minLen);
    let len = Math.max(1, Number(minLen) || 6);
    while (len < maxLen) {
      const seen = new Set();
      let collision = false;
      for (const id of ids) {
        const p = id.slice(0, len);
        if (seen.has(p)) {
          collision = true;
          break;
        }
        seen.add(p);
      }
      if (!collision) break;
      len += 1;
    }
    for (const id of ids) {
      prefixes.set(id, id.slice(0, len));
    }
  }
  return prefixes;
}

export function isSafeLocalPreviewUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  if (url.startsWith('blob:')) return true;
  if (SAFE_DATA_MEDIA_RE.test(url)) return true;
  return false;
}

/**
 * Unified same-origin authorized asset URL resolver.
 * Never returns cross-account R2 keys, path traversal keys, or arbitrary external URLs.
 * Prefers durable same-account R2 keys over potentially stale local blob URLs.
 */
export function resolveAuthorizedAssetUrl(asset, accountId) {
  if (!asset || typeof asset !== 'object') return '';
  const r2Key = typeof asset.r2Key === 'string' && asset.r2Key
    ? asset.r2Key
    : typeof asset.r2_key === 'string' && asset.r2_key
      ? asset.r2_key
      : '';
  const acct = typeof accountId === 'string' ? accountId.trim() : '';
  if (r2Key) {
    if (!acct || !r2Key.startsWith(`tmp/${acct}/`)) return '';
    if (/[\\\x00-\x1f]/.test(r2Key) || r2Key.split('/').some((seg) => seg === '..')) return '';
    return `/api/asset?key=${encodeURIComponent(r2Key)}`;
  }
  const localCandidate = asset.previewUrl || asset.url || '';
  if (isSafeLocalPreviewUrl(localCandidate)) {
    return localCandidate;
  }
  return '';
}

function getBranchTopic(gs, branchId) {
  if (!branchId || !gs?.branches || typeof gs.branches !== 'object') return branchId || '';
  const b = gs.branches[branchId];
  return (b && (b.topic || b.branchId || b.branch_id)) || branchId;
}

function collectNodeFactsForAsset(nodes, assetId) {
  const hits = [];
  const seen = new Set();
  for (const node of safeArray(nodes)) {
    if (!node || typeof node !== 'object') continue;
    const nodeId =
      (typeof node.node_id === 'string' && node.node_id) ||
      (typeof node.role_id === 'string' && node.role_id) ||
      '';
    const roleId = typeof node.role_id === 'string' ? node.role_id : nodeId;
    if (!nodeId) continue;

    const hasActualInputs = Array.isArray(node.actual_inputs) && !['unknown', 'planned'].includes(node.io_fact_source);
    const inputList = hasActualInputs
      ? node.actual_inputs
      : node.io_fact_source === 'unknown' || node.io_fact_source === 'actual' ? []
      : Array.isArray(node.claimed_inputs) && node.claimed_inputs.length > 0
        ? node.claimed_inputs
        : safeArray(node.bound_assets).map((b) => ({
            asset_id: b?.asset_id || b?.assetId || b?.id,
            kind: b?.modality || 'raw_media',
            filename: b?.filename || b?.name
          }));
    const inputSource = hasActualInputs ? 'actual' : 'planned';

    for (const fact of safeArray(inputList)) {
      const fid = fact?.asset_id || fact?.assetId || '';
      if (fid !== assetId) continue;
      const kind = typeof fact.kind === 'string' && fact.kind ? fact.kind : 'raw_media';
      const dedupeKey = `in:${nodeId}:${kind}:${inputSource}:${fact.coverage || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      hits.push({
        nodeId,
        roleId,
        direction: 'input',
        factSource: inputSource,
        kind,
        coverage: fact.coverage || null,
        cacheSource: fact.cache_source || node.cache_source || null,
        status: fact.status || null
      });
    }

    for (const fact of safeArray(node.actual_outputs)) {
      const fid = fact?.asset_id || fact?.assetId || '';
      if (fid !== assetId) continue;
      const kind = typeof fact.kind === 'string' && fact.kind ? fact.kind : 'image';
      const dedupeKey = `out:${nodeId}:${kind}:${fact.status || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      hits.push({
        nodeId,
        roleId,
        direction: 'output',
        factSource: 'actual',
        kind,
        coverage: null,
        cacheSource: node.cache_source || null,
        status: fact.status || null
      });
    }
  }
  return hits;
}

/**
 * Aggregates read-only asset dossiers from authoritative gitState, bounded
 * session history cache, and live execution context without mutating inputs.
 */
export function buildSessionAssetCatalog(gs, historyCache, liveContext = {}) {
  const records = new Map();
  const order = [];

  const ensureRecord = (assetId) => {
    if (!assetId || typeof assetId !== 'string') return null;
    if (!records.has(assetId)) {
      order.push(assetId);
      records.set(assetId, {
        assetId,
        filename: '',
        displayName: '',
        disambiguator: '',
        modality: 'unknown',
        mimeType: '',
        fileSize: null,
        origin: 'unknown',
        status: 'unverified',
        digestShort: '',
        r2Key: '',
        previewUrl: '',
        summarySnippet: '',
        cachedPerceptualText: '',
        originCommit: null,
        producerNodeId: null,
        producerRunId: null,
        usages: [],
        liveUsages: []
      });
    }
    return records.get(assetId);
  };

  const absorbMeta = (raw, defaults = {}) => {
    const id = getAssetId(raw);
    if (!id) return null;
    const rec = ensureRecord(id);
    if (!rec) return null;

    const name = getAssetFilename(raw);
    if (name && (!rec.filename || rec.filename === id)) {
      rec.filename = name;
    }
    const mime =
      (typeof raw.mime_type === 'string' && raw.mime_type) ||
      (typeof raw.mimeType === 'string' && raw.mimeType) ||
      (typeof raw.type === 'string' && raw.type) ||
      '';
    if (mime && !rec.mimeType) rec.mimeType = mime;

    const rawMod = raw.modality || defaults.modality;
    const mod = normalizeModality(rawMod, rec.mimeType || mime, rec.filename || name);
    if (rec.modality === 'unknown' && mod !== 'unknown') {
      rec.modality = mod;
    }

    const sizeVal = Number(raw.file_size ?? raw.fileSize ?? raw.size);
    if (Number.isFinite(sizeVal) && sizeVal > 0 && rec.fileSize === null) {
      rec.fileSize = Math.floor(sizeVal);
    }

    const orig = normalizeOrigin(raw.origin || defaults.origin);
    if (rec.origin === 'unknown' && orig !== 'unknown') {
      rec.origin = orig;
    }

    const st = normalizeStatus(raw.status || defaults.status);
    rec.status = mergeStatus(rec.status, st);

    const digest =
      (typeof raw.source_digest === 'string' && raw.source_digest) ||
      (typeof raw.sourceDigest === 'string' && raw.sourceDigest) ||
      '';
    if (digest && !rec.digestShort) {
      rec.digestShort = digest.slice(0, 12);
    }

    const r2Key =
      (typeof raw.r2_key === 'string' && raw.r2_key) ||
      (typeof raw.r2Key === 'string' && raw.r2Key) ||
      '';
    if (r2Key && !rec.r2Key) rec.r2Key = r2Key;

    const previewCandidate = raw.previewUrl || raw.url || '';
    if (isSafeLocalPreviewUrl(previewCandidate) && !rec.previewUrl) {
      rec.previewUrl = previewCandidate;
    }

    const snippet =
      (typeof raw.summarySnippet === 'string' && raw.summarySnippet) ||
      (typeof raw.summary_snippet === 'string' && raw.summary_snippet) ||
      '';
    if (snippet && !rec.summarySnippet) rec.summarySnippet = snippet;

    const cachedText =
      (typeof raw.cachedPerceptualText === 'string' && raw.cachedPerceptualText) ||
      (typeof raw.cached_perceptual_text === 'string' && raw.cached_perceptual_text) ||
      '';
    if (cachedText && !rec.cachedPerceptualText) rec.cachedPerceptualText = cachedText;

    const prodNode =
      (typeof raw.producer_node_id === 'string' && raw.producer_node_id) ||
      (typeof raw.producerNodeId === 'string' && raw.producerNodeId) ||
      '';
    if (prodNode && !rec.producerNodeId) rec.producerNodeId = prodNode;

    const prodRun =
      (typeof raw.runId === 'string' && raw.runId) ||
      (typeof raw.producerRunId === 'string' && raw.producerRunId) ||
      '';
    if (prodRun && !rec.producerRunId && rec.origin === 'generated') {
      rec.producerRunId = prodRun;
    }

    return rec;
  };

  // 1. Authoritative gitState.assetVault
  const vault = gs?.assetVault && typeof gs.assetVault === 'object' ? gs.assetVault : {};
  const commits = gs?.commits && typeof gs.commits === 'object' ? gs.commits : {};
  const commitOrder = safeArray(gs?.commitOrder);
  const orderedCommitIds = [];
  const seenCommitIds = new Set();
  for (const cid of commitOrder) {
    if (typeof cid === 'string' && cid && commits[cid] && !seenCommitIds.has(cid)) {
      seenCommitIds.add(cid);
      orderedCommitIds.push(cid);
    }
  }
  for (const cid of Object.keys(commits)) {
    if (cid && commits[cid] && !seenCommitIds.has(cid)) {
      seenCommitIds.add(cid);
      orderedCommitIds.push(cid);
    }
  }

  for (const raw of Object.values(vault)) {
    const rec = absorbMeta(raw, { status: 'committed' });
    if (!rec) continue;
    const introCid =
      (typeof raw?.introducedCommitId === 'string' && raw.introducedCommitId) ||
      (typeof raw?.introduced_commit_id === 'string' && raw.introduced_commit_id) ||
      '';
    if (introCid && commits[introCid] && !rec.originCommit) {
      const c = commits[introCid];
      const rIdx = Number(c.round_index);
      const rev = Number(c.revision);
      rec.originCommit = {
        commitId: introCid,
        roundIndex: Number.isFinite(rIdx) && rIdx > 0 ? Math.floor(rIdx) : null,
        revision: Number.isFinite(rev) && rev > 0 ? Math.floor(rev) : 1,
        branchId: typeof c.branch_id === 'string' ? c.branch_id : '',
        branchTopic: getBranchTopic(gs, c.branch_id),
        source: 'asset_vault'
      };
    }
  }

  // 2. Perceptual cache text fallback (keyed by assetId or sourceDigest)
  const perceptualIdx =
    gs?.perceptualCacheIndex && typeof gs.perceptualCacheIndex === 'object'
      ? gs.perceptualCacheIndex
      : {};
  for (const rec of records.values()) {
    if (rec.cachedPerceptualText) continue;
    const entry = perceptualIdx[rec.assetId];
    if (typeof entry === 'string' && entry) {
      rec.cachedPerceptualText = entry;
    } else if (entry && typeof entry === 'object' && typeof entry.text === 'string') {
      rec.cachedPerceptualText = entry.text;
    }
  }

  // 3. Live execution context (pending uploads, staging/local_uploaded media, active nodes)
  for (const item of safeArray(liveContext.currentRoundAssets)) {
    absorbMeta(item, { origin: 'upload', status: 'local_uploaded' });
  }
  for (const item of safeArray(liveContext.generatedAssets)) {
    absorbMeta(item, { origin: 'generated', status: item?.status || 'staging' });
  }
  for (const node of safeArray(liveContext.activeNodes)) {
    if (!node || typeof node !== 'object') continue;
    const nodeId = node.node_id || node.role_id || '';
    for (const fact of safeArray(node.actual_inputs)) {
      if (fact?.asset_id) {
        absorbMeta({
          asset_id: fact.asset_id,
          filename: fact.filename,
          modality: fact.modality || fact.kind,
          origin: fact.kind === 'generated_media' ? 'generated' : undefined,
          producer_node_id: fact.producer_node_id,
          status: fact.status
        });
      }
    }
    for (const fact of safeArray(node.claimed_inputs)) {
      if (fact?.asset_id) {
        absorbMeta({
          asset_id: fact.asset_id,
          filename: fact.filename,
          modality: fact.modality || fact.kind,
          origin: fact.kind === 'generated_media' ? 'generated' : undefined,
          producer_node_id: fact.producer_node_id,
          status: fact.status
        });
      }
    }
    for (const fact of safeArray(node.actual_outputs)) {
      if (fact?.asset_id) {
        absorbMeta({
          asset_id: fact.asset_id,
          filename: fact.filename,
          modality: fact.modality || fact.kind,
          origin: 'generated',
          producer_node_id: fact.producer_node_id || nodeId,
          runId: liveContext.activeRunId || '',
          status: fact.status || 'staging'
        });
      }
    }
  }

  // 4. Cached history rounds (supplements metadata/producerNodeId without overriding commits)
  for (const round of safeArray(historyCache?.rounds)) {
    if (!round || typeof round !== 'object') continue;
    for (const f of safeArray(round.assets)) {
      if (getAssetId(f)) {
        absorbMeta(f, { origin: 'upload' });
      }
    }
    for (const node of safeArray(round.nodes)) {
      if (!node || typeof node !== 'object') continue;
      const nodeId = node.node_id || node.role_id || '';
      for (const fact of safeArray(node.actual_inputs)) {
        if (fact?.asset_id) {
          absorbMeta({
            asset_id: fact.asset_id,
            filename: fact.filename,
            modality: fact.modality || fact.kind,
            producer_node_id: fact.producer_node_id,
            status: fact.status
          });
        }
      }
      for (const fact of safeArray(node.actual_outputs)) {
        if (fact?.asset_id) {
          absorbMeta({
            asset_id: fact.asset_id,
            filename: fact.filename,
            modality: fact.modality || fact.kind,
            origin: 'generated',
            producer_node_id: fact.producer_node_id || nodeId,
            runId: round.runId || '',
            status: fact.status || 'committed'
          });
        }
      }
    }
  }

  function generatedIdsForRun(candidate) {
    const round = candidate?.round;
    if (!round || candidate.failed) return new Set();
    const ids = liveContext.mediaByRun?.[candidate.runId];
    // An empty server entry explicitly confirms that this run produced no media.
    if (Array.isArray(ids)) return new Set(ids);
    const result = new Set([...safeArray(round.generatedAssetIds), ...safeArray(round.generatedImageIds)]);
    for (const node of safeArray(round.nodes)) {
      for (const fact of safeArray(node?.actual_outputs)) {
        if (fact?.asset_id && (!fact.status || fact.status === 'committed')) result.add(fact.asset_id);
      }
    }
    return result;
  }

  // 5. Walk authoritative commits to build cross-commit timeline
  for (const cid of orderedCommitIds) {
    const commit = commits[cid];
    if (!commit || typeof commit !== 'object') continue;
    const rawRound = Number(commit.round_index);
    const roundIndex = Number.isFinite(rawRound) && rawRound > 0 ? Math.floor(rawRound) : null;
    const rawRev = Number(commit.revision);
    const revision = Number.isFinite(rawRev) && rawRev > 0 ? Math.floor(rawRev) : 1;
    const branchId = typeof commit.branch_id === 'string' ? commit.branch_id : '';
    const branchTopic = getBranchTopic(gs, branchId);

    const resolution = historyCache ? resolveCommitHistoryRuns({ commitId: cid, revision }, historyCache) : null;
    const matchedRound = resolution?.defaultRun?.round || null;

    const rolesByAsset = new Map();
    const addRole = (aid, role) => {
      if (!aid || typeof aid !== 'string') return;
      ensureRecord(aid);
      if (!rolesByAsset.has(aid)) rolesByAsset.set(aid, new Set());
      rolesByAsset.get(aid).add(role);
    };

    for (const aid of safeArray(commit.introduced_asset_ids)) {
      const rec = ensureRecord(aid);
      addRole(aid, 'introduced');
      if (rec) {
        rec.status = mergeStatus(rec.status, 'committed');
        if (!rec.originCommit) {
          rec.originCommit = {
            commitId: cid,
            roundIndex,
            revision,
            branchId,
            branchTopic,
            source: 'commit_introduced'
          };
        }
      }
    }

    for (const aid of safeArray(commit.generated_asset_ids)) {
      const rec = ensureRecord(aid);
      addRole(aid, 'generated');
      if (rec) {
        if (rec.origin === 'unknown') rec.origin = 'generated';
        rec.status = mergeStatus(rec.status, 'committed');
        if (!rec.originCommit) {
          rec.originCommit = {
            commitId: cid,
            roundIndex,
            revision,
            branchId,
            branchTopic,
            source: 'commit_generated'
          };
        }
      }
    }

    for (const m of safeArray(commit.mounted_assets)) {
      if (!m || typeof m !== 'object') continue;
      if (m.bind_mode === 'DROP') continue;
      const aid = m.asset_id || m.assetId;
      if (!aid) continue;
      absorbMeta({
        asset_id: aid,
        filename: m.filename,
        modality: m.modality,
        status: 'committed'
      });
      addRole(aid, m.bind_mode === 'CACHED_TEXT' ? 'mounted_cached' : 'mounted_raw');
    }

    for (const ref of safeArray(commit.source_refs)) {
      if (!ref || typeof ref !== 'object' || ref.bind_mode === 'DROP') continue;
      const aid = ref.asset_id || ref.assetId;
      if (!aid) continue;
      const rec = ensureRecord(aid);
      addRole(aid, 'referenced');
      if (rec && !rec.originCommit) {
        const resolvedOrigin = resolveAssetOriginCommit(aid, cid, { _rawCommit: commit }, gs);
        if (resolvedOrigin) {
          rec.originCommit = {
            commitId: resolvedOrigin.commitId,
            roundIndex: resolvedOrigin.roundIndex,
            revision: resolvedOrigin.revision,
            branchId: resolvedOrigin.branchId,
            branchTopic: getBranchTopic(gs, resolvedOrigin.branchId),
            source: resolvedOrigin.source
          };
        }
      }
    }

    for (const aid of generatedIdsForRun(resolution?.defaultRun)) addRole(aid, 'generated');

    for (const [aid, roleSet] of rolesByAsset.entries()) {
      const rec = records.get(aid);
      if (!rec) continue;
      const nodeUsages = matchedRound ? collectNodeFactsForAsset(matchedRound.nodes, aid) : [];
      if (!rec.producerNodeId) {
        const outHit = nodeUsages.find((u) => u.direction === 'output');
        if (outHit) rec.producerNodeId = outHit.nodeId;
      }
      rec.usages.push({
        commitId: cid,
        roundIndex,
        revision,
        branchId,
        branchTopic,
        roles: Array.from(roleSet),
        runId: matchedRound?.runId || null,
        candidateKey: resolution?.defaultRun?.key || null,
        nodeUsages
      });
    }

    // Preserve distinct historical revision generated outputs (e.g. v1 vs authoritative v2)
    // without attributing v2 media to v1 or vice versa.
    if (resolution && Array.isArray(resolution.candidates)) {
      const defaultRunId = matchedRound?.runId || '';
      const seenRevRuns = new Set();
      for (const cand of resolution.candidates) {
        if (!cand || cand.failed || !cand.round) continue;
        const revRunId = cand.runId || '';
        if (!revRunId || revRunId === defaultRunId || seenRevRuns.has(revRunId)) continue;
        seenRevRuns.add(revRunId);

        for (const aid of generatedIdsForRun(cand)) {
          const rec = ensureRecord(aid);
          if (!rec) continue;
          if (rec.origin === 'unknown') rec.origin = 'generated';
          rec.status = mergeStatus(rec.status, 'committed');
          const revNodeUsages = collectNodeFactsForAsset(cand.round.nodes, aid);
          if (!rec.producerNodeId) {
            const outHit = revNodeUsages.find((u) => u.direction === 'output');
            if (outHit) rec.producerNodeId = outHit.nodeId;
          }
          if (!rec.originCommit) {
            rec.originCommit = {
              commitId: cid,
              roundIndex,
              revision: cand.revision || 1,
              branchId,
              branchTopic,
              source: 'history_revision_generated',
              runId: revRunId,
              candidateKey: cand.key || null
            };
          }
          if (!rec.usages.some((u) => u.commitId === cid && u.runId === revRunId)) {
            rec.usages.push({
              commitId: cid,
              roundIndex,
              revision: cand.revision || 1,
              branchId,
              branchTopic,
              roles: ['generated'],
              runId: revRunId,
              candidateKey: cand.key || null,
              nodeUsages: revNodeUsages,
              isHistoricalRevision: true
            });
          }
        }
      }
    }
  }

  // The vault identifies the commit shared by all revisions. Its current
  // revision alone cannot establish which run created a particular image.
  for (const rec of records.values()) {
    if (!rec.originCommit || rec.origin !== 'generated') continue;
    const origin = rec.originCommit;
    const producers = rec.usages.filter(u =>
      u.commitId === origin.commitId && u.runId && u.roles.includes('generated'));
    const producer = producers.length === 1 ? producers[0] : null;
    const commit = commits[origin.commitId];
    const confirmedLatest = !producers.length && safeArray(commit?.generated_asset_ids).includes(rec.assetId);
    rec.originCommit = {
      ...origin,
      revision: producer?.revision ?? (confirmedLatest ? Number(commit.revision) || 1 : null),
      runId: producer?.runId || null,
      candidateKey: producer?.candidateKey || null
    };
  }

  // 6. Populate liveUsages for active DAG nodes
  const activeNodes = safeArray(liveContext.activeNodes);
  if (activeNodes.length > 0) {
    for (const rec of records.values()) {
      rec.liveUsages = collectNodeFactsForAsset(activeNodes, rec.assetId);
      if (!rec.producerNodeId) {
        const outHit = rec.liveUsages.find((u) => u.direction === 'output');
        if (outHit) rec.producerNodeId = outHit.nodeId;
      }
    }
  }

  // 7. Compute session-wide minimal unique disambiguators for colliding filenames
  const disambiguators = computeSessionAssetPrefixes(Array.from(records.values()), 6);
  for (const rec of records.values()) {
    const baseName = rec.filename || rec.assetId;
    const prefix = disambiguators.get(rec.assetId) || '';
    rec.filename = baseName;
    rec.disambiguator = prefix;
    rec.displayName = prefix && baseName !== rec.assetId ? `${baseName} #${prefix}` : baseName;
  }

  return {
    byId: records,
    disambiguators,
    order
  };
}

/**
 * Computes which edges, visible node cards, and collapsed groups on a DAG
 * surface participate in transferring, producing, or consuming assetId.
 */
export function computeSurfaceAssetHits(assetId, surface) {
  const edgeKeys = new Set();
  const actualEdgeKeys = new Set();
  const plannedEdgeKeys = new Set();
  const nodeKeys = new Set();
  const producerNodeIds = new Set();
  const consumerNodeIds = new Set();
  const collapsedRawNodeIds = new Set();

  if (!assetId || typeof assetId !== 'string' || !surface || typeof surface !== 'object') {
    return {
      assetId: assetId || '',
      edgeKeys,
      actualEdgeKeys,
      plannedEdgeKeys,
      nodeKeys,
      producerNodeIds,
      consumerNodeIds,
      collapsedHitCount: 0,
      totalHitEdges: 0,
      totalHitNodes: 0
    };
  }

  const p = surface.idPrefix || 'dag';
  const isCollapsedGroupKey = (k) =>
    k === `${p}-group-evidence-prep` || k === `${p}-stack-collapse`;
  const isRealNodeId = (id) =>
    typeof id === 'string' &&
    Boolean(id) &&
    id !== '__ORIGIN__' &&
    id !== '__HISTORY__' &&
    id !== '__SINK__';

  const edgeMap =
    surface.edgeMap && typeof surface.edgeMap.entries === 'function' ? surface.edgeMap : new Map();
  for (const [edgeKey, edge] of edgeMap.entries()) {
    if (!edge || typeof edge !== 'object') continue;
    const directActualHit = safeArray(edge.facts).some((f) => f?.asset_id === assetId);
    const directPlannedHit = safeArray(edge.plannedFacts).some((f) => f?.asset_id === assetId);
    const constituentActualHit = safeArray(edge.constituentEdges).some((sub) =>
      safeArray(sub?.facts).some((f) => f?.asset_id === assetId)
    );
    const constituentPlannedHit = safeArray(edge.constituentEdges).some((sub) =>
      safeArray(sub?.plannedFacts).some((f) => f?.asset_id === assetId)
    );

    const hasActual = directActualHit || constituentActualHit;
    const hasPlanned = !hasActual && (directPlannedHit || constituentPlannedHit);
    if (!hasActual && !hasPlanned) continue;

    edgeKeys.add(edgeKey);
    if (hasActual) actualEdgeKeys.add(edgeKey);
    else plannedEdgeKeys.add(edgeKey);

    if (edge.sourceKey) nodeKeys.add(edge.sourceKey);
    if (edge.targetKey) nodeKeys.add(edge.targetKey);

    const subs =
      Array.isArray(edge.constituentEdges) && edge.constituentEdges.length > 0
        ? edge.constituentEdges
        : [edge];
    for (const sub of subs) {
      const subHit =
        safeArray(sub?.facts).some((f) => f?.asset_id === assetId) ||
        safeArray(sub?.plannedFacts).some((f) => f?.asset_id === assetId);
      if (!subHit) continue;
      if (isRealNodeId(sub.sourceNodeId)) {
        producerNodeIds.add(sub.sourceNodeId);
        if (isCollapsedGroupKey(edge.sourceKey)) collapsedRawNodeIds.add(sub.sourceNodeId);
      }
      if (isRealNodeId(sub.targetNodeId)) {
        consumerNodeIds.add(sub.targetNodeId);
        if (isCollapsedGroupKey(edge.targetKey)) collapsedRawNodeIds.add(sub.targetNodeId);
      }
    }
  }

  // Also scan surface.nodes in case a node card has recorded inputs/outputs even if collapsed or edge-less
  const nodes = safeArray(surface.nodes);
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const nid = node.node_id || node.role_id || '';
    if (!nid) continue;
    const facts = collectNodeFactsForAsset([node], assetId);
    for (const h of facts) {
      if (h.direction === 'output') producerNodeIds.add(nid);
      else consumerNodeIds.add(nid);
      nodeKeys.add(`${p}-node-${nid}`);
    }
  }

  return {
    assetId,
    edgeKeys,
    actualEdgeKeys,
    plannedEdgeKeys,
    nodeKeys,
    producerNodeIds,
    consumerNodeIds,
    collapsedHitCount: collapsedRawNodeIds.size,
    totalHitEdges: edgeKeys.size,
    totalHitNodes: new Set([...producerNodeIds, ...consumerNodeIds]).size
  };
}

/**
 * Extracts read-only input/output asset summary for a single historical DAG node card.
 */
export function collectNodeAssetSummary(node) {
  if (!node || typeof node !== 'object') {
    return {
      nodeId: '',
      roleId: '',
      inputSource: 'unknown',
      inputs: [],
      outputs: [],
      omittedInputsCount: 0,
      omittedOutputsCount: 0
    };
  }
  const nodeId = node.node_id || node.role_id || '';
  const roleId = node.role_id || nodeId;
  const hasActual = Array.isArray(node.actual_inputs) && !['unknown', 'planned'].includes(node.io_fact_source);
  const hasClaimed = Array.isArray(node.claimed_inputs) && node.claimed_inputs.length > 0;
  const hasBound = Array.isArray(node.bound_assets) && node.bound_assets.length > 0;

  let inputSource = 'unknown';
  let rawInputs = [];
  if (hasActual) {
    inputSource = 'actual';
    rawInputs = node.actual_inputs;
  } else if (node.io_fact_source === 'actual' && node.cache_source === 'deterministic_cache') {
    inputSource = 'actual';
  } else if (node.io_fact_source === 'unknown' || node.io_fact_source === 'actual') {
    inputSource = 'unknown';
    rawInputs = [];
  } else if (hasClaimed) {
    inputSource = 'planned';
    rawInputs = node.claimed_inputs;
  } else if (hasBound) {
    inputSource = 'planned';
    rawInputs = node.bound_assets.map((b) => ({
      asset_id: b?.asset_id || b?.assetId || b?.id,
      filename: b?.filename || b?.name,
      modality: b?.modality || 'raw_media',
      kind: b?.modality || 'raw_media',
      source_node_id: '__ORIGIN__'
    }));
  }

  const readOmitted = (primary, legacy) => {
    const a = Number(primary);
    if (Number.isFinite(a) && a > 0) return Math.floor(a);
    const b = Number(legacy);
    if (Number.isFinite(b) && b > 0) return Math.floor(b);
    return 0;
  };

  return {
    nodeId,
    roleId,
    inputSource,
    inputs: safeArray(rawInputs).map((f) => ({ ...f })),
    outputs: safeArray(node.actual_outputs).map((f) => ({ ...f })),
    omittedInputsCount: readOmitted(node.omitted_inputs_count, node.inputs_omitted_count),
    omittedOutputsCount: readOmitted(node.omitted_outputs_count, node.outputs_omitted_count)
  };
}
