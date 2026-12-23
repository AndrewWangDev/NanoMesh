// --- XSS Escaping Utility ---
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// --- CSV Formula Injection & Field Escaping Utility (RFC 4180 / CWE-1236) ---
function escapeCsv(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Neutralize formula triggers in Excel/Calc: =, +, -, @, tab, CR
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  return str.replace(/"/g, '""');
}

// --- Format Bytes Utility ---
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// --- Format Local Date Utility ---
function formatLocalDate(utcString) {
  if (!utcString) return '—';
  try {
    const d = new Date(utcString.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return utcString;
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (e) {
    return utcString;
  }
}
const formatUtcDate = formatLocalDate;

// --- Toast Utility ---
function showToast(msg, type='error') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = msg;
  container.appendChild(toast);
  void toast.offsetWidth;
  toast.classList.add('show');
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

// --- Confirmation Modal Promise Utility ---
function showConfirmModal(title, body, okText = '确认', isDanger = false, showInput = false, inputLabel = '操作理由（可选，将通知用户）') {
  return new Promise((resolve) => {
    const overlay = document.getElementById('confirm-modal-overlay');
    const titleEl = document.getElementById('confirm-modal-title');
    const bodyEl = document.getElementById('confirm-modal-body');
    const okBtn = document.getElementById('btn-confirm-ok');
    const cancelBtn = document.getElementById('btn-confirm-cancel');
    const inputWrap = document.getElementById('confirm-modal-input-wrap');
    const inputEl = document.getElementById('confirm-modal-input');
    const labelEl = document.getElementById('confirm-modal-input-label');

    titleEl.textContent = title;
    bodyEl.textContent = body;
    okBtn.textContent = okText;

    if (showInput) {
      inputWrap.style.display = 'block';
      labelEl.textContent = inputLabel;
      inputEl.value = '';
    } else {
      inputWrap.style.display = 'none';
      inputEl.value = '';
    }

    if (isDanger) {
      okBtn.style.background = '#ef4444';
      okBtn.style.borderColor = '#ef4444';
      okBtn.style.color = '#fff';
    } else {
      okBtn.style.background = '';
      okBtn.style.borderColor = '';
      okBtn.style.color = '';
    }

    overlay.style.display = 'flex';

    function cleanup(confirmed) {
      overlay.style.display = 'none';
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      window.removeEventListener('keydown', onKey);
      overlay.removeEventListener('click', onOverlay);
      resolve({ confirmed, value: inputEl.value.trim() });
    }
    function onOk() { cleanup(true); }
    function onCancel() { cleanup(false); }
    function onKey(e) { if (e.key === 'Escape') onCancel(); }
    function onOverlay(e) { if (e.target === overlay) onCancel(); }

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    window.addEventListener('keydown', onKey);
    overlay.addEventListener('click', onOverlay);
  });
}

// State
let currentTab = 'nodes';
let currentNodeFilter = 'all';
let currentCodeFilter = 'all';
let currentCodePage = 1;
let giftCodeListRequest = 0;
let generatedDataForModal = null;
let globalRoles = [];
let globalNodes = [];
let globalTemplates = [];
let globalMatrix = [];
let pipelineSteps = [];
let originalMedia = {};

// Timezone setup
const userTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const tzOffsetMinutes = -new Date().getTimezoneOffset();
const tzSign = tzOffsetMinutes >= 0 ? '+' : '-';
const tzHours = Math.floor(Math.abs(tzOffsetMinutes) / 60);
const tzHintText = `${userTz} (UTC${tzSign}${tzHours})`;
document.getElementById('timezone-hint').textContent = tzHintText;

// Default expiry: 30 days from now at 23:00
function setDefaultExpiry(days = 30) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(23, 0, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  const val = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
  document.getElementById('create-expiry-input').value = val;
}
setDefaultExpiry(30);

// Language Toggle
let currentLang = localStorage.getItem('nanomesh-lang') || 'zh';
let billingQueue = null;
let billingError = false;
let billingBusy = false;
function renderBillingQueue() {
  const zh = currentLang === 'zh';
  document.getElementById('billing-heading').textContent = zh ? '积分结算恢复' : 'Billing recovery';
  const button = document.getElementById('billing-retry');
  button.textContent = zh ? '重试待结算' : 'Retry pending settlements';
  button.disabled = billingBusy;
  const queue = document.getElementById('billing-queue');
  if (billingError) queue.textContent = zh ? '结算请求失败，请重试。' : 'Billing request failed. Please retry.';
  else if (billingQueue) {
    const oldest = billingQueue.oldest_created_at ? billingQueue.oldest_created_at + ' UTC' : '—';
    queue.textContent = zh ? `待结算 ${billingQueue.remaining} 条，最早登记时间 ${oldest}` :
      `Pending settlements: ${billingQueue.remaining}. Oldest entry: ${oldest}`;
    if (billingQueue.attempted != null) queue.textContent += zh ?
      `。本次成功 ${billingQueue.settled} 条，失败 ${billingQueue.failed} 条。` :
      `. Settled: ${billingQueue.settled}. Failed: ${billingQueue.failed}.`;
  } else queue.textContent = zh ? '正在读取待结算记录…' : 'Loading pending settlements…';
}
async function loadBillingQueue(retry = false) {
  if (billingBusy) return;
  billingBusy = true;
  renderBillingQueue();
  try {
    const res = await fetch('/api/admin/billing/' + (retry ? 'retry' : 'status'), { method: retry ? 'POST' : 'GET' });
    if (!res.ok) throw new Error('billing_unavailable');
    billingQueue = await res.json();
    billingError = false;
  } catch { billingError = true; }
  finally { billingBusy = false; renderBillingQueue(); }
}
document.getElementById('billing-retry').addEventListener('click', () => loadBillingQueue(true));
function tr(zh, en) {
  return currentLang === 'en' ? en : zh;
}

function adminFailure(error) {
  const detail = String(error?.message || '');
  if (detail.startsWith('Invalid model_id format')) return tr('节点 ID 只能包含字母、数字、点、下划线和短横线。', 'Use letters, digits, dots, underscores or hyphens in the node ID.');
  if (detail.includes('已存在')) return tr('ID 已存在。请更换 ID，或编辑现有记录。', 'That ID is taken. Choose another ID or edit the existing entry.');
  if (detail.includes('HTTPS')) return tr('请检查端点地址，使用可访问的 HTTPS 地址。', 'Check the endpoint and use a reachable HTTPS URL.');
  if (detail.includes('密钥') || detail.includes('auth_secret')) return tr('请检查鉴权方式与节点密钥。', 'Check the authentication method and node secret.');
  if (detail.includes('模态')) return tr('请检查输入和输出类型。', 'Check the input and output types.');
  if (detail.includes('岗位')) return tr('请检查岗位顺序和可用模型。', 'Check role order and model availability.');
  return tr('操作未完成。请检查输入并刷新状态后重试。', 'Action not completed. Check your input and refresh the status before retrying.');
}

function roleName(role) {
  return tr(role.name_zh, role.name_en) || role.name_zh || role.name_en || role.role_id;
}

function applyAdminLang(lang) {
  currentLang = lang;
  document.documentElement.lang = tr('zh-CN', 'en');
  document.getElementById('t-login-subtitle').textContent = tr('系统管理', 'System administration');
  document.getElementById('admin-password').placeholder = tr('输入管理员密码', 'Enter admin password');
  document.getElementById('btn-login').textContent = tr('登录', 'Sign in');
  document.querySelectorAll('[data-en]').forEach(el => {
    el.dataset.zh ??= el.textContent;
    el.textContent = tr(el.dataset.zh, el.dataset.en);
  });
  document.querySelectorAll('[data-en-placeholder]').forEach(el => {
    el.dataset.zhPlaceholder ??= el.placeholder;
    el.placeholder = tr(el.dataset.zhPlaceholder, el.dataset.enPlaceholder);
  });
  document.getElementById('admin-sidebar-toggle').setAttribute('aria-label', tr('切换导航', 'Toggle navigation'));
  if (!document.getElementById('btn-submit-create').disabled) updateCreateBtnText();
  renderBillingQueue();
  localStorage.setItem('nanomesh-lang', lang);
  document.getElementById('admin-lang-toggle').textContent = lang === 'zh' ? '中 / EN' : 'EN / 中';
  const isZh = lang === 'zh';
  
  const navNodes = document.getElementById('t-nav-nodes');
  if (navNodes) navNodes.textContent = isZh ? '算力节点管理' : 'Compute Topology';
  const navMatrix = document.getElementById('t-nav-matrix');
  if (navMatrix) navMatrix.textContent = isZh ? '岗位健康矩阵' : 'Competence Matrix';
  const navTemplates = document.getElementById('t-nav-templates');
  if (navTemplates) navTemplates.textContent = isZh ? '工作流模板' : 'Workflow Templates';
  
  document.getElementById('t-nav-giftcodes').textContent = isZh ? '兑换码管理' : 'Gift Codes';
  const notifNav = document.getElementById('t-nav-notifications');
  if (notifNav) notifNav.textContent = isZh ? '消息推送' : 'Push Notices';
  document.getElementById('t-logout').textContent = isZh ? '退出' : 'Sign Out';

  if (currentTab === 'nodes') {
    document.getElementById('header-view-title').textContent = isZh ? '算力节点拓扑管理' : 'Compute Topology Management';
  } else if (currentTab === 'matrix') {
    document.getElementById('header-view-title').textContent = isZh ? '岗位胜任健康矩阵' : 'Competence Health Matrix';
  } else if (currentTab === 'templates') {
    document.getElementById('header-view-title').textContent = isZh ? '线性工作流执行模板' : 'Linear Workflow Templates';
  } else if (currentTab === 'gift-codes') {
    document.getElementById('header-view-title').textContent = isZh ? '兑换码管理' : 'Gift Codes Management';
  } else {
    document.getElementById('header-view-title').textContent = isZh ? '消息推送管理' : 'Push Notifications Management';
  }
}
applyAdminLang(currentLang);
document.getElementById('admin-lang-toggle').addEventListener('click', () => {
  applyAdminLang(currentLang === 'zh' ? 'en' : 'zh');
  if (currentTab === 'nodes') void loadNodes();
  if (currentTab === 'matrix') void loadMatrix();
  if (currentTab === 'templates') void loadTemplates();
  if (currentTab === 'notifications') void loadAdminNotifications();
  if (currentTab === 'gift-codes') void loadGiftCodes();
});

document.querySelectorAll('.nav-item').forEach(tab => {
  tab.tabIndex = 0;
  tab.setAttribute('role', 'button');
  tab.onkeydown = event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!event.repeat) tab.click();
    }
  };
});

