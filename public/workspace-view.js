// Presentation only. Keep the live DAG mounted while its stream or local worker runs.
import { resolveAssetOriginCommit } from './history-dag.js?v=20261223-ui1';
import { computeSessionAssetPrefixes } from './asset-inspector.js?v=20261223-ui1';

const LANE_PALETTE_SIZE = 6;
const GRAPH_PAD_X = 18;
const GRAPH_LANE_STEP = 26;
const GRAPH_ROW_HEIGHT = 78;
const GRAPH_NODE_RADIUS = 6;
const GRAPH_RIGHT_MARGIN = 34;

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeBranchMap(branchesInput) {
  const map = new Map();
  if (!branchesInput || typeof branchesInput !== 'object') return map;
  for (const [key, raw] of Object.entries(branchesInput)) {
    if (!raw || typeof raw !== 'object') continue;
    const branchId =
      typeof raw.branchId === 'string' && raw.branchId
        ? raw.branchId
        : typeof raw.branch_id === 'string' && raw.branch_id
          ? raw.branch_id
          : key;
    if (!branchId) continue;
    const headCommitId =
      typeof raw.headCommitId === 'string' && raw.headCommitId
        ? raw.headCommitId
        : typeof raw.head_commit_id === 'string' && raw.head_commit_id
          ? raw.head_commit_id
          : null;
    map.set(branchId, {
      branchId,
      topic: typeof raw.topic === 'string' ? raw.topic : '',
      headCommitId
    });
  }
  return map;
}

function normalizeAssetVault(vaultInput) {
  const map = new Map();
  if (!vaultInput || typeof vaultInput !== 'object') return map;
  for (const [key, raw] of Object.entries(vaultInput)) {
    if (!raw || typeof raw !== 'object') continue;
    const assetId =
      typeof raw.assetId === 'string' && raw.assetId
        ? raw.assetId
        : typeof raw.asset_id === 'string' && raw.asset_id
          ? raw.asset_id
          : typeof raw.id === 'string' && raw.id
            ? raw.id
            : key;
    if (!assetId) continue;
    const filename =
      (typeof raw.filename === 'string' && raw.filename) ||
      (typeof raw.name === 'string' && raw.name) ||
      assetId;
    const modality = typeof raw.modality === 'string' ? raw.modality : '';
    const origin = typeof raw.origin === 'string' ? raw.origin : '';
    const branchId =
      (typeof raw.branchId === 'string' && raw.branchId) ||
      (typeof raw.branch_id === 'string' && raw.branch_id) ||
      '';
    map.set(assetId, { assetId, filename, modality, origin, branchId });
  }
  return map;
}

function resolveAssetSummary(assetId, vaultMap, bindMode = null) {
  const meta = vaultMap.get(assetId);
  return {
    assetId,
    filename: meta?.filename || assetId,
    modality: meta?.modality || '',
    origin: meta?.origin || '',
    branchId: meta?.branchId || '',
    bindMode
  };
}

function detectCycleCommitIds(rows, parentEdges) {
  const adjacency = new Map();
  for (const row of rows) adjacency.set(row.commitId, []);
  for (const edge of parentEdges) {
    const list = adjacency.get(edge.fromId);
    if (list) list.push(edge.toId);
  }

  // Iterative three-color DFS: 0 = unvisited, 1 = visiting, 2 = done.
  const state = new Map();
  const cycleIds = new Set();

  for (const row of rows) {
    const startId = row.commitId;
    if ((state.get(startId) || 0) !== 0) continue;
    const path = [startId];
    const pathIndex = new Map([[startId, 0]]);
    const stack = [{ id: startId, nextIdx: 0 }];
    state.set(startId, 1);

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbors = adjacency.get(frame.id) || [];
      if (frame.nextIdx < neighbors.length) {
        const nextId = neighbors[frame.nextIdx++];
        const nextState = state.get(nextId) || 0;
        if (nextState === 0) {
          state.set(nextId, 1);
          pathIndex.set(nextId, path.length);
          path.push(nextId);
          stack.push({ id: nextId, nextIdx: 0 });
        } else if (nextState === 1) {
          const loopStart = pathIndex.get(nextId);
          if (typeof loopStart === 'number') {
            for (let i = loopStart; i < path.length; i++) {
              cycleIds.add(path[i]);
            }
          }
        }
      } else {
        stack.pop();
        const popped = path.pop();
        if (popped !== undefined) {
          pathIndex.delete(popped);
          state.set(popped, 2);
        }
      }
    }
  }
  return cycleIds;
}

/**
 * Pure presentation model for the read-only Git session tree.
 * Never mutates gs or any nested arrays/objects.
 */
