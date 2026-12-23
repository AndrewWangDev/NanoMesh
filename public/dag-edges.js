/* public/dag-edges.js — Pure DAG edge asset-flow modeling, projection, formatting, and label placement */

const ORIGIN_ID = '__ORIGIN__';
const HISTORY_ID = '__HISTORY__';
const SINK_ID = '__SINK__';

const MEDIA_STATUS_RANK = {
  local_uploaded: 1,
  staging: 2,
  committed: 3
};

const EDGE_STATE_RANK = {
  unknown: 0,
  legacy_order: 1,
  control_only: 2,
  planned: 3,
  l2_cached: 4,
  reused: 5,
  actual: 6
};

const FILE_LIKE_INPUT_KINDS = new Set([
  'raw_media',
  'document_text',
  'cached_text',
  'generated_media'
]);

function getNodeKey(node) {
  if (!node || typeof node !== 'object') return '';
  const id = node.node_id || node.role_id || '';
  return typeof id === 'string' ? id.trim() : '';
}

function getNodeDisplayLabel(node) {
  if (!node || typeof node !== 'object') return '';
  return (
    node.name_zh ||
    node.name_en ||
    node.role_name ||
    node.node_id ||
    node.role_id ||
    ''
  );
}

function normalizeMediaStatus(status) {
  if (status === 'local_uploaded' || status === 'staging' || status === 'committed') {
    return status;
  }
  return undefined;
}

function normalizeCoverage(coverage) {
  if (coverage === 'full' || coverage === 'partial' || coverage === 'unknown') {
    return coverage;
  }
  return undefined;
}

function normalizeModality(modality, kind) {
  if (typeof modality === 'string' && modality.trim()) {
    return modality.trim();
  }
  if (kind === 'image') return 'image';
  if (kind === 'audio') return 'audio';
  if (kind === 'document_text') return 'text_doc';
  if (kind === 'text' || kind === 'upstream_text' || kind === 'user_prompt') return 'text';
  return undefined;
}

function cloneFact(fact, fallbackSourceId) {
  if (!fact || typeof fact !== 'object') return null;
  const kind = typeof fact.kind === 'string' ? fact.kind.trim() : '';
  if (!kind) return null;
  const sourceNodeId =
    typeof fact.source_node_id === 'string' && fact.source_node_id.trim()
      ? fact.source_node_id.trim()
      : fallbackSourceId || ORIGIN_ID;
  const out = {
    source_node_id: sourceNodeId,
    kind
  };
  if (typeof fact.producer_node_id === 'string' && fact.producer_node_id.trim()) {
    out.producer_node_id = fact.producer_node_id.trim();
  }
  if (typeof fact.asset_id === 'string' && fact.asset_id.trim()) {
    out.asset_id = fact.asset_id.trim();
  }
  if (typeof fact.filename === 'string' && fact.filename.trim()) {
    out.filename = fact.filename.trim().slice(0, 80);
  }
  const modality = normalizeModality(fact.modality, kind);
  if (modality) out.modality = modality;
  const coverage = normalizeCoverage(fact.coverage);
  if (coverage) out.coverage = coverage;
  const status = normalizeMediaStatus(fact.status);
  if (status) out.status = status;
  if (typeof fact.cache_source === 'string' && fact.cache_source.trim()) {
    out.cache_source = fact.cache_source.trim();
  }
  if (sourceNodeId === HISTORY_ID) {
    out.isHistory = true;
  }
  return out;
}

function factDedupeKey(fact, direction) {
  const originPart =
    direction === 'output'
      ? fact.producer_node_id || fact.source_node_id || ''
      : fact.source_node_id || '';
  const assetPart = fact.asset_id || '';
  const namePart = assetPart ? '' : fact.filename || '';
  const modPart = assetPart ? '' : fact.modality || '';
  return `${originPart}|${fact.kind}|${assetPart}|${namePart}|${modPart}`;
}

function mergeTwoFacts(existing, incoming) {
  const merged = { ...existing };
  if (!merged.filename && incoming.filename) merged.filename = incoming.filename;
  if (!merged.modality && incoming.modality) merged.modality = incoming.modality;
  if (!merged.coverage && incoming.coverage) {
    merged.coverage = incoming.coverage;
  } else if (merged.coverage === 'unknown' && incoming.coverage && incoming.coverage !== 'unknown') {
    merged.coverage = incoming.coverage;
  }
  if (!merged.producer_node_id && incoming.producer_node_id) {
    merged.producer_node_id = incoming.producer_node_id;
  }
  if (!merged.cache_source && incoming.cache_source) {
    merged.cache_source = incoming.cache_source;
  }
  if (incoming.isHistory) merged.isHistory = true;
  const existingRank = MEDIA_STATUS_RANK[merged.status] || 0;
  const incomingRank = MEDIA_STATUS_RANK[incoming.status] || 0;
  if (incomingRank > existingRank) {
    merged.status = incoming.status;
  }
  return merged;
}

function dedupeFacts(facts, direction = 'input') {
  const byKey = new Map();
  for (const raw of facts || []) {
    if (!raw || !raw.kind) continue;
    const key = factDedupeKey(raw, direction);
    if (byKey.has(key)) {
      byKey.set(key, mergeTwoFacts(byKey.get(key), raw));
    } else {
      byKey.set(key, { ...raw });
    }
  }
  return Array.from(byKey.values());
}

function computeUniqueAssetPrefixes(idSet, minLen = 6) {
  const uniqueIds = Array.from(idSet || []).filter((id) => typeof id === 'string' && id.length > 0);
  const prefixById = new Map();
  if (uniqueIds.length <= 1) {
    for (const id of uniqueIds) prefixById.set(id, id.slice(0, minLen));
    return prefixById;
  }
  const maxLen = uniqueIds.reduce((m, id) => Math.max(m, id.length), minLen);
  let prefixLen = Math.max(1, minLen);
  while (prefixLen < maxLen) {
    const seen = new Set();
    let collision = false;
    for (const id of uniqueIds) {
      const p = id.slice(0, prefixLen);
      if (seen.has(p)) {
        collision = true;
        break;
      }
      seen.add(p);
    }
    if (!collision) break;
    prefixLen++;
  }
  for (const id of uniqueIds) {
    prefixById.set(id, id.slice(0, prefixLen));
  }
  return prefixById;
}