// Tab Navigation
function switchTab(tab) {
  // Ignore requests from an earlier tab or a previous sign-in.
  listRequests.clear();
  giftCodeListRequest += 1;
  currentTab = tab;
  window.location.hash = tab;
  document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.admin-content-view').forEach(el => el.classList.remove('active-view'));

  if (tab === 'nodes') {
    document.getElementById('nav-tab-nodes')?.classList.add('active');
    document.getElementById('view-nodes')?.classList.add('active-view');
    loadNodes();
  } else if (tab === 'matrix') {
    document.getElementById('nav-tab-matrix')?.classList.add('active');
    document.getElementById('view-matrix')?.classList.add('active-view');
    loadMatrix();
  } else if (tab === 'templates') {
    document.getElementById('nav-tab-templates')?.classList.add('active');
    document.getElementById('view-templates')?.classList.add('active-view');
    loadTemplates();
  } else if (tab === 'gift-codes') {
    document.getElementById('nav-tab-gift-codes')?.classList.add('active');
    document.getElementById('view-gift-codes')?.classList.add('active-view');
    loadGiftCodes();
    void loadBillingQueue();
  } else if (tab === 'notifications') {
    document.getElementById('nav-tab-notifications')?.classList.add('active');
    document.getElementById('view-notifications')?.classList.add('active-view');
    loadAdminNotifications();
  }
  applyAdminLang(currentLang);
}

document.getElementById('nav-tab-nodes')?.addEventListener('click', () => switchTab('nodes'));
document.getElementById('nav-tab-matrix')?.addEventListener('click', () => switchTab('matrix'));
document.getElementById('nav-tab-templates')?.addEventListener('click', () => switchTab('templates'));
document.getElementById('nav-tab-gift-codes')?.addEventListener('click', () => switchTab('gift-codes'));
document.getElementById('nav-tab-notifications')?.addEventListener('click', () => switchTab('notifications'));

// Check hash on load
if (window.location.hash === '#matrix') currentTab = 'matrix';
else if (window.location.hash === '#templates') currentTab = 'templates';
else if (window.location.hash === '#gift-codes') currentTab = 'gift-codes';
else if (window.location.hash === '#notifications') currentTab = 'notifications';
else currentTab = 'nodes';

// =========================================================================
// 1. Compute Topology & Node Registry (Nodes View)
// =========================================================================

const listRequests = new Map();

function showListState(id, failed = false) {
  const target = document.getElementById(id);
  const retry = document.getElementById('admin-read-retry');
  retry.hidden = !failed || document.getElementById('admin-section').style.display === 'flex';
  const text = failed ? tr('加载失败，请点击刷新重试。', 'Could not load data. Select Refresh to try again.') : tr('正在加载…', 'Loading…');
  target.replaceChildren();
  const label = target.tagName === 'TBODY' ? target.insertRow().insertCell() : target;
  if (label !== target) label.colSpan = target.closest('table').querySelectorAll('thead th').length;
  label.setAttribute('role', 'status');
  label.textContent = text;
  if (id === 'matrix-container') {
    const badge = document.getElementById('sidebar-matrix-badge');
    badge.textContent = failed ? tr('未知', 'Unknown') : '…';
    badge.style.background = 'transparent';
    badge.style.color = 'inherit';
  }
  if (id === 'nodes-tbody') {
    document.querySelectorAll('#view-nodes .stat-val, #sidebar-nodes-count').forEach(el => el.textContent = '—');
  }
  if (id === 'templates-tbody') document.getElementById('sidebar-templates-count').textContent = '—';
}

function beginListRead(id) {
  const request = Symbol(id);
  listRequests.set(id, request);
  showListState(id);
  return () => listRequests.get(id) === request && document.getElementById('admin-section').style.display !== 'none';
}

document.getElementById('admin-read-retry').addEventListener('click', () => switchTab(currentTab));

async function readAdminList(response, field, current) {
  if (response.status === 401) {
    document.getElementById('login-section').style.display = 'flex';
    document.getElementById('admin-section').style.display = 'none';
    listRequests.clear();
  }
  if (!response.ok) throw new Error('admin_read_failed');
  const data = await response.json();
  if (!Array.isArray(data?.[field])) throw new Error('admin_invalid_list');
  if (current?.()) {
    document.getElementById('login-section').style.display = 'none';
    document.getElementById('admin-section').style.display = 'flex';
  }
  return data[field];
}

async function loadNodes(filter = currentNodeFilter) {
  const current = beginListRead('nodes-tbody');
  try {
    const res = await fetch(`/api/admin/nodes?filter=${encodeURIComponent(filter)}`);
    if (!current()) return;
    const nodes = await readAdminList(res, 'nodes', current);
    if (!current()) return;
    globalNodes = nodes;

    // Update stats
    const activeNodes = nodes.filter(n => n.status === 'active');
    document.getElementById('sidebar-nodes-count').textContent = activeNodes.length;
    document.getElementById('stat-total-nodes').textContent = nodes.length;
    document.getElementById('stat-browser-nodes').textContent = nodes.filter(n => n.inference_target === 'browser').length;
    document.getElementById('stat-edge-nodes').textContent = nodes.filter(n => n.inference_target === 'edge').length;
    document.getElementById('stat-heavy-nodes').textContent = nodes.filter(n => n.inference_target === 'heavy').length;

    let html = '';
    if (nodes.length === 0) {
      html = `<tr><td colspan="6" style="text-align:center; padding:3rem; color:var(--text-secondary);">${tr('暂无相关算力节点', 'No matching nodes')}</td></tr>`;
    } else {
      nodes.forEach(n => {
        let tierBadge = `<span class="badge-pill badge-tier-edge">${tr('边缘 Workers AI', 'Edge · Workers AI')}</span>`;
        if (n.inference_target === 'browser') {
          tierBadge = `<span class="badge-pill badge-tier-browser">${tr('端侧 WebGPU', 'Browser · WebGPU')}</span>`;
        } else if (n.inference_target === 'heavy') {
          tierBadge = `<span class="badge-pill badge-tier-heavy">${tr('专用重节点 (VPS/API)', 'Dedicated (VPS/API)')}</span>`;
        }

        const isRetired = !!n.is_retired || n.status === 'inactive';
        const statusClass = n.status === 'active' ? 'badge-active' : 'badge-revoked';
        const statusText = n.status === 'active' ? tr('活跃', 'Active') : (isRetired ? tr('已退役', 'Retired') : tr('已下线', 'Disabled'));

        let authBadge = `<span style="color:var(--text-secondary); font-size:0.75rem;">${tr('无鉴权 (none)', 'None')}</span>`;
        if (n.auth_mode === 'jwt_ephemeral') {
          authBadge = `<span class="badge-pill" style="background:rgba(99,102,241,0.15); color:#818cf8;">${tr('短效 JWT 密钥对', 'Short-lived JWT')}</span>`;
        } else if (n.auth_mode === 'bearer_static') {
          authBadge = `<span class="badge-pill" style="background:rgba(245,158,11,0.15); color:#fbbf24;">${tr('静态 API Key', 'API key')}</span>`;
        }

        const secretDisplay = n.has_secret ? ' <span title="Secret Credential Masked" style="font-family:monospace; color:#34d399; font-size:0.75rem;">🔑 ••••••••</span>' : '';
        const inModsText = (n.in_modalities && n.in_modalities.length ? n.in_modalities : (n.modalities || ['text'])).join(',');
        const outModsText = (n.out_modalities && n.out_modalities.length ? n.out_modalities : (n.modalities || ['text'])).join(',');
        const modSummaryHtml = `<div style="font-size:0.72rem; color:var(--text-secondary); margin-top:4px; font-family:'JetBrains Mono',monospace;">${escapeHtml(inModsText)} ➔ ${escapeHtml(outModsText)}</div>`;

        const toggleActionText = n.status === 'active' ? tr('下线', 'Disable') : (isRetired ? tr('更换端点', 'Change endpoint') : tr('启用', 'Enable'));
        const toggleNewStatus = n.status === 'active' ? 'disabled' : 'active';
        const isDanger = n.status === 'active';
        const toggleActionName = isRetired && n.status !== 'active' ? 'edit-node' : 'toggle-node';
        const revisionLabel = n.endpoint === 'onnx-community/Janus-Pro-1B-ONNX'
          ? tr('Janus 固定版本', 'Pinned Janus revision')
          : n.browser_revision
            ? n.browser_revision
            : tr('仓库默认版本', 'Default revision');

        html += `<tr>
          <td>
            <div style="font-weight:600; color:#f8fafc;">${escapeHtml(n.display_name)}</div>
            <span class="role-card-id">${escapeHtml(n.model_id)}</span>
          </td>
          <td>${tierBadge}${modSummaryHtml}</td>
          <td>
            <div style="font-family:'JetBrains Mono',monospace; font-size:0.8rem; max-width:240px; overflow-wrap:anywhere; white-space:normal;" title="${escapeHtml(n.endpoint)}">${escapeHtml(n.endpoint)}</div>
            <div style="display:flex; align-items:center; gap:6px; margin-top:3px;">
              <span style="font-size:0.75rem; color:var(--text-secondary);">${escapeHtml(n.api_format)}</span>
              ${authBadge}${secretDisplay}
              ${n.inference_target === 'browser' ? `<span style="max-width:16ch;white-space:normal;overflow-wrap:anywhere">${escapeHtml(revisionLabel)}</span>` : ''}
            </div>
          </td>
          <td>
            <div style="font-size:0.85rem; font-family:'JetBrains Mono',monospace;">${n.context_window >= 1024 ? Math.round(n.context_window/1024) + 'K' : n.context_window} Tokens</div>
            <span class="admin-meta-text">${Number(n.cost_per_1k_tokens).toFixed(2)} ⚡ / 1K · ${Number(n.cost_per_invocation || 0).toFixed(2)} ⚡ / ${currentLang === "en" ? "call" : "次"}</span>
          </td>
          <td><span class="badge-pill ${statusClass}">${statusText}</span></td>
          <td style="text-align:right;">
            <div class="action-buttons-wrap">
              <button class="btn btn-outline btn-sm" data-action="edit-node" data-id="${escapeHtml(n.model_id)}">${tr('编辑', 'Edit')}</button>
              <button class="btn ${isDanger ? 'btn-danger-outline' : (isRetired ? 'btn-outline' : 'btn-primary')} btn-sm" data-action="${toggleActionName}" data-id="${escapeHtml(n.model_id)}" data-status="${escapeHtml(toggleNewStatus)}">${toggleActionText}</button>
              <button class="btn btn-danger-outline btn-sm" data-action="delete-node" data-id="${escapeHtml(n.model_id)}">${tr('删除', 'Delete')}</button>
            </div>
          </td>
        </tr>`;
      });
    }
    const nodesTbodyEl = document.getElementById('nodes-tbody');
    nodesTbodyEl.innerHTML = html;
    if (!nodesTbodyEl.dataset.delegatedClick) {
      nodesTbodyEl.dataset.delegatedClick = '1';
      nodesTbodyEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        if (btn.dataset.action === 'edit-node') openEditNodeModal(id);
        else if (btn.dataset.action === 'toggle-node') toggleNodeStatus(id, btn.dataset.status);
        else if (btn.dataset.action === 'delete-node') deleteNode(id);
      });
    }
  } catch (err) {
    if (!current()) return;
    showListState('nodes-tbody', true);
  }
}