export function buildSessionTreeModel(gs) {
  const emptyModel = {
    rows: [],
    rowById: new Map(),
    lanes: [],
    laneByBranchId: new Map(),
    branchSummaries: [],
    parentEdges: [],
    refEdges: [],
    currentCommitId: null,
    activeBranchId: null,
    missingCurrentHead: false,
    branchCatalogOnly: false,
    duplicateOrderIds: [],
    missingOrderIds: [],
    unlistedCommitIds: [],
    danglingBranchHeads: [],
    cycleCommitIds: [],
    anomalyCount: 0,
    graphWidth: GRAPH_PAD_X * 2,
    graphHeight: 0,
    rowHeight: GRAPH_ROW_HEIGHT,
    laneStep: GRAPH_LANE_STEP,
    padX: GRAPH_PAD_X
  };

  if (!gs || typeof gs !== 'object') return emptyModel;

  const commitsObj = gs.commits && typeof gs.commits === 'object' ? gs.commits : {};
  const branchMap = normalizeBranchMap(gs.branches);
  const vaultMap = normalizeAssetVault(gs.assetVault);
  const activeBranchId =
    typeof gs.activeBranchId === 'string' && gs.activeBranchId
      ? gs.activeBranchId
      : typeof gs.active_branch_id === 'string' && gs.active_branch_id
        ? gs.active_branch_id
        : null;

  const rawOrder = safeArray(gs.commitOrder);
  const seenOrder = new Set();
  const duplicateOrderIds = [];
  const missingOrderIds = [];
  const orderedIds = [];

  for (const rawId of rawOrder) {
    if (typeof rawId !== 'string' || !rawId) continue;
    if (seenOrder.has(rawId)) {
      duplicateOrderIds.push(rawId);
      continue;
    }
    seenOrder.add(rawId);
    const commit = commitsObj[rawId];
    if (commit && typeof commit === 'object') {
      orderedIds.push(rawId);
    } else {
      missingOrderIds.push(rawId);
    }
  }

  // Include valid commits present in commitsObj even if missing from legacy/partial commitOrder.
  const unlistedCommitIds = [];
  for (const [key, commit] of Object.entries(commitsObj)) {
    if (!commit || typeof commit !== 'object') continue;
    const cid = typeof commit.commit_id === 'string' && commit.commit_id ? commit.commit_id : key;
    if (!cid || seenOrder.has(cid)) continue;
    seenOrder.add(cid);
    orderedIds.push(cid);
    unlistedCommitIds.push(cid);
  }

  // Assign lanes strictly by first appearance in orderedIds (independent of branch names or timestamps).
  const lanes = [];
  const laneByBranchId = new Map();
  const getOrCreateLane = (branchId) => {
    let laneInfo = laneByBranchId.get(branchId);
    if (!laneInfo) {
      const bMeta = branchMap.get(branchId);
      laneInfo = {
        branchId,
        lane: lanes.length,
        colorIndex: lanes.length % LANE_PALETTE_SIZE,
        topic: bMeta?.topic || '',
        headCommitId: bMeta?.headCommitId || null,
        isActive: branchId === activeBranchId,
        commitCount: 0
      };
      lanes.push(laneInfo);
      laneByBranchId.set(branchId, laneInfo);
    }
    return laneInfo;
  };

  // Detect duplicate filenames across all known assets so UI can disambiguate with short asset IDs.
  const filenameCounts = new Map();
  for (const asset of vaultMap.values()) {
    filenameCounts.set(asset.filename, (filenameCounts.get(asset.filename) || 0) + 1);
  }

  const rows = [];
  const rowById = new Map();

  for (let idx = 0; idx < orderedIds.length; idx++) {
    const commitId = orderedIds[idx];
    const commit = commitsObj[commitId] || Object.values(commitsObj).find(c => c && c.commit_id === commitId);
    if (!commit || typeof commit !== 'object') continue;

    const branchId =
      typeof commit.branch_id === 'string' && commit.branch_id ? commit.branch_id : 'main';
    const laneInfo = getOrCreateLane(branchId);
    laneInfo.commitCount += 1;
    const prompt = typeof commit.user_prompt === 'string' ? commit.user_prompt.trim() : '';
    if (!laneInfo.topic && prompt) {
      laneInfo.topic = prompt.slice(0, 60);
    }

    // Deduplicate mounted, introduced, and generated assets independently by asset_id (overlap allowed).
    const mountedSeen = new Set();
    const mountedAssets = [];
    for (const item of safeArray(commit.mounted_assets)) {
      if (!item || typeof item !== 'object') continue;
      const aid = typeof item.asset_id === 'string' ? item.asset_id : '';
      const mode = typeof item.bind_mode === 'string' ? item.bind_mode : '';
      if (!aid || mode === 'DROP' || mountedSeen.has(aid)) continue;
      mountedSeen.add(aid);
      mountedAssets.push(resolveAssetSummary(aid, vaultMap, mode || null));
    }

    const introducedSeen = new Set();
    const introducedAssets = [];
    for (const aid of safeArray(commit.introduced_asset_ids)) {
      if (typeof aid !== 'string' || !aid || introducedSeen.has(aid)) continue;
      introducedSeen.add(aid);
      introducedAssets.push(resolveAssetSummary(aid, vaultMap, null));
    }

    const generatedSeen = new Set();
    const generatedAssets = [];
    for (const aid of safeArray(commit.generated_asset_ids)) {
      if (typeof aid !== 'string' || !aid || generatedSeen.has(aid)) continue;
      generatedSeen.add(aid);
      generatedAssets.push(resolveAssetSummary(aid, vaultMap, null));
    }

    const rawRound = Number(commit.round_index);
    const roundIndex = Number.isFinite(rawRound) && rawRound > 0 ? Math.floor(rawRound) : null;
    const rawRevision = Number(commit.revision);
    const revision = Number.isFinite(rawRevision) && rawRevision > 0 ? Math.floor(rawRevision) : 1;

    const bMeta = branchMap.get(branchId);
    const isBranchHead = Boolean(bMeta && bMeta.headCommitId === commitId);

    const row = {
      commitId,
      rowIndex: rows.length,
      branchId,
      branchTopic: laneInfo.topic,
      lane: laneInfo.lane,
      colorIndex: laneInfo.colorIndex,
      cx: GRAPH_PAD_X + laneInfo.lane * GRAPH_LANE_STEP,
      cy: Math.round(rows.length * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2),
      roundIndex,
      revision,
      intentOp: typeof commit.intent_op === 'string' && commit.intent_op ? commit.intent_op : null,
      prompt,
      outputSummary: typeof commit.output_summary === 'string' ? commit.output_summary : '',
      templateId: typeof commit.template_id === 'string' ? commit.template_id : null,
      isBranchHead,
      isCurrent: false,
      isRoot: true,
      parentIds: [],
      missingParentIds: [],
      incomingRefs: [],
      outgoingRefCount: 0,
      branchOnlyRefs: [],
      mountedAssets,
      introducedAssets,
      generatedAssets,
      anomalies: [],
      _rawCommit: commit
    };
    rows.push(row);
    rowById.set(commitId, row);
  }

  // Determine the authoritative current commit strictly from activeBranchId -> headCommitId.
  const activeBranchMeta = activeBranchId ? branchMap.get(activeBranchId) : null;
  let currentCommitId = null;
  let missingCurrentHead = false;
  if (activeBranchMeta?.headCommitId) {
    if (rowById.has(activeBranchMeta.headCommitId)) {
      currentCommitId = activeBranchMeta.headCommitId;
      rowById.get(currentCommitId).isCurrent = true;
    } else {
      missingCurrentHead = true;
    }
  }

  // Build parent solid edges strictly from real parents (no synthetic links across independent roots).
  const parentEdges = [];
  for (const row of rows) {
    const commit = row._rawCommit;
    const rawParents = Array.isArray(commit.parents)
      ? commit.parents
      : typeof commit.parent_commit_id === 'string' && commit.parent_commit_id
        ? [commit.parent_commit_id]
        : [];
    const seenParent = new Set();
    for (const rawPid of rawParents) {
      if (typeof rawPid !== 'string' || !rawPid) continue;
      if (seenParent.has(rawPid)) {
        row.anomalies.push({ type: 'duplicate_parent', targetId: rawPid });
        continue;
      }
      seenParent.add(rawPid);
      if (rawPid === row.commitId) {
        row.anomalies.push({ type: 'self_parent', targetId: rawPid });
        continue;
      }
      const parentRow = rowById.get(rawPid);
      if (!parentRow) {
        row.missingParentIds.push(rawPid);
        row.anomalies.push({ type: 'missing_parent', targetId: rawPid });
        continue;
      }
      row.parentIds.push(rawPid);
      parentEdges.push({
        id: `p:${rawPid}->${row.commitId}`,
        fromId: rawPid,
        toId: row.commitId,
        fromRow: parentRow.rowIndex,
        toRow: row.rowIndex,
        fromLane: parentRow.lane,
        toLane: row.lane,
        fromX: parentRow.cx,
        fromY: parentRow.cy,
        toX: row.cx,
        toY: row.cy,
        colorIndex: row.colorIndex,
        crossLane: parentRow.lane !== row.lane
      });
    }
    row.isRoot = row.parentIds.length === 0 && row.missingParentIds.length === 0;
  }

  // Detect anomalous parent cycles without infinite recursion.
  const cycleSet = detectCycleCommitIds(rows, parentEdges);
  const cycleCommitIds = Array.from(cycleSet);
  for (const cid of cycleCommitIds) {
    const row = rowById.get(cid);
    if (row) row.anomalies.push({ type: 'cycle_parent', targetId: cid });
  }

  // Build dashed source reference edges from source_refs (never invent missing commit_ids from branch heads).
  const refEdges = [];
  for (const row of rows) {
    const commit = row._rawCommit;
    const rawSourceRefs = safeArray(commit.source_refs);
    const bySourceCommit = new Map();
    const byBranchOnly = new Map();
    const seenExactRefKeys = new Set();

    const addBranchOnlyRef = (branchId, assetSummary, missingCommitId = null) => {
      const bKey = branchId || '__unknown_branch__';
      let group = byBranchOnly.get(bKey);
      if (!group) {
        const bMeta = branchMap.get(branchId);
        const laneInfo = laneByBranchId.get(branchId);
        group = {
          branchId: branchId || '',
          branchTopic: bMeta?.topic || laneInfo?.topic || '',
          assets: [],
          _assetSeen: new Set(),
          missingCommitIds: new Set()
        };
        byBranchOnly.set(bKey, group);
      }
      if (assetSummary && !group._assetSeen.has(assetSummary.assetId)) {
        group._assetSeen.add(assetSummary.assetId);
        group.assets.push(assetSummary);
      }
      if (missingCommitId) group.missingCommitIds.add(missingCommitId);
    };

    for (const ref of rawSourceRefs) {
      if (!ref || typeof ref !== 'object') continue;
      const bindMode = typeof ref.bind_mode === 'string' ? ref.bind_mode : null;
      if (bindMode === 'DROP') continue;
      const assetId = typeof ref.asset_id === 'string' ? ref.asset_id : '';
      const srcBranchId = typeof ref.branch_id === 'string' ? ref.branch_id : '';
      const srcCommitId = typeof ref.commit_id === 'string' && ref.commit_id ? ref.commit_id : null;
      const dedupeKey = `${srcCommitId || ''}|${srcBranchId}|${assetId}|${bindMode || ''}`;
      if (seenExactRefKeys.has(dedupeKey)) continue;
      seenExactRefKeys.add(dedupeKey);

      const assetSummary = assetId ? resolveAssetSummary(assetId, vaultMap, bindMode) : null;

      if (srcCommitId) {
        if (srcCommitId === row.commitId) {
          row.anomalies.push({ type: 'self_ref', targetId: srcCommitId, assetId });
          continue;
        }
        const srcRow = rowById.get(srcCommitId);
        if (!srcRow) {
          row.anomalies.push({
            type: 'dangling_ref',
            targetId: srcCommitId,
            branchId: srcBranchId,
            assetId
          });
          if (srcBranchId) addBranchOnlyRef(srcBranchId, assetSummary, srcCommitId);
          continue;
        }
        let grouped = bySourceCommit.get(srcCommitId);
        if (!grouped) {
          grouped = {
            id: `r:${srcCommitId}->${row.commitId}`,
            fromId: srcCommitId,
            toId: row.commitId,
            fromRow: srcRow.rowIndex,
            toRow: row.rowIndex,
            fromLane: srcRow.lane,
            toLane: row.lane,
            fromX: srcRow.cx,
            fromY: srcRow.cy,
            toX: row.cx,
            toY: row.cy,
            fromBranchId: srcRow.branchId,
            fromBranchTopic: srcRow.branchTopic,
            fromRoundIndex: srcRow.roundIndex,
            sameBranch: srcRow.branchId === row.branchId,
            assets: [],
            _assetSeen: new Set()
          };
          bySourceCommit.set(srcCommitId, grouped);
        }
        if (assetSummary && !grouped._assetSeen.has(assetSummary.assetId)) {
          grouped._assetSeen.add(assetSummary.assetId);
          grouped.assets.push(assetSummary);
        }
      } else if (srcBranchId) {
        addBranchOnlyRef(srcBranchId, assetSummary, null);
      }
    }

    // Legacy fallback: evidence_source_branches without source_refs.
    if (rawSourceRefs.length === 0) {
      for (const bId of safeArray(commit.evidence_source_branches)) {
        if (typeof bId === 'string' && bId && bId !== row.branchId) {
          addBranchOnlyRef(bId, null, null);
        }
      }
    }

    for (const grouped of bySourceCommit.values()) {
      delete grouped._assetSeen;
      refEdges.push(grouped);
      row.incomingRefs.push(grouped);
      const srcRow = rowById.get(grouped.fromId);
      if (srcRow) srcRow.outgoingRefCount += 1;
    }

    for (const bGroup of byBranchOnly.values()) {
      row.branchOnlyRefs.push({
        branchId: bGroup.branchId,
        branchTopic: bGroup.branchTopic,
        assets: bGroup.assets,
        missingCommitIds: Array.from(bGroup.missingCommitIds)
      });
    }

    delete row._rawCommit;
  }

  // Branch summary list preserves branch catalog visibility even when commits are missing/partial.
  const branchSummaries = [];
  const danglingBranchHeads = [];
  for (const branch of branchMap.values()) {
    const headRow = branch.headCommitId ? rowById.get(branch.headCommitId) : null;
    if (branch.headCommitId && !headRow) {
      danglingBranchHeads.push({ branchId: branch.branchId, headCommitId: branch.headCommitId });
    }
    const laneInfo = laneByBranchId.get(branch.branchId);
    branchSummaries.push({
      branchId: branch.branchId,
      topic: branch.topic || laneInfo?.topic || '',
      headCommitId: branch.headCommitId,
      headLoaded: Boolean(headRow),
      headRoundIndex: headRow?.roundIndex ?? null,
      headRevision: headRow?.revision ?? null,
      isActive: branch.branchId === activeBranchId,
      colorIndex: laneInfo ? laneInfo.colorIndex : 0
    });
  }

  const branchCatalogOnly = rows.length === 0 && branchSummaries.length > 0;
  let anomalyCount =
    duplicateOrderIds.length +
    missingOrderIds.length +
    danglingBranchHeads.length +
    cycleCommitIds.length +
    (missingCurrentHead ? 1 : 0);
  for (const row of rows) anomalyCount += row.anomalies.length;

  const laneCount = Math.max(1, lanes.length);
  const graphWidth = GRAPH_PAD_X + (laneCount - 1) * GRAPH_LANE_STEP + GRAPH_RIGHT_MARGIN;
  const graphHeight = rows.length * GRAPH_ROW_HEIGHT;

  const allTreeAssets = [];
  for (const row of rows) {
    allTreeAssets.push(...row.mountedAssets, ...row.introducedAssets, ...row.generatedAssets);
    for (const edge of row.incomingRefs) allTreeAssets.push(...edge.assets);
    for (const bRef of row.branchOnlyRefs) allTreeAssets.push(...bRef.assets);
  }
  const assetDisambiguators = computeSessionAssetPrefixes(allTreeAssets, 6);

  return {
    rows,
    rowById,
    lanes,
    laneByBranchId,
    branchSummaries,
    parentEdges,
    refEdges,
    currentCommitId,
    activeBranchId,
    missingCurrentHead,
    branchCatalogOnly,
    duplicateOrderIds,
    missingOrderIds,
    unlistedCommitIds,
    danglingBranchHeads,
    cycleCommitIds,
    anomalyCount,
    duplicateFilenames: new Set(
      Array.from(filenameCounts.entries())
        .filter(([, count]) => count > 1)
        .map(([name]) => name)
    ),
    assetDisambiguators,
    graphWidth,
    graphHeight,
    rowHeight: GRAPH_ROW_HEIGHT,
    laneStep: GRAPH_LANE_STEP,
    padX: GRAPH_PAD_X
  };
}