// Keep the differing part visible even on a compact arrow. If several IDs
// share both ends, use their stable order within this filename group.
function compactAssetIds(prefixes) {
  const labels = new Map();
  const seen = new Set();
  for (const [id, prefix] of prefixes) {
    const chars = Array.from(prefix);
    const label = chars.length <= 6 ? prefix : chars.slice(0, 3).join('') + '…' + chars.slice(-2).join('');
    if (seen.has(label)) {
      return new Map([...prefixes.keys()].sort().map((key, i) => [key, String(i + 1)]));
    }
    seen.add(label);
    labels.set(id, label);
  }
  return labels;
}

export function disambiguateEdgeFacts(facts, sharedAssetIdsByName = null) {
  if (!Array.isArray(facts) || facts.length === 0) return [];
  const assetIdsByName = sharedAssetIdsByName instanceof Map ? sharedAssetIdsByName : new Map();
  if (!(sharedAssetIdsByName instanceof Map)) {
    for (const fact of facts) {
      if (!fact?.filename || !fact?.asset_id) continue;
      if (!assetIdsByName.has(fact.filename)) {
        assetIdsByName.set(fact.filename, new Set());
      }
      assetIdsByName.get(fact.filename).add(fact.asset_id);
    }
  }
  const prefixMapsByName = new Map();
  for (const [name, idSet] of assetIdsByName.entries()) {
    if (idSet && idSet.size > 1) {
      const prefixes = computeUniqueAssetPrefixes(idSet, 6);
      prefixMapsByName.set(name, { prefixes, compact: compactAssetIds(prefixes) });
    }
  }
  return facts.map((fact) => {
    if (!fact?.filename) return { ...fact };
    const prefixMap = prefixMapsByName.get(fact.filename);
    if (prefixMap && fact.asset_id) {
      const suffix = prefixMap.prefixes.get(fact.asset_id) || fact.asset_id.slice(0, 6);
      return {
        ...fact,
        pillId: prefixMap.compact.get(fact.asset_id),
        displayName: `${fact.filename} #${suffix}`
      };
    }
    return {
      ...fact,
      pillId: undefined,
      displayName: fact.filename
    };
  });
}