// Filter pills
document.querySelectorAll('#node-filter-pills .filter-pill').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#node-filter-pills .filter-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentNodeFilter = btn.dataset.filter;
    loadNodes(currentNodeFilter);
  });
});
document.getElementById('btn-refresh-nodes')?.addEventListener('click', () => loadNodes(currentNodeFilter));

const MODALITY_NAMES = ['text', 'image', 'audio'];
function updateModalityChips() {
  ['in', 'out'].forEach(dir => {
    MODALITY_NAMES.forEach(mod => {
      const checked = !!document.getElementById(`${dir}-modality-${mod}`)?.checked;
      document.getElementById(`chip-${dir}-modality-${mod}`)?.classList.toggle('active', checked);
    });
  });
}
function setNodeModalities(inMods, outMods) {
  const inSet = new Set(Array.isArray(inMods) && inMods.length ? inMods : ['text']);
  const outSet = new Set(Array.isArray(outMods) && outMods.length ? outMods : ['text']);
  MODALITY_NAMES.forEach(mod => {
    const inEl = document.getElementById(`in-modality-${mod}`);
    const outEl = document.getElementById(`out-modality-${mod}`);
    if (inEl) inEl.checked = inSet.has(mod);
    if (outEl) outEl.checked = outSet.has(mod);
  });
  updateModalityChips();
}
function readSelectedModalities(dir) {
  return MODALITY_NAMES.filter(mod => !!document.getElementById(`${dir}-modality-${mod}`)?.checked);
}
['in', 'out'].forEach(dir => {
  MODALITY_NAMES.forEach(mod => {
    document.getElementById(`${dir}-modality-${mod}`)?.addEventListener('change', updateModalityChips);
  });
});

// Open Add / Edit Node Modal
document.getElementById('btn-add-node')?.addEventListener('click', () => {
  document.getElementById('node-modal-title').textContent = tr('声明算力节点 (Register Compute Node)', 'Add compute node');
  document.getElementById('node-is-edit').value = '0';
  document.getElementById('node-id-input').disabled = false;
  document.getElementById('node-id-input').placeholder = tr('如 cf-llama-3.3-70b-custom', 'e.g. cf-llama-3.3-70b-custom');
  document.getElementById('node-endpoint-input').placeholder = tr('如 @cf/meta/llama-3.3-70b-instruct 或 https://your-vps.com/v1/chat/completions', 'e.g. @cf/meta/llama-3.3-70b-instruct or https://your-vps.com/v1/chat/completions');
  document.getElementById('node-form').reset();
  updateBrowserRevisionField();
  document.querySelectorAll('#node-presets .preset-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('node-context-input').value = '4096';
  document.getElementById('node-cost-input').value = '1.0';
  document.getElementById('node-status-select').value = 'active';
  document.getElementById('node-clear-secret').checked = false;
  document.getElementById('node-clear-secret-wrap').style.display = 'none';
  setNodeModalities(['text'], ['text']);
  document.getElementById('node-tags-input').value = '#chat, #general';
  document.getElementById('node-secret-input').placeholder = tr('输入密钥或 VPS Secret (可选，留空可保存为 disabled)', 'Enter a secret or leave blank to save as disabled');
  document.getElementById('node-modal-overlay').style.display = 'flex';
});

window.openEditNodeModal = function(modelId) {
  const node = globalNodes.find(n => n.model_id === modelId);
  if (!node) return;
  document.querySelectorAll('#node-presets .preset-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('node-modal-title').textContent = tr('编辑算力节点 (Edit Compute Node)', 'Edit compute node');
  document.getElementById('node-is-edit').value = '1';
  document.getElementById('node-id-input').value = node.model_id;
  document.getElementById('node-id-input').disabled = true;
  document.getElementById('node-name-input').value = node.display_name;
  document.getElementById('node-provider-input').value = node.provider;
  document.getElementById('node-target-select').value = node.inference_target || 'edge';
  document.getElementById('node-endpoint-input').value = node.endpoint;
  document.getElementById('node-browser-revision').value = node.browser_revision || '';
  updateBrowserRevisionField();
  document.getElementById('node-format-select').value = node.api_format || 'workers_ai';
  document.getElementById('node-authmode-select').value = node.auth_mode || 'none';
  document.getElementById('node-status-select').value = node.status === 'active' ? 'active' : 'disabled';
  document.getElementById('node-secret-input').value = '';
  document.getElementById('node-secret-input').placeholder = node.has_secret ? tr('已配置密钥 (留空保持现有密钥，输入新值覆盖)', 'Leave blank to keep the stored secret') : tr('输入密钥或 VPS Secret', 'Enter the secret');
  document.getElementById('node-clear-secret').checked = false;
  document.getElementById('node-clear-secret-wrap').style.display = node.has_secret ? 'flex' : 'none';
  document.getElementById('node-context-input').value = node.context_window;
  document.getElementById('node-cost-input').value = node.cost_per_1k_tokens;

  const fallbackMods = node.modalities && node.modalities.length ? node.modalities : ['text'];
  const inMods = node.in_modalities && node.in_modalities.length ? node.in_modalities : fallbackMods;
  const outMods = node.out_modalities && node.out_modalities.length ? node.out_modalities : fallbackMods;
  setNodeModalities(inMods, outMods);

  document.getElementById('node-tags-input').value = (node.tags || []).join(', ');
  document.getElementById('node-modal-overlay').style.display = 'flex';
};

function closeNodeModal() {
  document.getElementById('node-modal-overlay').style.display = 'none';
}
document.getElementById('btn-close-node-modal')?.addEventListener('click', closeNodeModal);
document.getElementById('btn-cancel-node-modal')?.addEventListener('click', closeNodeModal);

// Presets Click Handlers (for New Node creation without clobbering existing IDs)
document.querySelectorAll('#node-presets .preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#node-presets .preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const p = btn.dataset.preset;
    const isEdit = document.getElementById('node-is-edit').value === '1';
    if (p === 'webgpu') {
      if (!isEdit) {
        document.getElementById('node-id-input').value = '';
        document.getElementById('node-id-input').placeholder = tr('请输入新 ID，如 browser-custom-webgpu', 'e.g. browser-custom-webgpu');
      }
      document.getElementById('node-name-input').value = 'SmolLM2 135M WebGPU (Custom)';
      document.getElementById('node-provider-input').value = 'In-Browser (WebGPU)';
      document.getElementById('node-target-select').value = 'browser';
      document.getElementById('node-endpoint-input').value = 'onnx-community/SmolLM2-135M-Instruct-ONNX-GQA';
      document.getElementById('node-endpoint-input').placeholder = tr('HuggingFace ONNX 模型仓库 ID，如 onnx-community/SmolLM2-135M-Instruct-ONNX-GQA', 'e.g. onnx-community/SmolLM2-135M-Instruct-ONNX-GQA');
      document.getElementById('node-format-select').value = 'workers_ai';
      document.getElementById('node-authmode-select').value = 'none';
      document.getElementById('node-context-input').value = '2048';
      document.getElementById('node-cost-input').value = '0';
      setNodeModalities(['text'], ['text']);
      document.getElementById('node-tags-input').value = '#chat, #text_generation';
    } else if (p === 'workers_ai') {
      if (!isEdit) {
        document.getElementById('node-id-input').value = '';
        document.getElementById('node-id-input').placeholder = tr('请输入新 ID，如 cf-llama-3.3-70b', 'e.g. cf-llama-3.3-70b');
      }
      document.getElementById('node-name-input').value = 'Llama 3.3 70B Instruct';
      document.getElementById('node-provider-input').value = 'cloudflare';
      document.getElementById('node-target-select').value = 'edge';
      document.getElementById('node-endpoint-input').value = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
      document.getElementById('node-endpoint-input').placeholder = tr('如 @cf/meta/llama-3.3-70b-instruct-fp8-fast', 'e.g. @cf/meta/llama-3.3-70b-instruct-fp8-fast');
      document.getElementById('node-format-select').value = 'workers_ai';
      document.getElementById('node-authmode-select').value = 'none';
      document.getElementById('node-context-input').value = '8192';
      document.getElementById('node-cost-input').value = '0.5';
      setNodeModalities(['text'], ['text']);
      document.getElementById('node-tags-input').value = '#chat, #reasoning, #general';
    } else if (p === 'vps') {
      if (!isEdit) {
        document.getElementById('node-id-input').value = '';
        document.getElementById('node-id-input').placeholder = tr('请输入新 ID，如 heavy-custom-vps', 'e.g. heavy-custom-vps');
      }
      document.getElementById('node-name-input').value = 'Custom Dedicated VPS Node';
      document.getElementById('node-provider-input').value = 'private-vps';
      document.getElementById('node-target-select').value = 'heavy';
      document.getElementById('node-endpoint-input').value = '';
      document.getElementById('node-endpoint-input').placeholder = tr('请输入真实地址，如 https://vps.example.com/v1/chat/completions', 'e.g. https://vps.example.com/v1/chat/completions');
      document.getElementById('node-format-select').value = 'openai_compat';
      document.getElementById('node-authmode-select').value = 'jwt_ephemeral';
      document.getElementById('node-context-input').value = '4096';
      document.getElementById('node-cost-input').value = '1.5';
      setNodeModalities(['text'], ['text']);
      document.getElementById('node-tags-input').value = '#reasoning, #analysis, #text_generation';
    } else if (p === 'gemini') {
      if (!isEdit) {
        document.getElementById('node-id-input').value = '';
        document.getElementById('node-id-input').placeholder = tr('请输入新 ID，如 heavy-gemini-2.5-flash', 'e.g. heavy-gemini-2.5-flash');
      }
      document.getElementById('node-name-input').value = 'Gemini 2.5 Flash (Google AI)';
      document.getElementById('node-provider-input').value = 'google-ai';
      document.getElementById('node-target-select').value = 'heavy';
      document.getElementById('node-endpoint-input').value = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash';
      document.getElementById('node-endpoint-input').placeholder = 'https://generativelanguage.googleapis.com/v1beta/models/<remote-model-name>';
      document.getElementById('node-format-select').value = 'google_ai';
      document.getElementById('node-authmode-select').value = 'bearer_static';
      document.getElementById('node-context-input').value = '131072';
      document.getElementById('node-cost-input').value = '0.25';
      setNodeModalities(['text', 'image'], ['text']);
      document.getElementById('node-tags-input').value = '#chat, #reasoning, #ocr_precise, #multimodal_vision';
    }
    updateBrowserRevisionField(true);
  });
});