function createSvgEl(tag) {
  return typeof document.createElementNS === 'function'
    ? document.createElementNS('http://www.w3.org/2000/svg', tag)
    : document.createElement(tag);
}

function shortId(id) {
  if (typeof id !== 'string' || !id) return '';
  return id.length > 8 ? id.slice(0, 8) : id;
}

function buildParentEdgePath(edge) {
  const { fromX, fromY, toX, toY } = edge;
  if (fromX === toX) {
    return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  }
  const dy = Math.max(24, Math.abs(toY - fromY) * 0.52);
  const dir = toY >= fromY ? 1 : -1;
  return `M ${fromX} ${fromY} C ${fromX} ${fromY + dir * dy}, ${toX} ${toY - dir * dy}, ${toX} ${toY}`;
}

function buildRefEdgePath(edge, graphWidth, refIndex) {
  const { fromX, fromY, toX, toY } = edge;
  const bend = Math.min(28, 12 + (refIndex % 3) * 6);
  if (fromX === toX) {
    const ctrlX = Math.min(graphWidth - 4, fromX + bend);
    return `M ${fromX} ${fromY} C ${ctrlX} ${fromY}, ${ctrlX} ${toY}, ${toX} ${toY}`;
  }
  const midY = (fromY + toY) / 2;
  return `M ${fromX} ${fromY} C ${fromX} ${midY}, ${toX} ${midY}, ${toX} ${toY}`;
}