function readOmittedCount(primary, legacy) {
  const raw = Number.isFinite(Number(primary)) ? Number(primary) : Number(legacy);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function resolveNodeInputFactBundle(node) {
  if (!['unknown', 'planned'].includes(node.io_fact_source) && Array.isArray(node.actual_inputs)) {
    const facts = node.actual_inputs.map((f) => cloneFact(f, ORIGIN_ID)).filter(Boolean);
    const isL2Cache = node.cache_source === 'deterministic_cache' && facts.length === 0;
    const plannedFacts =
      isL2Cache && Array.isArray(node.claimed_inputs)
        ? node.claimed_inputs.map((f) => cloneFact(f, ORIGIN_ID)).filter(Boolean)
        : [];
    return {
      factSource: 'actual',
      facts: dedupeFacts(facts, 'input'),
      isL2Cache,
      plannedFacts: dedupeFacts(plannedFacts, 'input'),
      omittedCount: readOmittedCount(node.omitted_inputs_count, node.inputs_omitted_count)
    };
  }
  if (node.io_fact_source === 'actual' && node.cache_source === 'deterministic_cache') {
    const isL2Cache = node.cache_source === 'deterministic_cache';
    const plannedFacts =
      isL2Cache && Array.isArray(node.claimed_inputs)
        ? node.claimed_inputs.map((f) => cloneFact(f, ORIGIN_ID)).filter(Boolean)
        : [];
    return {
      factSource: 'actual',
      facts: [],
      isL2Cache,
      plannedFacts: dedupeFacts(plannedFacts, 'input'),
      omittedCount: readOmittedCount(node.omitted_inputs_count, node.inputs_omitted_count)
    };
  }
  if (node.io_fact_source === 'unknown' || node.io_fact_source === 'actual') {
    return {
      factSource: 'unknown',
      facts: [],
      isL2Cache: node.cache_source === 'deterministic_cache' && !!node.cache_hit,
      plannedFacts: [],
      omittedCount: readOmittedCount(node.omitted_inputs_count,node.inputs_omitted_count)
    };
  }
  if (Array.isArray(node.claimed_inputs)) {
    const facts = node.claimed_inputs.map((f) => cloneFact(f, ORIGIN_ID)).filter(Boolean);
    return {
      factSource: 'planned',
      facts: dedupeFacts(facts, 'input'),
      isL2Cache: false,
      plannedFacts: [],
      omittedCount: readOmittedCount(node.omitted_inputs_count, node.inputs_omitted_count)
    };
  }
  if (Array.isArray(node.bound_assets) && node.bound_assets.length > 0) {
    const facts = node.bound_assets
      .filter((ba) => ba && typeof ba === 'object' && (ba.asset_id || ba.filename))
      .map((ba) => {
        const mod = typeof ba.modality === 'string' ? ba.modality : undefined;
        const kind = mod === 'text_doc' || mod === 'pdf' ? 'document_text' : 'raw_media';
        return cloneFact(
          {
            source_node_id: ORIGIN_ID,
            kind,
            asset_id: ba.asset_id,
            filename: ba.filename,
            modality: mod
          },
          ORIGIN_ID
        );
      })
      .filter(Boolean);
    return {
      factSource: 'planned',
      facts: dedupeFacts(facts, 'input'),
      isL2Cache: false,
      plannedFacts: [],
      omittedCount: 0
    };
  }
  return {
    factSource: 'unknown',
    facts: [],
    isL2Cache: node.cache_source === 'deterministic_cache' && !!node.cache_hit,
    plannedFacts: [],
    omittedCount: 0
  };
}

function resolveNodeOutputFactBundle(node, nodeId, liveGeneratedAssets, activeRunId) {
  const rawOutputs = Array.isArray(node.actual_outputs)
    ? node.actual_outputs.map((f) => cloneFact({ ...f, producer_node_id: f?.producer_node_id || nodeId }, nodeId)).filter(Boolean)
    : [];

  if (Array.isArray(liveGeneratedAssets) && liveGeneratedAssets.length > 0) {
    for (const asset of liveGeneratedAssets) {
      if (!asset || typeof asset !== 'object') continue;
      if (activeRunId && asset.runId && asset.runId !== activeRunId) continue;
      if (asset.nodeId !== nodeId) continue;
      const assetId = asset.assetId || asset.id;
      if (!assetId) continue;
      const kind = asset.modality === 'audio' ? 'audio' : 'image';
      rawOutputs.push(
        cloneFact(
          {
            source_node_id: nodeId,
            producer_node_id: nodeId,
            kind,
            asset_id: assetId,
            filename: asset.name,
            modality: asset.modality || kind,
            status: normalizeMediaStatus(asset.assetStatus) || 'staging'
          },
          nodeId
        )
      );
    }
  }

  const deduped = dedupeFacts(rawOutputs, 'output');
  const factSource = Array.isArray(node.actual_outputs)
    ? 'actual'
    : deduped.length > 0
      ? 'actual'
      : 'unknown';

  return {
    factSource,
    facts: disambiguateEdgeFacts(deduped),
    omittedCount: readOmittedCount(node.omitted_outputs_count, node.outputs_omitted_count)
  };
}

function summarizeMediaStatus(facts) {
  let hasLocalUploaded = false;
  let hasStaging = false;
  let hasCommitted = false;
  for (const fact of facts || []) {
    if (fact.kind !== 'image' && fact.kind !== 'audio' && fact.kind !== 'generated_media') continue;
    if (fact.status === 'local_uploaded') hasLocalUploaded = true;
    else if (fact.status === 'staging') hasStaging = true;
    else if (fact.status === 'committed') hasCommitted = true;
  }
  if (hasLocalUploaded) return 'local_uploaded';
  if (hasStaging) return 'staging';
  if (hasCommitted) return 'committed';
  return null;
}

function classifyStructuralEdgeState(facts, factSource, node, isL2Cache, hasExplicitDeps) {
  if (isL2Cache) return 'l2_cached';
  if (facts.length > 0) {
    const hasDocFact = facts.some((f) => f.kind === 'document_text');
    const allCachedText = facts.every((f) => f.kind === 'cached_text');
    if (
      allCachedText ||
      (!hasDocFact && node.cache_source === 'historical_asset' && facts.some((f) => f.kind === 'cached_text'))
    ) {
      return 'reused';
    }
    return factSource === 'actual' ? 'actual' : 'planned';
  }
  if (factSource === 'actual' || factSource === 'planned') return 'control_only';
  return hasExplicitDeps ? 'unknown' : 'legacy_order';
}

export function buildDagEdgeModel(nodes, options = {}) {
  const orderedNodes = Array.isArray(nodes)
    ? nodes.filter((n) => n && getNodeKey(n).length > 0)
    : [];

  if (orderedNodes.length === 0) {
    return { rawEdges: [], hasExplicitDeps: false };
  }

  const isFirewall = !!options.isFirewall || orderedNodes.some((n) => n.role_id === 'role_edge_firewall' || n.status === 'blocked');
  const isUnreachable = !!options.isUnreachable || orderedNodes.some((n) => n.role_id === 'role_unreachable' || n.status === 'unreachable');
  const liveGeneratedAssets = Array.isArray(options.liveGeneratedAssets) ? options.liveGeneratedAssets : [];
  const activeRunId = typeof options.activeRunId === 'string' ? options.activeRunId.trim() : '';

  const nodeMap = new Map();
  for (const node of orderedNodes) {
    nodeMap.set(getNodeKey(node), node);
  }

  const hasExplicitDeps =
    typeof options.hasExplicitDeps === 'boolean'
      ? options.hasExplicitDeps
      : orderedNodes.some(
          (n) =>
            n.stage_group === 'evidence_prep' ||
            n.stage_group === 'reducer_merge' ||
            (Array.isArray(n.depends_on) && n.depends_on.length > 0)
        );

  const rawEdgeMap = new Map();
  const outgoingStructural = new Map();

  const ensureEdge = (sourceId, targetId, edgeKind) => {
    const edgeKey = `${sourceId}->${targetId}::${edgeKind}`;
    if (!rawEdgeMap.has(edgeKey)) {
      const srcNode = nodeMap.get(sourceId);
      const tgtNode = nodeMap.get(targetId);
      rawEdgeMap.set(edgeKey, {
        edgeKey,
        sourceNodeId: sourceId,
        targetNodeId: targetId,
        sourceLabel: sourceId === ORIGIN_ID ? ORIGIN_ID : getNodeDisplayLabel(srcNode) || sourceId,
        targetLabel: targetId === SINK_ID ? SINK_ID : getNodeDisplayLabel(tgtNode) || targetId,
        edgeKind,
        state: 'unknown',
        factSource: 'unknown',
        facts: [],
        plannedFacts: [],
        originContextFacts: [],
        omittedCount: 0,
        cacheSource: null,
        mediaStatus: null
      });
    }
    return rawEdgeMap.get(edgeKey);
  };

  if (isFirewall || isUnreachable) {
    for (let i = 0; i < orderedNodes.length; i++) {
      const nid = getNodeKey(orderedNodes[i]);
      const prevId = i === 0 ? ORIGIN_ID : getNodeKey(orderedNodes[i - 1]);
      const edge = ensureEdge(prevId, nid, 'dependency');
      edge.state = 'control_only';
      if (prevId !== ORIGIN_ID) {
        outgoingStructural.set(prevId, (outgoingStructural.get(prevId) || 0) + 1);
      }
    }
    const lastId = getNodeKey(orderedNodes[orderedNodes.length - 1]);
    const sinkEdge = ensureEdge(lastId, SINK_ID, 'delivery');
    sinkEdge.state = 'control_only';
    return { rawEdges: Array.from(rawEdgeMap.values()), hasExplicitDeps };
  }

  // Track which generated media assets are consumed by downstream nodes.
  const consumedGeneratedMediaIds = new Set();

  for (let i = 0; i < orderedNodes.length; i++) {
    const node = orderedNodes[i];
    const targetId = getNodeKey(node);
    const inputBundle = resolveNodeInputFactBundle(node);

    for (const fact of inputBundle.facts) {
      if (fact.kind === 'generated_media' && fact.asset_id) {
        consumedGeneratedMediaIds.add(fact.asset_id);
      }
    }

    let structuralSources = [];
    if (hasExplicitDeps) {
      const rawDeps = Array.isArray(node.depends_on) && node.depends_on.length > 0 ? node.depends_on : [ORIGIN_ID];
      const seen = new Set();
      for (const dep of rawDeps) {
        const resolvedDep = dep === ORIGIN_ID || nodeMap.has(dep) ? dep : ORIGIN_ID;
        if (resolvedDep === targetId || seen.has(resolvedDep)) continue;
        seen.add(resolvedDep);
        structuralSources.push(resolvedDep);
      }
      if (structuralSources.length === 0) {
        structuralSources = [ORIGIN_ID];
      }
    } else {
      structuralSources = [i === 0 ? ORIGIN_ID : getNodeKey(orderedNodes[i - 1])];
    }

    const structuralSourceSet = new Set(structuralSources);
    const factsBySource = new Map();
    const extraOriginContextFacts = [];

    for (const srcId of structuralSources) {
      factsBySource.set(srcId, []);
    }

    for (const fact of inputBundle.facts) {
      const rawSrc = fact.source_node_id || ORIGIN_ID;
      if (rawSrc === ORIGIN_ID || rawSrc === HISTORY_ID) {
        if (structuralSourceSet.has(ORIGIN_ID)) {
          factsBySource.get(ORIGIN_ID).push(fact);
        } else if (FILE_LIKE_INPUT_KINDS.has(fact.kind)) {
          // Real file/media/document read directly by a non-root node: create a dedicated transfer edge.
          const xferEdge = ensureEdge(ORIGIN_ID, targetId, 'asset_transfer');
          xferEdge.facts.push(fact);
          xferEdge.factSource = inputBundle.factSource;
        } else {
          // Non-file context (e.g. user_prompt / history_context on a downstream synthesis node):
          // attach as context metadata on the first structural edge so we don't draw noisy full-span prompt arcs.
          extraOriginContextFacts.push(fact);
        }
      } else if (structuralSourceSet.has(rawSrc)) {
        factsBySource.get(rawSrc).push(fact);
      } else if (nodeMap.has(rawSrc) && rawSrc !== targetId) {
        // Non-direct cross-node transfer (e.g., A generates image -> B passes text -> C reads A's image)
        const xferEdge = ensureEdge(rawSrc, targetId, 'asset_transfer');
        xferEdge.facts.push(fact);
        xferEdge.factSource = inputBundle.factSource;
      } else if (structuralSourceSet.has(ORIGIN_ID)) {
        // Unknown/unloaded historical source falls back to origin anchor while preserving provenance flag.
        factsBySource.get(ORIGIN_ID).push({ ...fact, isHistory: true });
      }
    }

    const plannedBySource = new Map();
    if (inputBundle.isL2Cache && inputBundle.plannedFacts.length > 0) {
      for (const pf of inputBundle.plannedFacts) {
        const pfSrc = pf.source_node_id === HISTORY_ID ? ORIGIN_ID : pf.source_node_id || ORIGIN_ID;
        const bucketKey = structuralSourceSet.has(pfSrc) ? pfSrc : structuralSources[0];
        if (!plannedBySource.has(bucketKey)) plannedBySource.set(bucketKey, []);
        plannedBySource.get(bucketKey).push(pf);
      }
    }

    structuralSources.forEach((srcId, srcIdx) => {
      if (srcId !== ORIGIN_ID) {
        outgoingStructural.set(srcId, (outgoingStructural.get(srcId) || 0) + 1);
      }
      const edge = ensureEdge(srcId, targetId, 'dependency');
      const edgeFacts = disambiguateEdgeFacts(dedupeFacts(factsBySource.get(srcId) || [], 'input'));
      edge.facts = edgeFacts;
      edge.factSource = inputBundle.factSource;
      edge.state = classifyStructuralEdgeState(
        edgeFacts,
        inputBundle.factSource,
        node,
        inputBundle.isL2Cache,
        hasExplicitDeps
      );
      if (inputBundle.isL2Cache) {
        edge.cacheSource = 'deterministic_cache';
        edge.plannedFacts = disambiguateEdgeFacts(dedupeFacts(plannedBySource.get(srcId) || [], 'input'));
      } else if (edge.state === 'reused') {
        edge.cacheSource = 'historical_asset';
      }
      if (srcIdx === 0 && extraOriginContextFacts.length > 0) {
        edge.originContextFacts = dedupeFacts(extraOriginContextFacts, 'input');
      }
      if (srcIdx === 0 && inputBundle.omittedCount > 0) {
        edge.omittedCount = inputBundle.omittedCount;
      }
      edge.mediaStatus = summarizeMediaStatus(edge.facts);
    });
  }

  // Finalize cross-node asset_transfer edges
  for (const edge of rawEdgeMap.values()) {
    if (edge.edgeKind !== 'asset_transfer') continue;
    edge.facts = disambiguateEdgeFacts(dedupeFacts(edge.facts, 'input'));
    const targetNode = nodeMap.get(edge.targetNodeId) || {};
    edge.state = classifyStructuralEdgeState(edge.facts, edge.factSource, targetNode, false, true);
    edge.mediaStatus = summarizeMediaStatus(edge.facts);
  }

  // Delivery edges -> __SINK__
  const leafNodes = orderedNodes.filter((n) => !outgoingStructural.has(getNodeKey(n)));
  const effectiveLeaves = leafNodes.length > 0 ? leafNodes : [orderedNodes[orderedNodes.length - 1]];
  const leafIdSet = new Set(effectiveLeaves.map((n) => getNodeKey(n)));

  for (const node of orderedNodes) {
    const nid = getNodeKey(node);
    const outBundle = resolveNodeOutputFactBundle(node, nid, liveGeneratedAssets, activeRunId);

    if (leafIdSet.has(nid)) {
      const sinkEdge = ensureEdge(nid, SINK_ID, 'delivery');
      sinkEdge.facts = outBundle.facts;
      sinkEdge.factSource = outBundle.factSource;
      sinkEdge.omittedCount = outBundle.omittedCount;
      if (node.cache_source === 'deterministic_cache') {
        sinkEdge.cacheSource = 'deterministic_cache';
      }
      sinkEdge.mediaStatus = summarizeMediaStatus(outBundle.facts);
      if (outBundle.facts.length > 0) {
        sinkEdge.state = 'actual';
      } else if (outBundle.factSource === 'actual') {
        sinkEdge.state = 'control_only';
      } else {
        sinkEdge.state = hasExplicitDeps ? 'unknown' : 'legacy_order';
      }
    } else {
      // Non-leaf node: if it produced generated media not consumed by any downstream node, connect it to sink.
      const unconsumedMedia = outBundle.facts.filter(
        (f) => (f.kind === 'image' || f.kind === 'audio') && (!f.asset_id || !consumedGeneratedMediaIds.has(f.asset_id))
      );
      if (unconsumedMedia.length > 0) {
        const mediaEdge = ensureEdge(nid, SINK_ID, 'media_delivery');
        mediaEdge.facts = disambiguateEdgeFacts(unconsumedMedia);
        mediaEdge.factSource = 'actual';
        mediaEdge.state = 'actual';
        mediaEdge.mediaStatus = summarizeMediaStatus(mediaEdge.facts);
      }
    }
  }

  // Graph-wide filename disambiguation across all edges so expanded sibling edges
  // with duplicate filenames (e.g., two photo.png with different asset_id) stay distinguishable.
  const globalAssetIdsByName = new Map();
  const collectGlobalName = (fact) => {
    if (!fact?.filename || !fact?.asset_id) return;
    if (!globalAssetIdsByName.has(fact.filename)) {
      globalAssetIdsByName.set(fact.filename, new Set());
    }
    globalAssetIdsByName.get(fact.filename).add(fact.asset_id);
  };
  const allRawEdges = Array.from(rawEdgeMap.values());
  for (const edge of allRawEdges) {
    for (const f of edge.facts || []) collectGlobalName(f);
    for (const f of edge.plannedFacts || []) collectGlobalName(f);
    for (const f of edge.originContextFacts || []) collectGlobalName(f);
  }
  for (const edge of allRawEdges) {
    if (edge.facts?.length) {
      edge.facts = disambiguateEdgeFacts(edge.facts, globalAssetIdsByName);
    }
    if (edge.plannedFacts?.length) {
      edge.plannedFacts = disambiguateEdgeFacts(edge.plannedFacts, globalAssetIdsByName);
    }
    if (edge.originContextFacts?.length) {
      edge.originContextFacts = disambiguateEdgeFacts(edge.originContextFacts, globalAssetIdsByName);
    }
  }

  return {
    rawEdges: allRawEdges,
    hasExplicitDeps
  };
}

export function projectDagEdgesToVisible(rawEdges, resolveVisibleEndpoint) {
  if (!Array.isArray(rawEdges) || rawEdges.length === 0 || typeof resolveVisibleEndpoint !== 'function') {
    return [];
  }

  const visibleMap = new Map();

  for (const rawEdge of rawEdges) {
    const visSrc = resolveVisibleEndpoint(rawEdge.sourceNodeId);
    const visTgt = resolveVisibleEndpoint(rawEdge.targetNodeId);
    if (!visSrc?.key || !visTgt?.key) continue;
    if (visSrc.key === visTgt.key) continue; // Ignore self-loops inside a collapsed group

    const visKey = `${visSrc.key}->${visTgt.key}::${rawEdge.edgeKind}`;
    if (!visibleMap.has(visKey)) {
      visibleMap.set(visKey, {
        edgeKey: visKey,
        sourceKey: visSrc.key,
        targetKey: visTgt.key,
        sourceNodeId: rawEdge.sourceNodeId,
        targetNodeId: rawEdge.targetNodeId,
        sourceLabel: visSrc.label || rawEdge.sourceLabel,
        targetLabel: visTgt.label || rawEdge.targetLabel,
        edgeKind: rawEdge.edgeKind,
        state: rawEdge.state,
        factSource: rawEdge.factSource,
        facts: [],
        plannedFacts: [],
        originContextFacts: [],
        omittedCount: 0,
        cacheSource: rawEdge.cacheSource || null,
        mediaStatus: null,
        constituentEdges: []
      });
    }

    const bucket = visibleMap.get(visKey);
    bucket.constituentEdges.push(rawEdge);
    bucket.facts.push(...(rawEdge.facts || []));
    bucket.plannedFacts.push(...(rawEdge.plannedFacts || []));
    bucket.originContextFacts.push(...(rawEdge.originContextFacts || []));
    bucket.omittedCount += rawEdge.omittedCount || 0;

    if ((EDGE_STATE_RANK[rawEdge.state] || 0) > (EDGE_STATE_RANK[bucket.state] || 0)) {
      bucket.state = rawEdge.state;
    }
    if (rawEdge.factSource === 'actual') {
      bucket.factSource = 'actual';
    } else if (rawEdge.factSource === 'planned' && bucket.factSource === 'unknown') {
      bucket.factSource = 'planned';
    }
    if (!bucket.cacheSource && rawEdge.cacheSource) {
      bucket.cacheSource = rawEdge.cacheSource;
    }
  }

  const visibleGlobalAssetIdsByName = new Map();
  const collectVisibleName = (fact) => {
    if (!fact?.filename || !fact?.asset_id) return;
    if (!visibleGlobalAssetIdsByName.has(fact.filename)) {
      visibleGlobalAssetIdsByName.set(fact.filename, new Set());
    }
    visibleGlobalAssetIdsByName.get(fact.filename).add(fact.asset_id);
  };
  for (const rawEdge of rawEdges) {
    for (const f of rawEdge.facts || []) collectVisibleName(f);
    for (const f of rawEdge.plannedFacts || []) collectVisibleName(f);
    for (const f of rawEdge.originContextFacts || []) collectVisibleName(f);
  }

  const results = [];
  for (const edge of visibleMap.values()) {
    const dir = edge.edgeKind === 'delivery' || edge.edgeKind === 'media_delivery' ? 'output' : 'input';
    edge.facts = disambiguateEdgeFacts(dedupeFacts(edge.facts, dir), visibleGlobalAssetIdsByName);
    if (edge.constituentEdges.length > 0) {
      edge.constituentEdges = edge.constituentEdges.map((sub) => ({
        ...sub,
        facts: disambiguateEdgeFacts(sub.facts || [], visibleGlobalAssetIdsByName),
        plannedFacts: disambiguateEdgeFacts(sub.plannedFacts || [], visibleGlobalAssetIdsByName)
      }));
    }
    edge.plannedFacts = disambiguateEdgeFacts(dedupeFacts(edge.plannedFacts, 'input'), visibleGlobalAssetIdsByName);
    edge.originContextFacts = disambiguateEdgeFacts(dedupeFacts(edge.originContextFacts, 'input'), visibleGlobalAssetIdsByName);
    edge.mediaStatus = summarizeMediaStatus(edge.facts);
    edge.isAggregated = edge.constituentEdges.length > 1;
    results.push(edge);
  }
  return results;
}

function truncatePillFilename(name, maxLen = 14) {
  if (!name || typeof name !== 'string') return '';
  const chars = Array.from(name);
  if (chars.length <= maxLen) return name;
  // Always preserve disambiguation suffix " #<prefix>" intact regardless of prefix length
  const hashIdx = name.lastIndexOf(' #');
  if (hashIdx > 0) {
    const suffix = name.slice(hashIdx);
    const stemChars = Array.from(name.slice(0, hashIdx));
    const suffixChars = Array.from(suffix);
    const stemBudget = Math.max(3, maxLen - suffixChars.length - 1);
    if (stemChars.length <= stemBudget) {
      return `${stemChars.join('')}${suffix}`;
    }
    return `${stemChars.slice(0, stemBudget).join('')}…${suffix}`;
  }
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < name.length - 1 && name.length - dotIdx <= 5) {
    const ext = name.slice(dotIdx);
    const stemChars = Array.from(name.slice(0, dotIdx));
    const extChars = Array.from(ext);
    const stemBudget = Math.max(4, maxLen - extChars.length - 1);
    return `${stemChars.slice(0, stemBudget).join('')}…${ext}`;
  }
  return `${chars.slice(0, Math.max(4, maxLen - 1)).join('')}…`;
}