function updateBrowserRevisionField(clear = false) {
  const browser = document.getElementById('node-target-select').value === 'browser';
  const janus = document.getElementById('node-endpoint-input').value.trim() === 'onnx-community/Janus-Pro-1B-ONNX';
  const field = document.getElementById('node-browser-revision');
  document.getElementById('node-browser-revision-wrap').hidden = !browser;
  document.getElementById('node-browser-revision-fixed').hidden = !janus;
  field.hidden = field.disabled = !browser || janus;
  if (clear || field.disabled) field.value = '';
}

document.getElementById('node-target-select')?.addEventListener('change', () => updateBrowserRevisionField(true));

// Node Endpoint Plaintext HTTP Warning
document.getElementById('node-endpoint-input')?.addEventListener('input', (e) => {
  updateBrowserRevisionField(true);
  const warn = document.getElementById('endpoint-http-warning');
  if (warn) {
    warn.style.display = e.target.value.trim().toLowerCase().startsWith('http://') ? 'block' : 'none';
  }
});

async function confirmCascadeTemplates(affectedTemplates, actionLabel) {
  const details = (affectedTemplates || []).map(t => {
    const rolesText = (t.orphaned_roles || []).map(roleName).join(tr('、', ', '));
    if (currentLang === 'en') return `• ${t.name_en || t.name_zh || t.template_id} (missing roles: ${rolesText})`;
    return `• ${t.name_zh || t.template_id}（缺失岗位：${rolesText}）`;
  }).join('\n');
  return await showConfirmModal(
    tr('以下模板将失去可用模型', 'Templates will lose model coverage'),
    currentLang === 'en' ? `These templates would stop working:\n${details}\n\nAdd replacement models first or disable the affected templates now.` :
    `继续${actionLabel}将导致以下已启用工作流模板无法执行：\n${details}\n\n请选择先补充替代节点，或确认同时停用上述受影响模板。`,
    tr(`同时停用模板并${actionLabel}`, `Disable templates and ${actionLabel}`),
    true
  );
}

// Node Form Submit
document.getElementById('node-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const isEdit = document.getElementById('node-is-edit').value === '1';
  const modelId = document.getElementById('node-id-input').value.trim();
  const displayName = document.getElementById('node-name-input').value.trim();
  const provider = document.getElementById('node-provider-input').value.trim();
  const target = document.getElementById('node-target-select').value;
  const endpoint = document.getElementById('node-endpoint-input').value.trim();
  const format = document.getElementById('node-format-select').value;
  const authMode = document.getElementById('node-authmode-select').value;
  const status = document.getElementById('node-status-select').value;
  const secret = document.getElementById('node-secret-input').value.trim();
  const clearSecret = isEdit && !!document.getElementById('node-clear-secret')?.checked;
  const contextWindow = Number(document.getElementById('node-context-input').value);
  const cost = Number(document.getElementById('node-cost-input').value);

  const inModalities = readSelectedModalities('in');
  const outModalities = readSelectedModalities('out');
  if (inModalities.length === 0 || outModalities.length === 0) {
    showToast(tr('请至少各勾选一种输入模态与输出模态', 'Select at least one input and one output type.'));
    return;
  }
  const modalities = Array.from(new Set([...inModalities, ...outModalities]));

  const tags = document.getElementById('node-tags-input').value
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const payload = {
    model_id: modelId,
    display_name: displayName,
    provider,
    inference_target: target,
    endpoint,
    api_format: format,
    auth_mode: authMode,
    status,
    context_window: contextWindow,
    cost_per_1k_tokens: cost,
    modalities,
    in_modalities: inModalities,
    out_modalities: outModalities,
    tags
  };

  if (clearSecret) {
    payload.clear_auth_secret = true;
  } else if (secret) {
    payload.auth_secret = secret;
  }
  const revisionField = document.getElementById('node-browser-revision');
  if (!revisionField.disabled) payload.browser_revision = revisionField.value.trim() || null;

  const btn = document.getElementById('btn-submit-node');
  btn.disabled = true;
  btn.textContent = tr('保存中...', 'Saving…');

  try {
    const url = isEdit ? `/api/admin/nodes/${encodeURIComponent(modelId)}` : '/api/admin/nodes';
    const method = isEdit ? 'PATCH' : 'POST';
    let res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    let data = await res.json();
    if (res.status === 409 && data.code === 'DEPENDENT_TEMPLATES_AFFECTED' && isEdit) {
      const confirmRes = await confirmCascadeTemplates(
        data.affected_templates,
        status === 'disabled' ? tr('保存下线', 'disable node') : tr('保存节点修改', 'save changes')
      );
      if (!confirmRes || !confirmRes.confirmed) {
        return;
      }
      res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, cascade_disable_templates: true })
      });
      data = await res.json();
    }
    if (!res.ok) throw new Error(data.error || '保存失败');

    showToast(isEdit ? tr('节点已成功更新', 'Node updated') : tr('新节点声明成功！', 'Node added'), 'success');
    closeNodeModal();
    loadNodes(currentNodeFilter);
    if (data.disabled_templates && data.disabled_templates.length > 0) {
      loadTemplates();
    }
  } catch (err) {
    showToast(adminFailure(err));
  } finally {
    btn.disabled = false;
    btn.textContent = tr('保存节点配置', 'Save node');
  }
});

window.toggleNodeStatus = async function(modelId, newStatus, cascade = false) {
  try {
    const res = await fetch(`/api/admin/nodes/${encodeURIComponent(modelId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus, cascade_disable_templates: cascade })
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.code === 'DEPENDENT_TEMPLATES_AFFECTED' && !cascade) {
      const ok = await confirmCascadeTemplates(data.affected_templates, tr('下线节点', 'disable node'));
      if (ok && ok.confirmed) {
        return await window.toggleNodeStatus(modelId, newStatus, true);
      }
      return;
    }
    if (!res.ok) throw new Error(data.error || '状态切换失败');
    showToast(newStatus === 'active' ? tr('已启用节点', 'Node enabled') : tr('已停用节点', 'Node disabled'), 'success');
    loadNodes(currentNodeFilter);
    if (data.disabled_templates && data.disabled_templates.length > 0) {
      loadTemplates();
    }
  } catch (err) {
    showToast(adminFailure(err));
  }
};

window.deleteNode = async function(modelId, cascade = false) {
  if (!cascade) {
    const ok = await showConfirmModal(tr('确认删除算力节点', 'Delete compute node?'), currentLang === "en" ? `Permanently delete node ${modelId}?` : `确定要彻底删除节点「${modelId}」吗？`, tr('删除', 'Delete'), true);
    if (!ok || !ok.confirmed) return;
  }

  try {
    const qs = cascade ? 'permanent=true&cascade_disable=true' : 'permanent=true';
    const res = await fetch(`/api/admin/nodes/${encodeURIComponent(modelId)}?${qs}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.code === 'DEPENDENT_TEMPLATES_AFFECTED' && !cascade) {
      const cascadeOk = await confirmCascadeTemplates(data.affected_templates, tr('删除节点', 'delete node'));
      if (cascadeOk && cascadeOk.confirmed) {
        return await window.deleteNode(modelId, true);
      }
      return;
    }
    if (!res.ok) throw new Error(data.error || '删除失败');
    showToast(tr('节点已彻底删除', 'Node deleted'), 'success');
    loadNodes(currentNodeFilter);
    if (data.disabled_templates && data.disabled_templates.length > 0) {
      loadTemplates();
    }
  } catch (err) {
    showToast(adminFailure(err));
  }
};

// =========================================================================
// 2. Role Competence Health Matrix View
// =========================================================================