export function createWorkspaceView(t, redrawWorkflow, closeInspector, callbacks = {}) {
  const pane = document.getElementById('workbench-canvas-pane');
  const switcher = document.getElementById('workspace-view-switcher');
  const workflow = document.getElementById('view-workflow');
  const tree = document.getElementById('view-session-tree');
  const panel = document.getElementById('session-tree-container');
  const historyPanel = document.getElementById('history-dag-container');
  const count = document.getElementById('session-tree-count');
  const list = document.getElementById('session-branch-heads');
  const locateBtn = document.getElementById('session-tree-locate-current');
  const noticesEl = document.getElementById('session-tree-notices');
  const graphWrap = document.getElementById('session-tree-graph');
  const detailEl = document.getElementById('session-tree-detail');
  const liveElements = ['dag-canvas-container', 'unified-control-bar', 'node-inspector-popover']
    .map(id => document.getElementById(id));

  let followup = false;
  let viewMode = 'workflow'; // 'workflow' | 'tree' | 'history_dag'
  let selectedCommitId = null;
  let followCurrent = true;
  let highlightedAssetId = null;
  let lastGs = null;
  let lastModel = buildSessionTreeModel(null);
  let lastLegacyConfirmedTurns = 0;
  let renderedDom = {
    rowEntries: new Map(),
    refPaths: []
  };

  function clearRenderedDom() {
    renderedDom = {
      rowEntries: new Map(),
      refPaths: []
    };
  }

  function scrollRowIntoGraphView(row, targetBtn) {
    if (!graphWrap || !row) return;
    const rowTop = row.rowIndex * lastModel.rowHeight;
    const rowBottom = rowTop + lastModel.rowHeight;
    const viewportHeight = Number(graphWrap.clientHeight) || 0;
    if (viewportHeight > 0) {
      const currentTop = Number(graphWrap.scrollTop) || 0;
      if (rowTop < currentTop) {
        graphWrap.scrollTop = rowTop;
      } else if (rowBottom > currentTop + viewportHeight) {
        graphWrap.scrollTop = rowBottom - viewportHeight;
      }
      return;
    }
    if (targetBtn && typeof targetBtn.scrollIntoView === 'function') {
      targetBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function applyRowSelectionVisual(entry, isViewing) {
    if (!entry) return;
    const { btn, viewingBadge, dot, halo, row } = entry;
    btn.setAttribute('aria-pressed', isViewing ? 'true' : 'false');
    btn.classList.toggle('is-viewing', isViewing);
    if (isViewing) {
      btn.dataset.viewing = 'true';
    } else {
      delete btn.dataset.viewing;
    }
    if (viewingBadge) {
      viewingBadge.hidden = !(isViewing && !row.isCurrent);
    }
    if (dot) {
      dot.setAttribute(
        'class',
        `tree-node-dot lane-color-${row.colorIndex}${row.isCurrent ? ' is-current' : ''}${isViewing ? ' is-viewing' : ''}${row.isRoot ? ' is-root' : ''}`
      );
    }
    if (halo && !row.isCurrent) {
      halo.setAttribute('class', isViewing ? 'tree-node-halo is-viewing' : 'tree-node-halo is-viewing is-hidden');
    }
  }

  function updateRefHighlights() {
    for (const refItem of renderedDom.refPaths) {
      const highlighted = Boolean(
        selectedCommitId && (refItem.toId === selectedCommitId || refItem.fromId === selectedCommitId)
      );
      if (highlighted) {
        refItem.path.setAttribute('data-highlighted', 'true');
      } else if (typeof refItem.path.removeAttribute === 'function') {
        refItem.path.removeAttribute('data-highlighted');
      } else {
        refItem.path.setAttribute('data-highlighted', 'false');
      }
    }
  }

  function setViewMode(nextMode, { redrawLive = true } = {}) {
    const targetMode =
      nextMode === 'tree' || nextMode === 'history_dag' ? nextMode : 'workflow';
    if (targetMode === 'tree' && switcher.hidden) return;
    if (targetMode === 'history_dag' && switcher.hidden && !lastModel.rows.length) return;
    if (targetMode === 'history_dag' && !historyPanel) return;

    const prevMode = viewMode;
    if (targetMode !== prevMode) callbacks?.onNavigationChange?.();
    if (targetMode !== 'workflow') closeInspector();
    if (prevMode === 'history_dag' && targetMode !== 'history_dag') {
      if (typeof callbacks?.onExitHistoryDag === 'function') {
        callbacks.onExitHistoryDag({ nextMode: targetMode });
      }
    }

    viewMode = targetMode;
    const isTree = targetMode === 'tree';
    const isHistoryDag = targetMode === 'history_dag';
    const hideLive = isTree || isHistoryDag;

    panel.hidden = !isTree;
    if (historyPanel) historyPanel.hidden = !isHistoryDag;
    for (const element of liveElements) {
      if (element) element.inert = hideLive;
    }
    pane.classList.toggle('show-session-tree', isTree);
    pane.classList.toggle('show-history-dag', isHistoryDag);
    workflow.setAttribute('aria-pressed', String(!hideLive));
    tree.setAttribute('aria-pressed', String(isTree));

    if (isTree && followCurrent && selectedCommitId) {
      const entry = renderedDom.rowEntries.get(selectedCommitId);
      if (entry) scrollRowIntoGraphView(entry.row, entry.btn);
    }
    if (targetMode === 'workflow' && prevMode !== 'workflow' && redrawLive) {
      requestAnimationFrame(redrawWorkflow);
    }
  }

  function showTree(visible) {
    setViewMode(visible ? 'tree' : 'workflow');
  }

  function showHistoryDag(visible) {
    setViewMode(visible ? 'history_dag' : 'workflow');
  }

  workflow.onclick = () => setViewMode('workflow');
  tree.onclick = () => setViewMode('tree');

  function getIntentLabel(intentOp) {
    if (!intentOp) return '';
    const i18n = typeof window !== 'undefined' ? window.i18n : null;
    if (i18n && typeof i18n.getCompactIntentName === 'function') {
      return i18n.getCompactIntentName(intentOp);
    }
    return intentOp;
  }

  function rowTouchesAsset(row, assetId) {
    if (!row || !assetId) return false;
    if (row.mountedAssets.some((a) => a.assetId === assetId)) return true;
    if (row.introducedAssets.some((a) => a.assetId === assetId)) return true;
    if (row.generatedAssets.some((a) => a.assetId === assetId)) return true;
    if (row.incomingRefs.some((e) => e.assets.some((a) => a.assetId === assetId))) return true;
    if (row.branchOnlyRefs.some((b) => b.assets.some((a) => a.assetId === assetId))) return true;
    return false;
  }

  function applyAssetHighlights() {
    let matchedCommits = 0;
    for (const entry of renderedDom.rowEntries.values()) {
      const matched = Boolean(highlightedAssetId && rowTouchesAsset(entry.row, highlightedAssetId));
      if (matched) matchedCommits += 1;
      entry.btn.classList.toggle('is-asset-linked', matched);
    }
    for (const refItem of renderedDom.refPaths) {
      const matched = Boolean(
        highlightedAssetId &&
          Array.isArray(refItem.assetIds) &&
          refItem.assetIds.includes(highlightedAssetId)
      );
      refItem.path.setAttribute(
        'class',
        matched ? 'tree-edge-ref is-asset-linked' : 'tree-edge-ref'
      );
    }
    if (detailEl && typeof detailEl.querySelectorAll === 'function') {
      detailEl.querySelectorAll('.tree-detail-asset-list li[data-asset-id]').forEach((li) => {
        li.classList.toggle(
          'is-asset-linked',
          Boolean(highlightedAssetId && li.dataset.assetId === highlightedAssetId)
        );
      });
    }
    return matchedCommits;
  }

  function formatAssetLabel(asset, model) {
    const name = asset.filename || asset.assetId;
    const prefix = model.assetDisambiguators?.get(asset.assetId) || '';
    const isDuplicate = Boolean(prefix) || model.duplicateFilenames?.has(name);
    const disambiguator =
      isDuplicate && asset.assetId !== name ? ` (#${prefix || shortId(asset.assetId)})` : '';
    const modeLabel =
      asset.bindMode === 'RAW_MEDIA'
        ? t('workspace.tree.mode_raw')
        : asset.bindMode === 'CACHED_TEXT'
          ? t('workspace.tree.mode_cached')
          : '';
    const modality = asset.modality ? `[${asset.modality}] ` : '';
    return `${modality}${name}${disambiguator}${modeLabel ? ` · ${modeLabel}` : ''}`;
  }

  function formatCommitRefTitle(row) {
    const parts = [];
    if (row.roundIndex !== null) {
      parts.push(t('workspace.head', { round: row.roundIndex, revision: row.revision }));
    } else {
      parts.push(`v${row.revision}`);
    }
    parts.push(row.branchTopic || row.branchId);
    return parts.join(' · ');
  }

  function selectCommit(commitId, options = {}) {
    if (!commitId || !lastModel.rowById.has(commitId)) return;
    const prevCommitId = selectedCommitId;
    if (commitId !== prevCommitId) callbacks?.onNavigationChange?.();
    selectedCommitId = commitId;
    if (options.followCurrent === true) {
      followCurrent = true;
    } else if (commitId !== lastModel.currentCommitId) {
      followCurrent = false;
    }

    const prevEntry = prevCommitId ? renderedDom.rowEntries.get(prevCommitId) : null;
    const nextEntry = renderedDom.rowEntries.get(commitId);
    if (nextEntry) {
      if (prevEntry && prevEntry !== nextEntry) {
        applyRowSelectionVisual(prevEntry, false);
      }
      applyRowSelectionVisual(nextEntry, true);
      updateRefHighlights();
    } else {
      renderTreeRowsAndGraph(lastModel);
    }
    renderDetailPanel(lastModel);
    if (detailEl && prevCommitId !== commitId) {
      detailEl.scrollTop = 0;
    }

    const targetEntry = renderedDom.rowEntries.get(commitId);
    const targetBtn =
      targetEntry?.btn ||
      (typeof graphWrap?.querySelector === 'function'
        ? graphWrap.querySelector(`button[data-commit-id="${commitId.replace(/"/g, '\\"')}"]`)
        : null);
    if (targetBtn) {
      if (options.scroll) {
        scrollRowIntoGraphView(targetEntry?.row || lastModel.rowById.get(commitId), targetBtn);
      }
      if (options.focus && typeof targetBtn.focus === 'function') {
        targetBtn.focus({ preventScroll: true });
      }
    }
  }

  if (locateBtn) {
    locateBtn.onclick = () => {
      if (lastModel.currentCommitId) {
        selectCommit(lastModel.currentCommitId, { scroll: true, focus: true, followCurrent: true });
      }
    };
  }

  function renderNotices(model) {
    if (!noticesEl) return;
    noticesEl.replaceChildren();
    const items = [];
    if (model.rows.length === 0) {
      if (model.branchCatalogOnly) {
        items.push(t('workspace.tree.branch_catalog_only'));
      } else {
        items.push(t('workspace.tree.empty'));
      }
    }
    if (model.missingOrderIds.length > 0) {
      items.push(t('workspace.tree.notice_unloaded', { n: model.missingOrderIds.length }));
    }
    if (model.missingCurrentHead) {
      items.push(t('workspace.tree.notice_missing_current'));
    }
    if (model.danglingBranchHeads.length > 0) {
      items.push(t('workspace.tree.notice_dangling_head', { n: model.danglingBranchHeads.length }));
    }
    if (model.cycleCommitIds.length > 0) {
      items.push(t('workspace.tree.notice_cycle', { n: model.cycleCommitIds.length }));
    }
    let missingParents = 0;
    let danglingRefs = 0;
    let selfAnomalies = 0;
    for (const row of model.rows) {
      for (const a of row.anomalies) {
        if (a.type === 'missing_parent') missingParents += 1;
        else if (a.type === 'dangling_ref') danglingRefs += 1;
        else if (a.type === 'self_parent' || a.type === 'self_ref') selfAnomalies += 1;
      }
    }
    if (missingParents > 0) {
      items.push(t('workspace.tree.notice_missing_parent', { n: missingParents }));
    }
    if (danglingRefs > 0) {
      items.push(t('workspace.tree.notice_dangling_ref', { n: danglingRefs }));
    }
    if (selfAnomalies > 0) {
      items.push(t('workspace.tree.notice_self_loop', { n: selfAnomalies }));
    }

    noticesEl.hidden = items.length === 0;
    for (const text of items) {
      const p = document.createElement('p');
      p.className = 'session-tree-notice-item';
      p.textContent = text;
      noticesEl.appendChild(p);
    }
  }

  function renderBranchHeads(model, showAllBranches = false) {
    list.replaceChildren();
    for (const branch of model.branchSummaries) {
      if (!branch.headLoaded && !model.branchCatalogOnly && !showAllBranches) continue;
      const row = document.createElement('li');
      row.dataset.branchId = branch.branchId;
      row.dataset.laneColor = String(branch.colorIndex);
      if (branch.isActive) {
        row.setAttribute('aria-current', 'true');
      }

      const topic = document.createElement('span');
      topic.className = 'branch-head-topic';
      topic.textContent = branch.topic || t('workspace.branch', { n: list.children.length + 1 });
      row.appendChild(topic);

      if (branch.isActive) {
        const current = document.createElement('strong');
        current.textContent = t('workspace.current');
        row.appendChild(current);
      }

      if (branch.headRoundIndex !== null && branch.headRoundIndex > 0) {
        const revision = document.createElement('small');
        revision.textContent = t('workspace.head', {
          round: branch.headRoundIndex,
          revision: branch.headRevision || 1
        });
        row.appendChild(revision);
      } else if (!branch.headLoaded) {
        const unloaded = document.createElement('small');
        unloaded.textContent = t('workspace.tree.unloaded_head');
        row.appendChild(unloaded);
      }

      if (branch.headLoaded && branch.headCommitId) {
        row.classList.add('is-clickable');
        row.tabIndex = 0;
        row.onclick = () => selectCommit(branch.headCommitId, { scroll: true });
        row.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectCommit(branch.headCommitId, { scroll: true, focus: true });
          }
        };
      }
      list.appendChild(row);
    }
  }

  function renderTreeRowsAndGraph(model) {
    if (!graphWrap) return;
    clearRenderedDom();
    graphWrap.replaceChildren();

    if (model.rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'session-tree-empty-state';
      empty.textContent = model.branchCatalogOnly
        ? t('workspace.tree.branch_catalog_only')
        : t('workspace.tree.empty');
      graphWrap.appendChild(empty);
      return;
    }

    const stage = document.createElement('div');
    stage.className = 'session-tree-stage';
    stage.style.setProperty?.('--tree-graph-width', `${model.graphWidth}px`);
    stage.style.setProperty?.('--tree-row-height', `${model.rowHeight}px`);

    const svg = createSvgEl('svg');
    svg.setAttribute('class', 'session-tree-svg');
    svg.setAttribute('width', String(model.graphWidth));
    svg.setAttribute('height', String(model.graphHeight));
    svg.setAttribute('viewBox', `0 0 ${model.graphWidth} ${model.graphHeight}`);
    svg.setAttribute('aria-hidden', 'true');

    const defs = createSvgEl('defs');
    const marker = createSvgEl('marker');
    marker.setAttribute('id', 'session-tree-ref-arrow');
    marker.setAttribute('viewBox', '0 0 8 8');
    marker.setAttribute('refX', '7');
    marker.setAttribute('refY', '4');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const arrowPath = createSvgEl('path');
    arrowPath.setAttribute('d', 'M 0 1 L 7 4 L 0 7 z');
    arrowPath.setAttribute('class', 'tree-ref-arrowhead');
    marker.appendChild(arrowPath);
    defs.appendChild(marker);
    svg.appendChild(defs);

    const parentGroup = createSvgEl('g');
    parentGroup.setAttribute('class', 'session-tree-parent-edges');
    for (const edge of model.parentEdges) {
      const path = createSvgEl('path');
      path.setAttribute('d', buildParentEdgePath(edge));
      path.setAttribute('class', `tree-edge-parent lane-color-${edge.colorIndex}`);
      path.setAttribute('data-edge-type', 'parent');
      path.setAttribute('data-from', edge.fromId);
      path.setAttribute('data-to', edge.toId);
      parentGroup.appendChild(path);
    }
    svg.appendChild(parentGroup);

    const refGroup = createSvgEl('g');
    refGroup.setAttribute('class', 'session-tree-ref-edges');
    model.refEdges.forEach((edge, idx) => {
      const path = createSvgEl('path');
      path.setAttribute('d', buildRefEdgePath(edge, model.graphWidth, idx));
      path.setAttribute('class', 'tree-edge-ref');
      path.setAttribute('stroke-dasharray', '4 3');
      path.setAttribute('marker-end', 'url(#session-tree-ref-arrow)');
      path.setAttribute('data-edge-type', 'ref');
      path.setAttribute('data-from', edge.fromId);
      path.setAttribute('data-to', edge.toId);
      path.setAttribute('data-asset-count', String(edge.assets.length));
      if (selectedCommitId && (edge.toId === selectedCommitId || edge.fromId === selectedCommitId)) {
        path.setAttribute('data-highlighted', 'true');
      }
      const titleEl = createSvgEl('title');
      const assetNames = edge.assets.map(a => a.filename).join(', ');
      titleEl.textContent = assetNames
        ? t('workspace.tree.ref_edge_title', { count: edge.assets.length, assets: assetNames })
        : t('workspace.tree.ref_edge_branch');
      path.appendChild(titleEl);
      refGroup.appendChild(path);
      renderedDom.refPaths.push({
        path,
        fromId: edge.fromId,
        toId: edge.toId,
        assetIds: edge.assets.map((a) => a.assetId)
      });
    });
    svg.appendChild(refGroup);

    const nodesGroup = createSvgEl('g');
    nodesGroup.setAttribute('class', 'session-tree-nodes-svg');
    const svgNodesById = new Map();
    for (const row of model.rows) {
      const isViewing = row.commitId === selectedCommitId;
      const halo = createSvgEl('circle');
      halo.setAttribute('cx', String(row.cx));
      halo.setAttribute('cy', String(row.cy));
      halo.setAttribute('r', String(GRAPH_NODE_RADIUS + 4));
      halo.setAttribute(
        'class',
        row.isCurrent
          ? 'tree-node-halo is-current'
          : isViewing
            ? 'tree-node-halo is-viewing'
            : 'tree-node-halo is-viewing is-hidden'
      );
      nodesGroup.appendChild(halo);

      const circle = createSvgEl('circle');
      circle.setAttribute('cx', String(row.cx));
      circle.setAttribute('cy', String(row.cy));
      circle.setAttribute('r', String(GRAPH_NODE_RADIUS));
      circle.setAttribute(
        'class',
        `tree-node-dot lane-color-${row.colorIndex}${row.isCurrent ? ' is-current' : ''}${isViewing ? ' is-viewing' : ''}${row.isRoot ? ' is-root' : ''}`
      );
      circle.setAttribute('data-commit-id', row.commitId);
      nodesGroup.appendChild(circle);
      svgNodesById.set(row.commitId, { dot: circle, halo });
    }
    svg.appendChild(nodesGroup);
    stage.appendChild(svg);

    const rowsList = document.createElement('ol');
    rowsList.id = 'session-tree-rows';
    rowsList.className = 'session-tree-rows';
    rowsList.setAttribute('aria-label', t('workspace.tree.commits_label'));

    const rowButtons = [];
    model.rows.forEach((row, idx) => {
      const li = document.createElement('li');
      li.className = 'session-tree-row-item';
      li.style.height = `${model.rowHeight}px`;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'session-tree-row-btn';
      btn.dataset.commitId = row.commitId;
      btn.dataset.branchId = row.branchId;
      btn.dataset.lane = String(row.lane);
      btn.dataset.laneColor = String(row.colorIndex);
      btn.style.paddingLeft = `${model.graphWidth + 12}px`;

      const isViewing = row.commitId === selectedCommitId;
      if (row.isCurrent) {
        btn.setAttribute('aria-current', 'true');
        btn.dataset.current = 'true';
        btn.classList.add('is-current');
      }
      if (isViewing) {
        btn.setAttribute('aria-pressed', 'true');
        btn.dataset.viewing = 'true';
        btn.classList.add('is-viewing');
      } else {
        btn.setAttribute('aria-pressed', 'false');
      }

      const metaLine = document.createElement('span');
      metaLine.className = 'tree-row-meta';

      const turnTag = document.createElement('span');
      turnTag.className = 'tree-row-turn';
      turnTag.textContent =
        row.roundIndex !== null
          ? t('workspace.head', { round: row.roundIndex, revision: row.revision })
          : `v${row.revision}`;
      metaLine.appendChild(turnTag);

      // Prioritize current/viewing indicators before shrinkable branch & intent badges so narrow screens never clip them.
      let viewingBadge = null;
      if (row.isCurrent) {
        const curBadge = document.createElement('span');
        curBadge.className = 'tree-badge tree-badge-current';
        curBadge.textContent = t('workspace.current');
        metaLine.appendChild(curBadge);
      } else {
        viewingBadge = document.createElement('span');
        viewingBadge.className = 'tree-badge tree-badge-viewing';
        viewingBadge.textContent = t('workspace.tree.viewing');
        viewingBadge.hidden = !isViewing;
        metaLine.appendChild(viewingBadge);
      }

      const branchTag = document.createElement('span');
      branchTag.className = `tree-badge tree-badge-branch lane-color-${row.colorIndex}`;
      branchTag.textContent = row.branchTopic || row.branchId;
      metaLine.appendChild(branchTag);

      if (row.intentOp) {
        const intentTag = document.createElement('span');
        intentTag.className = 'tree-badge tree-badge-intent';
        intentTag.textContent = getIntentLabel(row.intentOp);
        metaLine.appendChild(intentTag);
      }

      if (row.isBranchHead && !row.isCurrent) {
        const headBadge = document.createElement('span');
        headBadge.className = 'tree-badge tree-badge-head';
        headBadge.textContent = t('workspace.tree.branch_head');
        metaLine.appendChild(headBadge);
      }
      if (row.isRoot) {
        const rootBadge = document.createElement('span');
        rootBadge.className = 'tree-badge tree-badge-root';
        rootBadge.textContent = t('workspace.tree.root');
        metaLine.appendChild(rootBadge);
      }
      btn.appendChild(metaLine);

      const promptLine = document.createElement('span');
      promptLine.className = 'tree-row-prompt';
      promptLine.textContent = row.prompt || t('workspace.tree.no_prompt');
      btn.appendChild(promptLine);

      const footTags = [];
      const totalRefs = row.incomingRefs.length + row.branchOnlyRefs.length;
      if (totalRefs > 0) {
        footTags.push({
          cls: 'tree-chip tree-chip-ref',
          text: t('workspace.tree.ref_chip', { n: totalRefs })
        });
      }
      for (const bRef of row.branchOnlyRefs) {
        footTags.push({
          cls: 'tree-chip tree-chip-branch-ref',
          text: t('workspace.tree.from_branch', {
            branch: bRef.branchTopic || bRef.branchId || t('workspace.tree.unknown_branch')
          })
        });
      }
      const assetCount =
        row.mountedAssets.length + row.introducedAssets.length + row.generatedAssets.length;
      if (assetCount > 0) {
        footTags.push({
          cls: 'tree-chip tree-chip-assets',
          text: t('workspace.tree.assets_chip', {
            mounted: row.mountedAssets.length,
            introduced: row.introducedAssets.length,
            generated: row.generatedAssets.length
          })
        });
      }
      if (row.anomalies.length > 0) {
        footTags.push({
          cls: 'tree-chip tree-chip-warn',
          text: t('workspace.tree.anomaly_chip', { n: row.anomalies.length })
        });
      }

      if (footTags.length > 0) {
        const footLine = document.createElement('span');
        footLine.className = 'tree-row-foot';
        for (const tag of footTags) {
          const chip = document.createElement('span');
          chip.className = tag.cls;
          chip.textContent = tag.text;
          footLine.appendChild(chip);
        }
        btn.appendChild(footLine);
      }

      btn.onclick = () => selectCommit(row.commitId);
      btn.onkeydown = (e) => {
        let nextIdx = -1;
        if (e.key === 'ArrowDown') nextIdx = Math.min(rowButtons.length - 1, idx + 1);
        else if (e.key === 'ArrowUp') nextIdx = Math.max(0, idx - 1);
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = rowButtons.length - 1;
        if (nextIdx >= 0 && nextIdx !== idx) {
          e.preventDefault();
          const nextRow = model.rows[nextIdx];
          if (nextRow) selectCommit(nextRow.commitId, { scroll: true, focus: true });
        }
      };

      const svgNode = svgNodesById.get(row.commitId);
      renderedDom.rowEntries.set(row.commitId, {
        btn,
        viewingBadge,
        dot: svgNode?.dot || null,
        halo: svgNode?.halo || null,
        row
      });
      rowButtons.push(btn);
      li.appendChild(btn);
      rowsList.appendChild(li);
    });

    stage.appendChild(rowsList);
    graphWrap.appendChild(stage);
    applyAssetHighlights();
  }

  function createAssetRowItem(asset, model, row, includeOriginBtn = false) {
    const li = document.createElement('li');
    li.dataset.assetId = asset.assetId;
    if (highlightedAssetId && highlightedAssetId === asset.assetId) {
      li.classList.add('is-asset-linked');
    }
    const labelText = formatAssetLabel(asset, model);
    const canInspect = typeof callbacks?.onInspectAsset === 'function' && Boolean(asset.assetId);
    const origin =
      includeOriginBtn && row && lastGs
        ? resolveAssetOriginCommit(asset.assetId, row.commitId, row, lastGs)
        : null;
    const hasOriginJump = Boolean(origin && model.rowById.has(origin.commitId));

    if (!canInspect && !hasOriginJump) {
      li.textContent = labelText;
      return li;
    }

    const wrap = document.createElement('div');
    wrap.className = 'tree-detail-asset-row';

    if (canInspect) {
      const inspectBtn = document.createElement('button');
      inspectBtn.type = 'button';
      inspectBtn.className = 'tree-asset-inspect-btn';
      inspectBtn.dataset.assetId = asset.assetId;
      inspectBtn.dataset.commitId = row?.commitId || '';
      inspectBtn.textContent = labelText;
      inspectBtn.onclick = () => {
        callbacks.onInspectAsset(asset.assetId, {
          commitId: row?.commitId || null,
          source: 'tree',
          triggerEl: inspectBtn
        });
      };
      wrap.appendChild(inspectBtn);
    } else {
      const labelSpan = document.createElement('span');
      labelSpan.className = 'tree-detail-asset-label';
      labelSpan.textContent = labelText;
      wrap.appendChild(labelSpan);
    }

    if (hasOriginJump) {
      const traceBtn = document.createElement('button');
      traceBtn.type = 'button';
      traceBtn.className = 'tree-asset-trace-btn';
      traceBtn.dataset.originCommitId = origin.commitId;
      traceBtn.dataset.assetId = asset.assetId;
      traceBtn.textContent =
        origin.roundIndex !== null
          ? t('workspace.tree.trace_origin_round', { round: origin.roundIndex })
          : t('workspace.tree.trace_origin');
      traceBtn.onclick = () => {
        selectCommit(origin.commitId, { scroll: true, focus: true });
      };
      wrap.appendChild(traceBtn);
    }

    li.appendChild(wrap);
    return li;
  }

  function appendAssetSection(container, titleText, assets, model, row) {
    const section = document.createElement('div');
    section.className = 'tree-detail-section';
    const heading = document.createElement('h4');
    heading.textContent = `${titleText} (${assets.length})`;
    section.appendChild(heading);

    if (assets.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'tree-detail-muted';
      empty.textContent = t('workspace.tree.none');
      section.appendChild(empty);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'tree-detail-asset-list';
      for (const asset of assets) {
        ul.appendChild(createAssetRowItem(asset, model, row, true));
      }
      section.appendChild(ul);
    }
    container.appendChild(section);
  }

  function renderDetailPanel(model) {
    if (!detailEl) return;
    detailEl.replaceChildren();

    const row = selectedCommitId ? model.rowById.get(selectedCommitId) : null;
    if (!row) {
      const empty = document.createElement('p');
      empty.className = 'tree-detail-muted';
      empty.textContent = model.branchCatalogOnly
        ? t('workspace.tree.branch_catalog_only')
        : t('workspace.tree.select_hint');
      detailEl.appendChild(empty);
      return;
    }

    const header = document.createElement('div');
    header.className = 'tree-detail-header';

    const statusLine = document.createElement('div');
    statusLine.className = 'tree-detail-badges';

    const stateBadge = document.createElement('span');
    stateBadge.className = row.isCurrent
      ? 'tree-badge tree-badge-current'
      : 'tree-badge tree-badge-viewing';
    stateBadge.textContent = row.isCurrent
      ? t('workspace.tree.status_current')
      : t('workspace.tree.status_viewing');
    statusLine.appendChild(stateBadge);

    if (row.isRoot) {
      const rootBadge = document.createElement('span');
      rootBadge.className = 'tree-badge tree-badge-root';
      rootBadge.textContent = t('workspace.tree.root');
      statusLine.appendChild(rootBadge);
    }
    if (row.isBranchHead) {
      const headBadge = document.createElement('span');
      headBadge.className = 'tree-badge tree-badge-head';
      headBadge.textContent = t('workspace.tree.branch_head');
      statusLine.appendChild(headBadge);
    }
    header.appendChild(statusLine);

    const title = document.createElement('h3');
    title.className = 'tree-detail-title';
    title.textContent = formatCommitRefTitle(row);
    header.appendChild(title);

    const readonlyNote = document.createElement('p');
    readonlyNote.className = 'tree-detail-readonly';
    readonlyNote.textContent = t('workspace.tree.readonly_hint');
    header.appendChild(readonlyNote);

    if (
      typeof callbacks?.onInspectCommitWorkflow === 'function' ||
      typeof callbacks?.onLocateCommitMessage === 'function'
    ) {
      const actionBar = document.createElement('div');
      actionBar.className = 'tree-detail-actions';
      if (typeof callbacks?.onInspectCommitWorkflow === 'function') {
        const inspectBtn = document.createElement('button');
        inspectBtn.type = 'button';
        inspectBtn.className = 'tree-detail-action-btn is-primary';
        inspectBtn.dataset.action = 'inspect-workflow';
        inspectBtn.dataset.commitId = row.commitId;
        inspectBtn.textContent = t('workspace.tree.view_workflow');
        inspectBtn.onclick = () => callbacks.onInspectCommitWorkflow(row);
        actionBar.appendChild(inspectBtn);
      }
      if (typeof callbacks?.onLocateCommitMessage === 'function') {
        const locateMsgBtn = document.createElement('button');
        locateMsgBtn.type = 'button';
        locateMsgBtn.className = 'tree-detail-action-btn';
        locateMsgBtn.dataset.action = 'locate-message';
        locateMsgBtn.dataset.commitId = row.commitId;
        locateMsgBtn.textContent = t('workspace.tree.locate_message');
        locateMsgBtn.onclick = () => callbacks.onLocateCommitMessage(row);
        actionBar.appendChild(locateMsgBtn);
      }
      header.appendChild(actionBar);
    }
    detailEl.appendChild(header);

    // Core metadata
    const metaList = document.createElement('dl');
    metaList.className = 'tree-detail-meta';
    const addMeta = (label, value) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      metaList.appendChild(dt);
      metaList.appendChild(dd);
    };
    addMeta(t('workspace.tree.meta_commit'), row.commitId);
    addMeta(t('workspace.tree.meta_branch'), `${row.branchTopic || row.branchId} (${row.branchId})`);
    if (row.intentOp) addMeta(t('workspace.tree.meta_intent'), getIntentLabel(row.intentOp));
    detailEl.appendChild(metaList);

    // Prompt & summary
    const promptSec = document.createElement('div');
    promptSec.className = 'tree-detail-section';
    const promptH = document.createElement('h4');
    promptH.textContent = t('workspace.tree.prompt_label');
    promptSec.appendChild(promptH);
    const promptP = document.createElement('p');
    promptP.className = 'tree-detail-text';
    promptP.textContent = row.prompt || t('workspace.tree.no_prompt');
    promptSec.appendChild(promptP);
    detailEl.appendChild(promptSec);

    if (row.outputSummary) {
      const sumSec = document.createElement('div');
      sumSec.className = 'tree-detail-section';
      const sumH = document.createElement('h4');
      sumH.textContent = t('workspace.tree.summary_label');
      sumSec.appendChild(sumH);
      const sumP = document.createElement('p');
      sumP.className = 'tree-detail-text';
      sumP.textContent =
        row.outputSummary.length > 360
          ? `${row.outputSummary.slice(0, 360)}…`
          : row.outputSummary;
      sumSec.appendChild(sumP);
      detailEl.appendChild(sumSec);
    }

    // Parent lineage (solid edges)
    const parentSec = document.createElement('div');
    parentSec.className = 'tree-detail-section';
    const parentH = document.createElement('h4');
    parentH.textContent = t('workspace.tree.parents_label');
    parentSec.appendChild(parentH);
    if (row.parentIds.length === 0 && row.missingParentIds.length === 0) {
      const p = document.createElement('p');
      p.className = 'tree-detail-muted';
      p.textContent = t('workspace.tree.no_parent');
      parentSec.appendChild(p);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'tree-detail-link-list';
      for (const pid of row.parentIds) {
        const pRow = model.rowById.get(pid);
        const li = document.createElement('li');
        const linkBtn = document.createElement('button');
        linkBtn.type = 'button';
        linkBtn.className = 'tree-detail-jump-btn';
        linkBtn.textContent = pRow ? formatCommitRefTitle(pRow) : pid;
        linkBtn.onclick = () => selectCommit(pid, { scroll: true, focus: true });
        li.appendChild(linkBtn);
        ul.appendChild(li);
      }
      for (const missingPid of row.missingParentIds) {
        const li = document.createElement('li');
        li.className = 'tree-detail-warn-text';
        li.textContent = t('workspace.tree.missing_parent_item', { id: shortId(missingPid) });
        ul.appendChild(li);
      }
      parentSec.appendChild(ul);
    }
    detailEl.appendChild(parentSec);

    // Source references (dashed edges + branch-only tags)
    const refSec = document.createElement('div');
    refSec.className = 'tree-detail-section';
    const refH = document.createElement('h4');
    refH.textContent = t('workspace.tree.refs_label');
    refSec.appendChild(refH);
    if (row.incomingRefs.length === 0 && row.branchOnlyRefs.length === 0) {
      const p = document.createElement('p');
      p.className = 'tree-detail-muted';
      p.textContent = t('workspace.tree.none');
      refSec.appendChild(p);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'tree-detail-ref-list';
      for (const edge of row.incomingRefs) {
        const srcRow = model.rowById.get(edge.fromId);
        const li = document.createElement('li');
        const jump = document.createElement('button');
        jump.type = 'button';
        jump.className = 'tree-detail-jump-btn';
        jump.textContent = srcRow ? formatCommitRefTitle(srcRow) : edge.fromId;
        jump.onclick = () => selectCommit(edge.fromId, { scroll: true, focus: true });
        li.appendChild(jump);
        if (edge.assets.length > 0) {
          const sub = document.createElement('ul');
          sub.className = 'tree-detail-asset-list';
          for (const asset of edge.assets) {
            sub.appendChild(createAssetRowItem(asset, model, row, false));
          }
          li.appendChild(sub);
        }
        ul.appendChild(li);
      }
      for (const bRef of row.branchOnlyRefs) {
        const li = document.createElement('li');
        const tag = document.createElement('span');
        tag.className = 'tree-chip tree-chip-branch-ref';
        tag.textContent = t('workspace.tree.from_branch', {
          branch: bRef.branchTopic || bRef.branchId || t('workspace.tree.unknown_branch')
        });
        li.appendChild(tag);
        if (bRef.missingCommitIds.length > 0) {
          const warn = document.createElement('span');
          warn.className = 'tree-detail-warn-text';
          warn.textContent = ` · ${t('workspace.tree.dangling_commit_note')}`;
          li.appendChild(warn);
        }
        if (bRef.assets.length > 0) {
          const sub = document.createElement('ul');
          sub.className = 'tree-detail-asset-list';
          for (const asset of bRef.assets) {
            sub.appendChild(createAssetRowItem(asset, model, row, false));
          }
          li.appendChild(sub);
        }
        ul.appendChild(li);
      }
      refSec.appendChild(ul);
    }
    detailEl.appendChild(refSec);

    // Three asset buckets (overlap allowed, each deduplicated by asset_id)
    appendAssetSection(detailEl, t('workspace.tree.assets_mounted'), row.mountedAssets, model, row);
    appendAssetSection(detailEl, t('workspace.tree.assets_introduced'), row.introducedAssets, model, row);
    appendAssetSection(detailEl, t('workspace.tree.assets_generated'), row.generatedAssets, model, row);

    // Row anomalies
    if (row.anomalies.length > 0) {
      const warnSec = document.createElement('div');
      warnSec.className = 'tree-detail-section tree-detail-anomalies';
      const warnH = document.createElement('h4');
      warnH.textContent = t('workspace.tree.anomalies_label');
      warnSec.appendChild(warnH);
      const ul = document.createElement('ul');
      ul.className = 'tree-detail-asset-list';
      for (const a of row.anomalies) {
        const li = document.createElement('li');
        li.className = 'tree-detail-warn-text';
        li.textContent =
          a.type === 'missing_parent'
            ? t('workspace.tree.missing_parent_item', { id: shortId(a.targetId) })
            : a.type === 'dangling_ref'
              ? t('workspace.tree.dangling_ref_item', { id: shortId(a.targetId) })
              : a.type === 'cycle_parent'
                ? t('workspace.tree.cycle_item')
                : a.type === 'self_parent' || a.type === 'self_ref'
                  ? t('workspace.tree.self_loop_item')
                  : t('workspace.tree.duplicate_parent_item', { id: shortId(a.targetId) });
        ul.appendChild(li);
      }
      warnSec.appendChild(ul);
      detailEl.appendChild(warnSec);
    }
  }

  function sync(gs, options) {
    lastGs = gs && typeof gs === 'object' ? gs : null;
    const model = buildSessionTreeModel(gs);
    lastModel = model;
    if (options && typeof options === 'object' && 'legacyConfirmedTurns' in options) {
      lastLegacyConfirmedTurns =
        Number.isInteger(options.legacyConfirmedTurns) && options.legacyConfirmedTurns > 0
          ? options.legacyConfirmedTurns
          : 0;
    } else if (!gs) {
      lastLegacyConfirmedTurns = 0;
    }
    const turns = model.rows.length;
    const totalDeclaredTurns = turns + model.missingOrderIds.length;
    const hasLegacyCatalog = lastLegacyConfirmedTurns >= 2 && model.branchSummaries.length > 0;
    if (turns !== 1) followup = false;
    switcher.hidden = totalDeclaredTurns < 2 && !followup && !hasLegacyCatalog;
    switcher.setAttribute('aria-label', t('workspace.views'));
    pane.classList.toggle('has-workspace-views', !switcher.hidden);
    list.replaceChildren();
    count.textContent = '';

    if (switcher.hidden) {
      selectedCommitId = null;
      followCurrent = true;
      clearRenderedDom();
      if (noticesEl) {
        noticesEl.replaceChildren();
        noticesEl.hidden = true;
      }
      if (graphWrap) graphWrap.replaceChildren();
      if (detailEl) detailEl.replaceChildren();
      if (locateBtn) locateBtn.disabled = true;
      if (viewMode !== 'history_dag' || !turns) setViewMode('workflow', { redrawLive: false });
      return;
    }

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const activeCommitId =
      activeEl?.dataset?.commitId &&
      renderedDom.rowEntries.get(activeEl.dataset.commitId)?.btn === activeEl
        ? activeEl.dataset.commitId
        : null;

    const prevPanelScroll = panel ? panel.scrollTop : 0;
    const prevGraphScrollTop = graphWrap ? graphWrap.scrollTop : 0;
    const prevGraphScrollLeft = graphWrap ? graphWrap.scrollLeft : 0;

    // Follow active branch head until user explicitly browses a history commit; fall back if browsed node vanishes.
    const defaultCommitId =
      model.currentCommitId ||
      (model.rows.length > 0 ? model.rows[model.rows.length - 1].commitId : null);
    const hasSelected = Boolean(selectedCommitId && model.rowById.has(selectedCommitId));
    if (followCurrent || !hasSelected) {
      if (selectedCommitId !== defaultCommitId) callbacks?.onNavigationChange?.();
      selectedCommitId = defaultCommitId;
      followCurrent = true;
    }

    // Only committed turns are counted and drawn. A pending follow-up never creates a fake commit.
    if (model.branchCatalogOnly && lastLegacyConfirmedTurns >= 2) {
      count.textContent = t('workspace.tree.catalog_count', {
        rounds: lastLegacyConfirmedTurns,
        branches: model.branchSummaries.length
      });
    } else {
      count.textContent = t('workspace.count', { n: turns });
    }
    if (locateBtn) {
      locateBtn.disabled = !model.currentCommitId;
      locateBtn.textContent = t('workspace.tree.locate_current');
    }

    renderNotices(model);
    renderBranchHeads(model, hasLegacyCatalog);
    renderTreeRowsAndGraph(model);
    renderDetailPanel(model);

    if (panel) panel.scrollTop = prevPanelScroll;
    if (graphWrap) {
      graphWrap.scrollTop = prevGraphScrollTop;
      graphWrap.scrollLeft = prevGraphScrollLeft;
    }
    if (activeCommitId) {
      const restoredBtn =
        renderedDom.rowEntries.get(activeCommitId)?.btn ||
        (selectedCommitId ? renderedDom.rowEntries.get(selectedCommitId)?.btn : null);
      if (restoredBtn && typeof restoredBtn.focus === 'function') {
        restoredBtn.focus({ preventScroll: true });
      }
    }
  }

  return {
    sync,
    showTree,
    showHistoryDag,
    getViewMode() {
      return viewMode;
    },
    isSwitcherVisible() {
      return !switcher.hidden;
    },
    setHighlightedAsset(assetId) {
      highlightedAssetId = typeof assetId === 'string' && assetId ? assetId : null;
      return applyAssetHighlights();
    },
    clearHighlightedAsset() {
      highlightedAssetId = null;
      return applyAssetHighlights();
    },
    getHighlightedAsset() {
      return highlightedAssetId;
    },
    getCommitRow(commitId) {
      return commitId ? lastModel.rowById.get(commitId) || null : null;
    },
    getCurrentCommitRow() {
      return lastModel.currentCommitId ? lastModel.rowById.get(lastModel.currentCommitId) || null : null;
    },
    selectAndShowCommit(commitId, options = {}) {
      if (!commitId || !lastModel.rowById.has(commitId)) return false;
      setViewMode('tree');
      selectCommit(commitId, { scroll: true, focus: true, ...options });
      return true;
    },
    locateCurrentInTree() {
      if (!lastModel.currentCommitId) return false;
      setViewMode('tree');
      selectCommit(lastModel.currentCommitId, { scroll: true, focus: true, followCurrent: true });
      return true;
    },
    beginRun(gs, isCanvasRun, options) {
      setViewMode('workflow', { redrawLive: false });
      const committedCount = buildSessionTreeModel(gs).rows.length;
      followup = !isCanvasRun && committedCount === 1;
      sync(gs, options);
    },
    finishFollowup(gs, options) {
      followup = false;
      sync(gs, options);
    },
    reset() {
      selectedCommitId = null;
      followCurrent = true;
      highlightedAssetId = null;
      lastGs = null;
      lastLegacyConfirmedTurns = 0;
      lastModel = buildSessionTreeModel(null);
      clearRenderedDom();
      if (panel) panel.scrollTop = 0;
      setViewMode('workflow', { redrawLive: false });
      sync(null);
    }
  };
}