function getFactIcon(fact) {
  if (!fact) return '📎';
  if (fact.kind === 'cached_text') return '⚡';
  if (fact.kind === 'document_text') return '📄';
  if (fact.kind === 'user_prompt') return '💬';
  if (fact.kind === 'history_context') return '🕒';
  if (fact.kind === 'upstream_text' || fact.kind === 'text') return '📝';
  if (fact.kind === 'image' || fact.modality === 'image') return '🖼️';
  if (fact.kind === 'audio' || fact.modality === 'audio') return '🎙️';
  return '📎';
}

function mediaStatusShortText(status, isEn) {
  if (status === 'local_uploaded') return isEn ? 'Local' : '本地上传';
  if (status === 'staging') return isEn ? 'Staging' : '暂存';
  if (status === 'committed') return isEn ? 'Saved' : '已提交';
  return '';
}

export function formatEdgeLabelSummary(edge, options = {}) {
  if (!edge || typeof edge !== 'object') return null;
  const isEn = options.locale === 'en';
  const compact = !!options.compact;
  const facts = Array.isArray(edge.facts) ? edge.facts : [];
  const isDelivery = edge.edgeKind === 'delivery' || edge.edgeKind === 'media_delivery';

  if (edge.state === 'l2_cached') {
    const text = isEn ? '⚡ L2 Cache' : '⚡ L2 缓存';
    return {
      text,
      tone: 'cached',
      ariaLabel: isEn
        ? 'Deterministic L2 cache hit; no new model call'
        : '命中确定性 L2 缓存，本次未向模型发出新请求'
    };
  }

  if (
    facts.length === 0 ||
    edge.state === 'control_only' ||
    edge.state === 'legacy_order' ||
    edge.state === 'unknown'
  ) {
    return null;
  }

  // Determine visual tone
  let tone = 'actual';
  if (edge.edgeKind === 'asset_transfer') {
    tone = edge.state === 'planned' ? 'planned' : 'transfer';
  } else if (edge.state === 'reused') {
    tone = 'reused';
  } else if (edge.state === 'planned') {
    tone = 'planned';
  } else if (isDelivery && edge.mediaStatus === 'local_uploaded') {
    tone = 'local_uploaded';
  } else if (isDelivery && edge.mediaStatus === 'staging') {
    tone = 'staging';
  } else if (isDelivery && edge.mediaStatus === 'committed') {
    tone = 'committed';
  } else if (edge.cacheSource === 'deterministic_cache') {
    tone = 'cached';
  }

  const omittedSuffix = edge.omittedCount > 0 ? ` +${edge.omittedCount}` : '';

  if (facts.length === 1) {
    const f = facts[0];
    const icon = getFactIcon(f);
    const rawName = f.displayName || f.filename || '';
    const shortName = truncatePillFilename(rawName, compact ? 9 : 14);
    const historyPrefix = f.isHistory && !compact ? '🕒 ' : '';
    if (f.pillId) {
      const name = truncatePillFilename(f.filename, 9);
      const status = isDelivery && f.status ? mediaStatusShortText(f.status, isEn) : '';
      const caption = compact ? icon : `${historyPrefix}${icon} ${status || name}`;
      const tag = `#${f.pillId}${omittedSuffix}`;
      const text = `${caption} ${tag}`;
      return { text, tone, caption, tag, ariaLabel: text };
    }

    if (isDelivery && (f.kind === 'image' || f.kind === 'audio')) {
      const statusText = mediaStatusShortText(f.status, isEn);
      const fallbackKind = f.kind === 'audio' ? (isEn ? 'Audio' : '音频') : (isEn ? 'Image' : '图片');
      const labelCore = compact ? (statusText || fallbackKind) : (shortName || fallbackKind);
      const text = !compact && statusText
        ? `${icon} ${labelCore} · ${statusText}${omittedSuffix}`
        : `${icon} ${labelCore}${omittedSuffix}`;
      return { text, tone, ariaLabel: text };
    }

    if (isDelivery && f.kind === 'text') {
      const text =
        edge.cacheSource === 'deterministic_cache'
          ? (isEn ? '⚡ Cached text' : '⚡ 缓存文本')
          : compact
            ? (isEn ? '📝 Text' : '📝 文本')
            : (isEn ? '📝 Text output' : '📝 文本输出');
      return { text: `${text}${omittedSuffix}`, tone, ariaLabel: text };
    }

    if (f.kind === 'cached_text') {
      const base = shortName && !compact
        ? `⚡ ${shortName}`
        : (isEn ? '⚡ Reused text' : '⚡ 复用文本');
      return { text: `${base}${omittedSuffix}`, tone, ariaLabel: base };
    }

    if (f.kind === 'document_text') {
      const baseName = shortName || (isEn ? 'Document' : '文档');
      const partialSuffix = f.coverage === 'partial' && !compact
        ? (isEn ? ' · Partial' : ' · 节选')
        : '';
      const text = `${historyPrefix}${icon} ${baseName}${partialSuffix}${omittedSuffix}`;
      return { text, tone, ariaLabel: text };
    }

    if (f.kind === 'upstream_text') {
      const text = compact
        ? (isEn ? '📝 Up' : '📝 上游')
        : (isEn ? '📝 Upstream text' : '📝 上游文本');
      return { text: `${text}${omittedSuffix}`, tone, ariaLabel: text };
    }

    if (f.kind === 'user_prompt') {
      const text = isEn ? '💬 Prompt' : '💬 指令';
      return { text: `${text}${omittedSuffix}`, tone, ariaLabel: text };
    }

    if (f.kind === 'history_context') {
      const text = compact
        ? (isEn ? '🕒 Hist' : '🕒 历史')
        : (isEn ? '🕒 History' : '🕒 历史上下文');
      return { text: `${text}${omittedSuffix}`, tone, ariaLabel: text };
    }

    const fallback = f.modality === 'image'
      ? (isEn ? 'Image' : '图片')
      : f.modality === 'audio'
        ? (isEn ? 'Audio' : '音频')
        : (isEn ? 'Asset' : '资产');
    const text = `${historyPrefix}${icon} ${shortName || fallback}${omittedSuffix}`;
    return { text, tone, ariaLabel: text };
  }

  // Multiple facts on the edge: compact grouped counts
  const counts = {
    image: 0,
    audio: 0,
    doc: 0,
    cached: 0,
    upstream: 0,
    prompt: 0,
    history: 0,
    text: 0,
    other: 0
  };
  for (const f of facts) {
    if (f.kind === 'cached_text') counts.cached++;
    else if (f.kind === 'document_text') counts.doc++;
    else if (f.kind === 'upstream_text') counts.upstream++;
    else if (f.kind === 'user_prompt') counts.prompt++;
    else if (f.kind === 'history_context') counts.history++;
    else if (f.kind === 'text') counts.text++;
    else if (f.kind === 'image' || f.modality === 'image') counts.image++;
    else if (f.kind === 'audio' || f.modality === 'audio') counts.audio++;
    else counts.other++;
  }

  const parts = [];
  if (counts.image > 0) parts.push(`🖼️×${counts.image}`);
  if (counts.audio > 0) parts.push(`🎙️×${counts.audio}`);
  if (counts.doc > 0) parts.push(`📄×${counts.doc}`);
  if (counts.cached > 0) parts.push(`⚡×${counts.cached}`);
  if (counts.upstream > 0) parts.push(counts.upstream > 1 ? `📝×${counts.upstream}` : (isEn ? '📝 Up' : '📝 上游'));
  if (counts.text > 0) parts.push(isEn ? '📝 Text' : '📝 文本');
  if (counts.prompt > 0 && parts.length < 2) parts.push(isEn ? '💬 Prompt' : '💬 指令');
  if (counts.history > 0 && parts.length < 2) parts.push('🕒');
  if (counts.other > 0) parts.push(`📎×${counts.other}`);

  const totalCount = facts.length + (edge.omittedCount || 0);

  let text;
  if (compact || parts.length > 2) {
    if (isDelivery && edge.mediaStatus && (counts.image > 0 || counts.audio > 0)) {
      const icon = counts.image > 0 ? '🖼️' : '🎙️';
      text = `${icon}×${counts.image + counts.audio} · ${mediaStatusShortText(edge.mediaStatus, isEn)}${omittedSuffix}`;
    } else if (parts.length === 1) {
      text = `${parts[0]}${omittedSuffix}`;
    } else {
      text = `📎 ${totalCount}`;
    }
  } else {
    const joined = parts.join(' ');
    if (isDelivery && edge.mediaStatus && (counts.image > 0 || counts.audio > 0)) {
      text = `${joined} · ${mediaStatusShortText(edge.mediaStatus, isEn)}${omittedSuffix}`;
    } else {
      text = `${joined}${omittedSuffix}`;
    }
  }

  return { text, tone, ariaLabel: text };
}