async function loadMatrix() {
  const current = beginListRead('matrix-container');
  try {
    const res = await fetch('/api/admin/competence-matrix');
    if (!current()) return;
    const matrix = await readAdminList(res, 'matrix', current);
    if (!current()) return;
    if (matrix.some(row => !['healthy', 'warning_single_point', 'critical_orphaned'].includes(row?.health_status)
      || !Number.isInteger(row.count) || row.count < 0)) throw new Error('invalid_matrix');
    if (!matrix.length) {
      globalMatrix = [];
      document.getElementById('matrix-container').textContent = tr('没有可检查的岗位。', 'No roles to check.');
      document.getElementById('sidebar-matrix-badge').textContent = '—';
      return;
    }
    globalMatrix = matrix;

    let hasCritical = false;
    let hasWarning = false;
    let html = '';

    matrix.forEach(item => {
      let badgeHtml = `<span class="badge-pill badge-healthy">${tr("可用模型", "Available models")} · ${item.count}</span>`;
      if (item.health_status === 'critical_orphaned') {
        badgeHtml = `<span class="badge-pill badge-critical">${tr('🚨 孤儿岗位 (0 候选)', 'No available model')}</span>`;
        hasCritical = true;
      } else if (item.health_status === 'warning_single_point') {
        badgeHtml = `<span class="badge-pill badge-warning">${tr('⚠️ 单点故障 (仅 1 候选)', 'Only one model')}</span>`;
        hasWarning = true;
      }

      const inMods = (item.in_modalities || []).map(m => `<span class="badge-pill" style="background:rgba(255,255,255,0.06);">${escapeHtml(m)}</span>`).join(' ');
      const outMods = (item.out_modalities || []).map(m => `<span class="badge-pill" style="background:rgba(255,255,255,0.06);">${escapeHtml(m)}</span>`).join(' ');
      const tags = (item.requisition_tags || []).map(t => `<span class="badge-pill" style="background:rgba(99,102,241,0.12); color:#c7d2fe; font-size:0.73rem;">${escapeHtml(t)}</span>`).join(' ');

      let modelsListHtml = '';
      if (item.matching_models && item.matching_models.length > 0) {
        modelsListHtml = item.matching_models.map(m => {
          return `<div style="display:flex; align-items:center; justify-content:space-between; padding:6px 10px; background:rgba(255,255,255,0.03); border:1px solid var(--admin-border-subtle); border-radius:8px; font-size:0.8rem;">
            <span style="font-weight:500;overflow-wrap:anywhere;">${escapeHtml(m.display_name)}</span>
            <span style="font-family:'JetBrains Mono',monospace; color:var(--text-secondary); font-size:0.75rem;">${escapeHtml(m.provider)} · ${Number(m.cost_per_1k_tokens).toFixed(2)} ⚡</span>
          </div>`;
        }).join('');
      } else {
        modelsListHtml = `<div style="padding:10px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.25); border-radius:8px; color:#f87171; font-size:0.8rem;">
          ${tr('⚠️ 调度池中无任何模型满足此岗位资质。依赖此岗位的工作流模板在运行时将被熔断。', 'No model can fill this role. Workflows that require it cannot run.')}
        </div>`;
      }

      html += `<div class="role-card">
        <div class="role-card-header">
          <div>
            <div class="role-card-title">${escapeHtml(item.name_zh)} <span style="font-size:0.8rem; color:var(--text-secondary); font-weight:normal;">(${escapeHtml(item.name_en)})</span></div>
            <div class="role-card-id">${escapeHtml(item.role_id)}</div>
          </div>
          <div>${badgeHtml}</div>
        </div>

        <div style="font-size:0.82rem; display:flex; align-items:center; gap:6px;">
          <span style="color:var(--text-secondary);">${tr('模态流转:', 'Input → output')}</span>
          ${inMods} <span class="pipeline-arrow">➔</span> ${outMods}
        </div>

        <div style="display:flex; flex-wrap:wrap; gap:4px;">
          ${tags}
        </div>

        <div style="margin-top:6px;">
          <span style="font-size:0.78rem; color:var(--text-secondary); display:block; margin-bottom:6px;">${tr('匹配算力模型池', 'Matching models')} (${item.count}):</span>
          <div style="display:flex; flex-direction:column; gap:4px;">
            ${modelsListHtml}
          </div>
        </div>
        ${item.health_status !== 'healthy' ? `
        <div style="margin-top:10px; display:flex; justify-content:flex-end;">
          <button class="btn btn-outline btn-sm" data-action="quick-register-role" data-role-id="${escapeHtml(item.role_id)}" style="font-size:0.75rem; padding:4px 8px; display:flex; align-items:center; gap:4px;">
            ${tr('+ 为此岗位配置算力', '+ Add model for role')}
          </button>
        </div>` : ''}
      </div>`;
    });

    const matrixContainerEl = document.getElementById('matrix-container');
    matrixContainerEl.innerHTML = html;
    if (!matrixContainerEl.dataset.delegatedClick) {
      matrixContainerEl.dataset.delegatedClick = '1';
      matrixContainerEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action="quick-register-role"]');
        if (btn) quickRegisterForRole(btn.dataset.roleId);
      });
    }

    // Badge in sidebar
    const badgeEl = document.getElementById('sidebar-matrix-badge');
    if (hasCritical) {
      badgeEl.textContent = 'CRITICAL';
      badgeEl.style.background = 'rgba(239,68,68,0.2)';
      badgeEl.style.color = '#f87171';
    } else if (hasWarning) {
      badgeEl.textContent = 'WARN';
      badgeEl.style.background = 'rgba(245,158,11,0.2)';
      badgeEl.style.color = '#fbbf24';
    } else {
      badgeEl.textContent = 'OK';
      badgeEl.style.background = 'rgba(16,185,129,0.2)';
      badgeEl.style.color = '#34d399';
    }
  } catch (err) {
    if (current()) showListState('matrix-container', true);
  }
}
document.getElementById('btn-refresh-matrix')?.addEventListener('click', loadMatrix);

window.quickRegisterForRole = function(roleId) {
  const role = (globalMatrix || []).find(r => r.role_id === roleId);
  if (!role) return;
  document.getElementById('btn-add-node')?.click();
  document.getElementById('node-name-input').value = `${role.name_zh} 候选节点`;
  document.getElementById('node-tags-input').value = (role.requisition_tags || []).join(', ');
  setNodeModalities(role.in_modalities, role.out_modalities);
};

// =========================================================================
// 3. Linear Workflow Templates Splicer View
// =========================================================================

async function loadTemplates() {
  const current = beginListRead('templates-tbody');
  try {
    const res = await fetch('/api/admin/templates');
    if (!current()) return;
    const templates = await readAdminList(res, 'templates', current);
    if (!current()) return;
    const rolesRes = await fetch('/api/admin/roles');
    if (!current()) return;
    const roles = await readAdminList(rolesRes, 'roles', current);
    if (!current()) return;
    globalTemplates = templates;
    document.getElementById('sidebar-templates-count').textContent = templates.length;
    globalRoles = roles;
    const rolesMap = new Map(globalRoles.map(r => [r.role_id, r]));

    let html = '';
    if (templates.length === 0) {
      html = `<tr><td colspan="5" style="text-align:center; padding:3rem; color:var(--text-secondary);">${tr('暂无工作流模板', 'No workflow templates')}</td></tr>`;
    } else {
      templates.forEach(t => {
        const seq = t.role_sequence || [];
        const stepsHtml = seq.map((rid, idx) => {
          const r = rolesMap.get(rid);
          const rName = r ? roleName(r) : rid;
          return `<span class="pipeline-step-pill">${idx + 1}. ${escapeHtml(rName)}</span>`;
        }).join(' <span class="pipeline-arrow">➔</span> ');

        const inOutDisplay = `<span class="badge-pill" style="background:rgba(255,255,255,0.06);">${escapeHtml((t.in_modalities || []).join(','))}</span> <span class="pipeline-arrow">➔</span> <span class="badge-pill" style="background:rgba(255,255,255,0.06);">${escapeHtml((t.out_modalities || []).join(','))}</span>`;

        const isTplActive = t.status ? t.status === 'active' : !!t.is_active;
        const statusClass = isTplActive ? 'badge-active' : 'badge-revoked';
        const statusText = isTplActive ? tr('已启用', 'Enabled') : tr('已停用', 'Disabled');
        const toggleActionText = isTplActive ? tr('停用', 'Disable') : tr('启用', 'Enable');

        html += `<tr>
          <td>
            <div style="font-weight:600; color:#f8fafc;">${escapeHtml(t.name)}</div>
            <span class="role-card-id">${escapeHtml(t.template_id)}</span>
            ${t.description ? `<div style="font-size:0.78rem; color:var(--text-secondary); margin-top:2px;">${escapeHtml(t.description)}</div>` : ''}
          </td>
          <td><div style="display:flex; flex-wrap:wrap; align-items:center; gap:4px;">${stepsHtml}</div></td>
          <td>${inOutDisplay}</td>
          <td><span class="badge-pill ${statusClass}">${statusText}</span></td>
          <td style="text-align:right;">
            <div class="action-buttons-wrap">
              <button class="btn btn-outline btn-sm" data-action="edit-tpl" data-id="${escapeHtml(t.template_id)}">${tr('编辑', 'Edit')}</button>
              <button class="btn btn-outline btn-sm" data-action="toggle-tpl" data-id="${escapeHtml(t.template_id)}" data-active="${isTplActive ? 1 : 0}">${toggleActionText}</button>
              <button class="btn btn-danger-outline btn-sm" data-action="delete-tpl" data-id="${escapeHtml(t.template_id)}">${tr('删除', 'Delete')}</button>
            </div>
          </td>
        </tr>`;
      });
    }
    const templatesTbodyEl = document.getElementById('templates-tbody');
    templatesTbodyEl.innerHTML = html;
    if (!templatesTbodyEl.dataset.delegatedClick) {
      templatesTbodyEl.dataset.delegatedClick = '1';
      templatesTbodyEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        if (btn.dataset.action === 'edit-tpl') openEditTemplateModal(id);
        else if (btn.dataset.action === 'toggle-tpl') toggleTemplateActive(id, Number(btn.dataset.active));
        else if (btn.dataset.action === 'delete-tpl') deleteTemplate(id);
      });
    }
  } catch (err) {
    if (current()) showListState('templates-tbody', true);
  }
}
document.getElementById('btn-refresh-templates')?.addEventListener('click', loadTemplates);

// Open Template Modal & Linear Splicer
document.getElementById('btn-add-template')?.addEventListener('click', async () => {
  if (globalRoles.length === 0) {
    try {
      globalRoles = await readAdminList(await fetch('/api/admin/roles'), 'roles');
    } catch {
      showToast(tr('岗位加载失败，请刷新后再试。', 'Roles could not be loaded. Refresh and try again.'));
      return;
    }
  }
  document.getElementById('template-form').reset();
  document.getElementById('tpl-id-input').value = '';
  document.getElementById('tpl-id-input').disabled = false;
  document.getElementById('tpl-priority-input').value = '100';
  originalMedia = {};
  pipelineSteps = [globalRoles[0]?.role_id || '', globalRoles[1]?.role_id || ''];
  renderPipelineSteps();
  document.getElementById('template-modal-overlay').style.display = 'flex';
});

window.openEditTemplateModal = async function(templateId) {
  if (globalRoles.length === 0) {
    try {
      globalRoles = await readAdminList(await fetch('/api/admin/roles'), 'roles');
    } catch {
      showToast(tr('岗位加载失败，请刷新后再试。', 'Roles could not be loaded. Refresh and try again.'));
      return;
    }
  }
  const t = (globalTemplates || []).find(item => item.template_id === templateId);
  if (!t) return;
  document.getElementById('template-form').reset();
  document.getElementById('tpl-id-input').value = t.template_id;
  document.getElementById('tpl-id-input').disabled = true;
  document.getElementById('tpl-name-zh-input').value = t.name_zh || t.name || '';
  document.getElementById('tpl-name-en-input').value = t.name_en || '';
  document.getElementById('tpl-desc-zh-input').value = t.desc_zh || t.description || '';
  document.getElementById('tpl-desc-en-input').value = t.desc_en || '';
  document.getElementById('tpl-priority-input').value = t.priority || 100;
  originalMedia = {...(t.original_media || {})};
  pipelineSteps = [...(t.role_sequence || [])];
  renderPipelineSteps();
  document.getElementById('template-modal-overlay').style.display = 'flex';
};

window.deleteTemplate = async function(templateId) {
  const ok = await showConfirmModal(tr('确认删除工作流模板', 'Delete workflow template?'), currentLang === "en" ? `Permanently delete template ${templateId}?` : `确定要彻底删除工作流模板「${templateId}」吗？`, tr('删除', 'Delete'), true);
  if (!ok || !ok.confirmed) return;

  try {
    const res = await fetch(`/api/admin/templates/${encodeURIComponent(templateId)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('删除失败');
    showToast(tr('工作流模板已彻底删除', 'Template deleted'), 'success');
    loadTemplates();
  } catch (err) {
    showToast(adminFailure(err));
  }
};

function closeTemplateModal() {
  document.getElementById('template-modal-overlay').style.display = 'none';
}
document.getElementById('btn-close-template-modal')?.addEventListener('click', closeTemplateModal);
document.getElementById('btn-cancel-template-modal')?.addEventListener('click', closeTemplateModal);

function renderPipelineSteps() {
  const container = document.getElementById('pipeline-steps-wrap');
  container.innerHTML = '';

  pipelineSteps.forEach((selectedRoleId, idx) => {
    let opts = '';
    globalRoles.forEach(r => {
      const isSel = r.role_id === selectedRoleId ? 'selected' : '';
      opts += `<option value="${escapeHtml(r.role_id)}" ${isSel}>${escapeHtml(roleName(r))} (${escapeHtml(r.role_id)}) [${tr('输入','In')}: ${escapeHtml((r.in_modalities || []).join(','))} ➔ ${tr('输出','Out')}: ${escapeHtml((r.out_modalities || []).join(','))}]</option>`;
    });

    const stepDiv = document.createElement('div');
    stepDiv.style.cssText = 'display:flex; align-items:center; gap:8px; padding:8px 12px; background:rgba(255,255,255,0.03); border:1px solid var(--admin-border-subtle); border-radius:8px;';
    stepDiv.innerHTML = `
      <span style="font-weight:600; font-size:0.85rem; color:#818cf8; min-width:60px;">${tr('步骤', 'Step')} ${idx + 1}:</span>
      <select aria-label="${tr('步骤', 'Step')} ${idx + 1} ${tr('岗位', 'role')}" class="input-field step-role-select" style="flex:1; background:#11131f; font-size:0.84rem;" data-idx="${idx}">
        ${opts}
      </select>
      ${pipelineSteps.length > 1 ? `<button type="button" class="btn btn-danger-outline btn-sm" aria-label="${tr('移除步骤', 'Remove step')} ${idx + 1}" data-remove-pipeline-step="${idx}" style="padding:4px 8px !important;">✕</button>` : ''}
    `;
    const mediaTypes = (globalRoles.find(r => r.role_id === selectedRoleId)?.in_modalities || []).filter(m => m === 'image' || m === 'audio');
    if (mediaTypes.length) {
      const select = document.createElement('select');
      select.setAttribute('aria-label', tr('步骤 ' + (idx + 1) + ' 媒体来源', 'Media source for step ' + (idx + 1)));
      select.add(new Option(tr('优先使用上游产物', 'Prefer upstream output'), ''));
      for (const m of mediaTypes) select.add(new Option(m === 'image' ? tr('读取本轮原图', 'Original image') : tr('读取本轮原音频', 'Original audio'), m));
      select.value = originalMedia[selectedRoleId] || '';
      select.onchange = () => { if (select.value) originalMedia[selectedRoleId] = select.value; else delete originalMedia[selectedRoleId]; };
      stepDiv.appendChild(select);
    }
    container.appendChild(stepDiv);
  });

  // Bind change listeners
  document.querySelectorAll('.step-role-select').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx);
      pipelineSteps[idx] = e.target.value;
      renderPipelineSteps();
    });
  });

  validatePipelineClient();
}

document.getElementById('btn-add-step')?.addEventListener('click', () => {
  pipelineSteps.push(globalRoles[0]?.role_id || '');
  renderPipelineSteps();
});

document.getElementById('pipeline-steps-wrap')?.addEventListener('click', event => {
  const button = event.target.closest('[data-remove-pipeline-step]');
  if (!button) return;
  if (pipelineSteps.length <= 1) return;
  pipelineSteps.splice(Number(button.dataset.removePipelineStep), 1);
  renderPipelineSteps();
});

function validatePipelineClient() {
  const banner = document.getElementById('pipeline-validation-banner');
  const submitBtn = document.getElementById('btn-submit-template');
  const rolesMap = new Map(globalRoles.map(r => [r.role_id, r]));

  if (pipelineSteps.length === 0) {
    banner.style.display = 'none';
    submitBtn.disabled = true;
    return;
  }

  if (new Set(pipelineSteps).size !== pipelineSteps.length) {
    banner.style.display = 'block';
    banner.style.background = 'rgba(239,68,68,0.15)';
    banner.style.border = '1px solid rgba(239,68,68,0.3)';
    banner.style.color = '#f87171';
    banner.textContent = tr('同一模板内不能重复使用同一个岗位，请移除重复工序。', 'Each role can appear only once. Remove the duplicate step.');
    submitBtn.disabled = true;
    return;
  }

  // Check continuity
  for (let i = 0; i < pipelineSteps.length - 1; i++) {
    const cur = rolesMap.get(pipelineSteps[i]);
    const next = rolesMap.get(pipelineSteps[i + 1]);
    if (!cur || !next) continue;

    const outSet = new Set(cur.out_modalities || []);
    const hasOverlap = (next.in_modalities || []).some(m => outSet.has(m));
    if (!hasOverlap) {
      banner.style.display = 'block';
      banner.style.background = 'rgba(239,68,68,0.15)';
      banner.style.border = '1px solid rgba(239,68,68,0.3)';
      banner.style.color = '#f87171';
      banner.textContent = tr(
        `步骤 ${i + 1} 输出 ${cur.out_modalities.join(', ')}，步骤 ${i + 2} 需要 ${next.in_modalities.join(', ')}。请更换不兼容的岗位。`,
        `Step ${i + 1} outputs ${cur.out_modalities.join(', ')}. Step ${i + 2} needs ${next.in_modalities.join(', ')}. Choose compatible roles.`
      );
      submitBtn.disabled = true;
      return;
    }
  }

  // Check continuous
  const chain = pipelineSteps.map(rid => rolesMap.has(rid) ? roleName(rolesMap.get(rid)) : rid).join(' ➔ ');
  banner.style.display = 'block';
  banner.style.background = 'rgba(16,185,129,0.15)';
  banner.style.border = '1px solid rgba(16,185,129,0.3)';
  banner.style.color = '#34d399';
  banner.innerHTML = `<strong>✓ ${tr('相邻步骤的类型兼容','Compatible step types')}</strong> ${escapeHtml(chain)}`;
  submitBtn.disabled = false;
}

// Submit Template
document.getElementById('template-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const templateId = document.getElementById('tpl-id-input').value.trim() || undefined;
  const nameZh = document.getElementById('tpl-name-zh-input').value.trim();
  const nameEn = document.getElementById('tpl-name-en-input').value.trim();
  const descZh = document.getElementById('tpl-desc-zh-input').value.trim();
  const descEn = document.getElementById('tpl-desc-en-input').value.trim();
  const priority = Number(document.getElementById('tpl-priority-input').value) || 100;

  const btn = document.getElementById('btn-submit-template');
  btn.disabled = true;
  btn.textContent = tr('验证并保存中...', 'Validating and saving…');

  try {
    const res = await fetch('/api/admin/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template_id: templateId,
        name: nameZh || nameEn,
        name_zh: nameZh,
        name_en: nameEn,
        description: descZh || descEn,
        desc_zh: descZh,
        desc_en: descEn,
        priority: priority,
        role_sequence: pipelineSteps,
        original_media: Object.fromEntries(Object.entries(originalMedia).filter(([rid]) => pipelineSteps.includes(rid)))
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存模板失败');

    showToast(tr('工作流模板已成功保存并通过双重校验！', 'Template saved'), 'success');
    closeTemplateModal();
    loadTemplates();
  } catch (err) {
    showToast(adminFailure(err));
  } finally {
    btn.disabled = false;
    btn.textContent = tr('保存工作流模板', 'Save template');
  }
});

window.toggleTemplateActive = async function(templateId, currentActive) {
  try {
    const nextStatus = currentActive ? 'disabled' : 'active';
    const res = await fetch(`/api/admin/templates/${encodeURIComponent(templateId)}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: nextStatus, is_active: currentActive ? 0 : 1 })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '切换状态失败');
    showToast(tr('模板启用状态已更新', 'Template status updated'), 'success');
    loadTemplates();
  } catch (err) {
    showToast(adminFailure(err));
  }
};
// ----------------- Gift Codes Console -----------------
async function loadGiftCodes() {
  const en = document.documentElement?.lang === 'en'; const requestId = ++giftCodeListRequest;
  try {
    const batchVal = document.getElementById('filter-batch-select').value;
    const qVal = document.getElementById('filter-search-input').value.trim();

    const params = new URLSearchParams({
      status: currentCodeFilter,
      batch: batchVal,
      q: qVal,
      page: String(currentCodePage)
    });

    const res = await fetch(`/api/admin/gift-codes?${params.toString()}`);
    if (requestId !== giftCodeListRequest) return;
    if (res.status === 401) {
      document.getElementById('login-section').style.display = 'flex';
      document.getElementById('admin-section').style.display = 'none';
      return;
    }

    if (!res.ok) throw new Error('加载兑换码失败');
    const data = await res.json();
    if (requestId !== giftCodeListRequest || currentTab !== 'gift-codes' || document.getElementById('admin-section').style.display === 'none') return;
    document.getElementById('login-section').style.display = 'none';
    document.getElementById('admin-section').style.display = 'flex';
    const pageCount = Math.max(1, Math.ceil(data.total / data.limit));
    if (data.page > pageCount) {
      currentCodePage = pageCount;
      return loadGiftCodes();
    }
    document.getElementById('codes-prev-page').disabled = data.page <= 1;
    document.getElementById('codes-next-page').disabled = data.page >= pageCount;
    document.getElementById('codes-page-info').textContent = en ? `Page ${data.page} / ${pageCount} · ${data.total} codes` : `第 ${data.page} / ${pageCount} 页 · 共 ${data.total} 个`;
    
    // Update Stats
    const s = data.stats || {};
    document.getElementById('stat-active-count').textContent = s.active || 0;
    document.getElementById('stat-active-credits').textContent = (s.activeCredits || 0).toLocaleString() + ' ⚡';
    document.getElementById('stat-redeemed-count').textContent = s.redeemed || 0;
    document.getElementById('stat-revoked-count').textContent = s.revoked || 0;

    // Populate Batch Dropdown
    const batchSelect = document.getElementById('filter-batch-select');
    const prevVal = batchSelect.value;
    let batchOpts = `<option value="all">${en ? 'All batches' : '所有批次 (All Batches)'}</option>`;
    (data.batches || []).forEach(b => {
      const shortId = escapeHtml(String(b.batch_id || '').slice(0, 8));
      const noteText = b.note ? ` (${escapeHtml(b.note)})` : '';
      batchOpts += `<option value="${escapeHtml(b.batch_id)}">${shortId}${noteText} · ${Number(b.code_count || 0)}${en ? '' : '个'}</option>`;
    });
    batchSelect.innerHTML = batchOpts;
    batchSelect.value = prevVal;

    // Batch revoke button visibility
    const revokeBatchBtn = document.getElementById('btn-revoke-batch');
    if (batchSelect.value !== 'all') {
      revokeBatchBtn.style.display = 'inline-flex';
    } else {
      revokeBatchBtn.style.display = 'none';
    }

    // Render Table
    const items = data.items || [];
    let html = '';
    if (items.length === 0) {
      html = `<tr><td colspan="7" style="text-align:center; padding:3rem; color:var(--text-secondary);">${en ? 'No matching codes' : '暂无相关兑换码'}</td></tr>`;
    } else {
      items.forEach(c => {
        const hint = `****-${escapeHtml(c.code_hint)}`;
        const amtStr = Number(c.amount).toLocaleString() + ' ⚡';
        const expStr = c.expires_at ? formatLocalDate(c.expires_at) : document.documentElement?.lang === 'en' ? 'Never' : '永不过期';
        const dateStr = formatLocalDate(c.created_at);

        let statusPill = '';
        if (c.computed_status === 'active') statusPill = `<span class="badge-pill badge-active">${en ? 'Unused' : '未使用'}</span>`;
        else if (c.computed_status === 'redeemed') statusPill = `<span class="badge-pill badge-redeemed">${en ? 'Redeemed' : '已兑换'}</span>`;
        else if (c.computed_status === 'expired') statusPill = `<span class="badge-pill badge-expired">${en ? 'Expired' : '已过期'}</span>`;
        else statusPill = `<span class="badge-pill badge-revoked">${en ? 'Revoked' : '已吊销'}</span>`;

        let userStr = '—';
        if (c.redeemed_username || c.redeemed_email) {
          userStr = `<div style="font-weight:600;">${escapeHtml(c.redeemed_username || 'Unknown')}</div>
                     <span class="admin-meta-text">${escapeHtml(c.redeemed_email || '')}</span>`;
        }

        let timeStr = dateStr;
        if (c.redeemed_at) {
          timeStr = `<span style="color:#60a5fa;">${en ? 'Redeemed' : '兑换:'} ${formatLocalDate(c.redeemed_at)}</span>`;
        } else if (c.revoked_at) {
          timeStr = `<span style="color:#a1a1aa;">${en ? 'Revoked' : '吊销:'} ${formatLocalDate(c.revoked_at)}</span>`;
        }

        let actions = '';
        if (c.computed_status === 'active') {
          actions = `<button class="btn btn-danger-outline btn-sm" data-action="revoke-code" data-id="${escapeHtml(c.code_id)}" data-hint="${escapeHtml(c.code_hint)}" data-amount="${Number(c.amount)}">${en ? 'Revoke' : '吊销'}</button>`;
        } else {
          actions = `<button class="btn btn-outline btn-sm" style="opacity:0.4; cursor:not-allowed;" disabled>${en ? 'Inactive' : '已失效'}</button>`;
        }

        html += `<tr>
          <td><span style="font-family:'JetBrains Mono', monospace; font-weight:600;">${hint}</span></td>
          <td><span style="font-weight:600; color:#818cf8;">${amtStr}</span></td>
          <td>${statusPill}</td>
          <td><span style="font-size:0.83rem;">${expStr}</span></td>
          <td>${userStr}</td>
          <td>
            <div style="font-size:0.82rem;">${escapeHtml(c.note || '—')}</div>
            <span class="admin-meta-text">${timeStr}</span>
          </td>
          <td style="text-align:right;"><div class="action-buttons-wrap">${actions}</div></td>
        </tr>`;
      });
    }
    const codesTbodyEl = document.getElementById('codes-tbody');
    codesTbodyEl.innerHTML = html;
    if (!codesTbodyEl.dataset.delegatedClick) {
      codesTbodyEl.dataset.delegatedClick = '1';
      codesTbodyEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action="revoke-code"]');
        if (btn) revokeSingleCode(btn.dataset.id, btn.dataset.hint, Number(btn.dataset.amount));
      });
    }
  } catch (err) {
    if (requestId !== giftCodeListRequest) return;
    showToast(document.documentElement?.lang === 'en' ? 'Could not load codes. Refresh to retry.' : '兑换码加载失败，请刷新重试。');
  }
}