export function formatEdgeTooltipSummary(edge, options = {}) {
  if (!edge || typeof edge !== 'object') return '';
  const isEn = options.locale === 'en';
  if (edge.state === 'l2_cached') {
    const base = isEn
      ? 'L2 Cache Hit (no new model call)'
      : 'L2 缓存命中（未向模型发出新请求）';
    const planned = Array.isArray(edge.plannedFacts) ? edge.plannedFacts : [];
    if (planned.length === 0) return base;
    const names = planned
      .slice(0, 4)
      .map((f) => f.displayName || f.filename || f.kind)
      .join(', ');
    return `${base} · ${isEn ? 'Planned' : '原计划'}: ${names}`;
  }

  const facts = Array.isArray(edge.facts) ? edge.facts : [];
  if (facts.length === 0) return '';

  const stateTag =
    edge.state === 'planned'
      ? (isEn ? 'Planned' : '计划认领')
      : edge.state === 'reused'
        ? (isEn ? 'Reused' : '复用历史')
        : '';

  const items = facts.slice(0, 6).map((f) => {
    const icon = getFactIcon(f);
    const fullName =
      f.displayName ||
      f.filename ||
      (f.kind === 'upstream_text'
        ? (isEn ? 'Upstream text' : '上游文本')
        : f.kind === 'user_prompt'
          ? (isEn ? 'Turn directive' : '本轮指令')
          : f.kind === 'history_context'
            ? (isEn ? 'History context' : '历史上下文')
            : f.kind === 'text'
              ? (isEn ? 'Final text' : '文本输出')
              : f.kind);
    const extras = [];
    if (f.coverage === 'partial') extras.push(isEn ? 'Partial' : '节选');
    if (f.status) extras.push(mediaStatusShortText(f.status, isEn));
    return `${icon} ${fullName}${extras.length ? ` (${extras.join(', ')})` : ''}`;
  });
  const extraCount = Math.max(0, facts.length - items.length) + (edge.omittedCount || 0);
  if (extraCount > 0) {
    items.push(isEn ? `+${extraCount} more` : `另有 ${extraCount} 项`);
  }
  return stateTag ? `[${stateTag}] ${items.join(' · ')}` : items.join(' · ');
}