document.getElementById('codes-prev-page').addEventListener('click', () => {
  currentCodePage = Math.max(1, currentCodePage - 1);
  return loadGiftCodes();
});
document.getElementById('codes-next-page').addEventListener('click', () => {
  currentCodePage += 1;
  return loadGiftCodes();
});

// Filter pills for codes
document.querySelectorAll('#code-filter-pills .filter-pill').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#code-filter-pills .filter-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentCodeFilter = btn.dataset.status;
    currentCodePage = 1;
    loadGiftCodes();
  });
});

document.getElementById('filter-batch-select').addEventListener('change', () => {
  currentCodePage = 1;
  loadGiftCodes();
});

let searchTimer = null;
document.getElementById('filter-search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  currentCodePage = 1;
  giftCodeListRequest += 1;
  searchTimer = setTimeout(loadGiftCodes, 300);
});
document.getElementById('btn-refresh-codes').addEventListener('click', loadGiftCodes);

// Amount presets
document.querySelectorAll('#amount-presets .preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#amount-presets .preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('create-amount-input').value = btn.dataset.amt;
    updateCreateBtnText();
  });
});

document.getElementById('create-amount-input').addEventListener('input', () => {
  document.querySelectorAll('#amount-presets .preset-btn').forEach(b => b.classList.remove('active'));
  updateCreateBtnText();
});

document.getElementById('create-count-input').addEventListener('input', updateCreateBtnText);

function updateCreateBtnText() {
  const cnt = document.getElementById('create-count-input').value || 1;
  const amt = Number(document.getElementById('create-amount-input').value || 0).toLocaleString();
  document.getElementById('btn-submit-create').textContent = tr(`生成 ${cnt} 个 × ${amt} ⚡ 兑换码`, `Generate ${cnt} codes × ${amt} ⚡`);
}

// Expiry radio toggle
document.querySelectorAll('input[name="expiry-type"]').forEach(r => {
  r.addEventListener('change', (e) => {
    const pickerBox = document.getElementById('expiry-time-picker-box');
    if (e.target.value === 'never') {
      pickerBox.style.opacity = '0.35';
      pickerBox.style.pointerEvents = 'none';
    } else {
      pickerBox.style.opacity = '1';
      pickerBox.style.pointerEvents = 'auto';
    }
  });
});

// Quick add days
document.querySelectorAll('#expiry-quick-buttons .preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    setDefaultExpiry(parseInt(btn.dataset.days));
  });
});

// Revoke Single Code
window.revokeSingleCode = async function(id, hint, amount) {
  const ok = await showConfirmModal(
    tr('确认吊销兑换码', 'Revoke gift code?'),
    currentLang === "en" ? `Revoke ****-${hint} (${Number(amount).toLocaleString()} ⚡) immediately? This cannot be undone.` : `确定要吊销卡密 ****-${hint} (${Number(amount).toLocaleString()} ⚡) 吗？吊销后该码立即失效，且不可恢复。`,
    tr('确认吊销', 'Revoke'),
    true
  );
  if (!ok || !ok.confirmed) return;

  try {
    const res = await fetch(`/api/admin/gift-codes/${id}/revoke`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Revoke failed');
    showToast(tr('已成功吊销卡密', 'Code revoked'), 'success');
    loadGiftCodes();
  } catch (err) {
    showToast(adminFailure(err));
  }
};

// Revoke Entire Batch
document.getElementById('btn-revoke-batch').addEventListener('click', async () => {
  const batchSelect = document.getElementById('filter-batch-select');
  const batchId = batchSelect.value;
  if (batchId === 'all') return;

  const res = await showConfirmModal(
    tr('批量吊销卡密', 'Revoke batch?'),
    currentLang === "en" ? `Revoke all unused codes in batch ${batchId.slice(0,8)}? Redeemed codes are unaffected. This cannot be undone.` : `确定要一键吊销批次 [${batchId.slice(0, 8)}] 下所有未使用的兑换码吗？已兑换的码不受影响，已吊销的码不可恢复！`,
    tr('全部吊销', 'Revoke all'),
    true
  );
  if (!res || !res.confirmed) return;

  try {
    const res = await fetch('/api/admin/gift-codes/revoke-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batch_id: batchId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Batch revoke failed');
    showToast(currentLang === "en" ? `Revoked ${data.revokedCount} codes` : `已成功吊销该批次下 ${data.revokedCount} 个卡密`, 'success');
    loadGiftCodes();
  } catch (err) {
    showToast(adminFailure(err));
  }
});

// Create Gift Codes Submit
document.getElementById('create-gift-codes-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btn-submit-create');
  btn.disabled = true;
  btn.textContent = tr('正在批量计算并哈希入库...', 'Generating codes…');

  const amount = Number(document.getElementById('create-amount-input').value);
  const count = Number(document.getElementById('create-count-input').value);
  const note = document.getElementById('create-note-input').value.trim();

  const expiryType = document.querySelector('input[name="expiry-type"]:checked').value;
  let expires_at = null;
  if (expiryType === 'expire') {
    const rawLocal = document.getElementById('create-expiry-input').value;
    if (!rawLocal) {
      showToast(tr('请选择有效期截止时间', 'Select an expiration date.'));
      btn.disabled = false;
      updateCreateBtnText();
      return;
    }
    // Send as ISO string with user's local timezone offset converted to UTC
    expires_at = new Date(rawLocal).toISOString();
  }

  try {
    const res = await fetch('/api/admin/gift-codes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount, count, expires_at, note })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Generation failed');

    // Show Results Modal
    generatedDataForModal = data;
    document.getElementById('result-modal-title').textContent = currentLang === "en" ? `Generated ${data.count} codes (${Number(data.amount).toLocaleString()} ⚡)` : `成功生成 ${data.count} 个兑换码 (${Number(data.amount).toLocaleString()} ⚡)`;
    document.getElementById('result-codes-text').textContent = data.codes.join('\n');
    
    // Disable Close until user copies or downloads
    const closeBtn = document.getElementById('btn-close-result-modal');
    closeBtn.disabled = true;
    closeBtn.style.opacity = '0.5';

    document.getElementById('result-modal-overlay').style.display = 'flex';
    loadGiftCodes();
  } catch (err) {
    showToast(adminFailure(err));
  } finally {
    btn.disabled = false;
    updateCreateBtnText();
  }
});