function cubicBezierPoint(x1, y1, cp1x, cp1y, cp2x, cp2y, x2, y2, t) {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * x1 + 3 * uu * t * cp1x + 3 * u * tt * cp2x + ttt * x2,
    y: uuu * y1 + 3 * uu * t * cp1y + 3 * u * tt * cp2y + ttt * y2
  };
}

function rectsOverlap(a, b, pad = 4) {
  return !(
    a.right + pad <= b.left ||
    a.left - pad >= b.right ||
    a.bottom + pad <= b.top ||
    a.top - pad >= b.bottom
  );
}

function makeCenteredRect(cx, cy, w, h) {
  return {
    left: cx - w / 2,
    right: cx + w / 2,
    top: cy - h / 2,
    bottom: cy + h / 2,
    width: w,
    height: h
  };
}

export function computeEdgeLabelPlacement(edgesWithGeometry, obstacleRects = [], canvasBounds = null) {
  if (!Array.isArray(edgesWithGeometry) || edgesWithGeometry.length === 0) {
    return [];
  }

  const obstacles = Array.isArray(obstacleRects) ? obstacleRects : [];
  const placedRects = [];
  const results = [];

  // Stagger base t values among edges sharing the same source or target
  const sourceCounts = new Map();
  const sourceIndex = new Map();
  for (const item of edgesWithGeometry) {
    const key = item.sourceKey || item.edgeKey;
    sourceCounts.set(key, (sourceCounts.get(key) || 0) + 1);
  }

  for (const item of edgesWithGeometry) {
    const srcKey = item.sourceKey || item.edgeKey;
    const total = sourceCounts.get(srcKey) || 1;
    const idx = sourceIndex.get(srcKey) || 0;
    sourceIndex.set(srcKey, idx + 1);

    const spanX = Math.abs(item.x2 - item.x1);
    const defaultW = Math.max(48, Number(item.pillWidth) || 96);
    const compactW = Math.max(40, Number(item.compactWidth) || Math.min(defaultW, 70));
    const pillH = Math.max(22, Number(item.pillHeight) || 26);

    const stagger = total > 1 ? (idx - (total - 1) / 2) * 0.03 : 0;
    const baseT = Math.min(0.56, Math.max(0.44, 0.5 + stagger));

    const tryModes = !item.isCrossEdge && spanX < defaultW + 18 ? [true] : [false, true];
    const tCandidates = [0.5, baseT, Math.max(0.36, baseT - 0.08), Math.min(0.64, baseT + 0.08)];
    const yOffsets = [0, -26, 26, -52, 52, -78, 78];

    let chosen = null;

    for (const compact of tryModes) {
      const w = compact ? compactW : defaultW;
      for (const t of tCandidates) {
        const pt = cubicBezierPoint(
          item.x1,
          item.y1,
          item.cp1x,
          item.cp1y,
          item.cp2x,
          item.cp2y,
          item.x2,
          item.y2,
          t
        );
        for (const dy of yOffsets) {
          let cx = pt.x;
          let cy = pt.y + dy;

          if (canvasBounds && canvasBounds.width > 0 && canvasBounds.height > 0) {
            const minX = w / 2 + 6;
            const maxX = Math.max(minX, canvasBounds.width - w / 2 - 6);
            const minY = pillH / 2 + 6;
            const maxY = Math.max(minY, canvasBounds.height - pillH / 2 - 6);
            cx = Math.min(maxX, Math.max(minX, cx));
            cy = Math.min(maxY, Math.max(minY, cy));
          }

          // Keep clearance from target arrowhead (14px) and source port (10px)
          const distToEnd = Math.hypot(cx - item.x2, cy - item.y2);
          const distToStart = Math.hypot(cx - item.x1, cy - item.y1);
          if (spanX >= 56 && (distToEnd < 14 || distToStart < 10)) {
            continue;
          }

          const rect = makeCenteredRect(cx, cy, w, pillH);
          const hitsObstacle = obstacles.some((obs) => rectsOverlap(rect, obs, 3));
          if (hitsObstacle) continue;
          const hitsLabel = placedRects.some((pl) => rectsOverlap(rect, pl, 4));
          if (hitsLabel) continue;

          chosen = { edgeKey: item.edgeKey, x: cx, y: cy, compact, collided: false, rect };
          break;
        }
        if (chosen) break;
      }
      if (chosen) break;
    }

    if (!chosen) {
      // Fallback: place at midpoint in compact mode and clamp to canvas bounds
      const pt = cubicBezierPoint(
        item.x1,
        item.y1,
        item.cp1x,
        item.cp1y,
        item.cp2x,
        item.cp2y,
        item.x2,
        item.y2,
        baseT
      );
      let cx = pt.x;
      let cy = pt.y;
      const w = compactW;
      if (canvasBounds && canvasBounds.width > 0 && canvasBounds.height > 0) {
        const minX = w / 2 + 6;
        const maxX = Math.max(minX, canvasBounds.width - w / 2 - 6);
        const minY = pillH / 2 + 6;
        const maxY = Math.max(minY, canvasBounds.height - pillH / 2 - 6);
        cx = Math.min(maxX, Math.max(minX, cx));
        cy = Math.min(maxY, Math.max(minY, cy));
      }
      chosen = {
        edgeKey: item.edgeKey,
        x: cx,
        y: cy,
        compact: true,
        collided: true,
        rect: makeCenteredRect(cx, cy, w, pillH)
      };
    }

    placedRects.push(chosen.rect);
    results.push({
      edgeKey: chosen.edgeKey,
      x: Math.round(chosen.x * 10) / 10,
      y: Math.round(chosen.y * 10) / 10,
      compact: chosen.compact,
      collided: chosen.collided
    });
  }

  return results;
}