// Result Modal Copy & Download Handlers
document.getElementById('btn-copy-all-codes').addEventListener('click', async () => {
  if (!generatedDataForModal || !generatedDataForModal.codes) return;
  try {
    await navigator.clipboard.writeText(generatedDataForModal.codes.join('\n'));
  } catch {
    showToast(document.documentElement?.lang === 'en' ? 'Copy failed. Retry or download the CSV.' : '复制失败，请重试或下载 CSV');
    return;
  }
  showToast(document.documentElement?.lang === 'en' ? 'Codes copied to clipboard' : '所有卡密明文已复制到剪贴板', 'success');
  const closeBtn = document.getElementById('btn-close-result-modal');
  closeBtn.disabled = false;
  closeBtn.style.opacity = '1';
});

document.getElementById('btn-download-csv').addEventListener('click', () => {
  if (!generatedDataForModal || !generatedDataForModal.codes) return;
  const d = generatedDataForModal;
  let csv = 'Code,Amount,Expires_At,Batch_ID,Note\r\n';
  d.codes.forEach(c => {
    csv += `"${escapeCsv(c)}",${d.amount},"${escapeCsv(d.expires_at || 'Never')}","${escapeCsv(d.batch_id)}","${escapeCsv(d.note || '')}"\r\n`;
  });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `gift_codes_${d.batch_id.slice(0, 8)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast(tr('CSV 文件已开始下载', 'CSV download started'), 'success');
  const closeBtn = document.getElementById('btn-close-result-modal');
  closeBtn.disabled = false;
  closeBtn.style.opacity = '1';
});

document.getElementById('btn-close-result-modal').addEventListener('click', () => {
  document.getElementById('result-modal-overlay').style.display = 'none';
  generatedDataForModal = null;
});

// ----------------- Admin Auth -----------------
document.getElementById('btn-login').addEventListener('click', async () => {
  const pwd = document.getElementById('admin-password').value;
  if (!pwd) {
    showToast(tr('请输入管理员密码', 'Enter the administrator password.'));
    return;
  }
  const btn = document.getElementById('btn-login');
  btn.disabled = true;
  btn.textContent = tr('验证中...', 'Signing in…');
  
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(tr('登录成功', 'Signed in'), 'success');
      document.getElementById('login-section').style.display = 'none';
      document.getElementById('admin-section').style.display = 'flex';
      switchTab(currentTab);
    } else {
      showToast(res.status === 429 ? tr('尝试次数过多，请稍后重试。', 'Too many attempts. Try again later.') :
        res.status === 401 ? tr('管理员密码不正确。', 'Incorrect password.') : tr('登录失败，请稍后重试。', 'Sign-in failed. Try again later.'), 'error');
    }
  } catch (err) {
    showToast(tr('网络请求错误', 'Network error. Try again.'));
  } finally {
    btn.disabled = false;
    btn.textContent = tr('登录', 'Sign in');
  }
});

document.getElementById('admin-password').addEventListener('keypress', (e) => {
  if (e.key === 'Enter') document.getElementById('btn-login').click();
});

document.getElementById('btn-logout').addEventListener('click', async () => {
  const button = document.getElementById('btn-logout');
  button.disabled = true;
  try {
    const res = await fetch('/api/admin/logout', { method: 'POST' });
    if (!res.ok) throw new Error('Logout failed');
    document.getElementById('login-section').style.display = 'flex';
    document.getElementById('admin-section').style.display = 'none';
    document.getElementById('admin-password').value = '';
  } catch {
    showToast(document.documentElement?.lang === 'en' ? 'Sign-out failed. Try again.' : '退出失败，请重试');
  } finally {
    button.disabled = false;
  }
});


// ----------------- Notification Console -----------------
// Radio toggle target user field
document.querySelectorAll('input[name="notif-target"]').forEach(r => {
  r.addEventListener('change', (e) => {
    document.getElementById('target-user-wrap').style.display = e.target.value === 'user' ? 'block' : 'none';
  });
});

async function loadAdminNotifications() {
  const current = beginListRead('notifs-tbody');
  try {
    const res = await fetch('/api/admin/notifications');
    if (!current()) return;
    const items = await readAdminList(res, 'items', current);
    if (!current()) return;
    let html = '';
    if (items.length === 0) {
      html = `<tr><td colspan="6" style="text-align:center; padding:32px; color:var(--text-secondary);">${tr('暂无推送历史 (No notification history)', 'No notifications sent')}</td></tr>`;
    } else {
      items.forEach(n => {
        const isAll = !n.user_id;
        const targetBadge = isAll 
          ? `<span class="badge-pill badge-approved">${tr('全员广播', 'Everyone')}</span>`
          : `<span class="badge-pill" style="background:rgba(99,102,241,0.15); color:#818cf8;">${escapeHtml(n.target_email || n.user_id.slice(0,8))}</span>`;
        
        const priorityBadge = n.priority === 'urgent'
          ? `<span class="badge-pill badge-rejected">${tr('紧急', 'Urgent')}</span>`
          : `<span class="badge-pill" style="background:rgba(255,255,255,0.06); color:#cbd5e1;">${tr('普通', 'Normal')}</span>`;

        const timeStr = formatLocalDate(n.created_at);
        const titleDisplay = escapeHtml(n.title_zh) + (n.title_en ? ` <span style="color:var(--text-secondary); font-size:0.75rem;">(${escapeHtml(n.title_en)})</span>` : '');

        html += `<tr>
          <td style="font-family:'JetBrains Mono',monospace; font-size:0.82rem;">${timeStr}</td>
          <td>${targetBadge}</td>
          <td>${priorityBadge}</td>
          <td style="font-weight:500;">${titleDisplay}</td>
          <td style="font-size:0.82rem; color:var(--text-secondary); max-width:280px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(n.content_zh)}">${escapeHtml(n.content_zh)}</td>
          <td style="text-align:right;">
            <button class="btn btn-danger-outline btn-sm" data-action="revoke-notif" data-id="${escapeHtml(n.notification_id)}">${tr('撤回', 'Withdraw')}</button>
          </td>
        </tr>`;
      });
    }
    const notifsTbodyEl = document.getElementById('notifs-tbody');
    notifsTbodyEl.innerHTML = html;
    if (!notifsTbodyEl.dataset.delegatedClick) {
      notifsTbodyEl.dataset.delegatedClick = '1';
      notifsTbodyEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action="revoke-notif"]');
        if (btn) revokeNotification(btn.dataset.id);
      });
    }
  } catch (err) {
    if (current()) showListState('notifs-tbody', true);
  }
}

document.getElementById('btn-refresh-notifs').addEventListener('click', loadAdminNotifications);

window.revokeNotification = async function(id) {
  const res = await showConfirmModal(tr('确认撤回', 'Withdraw notification?'), tr('确定要撤回该推送消息吗？撤回后所有用户的消息列表中将不再显示该内容。', 'This notification will disappear from all recipients’ lists. Withdraw it?'), tr('撤回', 'Withdraw'), true);
  if (!res || !res.confirmed) return;

  try {
    const fetchRes = await fetch(`/api/admin/notifications/${id}`, { method: 'DELETE' });
    if (!fetchRes.ok) throw new Error('Revoke failed');
    showToast(tr('消息已成功撤回', 'Notification withdrawn'), 'success');
    loadAdminNotifications();
  } catch (err) {
    showToast(adminFailure(err));
  }
};

document.getElementById('admin-send-notif-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btn-submit-notif');
  btn.disabled = true;
  btn.textContent = tr('正在发送...', 'Sending…');

  const target = document.querySelector('input[name="notif-target"]:checked').value;
  const targetUser = document.getElementById('notif-target-user').value.trim();
  const priority = document.querySelector('input[name="notif-priority"]:checked').value;
  const category = document.getElementById('notif-category').value;
  const titleZh = document.getElementById('notif-title-zh').value.trim();
  const titleEn = document.getElementById('notif-title-en').value.trim();
  const contentZh = document.getElementById('notif-content-zh').value.trim();
  const contentEn = document.getElementById('notif-content-en').value.trim();
  const actionRoute = document.getElementById('notif-action-route').value;

  let actionType = 'none';
  let actionPayload = undefined;
  if (actionRoute === 'models') {
    actionType = 'route';
    actionPayload = JSON.stringify({ modal: 'settings', tab: 'models' });
  } else if (actionRoute === 'billing') {
    actionType = 'route';
    actionPayload = JSON.stringify({ modal: 'settings', tab: 'billing' });
  } else if (actionRoute === 'recharge') {
    actionType = 'route';
    actionPayload = JSON.stringify({ modal: 'recharge' });
  }

  try {
    const res = await fetch('/api/admin/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target,
        targetUser: target === 'user' ? targetUser : undefined,
        priority,
        category,
        titleZh,
        titleEn,
        contentZh,
        contentEn,
        actionType,
        actionPayload
      })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to send notification');

    showToast(tr('消息推送成功！', 'Notification sent'), 'success');
    document.getElementById('admin-send-notif-form').reset();
    document.getElementById('target-user-wrap').style.display = 'none';
    loadAdminNotifications();
  } catch (err) {
    showToast(adminFailure(err));
  } finally {
    btn.disabled = false;
    btn.textContent = tr('🚀 立即推送', 'Send now');
  }
});

// Mobile sidebar toggle & backdrop dismissal
const sidebarToggle = document.getElementById('admin-sidebar-toggle');
const sidebarEl = document.querySelector('.admin-sidebar');
const sidebarBackdrop = document.getElementById('admin-sidebar-backdrop');
if (sidebarToggle && sidebarEl) {
  sidebarToggle.addEventListener('click', () => {
    sidebarEl.classList.toggle('sidebar-open');
  });
}
if (sidebarBackdrop && sidebarEl) {
  sidebarBackdrop.addEventListener('click', () => {
    sidebarEl.classList.remove('sidebar-open');
  });
}
document.querySelectorAll('.nav-item').forEach(item => {
  item.addEventListener('click', () => {
    if (window.innerWidth <= 1024 && sidebarEl) {
      sidebarEl.classList.remove('sidebar-open');
    }
  });
});

// Global ESC key listener to close modals
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const modals = document.querySelectorAll('.admin-modal-overlay');
    modals.forEach(m => {
      if (m.style.display === 'flex' && m.id !== 'result-modal-overlay') {
        m.style.display = 'none';
      }
    });
  }
});

// Backdrop click listener to close modals
document.querySelectorAll('.admin-modal-overlay').forEach(overlay => {
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && overlay.id !== 'result-modal-overlay') {
      overlay.style.display = 'none';
    }
  });
});

// Initial load
switchTab(currentTab);
