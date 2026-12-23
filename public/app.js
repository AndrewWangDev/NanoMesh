/* public/app.js */
import { 
  t, setLocale, getLocale, 
  getCompactRoleName, getCompactModelName, 
  getCompactIntentName, getCompactArbitrationText, formatMeasuredDuration
} from './i18n.js?v=20261223-ui1';
import { createWorkspaceView } from './workspace-view.js?v=20261223-ui1';
import {
  buildDagEdgeModel,
  projectDagEdgesToVisible,
  formatEdgeLabelSummary,
  formatEdgeTooltipSummary,
  computeEdgeLabelPlacement
} from './dag-edges.js?v=20261223-ui1';
import {
  isHistoryRoundFailed,
  createSessionHistoryCache,
  mergeRoundsIntoHistoryCache,
  resolveCommitHistoryRuns,
  resolveAssetOriginCommit
} from './history-dag.js?v=20261223-ui1';
import {
  computeSessionAssetPrefixes,
  resolveAuthorizedAssetUrl,
  buildSessionAssetCatalog,
  computeSurfaceAssetHits,
  collectNodeAssetSummary
} from './asset-inspector.js?v=20261223-ui1';

function localToast(message, type = 'error') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

function readPreference(key) {
  try { return localStorage.getItem(key); }
  catch (error) { console.warn('Preference unavailable', error); return null; }
}
function savePreference(key, value) {
  try { localStorage.setItem(key, value); }
  catch (error) { console.warn('Preference not saved', error); }
}
let volatileHistory = null;
let user = null;
let selectedFiles = [];
const MAX_FILES = 5;

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const size = bytes / Math.pow(1024, i);
  return `${size.toFixed(size < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

// --- Secure Markdown Sanitization Pipeline (DOMPurify + marked) ---
let markdownPurifyHookInstalled = false;
function getValidAppOrigin() {
  try {
    const origin = window.location && window.location.origin;
    if (!origin || origin === 'null') return null;
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isSafeLocalOrInlineImageSrc(rawSrc) {
  if (!rawSrc || typeof rawSrc !== 'string') return false;
  const trimmed = rawSrc.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return true;
  }
  const baseOrigin = getValidAppOrigin();
  if (!baseOrigin) return false;
  if (/^blob:/i.test(trimmed)) {
    try {
      const parsedBlob = new URL(trimmed);
      return parsedBlob.protocol === 'blob:' && parsedBlob.origin === baseOrigin;
    } catch {
      return false;
    }
  }
  // Always resolve through WHATWG URL parser against the app origin (never shortcut startsWith('/'),
  // which would mishandle backslash-prefixed scheme-relative URLs like /\evil.com/pixel.png).
  try {
    const parsed = new URL(trimmed, baseOrigin);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.origin === baseOrigin
    );
  } catch {
    return false;
  }
}

function ensureMarkdownPurifyHooks() {
  if (markdownPurifyHookInstalled || !window.DOMPurify || typeof window.DOMPurify.addHook !== 'function') {
    return;
  }
  markdownPurifyHookInstalled = true;
  window.DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!node || !node.tagName) return;
    // Strip inline styles unconditionally on untrusted Markdown nodes so CSS url()/image-set()/escaped
    // directives cannot auto-load external network resources.
    if (typeof node.removeAttribute === 'function') {
      node.removeAttribute('style');
    }
    const tag = node.tagName.toUpperCase();
    if (tag === 'IMG') {
      node.removeAttribute('srcset');
      node.removeAttribute('imagesrcset');
      const src = node.getAttribute('src') || '';
      if (!isSafeLocalOrInlineImageSrc(src)) {
        const altText = (node.getAttribute('alt') || '').trim();
        let safeHref = null;
        try {
          // Only upgrade explicit absolute http(s) URLs to clickable links; remove protocol-relative (//) or backslash (/\...) URLs outright.
          const parsed = new URL(src.trim());
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            safeHref = parsed.href;
          }
        } catch {}
        if (safeHref && node.parentNode) {
          const link = document.createElement('a');
          link.setAttribute('href', safeHref);
          link.setAttribute('target', '_blank');
          link.setAttribute('rel', 'noopener noreferrer');
          link.textContent = altText ? `[Image: ${altText}]` : `[External Image]`;
          node.parentNode.replaceChild(link, node);
        } else {
          node.removeAttribute('src');
          if (node.parentNode) node.parentNode.removeChild(node);
        }
      }
    }
  });
}

function safeRenderMarkdown(rawText) {
  if (!rawText) return '';
  let html = '';
  if (window.marked && typeof window.marked.parse === 'function') {
    try {
      html = window.marked.parse(rawText);
    } catch (e) {
      html = `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(rawText)}</pre>`;
    }
  } else {
    html = `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(rawText)}</pre>`;
  }

  // Sanitize with DOMPurify if present to eliminate XSS and external auto-loaded media/CSS exfiltration
  if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
    ensureMarkdownPurifyHooks();
    return window.DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'rel'],
      FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'picture', 'source', 'video', 'audio'],
      FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'srcset', 'imagesrcset', 'poster', 'background']
    });
  }

  // Fail-Closed: Never output unverified marked HTML if DOMPurify is unavailable
  console.warn('[Security] DOMPurify unavailable. Failing closed to escaped plain text.');
  return `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(rawText)}</pre>`;
}
window.safeRenderMarkdown = safeRenderMarkdown;
window.renderMarkdownToHtml = safeRenderMarkdown;

const sharedModalState = {
  isOpen: false,
  showCancel: true,
  previousFocusEl: null,
  returnFocusTarget: null,
  onCancel: null,
  actionInvoked: false
};

function isElementFocusableInModal(el) {
  if (!el || el.disabled || el.hidden) return false;
  if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
  if (el.style && el.style.display === 'none') return false;
  if (typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(el);
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
  }
  return true;
}

function getSharedModalFocusables() {
  const modalBox = document.querySelector('#modal-overlay .modal');
  if (!modalBox || typeof modalBox.querySelectorAll !== 'function') return [];
  const selector = 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.from(modalBox.querySelectorAll(selector)).filter(isElementFocusableInModal);
}

function resolveSharedModalReturnFocus(meta, fallbackEl) {
  const drawer = document.getElementById('history-drawer');
  const drawerOpen = Boolean(drawer && drawer.classList.contains('open') && !drawer.inert);
  if (meta?.kind === 'history-card' && drawerOpen) {
    if (meta.accountId && meta.accountId === window.historyAccountId && meta.sessionId) {
      const cards = Array.from(drawer.querySelectorAll('.history-trace-card'));
      const matchedCard = cards.find(c => c.dataset.sessionId === meta.sessionId);
      if (matchedCard) {
        const preferred = meta.control === 'open'
          ? matchedCard.querySelector('.trace-open-btn')
          : matchedCard.querySelector('.trace-more-btn');
        if (preferred && !preferred.disabled) return preferred;
        const alt = matchedCard.querySelector('.trace-open-btn');
        if (alt && !alt.disabled) return alt;
      }
      const nextIdx = Math.min(Number(meta.fallbackIndex) || 0, Math.max(0, cards.length - 1));
      const adjacentCard = cards[nextIdx] || cards[0];
      const adjacentBtn = adjacentCard?.querySelector('.trace-open-btn:not([disabled])') || adjacentCard?.querySelector('.trace-more-btn:not([disabled])');
      if (adjacentBtn) return adjacentBtn;
    }
    return document.getElementById('history-drawer-close') || document.getElementById('history-drawer-toggle');
  }
  if (
    fallbackEl &&
    fallbackEl.isConnected &&
    !fallbackEl.disabled &&
    (!fallbackEl.closest || !fallbackEl.closest('[inert]'))
  ) {
    return fallbackEl;
  }
  if (drawerOpen) {
    return document.getElementById('history-drawer-close') || document.getElementById('history-drawer-toggle');
  }
  return document.getElementById('history-drawer-toggle') || null;
}

window.isSharedModalOpen = function() {
  const overlay = document.getElementById('modal-overlay');
  return Boolean(sharedModalState.isOpen || overlay?.classList.contains('active'));
};

window.showModal = function(title, body, primaryText = null, primaryAction = null, showCancel = true, options = null) {
  const overlay = document.getElementById('modal-overlay');
  if (!overlay) return;
  const previousFocusEl = sharedModalState.isOpen ? sharedModalState.previousFocusEl : document.activeElement;
  sharedModalState.isOpen = true;
  sharedModalState.showCancel = Boolean(showCancel);
  sharedModalState.previousFocusEl = previousFocusEl;
  sharedModalState.returnFocusTarget = options?.returnFocusTarget || null;
  sharedModalState.onCancel = typeof options?.onCancel === 'function' ? options.onCancel : null;
  sharedModalState.actionInvoked = false;

  const titleEl = document.getElementById('modal-title');
  if (titleEl) {
    titleEl.innerHTML = `
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="${options?.danger ? '#ef4444' : 'var(--accent-color)'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="16" x2="12" y2="12"></line>
        <line x1="12" y1="8" x2="12.01" y2="8"></line>
      </svg>
      <span>${escapeHtml(title)}</span>
    `;
  }
  const bodyEl = document.getElementById('modal-body');
  if (bodyEl) bodyEl.innerHTML = body;

  const primaryBtn = document.getElementById('modal-primary-btn');
  if (primaryBtn) {
    primaryBtn.textContent = primaryText || t('common.gotIt');
    primaryBtn.classList.toggle('btn-danger', Boolean(options?.danger));
    primaryBtn.classList.toggle('btn-primary', !options?.danger);
    primaryBtn.onclick = (ev) => {
      if (ev) ev.stopPropagation();
      if (sharedModalState.actionInvoked) return;
      sharedModalState.actionInvoked = true;
      if (primaryAction) {
        try {
          const result = primaryAction();
          if (result && typeof result.then === 'function') {
            result.finally(() => {
              if (sharedModalState.isOpen) sharedModalState.actionInvoked = false;
            });
          } else if (sharedModalState.isOpen) {
            sharedModalState.actionInvoked = false;
          }
        } catch (err) {
          if (sharedModalState.isOpen) sharedModalState.actionInvoked = false;
          throw err;
        }
      } else {
        window.hideModal({ reason: 'primary' });
      }
    };
  }

  const cancelBtn = document.getElementById('modal-cancel-btn') || document.querySelector('#modal-footer .btn-outline');
  if (cancelBtn) {
    cancelBtn.style.display = showCancel ? 'inline-block' : 'none';
    cancelBtn.textContent = options?.cancelText || t('common.cancel');
    cancelBtn.onclick = (ev) => {
      if (ev) ev.stopPropagation();
      window.hideModal({ reason: 'cancel' });
    };
  }

  overlay.style.visibility = 'visible';
  overlay.classList.add('active');
  overlay.setAttribute('aria-hidden', 'false');
  void overlay.offsetHeight;

  const modalBox = overlay.querySelector('.modal');
  const bodyInput = bodyEl?.querySelector('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])');
  let initialFocus = null;
  if (options?.danger && showCancel && cancelBtn && cancelBtn.style.display !== 'none') {
    initialFocus = cancelBtn;
  } else if (bodyInput && isElementFocusableInModal(bodyInput)) {
    initialFocus = bodyInput;
  } else if (primaryBtn && isElementFocusableInModal(primaryBtn)) {
    initialFocus = primaryBtn;
  } else {
    initialFocus = getSharedModalFocusables()[0] || modalBox;
  }
  if (initialFocus && typeof initialFocus.focus === 'function') {
    initialFocus.focus();
    setTimeout(() => {
      if (sharedModalState.isOpen && !overlay.contains(document.activeElement)) {
        initialFocus.focus();
      }
    }, 0);
  }
};

window.hideModal = function(hideOptions = null) {
  const overlay = document.getElementById('modal-overlay');
  const wasOpen = sharedModalState.isOpen || Boolean(overlay?.classList.contains('active'));
  const onCancel = sharedModalState.onCancel;
  const returnMeta = sharedModalState.returnFocusTarget;
  const prevEl = sharedModalState.previousFocusEl;

  sharedModalState.isOpen = false;
  sharedModalState.onCancel = null;
  sharedModalState.returnFocusTarget = null;
  sharedModalState.previousFocusEl = null;
  sharedModalState.actionInvoked = false;

  if (overlay) {
    overlay.classList.remove('active');
    overlay.style.visibility = '';
    overlay.setAttribute('aria-hidden', 'true');
  }
  const primaryBtn = document.getElementById('modal-primary-btn');
  if (primaryBtn) {
    primaryBtn.classList.remove('btn-danger');
    primaryBtn.classList.add('btn-primary');
    primaryBtn.onclick = null;
  }

  if (wasOpen && (hideOptions?.reason === 'cancel' || hideOptions?.reason === 'escape') && typeof onCancel === 'function') {
    onCancel();
  }
  if (wasOpen && hideOptions?.restoreFocus !== false) {
    const target = resolveSharedModalReturnFocus(returnMeta, prevEl);
    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }
};

document.addEventListener('click', (e) => {
  const overlay = document.getElementById('modal-overlay');
  if (!overlay || !overlay.classList.contains('active')) return;
  if (e.target === overlay) {
    e.stopPropagation();
    if (sharedModalState.showCancel) {
      window.hideModal({ reason: 'cancel' });
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (!window.isSharedModalOpen()) return;
  if (e.key === 'Tab') {
    const focusables = getSharedModalFocusables();
    const modalBox = document.querySelector('#modal-overlay .modal');
    if (focusables.length === 0) {
      e.preventDefault();
      modalBox?.focus?.();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!modalBox?.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && (active === first || active === modalBox)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }
});

window.cachedOAuthBindings = [];

function setupBindButton(provider, currentBindings) {
  const btn = document.getElementById(`bind-${provider}-btn`);
  if (!btn) return;
  const isBound = Array.isArray(currentBindings) && currentBindings.includes(provider);
  
  const isEn = getLocale() === 'en';
  if (isBound) {
    btn.setAttribute('data-i18n', 'settings.account.unbind');
    btn.textContent = isEn ? 'Unlink' : '解绑';
    btn.className = 'oauth-btn-text unbind';
    btn.onclick = () => {
      window.showModal(
        isEn ? 'Confirm Unlink' : '确认解绑',
        `<p style="margin-bottom: 1rem; color: var(--text-secondary);">${isEn ? `Are you sure you want to unlink ${provider}? You may no longer be able to log in with this account.` : `您确定要解绑 ${provider} 吗？解绑后您可能无法通过该渠道登录。`}</p>`,
        isEn ? 'Unlink' : '确认解绑',
        async () => {
          window.hideModal();
          try {
            const res = await fetch(`/api/auth/oauth/${provider}`, { method: 'DELETE' });
            const data = await res.json();
            if (res.ok) {
              await window.refreshOAuthBindings();
            } else {
              setTimeout(() => {
                const errStr = data.error === 'Cannot unbind last login method without a password.' ? t('error.cannotUnbind') : (data.error || t('error.unbindFailed'));
                window.showModal(t('error.unbindFailedTitle'), `<p style="color: var(--error-color)">${escapeHtml(errStr)}</p>`, null, null, false);
              }, 300);
            }
          } catch (e) {
            setTimeout(() => {
              window.showModal(t('error.unbindFailedTitle'), `<p style="color: var(--error-color)">${t('error.unbindFailed')}</p>`, null, null, false);
            }, 300);
          }
        }
      );
    };
  } else {
    btn.setAttribute('data-i18n', 'settings.account.bind');
    btn.textContent = isEn ? 'Link' : '绑定';
    btn.className = 'oauth-btn-text bind';
    btn.onclick = () => {
      window.location.href = `/api/auth/${provider}?action=bind`;
    };
  }
}

let oauthBindingsReqSeq = 0;

function getCurrentBindingsAccountId() {
  if (typeof window.historyAccountId !== 'undefined') return window.historyAccountId || null;
  return window.currentUser?.user_id || null;
}

window.refreshOAuthBindings = async function() {
  const reqAccountId = getCurrentBindingsAccountId();
  if (!reqAccountId) return;
  const reqSeq = ++oauthBindingsReqSeq;
  try {
    const bindRes = await fetch('/api/user/bindings');
    if (reqSeq !== oauthBindingsReqSeq) return;
    if (getCurrentBindingsAccountId() !== reqAccountId) return;
    if (bindRes.ok) {
      const data = await bindRes.json();
      if (reqSeq !== oauthBindingsReqSeq) return;
      if (getCurrentBindingsAccountId() !== reqAccountId) return;
      window.cachedOAuthBindings = Array.isArray(data.bindings) ? data.bindings : [];
      setupBindButton('github', window.cachedOAuthBindings);
      setupBindButton('google', window.cachedOAuthBindings);
    }
  } catch (e) {
    console.warn('Failed to fetch bindings', e);
  }
};

// --- Passkey (WebAuthn) Management ---
function bufferToBase64Url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBuffer(base64url) {
  const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function getDefaultDeviceName() {
  const isEn = (readPreference('nanomesh-lang') || (window.i18n ? window.i18n.getLocale() : 'zh')) === 'en';
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return isEn ? 'Apple Device' : '苹果设备';
  if (/Mac OS X/.test(ua)) return isEn ? 'MacBook / Mac' : 'Mac 设备';
  if (/Windows/.test(ua)) return 'Windows Hello';
  if (/Android/.test(ua)) return isEn ? 'Android Device' : '安卓设备';
  if (/Linux/.test(ua)) return isEn ? 'Linux Device' : 'Linux 设备';
  return isEn ? 'Passkey' : '通行密钥';
}

function promptPasskeyName(defaultName) {
  return new Promise((resolve) => {
    const isEn = (readPreference('nanomesh-lang') || (window.i18n ? window.i18n.getLocale() : 'zh')) === 'en';
    const title = isEn ? 'Name Your Passkey' : '设置密钥名称';
    const desc = isEn 
      ? 'Set a recognizable name for this device before registering:' 
      : '请在验证前为该通行密钥设置一个便于识别的备注名称：';
    const inputLabel = isEn ? 'Device Name' : '设备名称';
    const placeholder = isEn ? 'e.g. MacBook Touch ID, Windows Hello' : '例如：MacBook 指纹、Windows Hello';
    const confirmText = isEn ? 'Continue & Verify' : '下一步 · 验证硬件';
    const cancelText = isEn ? 'Cancel' : '取消';

    const bodyHtml = `
      <div style="margin: 0.25rem 0;">
        <p style="font-size: 0.85rem; color: var(--text-secondary); line-height: 1.5; margin-bottom: 0.85rem;">
          ${desc}
        </p>
        <div style="display: flex; flex-direction: column; gap: 0.4rem;">
          <label style="font-size: 0.75rem; font-weight: 600; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.05em;">${inputLabel}</label>
          <input type="text" id="modal-passkey-name-input" class="input-field" 
            value="${(defaultName || '').replace(/"/g, '&quot;')}" 
            placeholder="${placeholder}" 
            style="width: 100%; box-sizing: border-box; padding: 0.65rem 0.85rem; border-radius: 8px; font-size: 0.9rem;"
            maxlength="40"
          />
        </div>
      </div>
    `;

    window.showModal(
      title,
      bodyHtml,
      confirmText,
      () => {
        const input = document.getElementById('modal-passkey-name-input');
        const val = input ? input.value.trim() : '';
        window.hideModal();
        resolve(val || defaultName);
      },
      true,
      {
        cancelText,
        onCancel: () => resolve(null)
      }
    );

    setTimeout(() => {
      const input = document.getElementById('modal-passkey-name-input');
      if (input) {
        input.focus();
        input.select();
        input.onkeydown = (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const primaryBtn = document.getElementById('modal-primary-btn');
            if (primaryBtn) primaryBtn.click();
          }
        };
      }
    }, 60);
  });
}

function confirmPasskeyDelete(deviceName) {
  return new Promise((resolve) => {
    const isEn = (readPreference('nanomesh-lang') || (window.i18n ? window.i18n.getLocale() : 'zh')) === 'en';
    const title = isEn ? 'Delete Passkey' : '删除通行密钥';
    const safeName = escapeHtml(deviceName || (isEn ? 'Passkey' : '通行密钥'));
    const bodyHtml = `
      <p style="color: var(--text-secondary); font-size: 0.875rem; line-height: 1.5; margin: 0.25rem 0;">
        ${isEn 
          ? `Are you sure you want to delete passkey <strong>${safeName}</strong>? You will no longer be able to use this device to sign in.` 
          : `确定要删除通行密钥 <strong>${safeName}</strong> 吗？删除后将无法使用该设备进行免密登录。`}
      </p>
    `;

    window.showModal(
      title,
      bodyHtml,
      isEn ? 'Delete' : '确认删除',
      () => {
        window.hideModal();
        resolve(true);
      },
      true,
      {
        danger: true,
        cancelText: isEn ? 'Cancel' : '取消',
        onCancel: () => resolve(false)
      }
    );
  });
}

let passkeysReqSeq = 0;

window.refreshPasskeys = async function() {
  const container = document.getElementById('passkey-list-container');
  if (!container) return;
  const reqAccountId = getCurrentBindingsAccountId();
  if (!reqAccountId) return;
  const reqSeq = ++passkeysReqSeq;

  const isEn = (readPreference('nanomesh-lang') || (window.i18n ? window.i18n.getLocale() : 'zh')) === 'en';
  const emptyText = isEn ? 'No passkeys registered yet. Click the button above to add one.' : '暂未绑定通行密钥，点击右上角添加';
  const addedLabel = isEn ? 'Added' : '添加于';
  const lastUsedLabel = isEn ? 'Last used' : '最后使用';
  const defaultName = isEn ? 'My Passkey' : '我的通行密钥';
  const deleteTitle = isEn ? 'Delete Passkey' : '删除密钥';

  try {
    const res = await fetch('/api/auth/passkey/list');
    if (reqSeq !== passkeysReqSeq || getCurrentBindingsAccountId() !== reqAccountId) return;
    if (!res.ok) {
      container.innerHTML = `<div class="passkey-empty" style="text-align: center; padding: 1.25rem 0; color: var(--text-secondary); font-size: 0.85rem;">${emptyText}</div>`;
      return;
    }
    const data = await res.json();
    if (reqSeq !== passkeysReqSeq || getCurrentBindingsAccountId() !== reqAccountId) return;
    const passkeys = Array.isArray(data.passkeys) ? data.passkeys : [];

    if (passkeys.length === 0) {
      container.innerHTML = `<div class="passkey-empty" style="text-align: center; padding: 1.25rem 0; color: var(--text-secondary); font-size: 0.85rem;">${emptyText}</div>`;
      return;
    }

    container.innerHTML = passkeys.map(pk => {
      const addedDate = pk.created_at ? pk.created_at.split(' ')[0] : '-';
      const lastUsedDate = pk.last_used_at ? pk.last_used_at.split(' ')[0] : '-';
      const safeName = escapeHtml(pk.device_name || defaultName);
      return `
        <div class="passkey-item">
          <div class="passkey-item-left">
            <div class="passkey-item-icon">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="7.5" cy="15.5" r="4.5"></circle>
                <path d="m21 2-9.6 9.6"></path>
                <path d="m15.5 7.5 3 3"></path>
              </svg>
            </div>
            <div class="passkey-item-info">
              <div class="passkey-item-name">${safeName}</div>
              <div class="passkey-item-meta">${addedLabel} ${addedDate} · ${lastUsedLabel} ${lastUsedDate}</div>
            </div>
          </div>
          <button class="passkey-btn-delete" data-id="${escapeHtml(pk.credential_id)}" data-name="${safeName}" title="${escapeHtml(deleteTitle)}">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
          </button>
        </div>
      `;
    }).join('');

    // Bind delete buttons using custom modal
    container.querySelectorAll('.passkey-btn-delete').forEach(btn => {
      btn.addEventListener('click', async () => {
        const credId = btn.getAttribute('data-id');
        const deviceName = btn.getAttribute('data-name');
        if (!credId) return;

        const confirmed = await confirmPasskeyDelete(deviceName);
        if (!confirmed) return;

        btn.disabled = true;
        btn.style.opacity = '0.5';

        try {
          const delRes = await fetch(`/api/auth/passkey/${encodeURIComponent(credId)}`, {
            method: 'DELETE'
          });
          const delData = await delRes.json().catch(() => ({}));

          if (delRes.ok) {
            localToast(isEn ? 'Passkey deleted' : '通行密钥已删除', 'success');
            await window.refreshPasskeys();
          } else {
            localToast(t(delData.error || 'error.deleteFailed'));
            btn.disabled = false;
            btn.style.opacity = '1';
          }
        } catch (err) {
          localToast(t('error.networkError'));
          btn.disabled = false;
          btn.style.opacity = '1';
        }
      });
    });
  } catch (err) {
    console.error('Failed to load passkeys:', err);
    container.innerHTML = `<div class="passkey-empty" style="text-align: center; padding: 1.25rem 0; color: var(--text-secondary); font-size: 0.85rem;">${emptyText}</div>`;
  }
};

window.handleAddPasskey = async function() {
  const isEn = (readPreference('nanomesh-lang') || (window.i18n ? window.i18n.getLocale() : 'zh')) === 'en';

  if (!window.PublicKeyCredential) {
    localToast(t('auth.passkeyUnsupported'));
    return;
  }

  // 1. Show custom modal for device name FIRST (no native prompt!)
  const chosenName = await promptPasskeyName(getDefaultDeviceName());
  if (chosenName === null) {
    // User cancelled modal
    return;
  }

  const addBtn = document.getElementById('btn-add-passkey');
  const originalHtml = addBtn ? addBtn.innerHTML : '';
  if (addBtn) {
    addBtn.disabled = true;
    addBtn.style.opacity = '0.6';
  }

  try {
    const optRes = await fetch('/api/auth/passkey/register/options', { method: 'POST' });
    if (!optRes.ok) {
      const err = await optRes.json().catch(() => ({}));
      localToast(t(err.error || 'error.networkError'));
      return;
    }

    const options = await optRes.json();
    options.challenge = base64UrlToBuffer(options.challenge);
    options.user.id = base64UrlToBuffer(options.user.id);
    if (options.excludeCredentials) {
      options.excludeCredentials = options.excludeCredentials.map(c => ({
        ...c,
        id: base64UrlToBuffer(c.id)
      }));
    }

    localToast(isEn ? 'Please complete biometric or key touch...' : '请在弹出的系统对话框中验证指纹或安全密钥...', 'info');

    const credential = await navigator.credentials.create({ publicKey: options });
    if (!credential) {
      localToast(t('auth.passkeyCancelled'));
      return;
    }

    const verifyPayload = {
      id: credential.id,
      rawId: bufferToBase64Url(credential.rawId),
      type: credential.type,
      deviceName: chosenName.trim(),
      response: {
        clientDataJSON: bufferToBase64Url(credential.response.clientDataJSON),
        attestationObject: bufferToBase64Url(credential.response.attestationObject),
        publicKey: credential.response.getPublicKey ? bufferToBase64Url(credential.response.getPublicKey()) : null,
        publicKeyAlgorithm: credential.response.getPublicKeyAlgorithm ? credential.response.getPublicKeyAlgorithm() : -7,
        transports: credential.response.getTransports ? credential.response.getTransports() : ['internal']
      }
    };

    const verifyRes = await fetch('/api/auth/passkey/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(verifyPayload)
    });

    if (verifyRes.ok) {
      localToast(isEn ? 'Passkey registered successfully' : '通行密钥已成功添加', 'success');
      await window.refreshPasskeys();
    } else {
      const err = await verifyRes.json().catch(() => ({}));
      localToast(t(err.error || 'error.networkError'));
    }
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
      localToast(t('auth.passkeyCancelled'));
    } else {
      console.error('[Passkey] Registration error:', err);
      localToast(t('error.networkError'));
    }
  } finally {
    if (addBtn) {
      addBtn.disabled = false;
      addBtn.style.opacity = '1';
      if (originalHtml) addBtn.innerHTML = originalHtml;
    }
  }
};

// Global settings modal opener hoisted to top-level to prevent race conditions during early URL hash navigation
window.openSettingsModal = function(tabName = 'account') {
  const overlay = document.getElementById('settings-modal-overlay');
  if (!overlay) return;
  overlay.style.display = 'flex';
  const userMenu = document.getElementById('user-menu');
  if (userMenu) userMenu.style.display = 'none';
  const targetNav = document.querySelector(`.settings-nav-item[data-tab="${tabName}"]`);
  if (targetNav) targetNav.click();
  if (typeof window.fetchUserData === 'function') {
    window.fetchUserData();
  }
  if (window.refreshOAuthBindings) {
    window.refreshOAuthBindings();
  }
  if (window.refreshPasskeys) {
    window.refreshPasskeys();
  }
};

document.addEventListener('DOMContentLoaded', () => {
  function createDagSurfaceState(config) {
    return {
      ...config,
      connectorRefreshRaf: null,
      retryScheduled: false,
      edgeMap: new Map(),
      openEdgeKey: null,
      openEdgeMode: null, // 'pinned' | 'preview' | null
      openAnchorEl: null,
      hoverOpenTimer: null,
      hoverCloseTimer: null,
      isRestoringEdgeFocus: false,
      lastCanvasScrollSize: { w: 0, h: 0 },
      nodes: [],
      options: {},
      activeRunId: '',
      generatedAssets: [],
      commitId: null,
      evidenceGroupCollapsed: false,
      stackExpanded: false
    };
  }

  const liveDagSurface = createDagSurfaceState({
    id: 'live',
    readOnly: false,
    canvasId: 'dag-canvas-container',
    nodesId: 'dag-nodes-container',
    svgId: 'dag-svg-canvas',
    labelsId: 'dag-edge-labels-layer',
    popoverId: 'dag-edge-popover',
    idPrefix: 'dag',
    markerPrefix: 'dag-arrow'
  });

  const historyDagSurface = createDagSurfaceState({
    id: 'history',
    readOnly: true,
    canvasId: 'history-dag-canvas-container',
    nodesId: 'history-dag-nodes-container',
    svgId: 'history-dag-svg-canvas',
    labelsId: 'history-dag-edge-labels-layer',
    popoverId: 'history-dag-edge-popover',
    idPrefix: 'hist-dag',
    markerPrefix: 'hist-dag-arrow'
  });

  let _sessionHistoryCache = null;
  let _historyDagRequestSeq = 0;
  let _locatedFlashTimer = null;
  let _currentActiveUserRowId = null;
  const historyDagPreviewState = {
    commitId: null,
    selectedCandidateKey: null,
    loading: false,
    paginationPaused: false,
    lastResolution: null
  };

  function getOrCreateSessionHistoryCache(accountId, sessionId) {
    if (!accountId || !sessionId) return null;
    if (
      _sessionHistoryCache &&
      _sessionHistoryCache.accountId === accountId &&
      _sessionHistoryCache.sessionId === sessionId
    ) {
      return _sessionHistoryCache;
    }
    _sessionHistoryCache = createSessionHistoryCache(accountId, sessionId);
    return _sessionHistoryCache;
  }

  let _locateMessageRequestSeq = 0;
  const historyPagesInFlight = new Map();
  let _historyStreamState = null;

  function ensureHistoryStreamContainer(accountId, sessionId) {
    if (
      _historyStreamState &&
      _historyStreamState.accountId === accountId &&
      _historyStreamState.sessionId === sessionId &&
      _historyStreamState.container?.isConnected
    ) {
      return _historyStreamState;
    }
    const messagesFlow = document.getElementById('messages-flow');
    if (!messagesFlow) return null;
    let container = messagesFlow.querySelector('.history-messages-container');
    if (!container) {
      container = document.createElement('div');
      container.className = 'history-messages-container';
      container.style.display = 'contents';
      messagesFlow.prepend(container);
    }
    _historyStreamState = {
      accountId,
      sessionId,
      container,
      snapshot:
        _historyStreamState &&
        _historyStreamState.accountId === accountId &&
        _historyStreamState.sessionId === sessionId
          ? _historyStreamState.snapshot
          : null,
      recordMeta: { sessionId }
    };
    return _historyStreamState;
  }

  function syncHistoryStreamFromCache({ accountId = window.historyAccountId, sessionId = window.chatSessionId, preserveScroll = true } = {}) {
    if (!accountId || !sessionId || accountId !== window.historyAccountId || sessionId !== window.chatSessionId) {
      return false;
    }
    const cache = getOrCreateSessionHistoryCache(accountId, sessionId);
    if (!cache) return false;
    const streamState = ensureHistoryStreamContainer(accountId, sessionId);
    if (!streamState?.container) return false;

    const messagesFlow = document.getElementById('messages-flow');
    const liveRunIds = new Set();
    if (messagesFlow) {
      messagesFlow.querySelectorAll('.chat-msg-row.assistant[data-run-id]').forEach(el => {
        if (!streamState.container.contains(el) && el.dataset.runId) {
          liveRunIds.add(el.dataset.runId);
        }
      });
    }

    const roundsToRender = (Array.isArray(cache.rounds) ? cache.rounds : []).filter(r => {
      if (!r || typeof r !== 'object') return false;
      if (r.runId && liveRunIds.has(r.runId)) return false;
      return true;
    });

    const scroll = preserveScroll ? document.getElementById('chat-messages') : null;
    const previousHeight = scroll?.scrollHeight || 0;

    streamState.container.replaceChildren();
    if (roundsToRender.length > 0) {
      const displayRounds = historyDisplayRounds({ rounds: roundsToRender });
      const { historyMediaEntries } = renderHistoryRounds(streamState.container, displayRounds);
      const snap = streamState.snapshot;
      const ledger = snap?.session_asset_ledger || Object.values(window.gitState?.assetVault || {});
      const commits = snap?.commits || window.gitState?.commits || {};
      const genByRun = snap?.history_generated_asset_ids_by_run || {};
      renderHistoryMedia(historyMediaEntries, ledger, commits, genByRun);
    }
    setHistoryPageButton(streamState.container, { sessionId, rounds: roundsToRender }, streamState.snapshot, cache.nextBefore);
    if (scroll) {
      scroll.scrollTop += scroll.scrollHeight - previousHeight;
    }
    return true;
  }

  function resetHistoryDagPreviewAndCache({ clearCache = false } = {}) {
    document.querySelector('.history-copy-dialog')?.close();
    _historyDagRequestSeq++;
    _locateMessageRequestSeq++;
    closeDagEdgePopoverForSurface(historyDagSurface, false);
    if (historyDagSurface.connectorRefreshRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(historyDagSurface.connectorRefreshRaf);
      historyDagSurface.connectorRefreshRaf = null;
    }
    historyDagSurface.retryScheduled = false;
    historyDagSurface.nodes = [];
    historyDagSurface.options = {};
    historyDagSurface.activeRunId = '';
    historyDagSurface.generatedAssets = [];
    historyDagSurface.commitId = null;
    historyDagSurface.evidenceGroupCollapsed = false;
    historyDagSurface.stackExpanded = false;
    historyDagSurface.edgeMap = new Map();
    historyDagPreviewState.commitId = null;
    historyDagPreviewState.selectedCandidateKey = null;
    historyDagPreviewState.loading = false;
    historyDagPreviewState.paginationPaused = false;
    historyDagPreviewState.lastResolution = null;

    const histNodes = document.getElementById(historyDagSurface.nodesId);
    if (histNodes) histNodes.replaceChildren();
    const histSvg = document.getElementById(historyDagSurface.svgId);
    if (histSvg) histSvg.replaceChildren();
    const histLabels = document.getElementById(historyDagSurface.labelsId);
    if (histLabels) histLabels.replaceChildren();
    const histEmpty = document.getElementById('history-dag-empty');
    if (histEmpty) {
      histEmpty.replaceChildren();
      histEmpty.hidden = true;
    }
    const histNotice = document.getElementById('history-dag-notice');
    if (histNotice) {
      histNotice.replaceChildren();
      histNotice.hidden = true;
    }
    const histRevs = document.getElementById('history-dag-revisions');
    if (histRevs) {
      histRevs.replaceChildren();
      histRevs.hidden = true;
    }
    if (typeof closeAssetDetailDrawer === 'function') {
      closeAssetDetailDrawer(false);
    }

    if (clearCache) {
      historyPagesInFlight.clear();
      _sessionHistoryCache = null;
      _historyStreamState = null;
    }
  }

  const workspaceView = createWorkspaceView(
    t,
    () => scheduleDagConnectorsRefresh(),
    () => {
      // Inputs are saved on input/change. Dismissing the inspector here must not
      // trigger the document click handler's write-back of an untouched node.
      document.getElementById('node-inspector-popover').style.display = 'none';
      document.getElementById('macro-dropdown').style.display = 'none';
      currentInspectedNodeRoleId = null;
      closeDagEdgePopover();
    },
    {
      onNavigationChange: () => { _locateMessageRequestSeq++; },
      onInspectCommitWorkflow: (commitRow) => {
        void openCommitHistoryDag(commitRow);
      },
      onLocateCommitMessage: (commitRow) => {
        void locateCommitMessageInStream(commitRow, null, { explicitSelection: false });
      },
      onInspectAsset: (assetId, meta = {}) => {
        openAssetDetailDrawer(assetId, meta);
      },
      onExitHistoryDag: ({ nextMode } = {}) => {
        _historyDagRequestSeq++;
        closeDagEdgePopoverForSurface(historyDagSurface, false);
        historyDagPreviewState.loading = false;
        if (assetInspectorState.mode === 'history_node') {
          closeAssetDetailDrawer(false);
        } else if (assetInspectorState.mode === 'asset' && assetInspectorState.assetId) {
          applySurfaceAssetHighlightForMode(nextMode || 'workflow');
          refreshAssetDetailDrawerIfOpen({ gentle: true });
        }
      }
    }
  );
  let restoredLegacyConfirmedTurns = 0;
  const _browserLocalNodeExecCache = new Map();
  const _firstSavedRoundCache = new Map();
  const getWorkspaceSyncOptions = () =>
    restoredLegacyConfirmedTurns > 0
      ? { legacyConfirmedTurns: restoredLegacyConfirmedTurns }
      : undefined;

  // Billing Filters
  const billingFilters = document.querySelectorAll('.billing-filter-pill');
  if (billingFilters.length > 0) {
    billingFilters.forEach(btn => {
      btn.addEventListener('click', (e) => {
        const targetBtn = e.target.closest('.billing-filter-pill');
        if (!targetBtn) return;
        billingFilters.forEach(b => b.classList.remove('active'));
        targetBtn.classList.add('active');
        const filter = targetBtn.getAttribute('data-filter');
        window.currentBillingFilter = filter;
        window.loadBillingLedger(filter);
      });
    });
  }
  
  
  window.ledgerCache = {};
  let ledgerRequestEpoch = 0;
  window.resetLedgerCache = function() {
    window.ledgerCache = {};
    ledgerRequestEpoch++;
  };

  function formatLocalDateTime(utcStr) {
    if (!utcStr) return '';
    const raw = String(utcStr).trim();
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    const d = new Date(hasTz ? raw : raw.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return raw.substring(0, 16);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  
  function renderLedger(data) {
    const tbody = document.getElementById('billing-tbody');
    if (!tbody) return;
    
    const gasEl = document.querySelector('.billing-hero-metric .billing-metric-value.text-emerald');
    if (gasEl) {
      gasEl.innerHTML = '+' + data.gasEarnedTotal + ' ⚡';
    }
    
    tbody.innerHTML = '';
    if (data.items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; font-size: 0.85rem; color: var(--text-secondary); padding: 2.5rem 0;">' + t('billing.empty') + '</td></tr>';
      return;
    }
    
    data.items.forEach(item => {
      const isPos = item.amount >= 0;
      const deltaClass = isPos ? 'text-emerald' : 'text-rose';
      const sign = isPos ? '+' : '';
      
      let i18nCat = '';
      if (item.category === 'signup_bonus' || item.category === 'topup' || item.category === 'gift_redeem') i18nCat = t('billing.category.topup');
      else if (item.category === 'compute_cost') i18nCat = t('billing.category.compute_cost');
      else if (item.category === 'gas_earned' || item.category === 'referral_reward') i18nCat = t('billing.category.gas_earned');
      
      let i18nTitle = item.title;
      if (item.category === 'signup_bonus') i18nTitle = t('billing.title.signup_bonus');
      else if (item.category === 'referral_reward') i18nTitle = t('billing.title.referral_reward');
      else if (item.category === 'gift_redeem') i18nTitle = t('billing.title.gift_redeem');
      
      const tr = document.createElement('tr');
      tr.className = 'billing-row';
      tr.innerHTML = `
        <td class="col-desc">
          <div class="billing-desc-row1">${escapeHtml(i18nTitle || '')}</div>
          <div class="billing-desc-row2" style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;">${escapeHtml(item.detail || '')}</div>
        </td>
        <td class="col-category">
          <span class="models-status models-status-published" style="white-space: nowrap;">
            <span class="models-status-dot"></span>${escapeHtml(i18nCat || '')}
          </span>
        </td>
        <td class="col-time">
          <span class="billing-time">${escapeHtml(formatLocalDateTime(item.created_at))}</span>
        </td>
        <td class="col-delta" style="text-align: right;">
          <div class="billing-delta-val ${deltaClass}">${sign}${Number(item.amount) || 0} ⚡</div>
        </td>
      `;
      tbody.appendChild(tr);
    });
  }

  window.loadBillingLedger = async function(category = 'all', page = 1) {
    if (typeof window.fetchUserData === 'function') {
      window.fetchUserData();
    }
    const tbody = document.getElementById('billing-tbody');
    if (!tbody) return false;

    const reqUserId = user?.user_id || window.currentUser?.user_id || null;
    const reqEpoch = ++ledgerRequestEpoch;
    const cacheKey = category + '_' + page;

    try {
      if (!window.ledgerCache || typeof window.ledgerCache !== 'object') {
        window.ledgerCache = {};
      }
      if (!window.ledgerCache[cacheKey]) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; font-size: 0.85rem; color: var(--text-secondary); padding: 2.5rem 0;">' + t('dag.processing') + '</td></tr>';
      } else {
        renderLedger(window.ledgerCache[cacheKey]);
      }

      const res = await fetch('/api/user/ledger?category=' + encodeURIComponent(category) + '&page=' + encodeURIComponent(page));
      if (!res.ok) throw new Error('Failed to load ledger');
      const data = await res.json();

      // Guard against stale async responses landing after logout or account switch
      const currentUserId = user?.user_id || window.currentUser?.user_id || null;
      if (currentUserId !== reqUserId || ledgerRequestEpoch !== reqEpoch) {
        return false;
      }

      if (!window.ledgerCache || typeof window.ledgerCache !== 'object') {
        window.ledgerCache = {};
      }
      window.ledgerCache[cacheKey] = data;
      renderLedger(data);
      return true;
    } catch (e) {
      const currentUserId = user?.user_id || window.currentUser?.user_id || null;
      if (currentUserId === reqUserId && ledgerRequestEpoch === reqEpoch) {
        if (!window.ledgerCache || !window.ledgerCache[cacheKey]) {
          tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; font-size: 0.85rem; color: var(--error-color); padding: 2.5rem 0;">Error loading data</td></tr>';
        }
      }
      return false;
    }
  };

  window.showInviteBubble = function(btn, e) {
    e.stopPropagation();
    const existing = document.querySelector('.invite-copy-bubble');
    if (existing) existing.remove();

    const bubble = document.createElement('div');
    bubble.className = 'invite-copy-bubble';
    bubble.addEventListener('click', (ev) => ev.stopPropagation());

    const wrapper = document.createElement('div');
    wrapper.className = 'invite-copy-input-wrapper';

    const input = document.createElement('input');
    input.className = 'invite-copy-input';
    const refCode = window.currentUser?.referral_code || 'demo_invite';
    const originalUrl = window.location.origin + '/register.html?ref=' + refCode;
    input.value = originalUrl;
    input.readOnly = true;

    const copyBtn = document.createElement('button');
    copyBtn.className = 'invite-copy-icon-btn';
    const originalIcon = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    const copiedIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    copyBtn.innerHTML = originalIcon;
    
    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(originalUrl).then(() => {
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = copiedIcon;
        input.style.color = '#10b981';
        input.style.transition = 'color 0.2s';
        const isEn = window.i18n && window.i18n.getLocale() === 'en';
        input.value = isEn ? '✨ Copied to clipboard' : '✨ 已复制到剪贴板';
        
        setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.innerHTML = originalIcon;
          input.style.color = '';
          input.value = originalUrl;
          input.select();
        }, 2000);
      });
    });

    wrapper.appendChild(input);
    wrapper.appendChild(copyBtn);
    bubble.appendChild(wrapper);
    btn.appendChild(bubble);

    const outsideClick = () => {
      bubble.style.opacity = '0';
      bubble.style.transition = 'opacity 0.2s';
      setTimeout(() => bubble.remove(), 200);
      document.removeEventListener('click', outsideClick);
    };
    setTimeout(() => document.addEventListener('click', outsideClick), 0);

    input.select();
  };

  document.addEventListener('click', () => {
    const existing = document.querySelector('.invite-copy-bubble');
    if (existing) existing.remove();
  });

  // Theme & Lang
  const chatInput = document.getElementById('chat-input');
  const initialLocale = getLocale();
  let refreshWorkflowLocale;
  let historyFetchSeq = 0;
  let historyFetchInFlight = null;
  let authInitState = 'checking'; // 'checking' | 'authenticated' | 'guest' | 'error'
  let authCheckSeq = 0;
  const firstRunChecks = new Map();
  let firstRunLoginEntries = [];
  let historyListStatus = null;
  const historyUpdates = new Map();
  const historyUpdateKey = (account, session) => JSON.stringify([account, session]);
  const savedTheme = readPreference('nanomesh-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', newTheme);
    savePreference('nanomesh-theme', newTheme);
  });

  document.getElementById('lang-toggle')?.addEventListener('click', () => {
    setLocale(getLocale() === 'zh' ? 'en' : 'zh');
    if (typeof updateLocalInferenceToggleUI === 'function') updateLocalInferenceToggleUI();
    if (window.cachedOAuthBindings) {
      setupBindButton('github', window.cachedOAuthBindings);
      setupBindButton('google', window.cachedOAuthBindings);
    }
    if (window.refreshPasskeys) void window.refreshPasskeys();
    if (window.fetchNotifications) void window.fetchNotifications();
    if (window.loadMessagesTab && document.getElementById('settings-tab-messages')?.classList.contains('active')) {
      window.loadMessagesTab();
    }
  });

  window.addEventListener('nanomesh-locale-changed', () => {
    if (typeof window.refreshPasskeys === 'function') {
      void window.refreshPasskeys();
    }
    updateEstimation();
    refreshWorkflowLocale?.();
  });

  // Start /api/auth/me immediately without blocking DOM interactivity bindings.
  const initialAuthFetchPromise = fetch('/api/auth/me');

  function applyGuestMenuState() {
    const authMenu = document.getElementById('user-menu-auth');
    const guestMenu = document.getElementById('user-menu-guest');
    if (authMenu) authMenu.style.display = 'none';
    if (guestMenu) guestMenu.style.display = 'block';
  }

  function applyAuthenticatedUserUI(authUser) {
    user = authUser;
    const oldPasswordInput = document.getElementById('settings-old-password');
    if (oldPasswordInput) {
      const group = oldPasswordInput.closest('.form-group');
      if (group) {
        group.style.display = user.has_password ? 'block' : 'none';
      }
    }

    // Top header avatar
    const userAvatarEl = document.getElementById('user-avatar');
    if (userAvatarEl) {
      if (user.avatar_url) {
        userAvatarEl.innerHTML = `<img src="${escapeHtml(user.avatar_url)}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
      } else {
        userAvatarEl.textContent = user.username.charAt(0).toUpperCase();
      }
    }

    // Dropdown menu state
    const guestMenu = document.getElementById('user-menu-guest');
    const authMenu = document.getElementById('user-menu-auth');
    if (guestMenu) guestMenu.style.display = 'none';
    if (authMenu) authMenu.style.display = 'block';

    // Identity
    const dropAvatarImg = document.getElementById('dropdown-avatar-img');
    const dropAvatarText = document.getElementById('dropdown-avatar-text');
    if (user.avatar_url) {
      if (dropAvatarImg) {
        dropAvatarImg.src = user.avatar_url;
        dropAvatarImg.style.display = 'block';
      }
      if (dropAvatarText) dropAvatarText.style.display = 'none';
    } else {
      if (dropAvatarImg) dropAvatarImg.style.display = 'none';
      if (dropAvatarText) {
        dropAvatarText.textContent = user.username.charAt(0).toUpperCase();
        dropAvatarText.style.display = 'flex';
      }
    }

    const dropUserEl = document.getElementById('dropdown-username');
    const dropEmailEl = document.getElementById('dropdown-email');
    if (dropUserEl) dropUserEl.textContent = user.username;
    if (dropEmailEl) dropEmailEl.textContent = user.email;

    // Settings Modal population
    const settingsUsernameInput = document.getElementById('settings-username-input');
    const settingsUsernameDisplay = document.getElementById('settings-username-display');
    const settingsEmailDisplay = document.getElementById('settings-email-display');
    const settingsAvatarPreview = document.getElementById('settings-avatar-preview');

    if (settingsUsernameInput) settingsUsernameInput.value = user.username;
    if (settingsUsernameDisplay) settingsUsernameDisplay.textContent = user.username;
    if (settingsEmailDisplay) settingsEmailDisplay.textContent = user.email;

    if (settingsAvatarPreview && user.avatar_url) {
      settingsAvatarPreview.src = user.avatar_url;
    } else if (settingsAvatarPreview) {
      settingsAvatarPreview.src = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 72 72"><rect fill="rgba(0,0,0,0.1)" width="72" height="72"/><text x="50%" y="50%" font-size="24" text-anchor="middle" dy=".3em" fill="%23fff">' + user.username.charAt(0).toUpperCase() + '</text></svg>';
    }

    const avatarBtn = document.getElementById('avatar-upload-btn');
    if (avatarBtn && user.avatar_updated_at) {
      const lastUpdate = new Date(user.avatar_updated_at.replace(' ', 'T') + 'Z').getTime();
      if (Date.now() - lastUpdate < 24 * 60 * 60 * 1000) {
        avatarBtn.style.opacity = '0.5';
        avatarBtn.style.pointerEvents = 'none';
        avatarBtn.title = t('error.avatarCooldown');
      } else {
        avatarBtn.style.opacity = '1';
        avatarBtn.style.pointerEvents = 'auto';
        avatarBtn.title = '';
      }
    }

    // Quota & account identity
    window.currentUser = user;
    if (window.historyAccountId !== user.user_id) {
      historyUpdates.clear();
      historyListStatus = null;
      historyFetchSeq++;
      historyFetchInFlight = null;
    }
    window.historyAccountId = user.user_id;
    const dropPoints = document.getElementById('dropdown-points');
    if (dropPoints) dropPoints.textContent = (user.credits || 0);
    const settingsPoints = document.getElementById('settings-points-display');
    if (settingsPoints) settingsPoints.textContent = (user.credits || 0);

    const frozenDisplay = document.querySelector('.billing-hero-metric .billing-metric-value.text-muted');
    if (frozenDisplay) frozenDisplay.textContent = (user.frozen_credits || 0) + ' ⚡';

    const creditsDisplay = document.getElementById('credits-display');
    if (creditsDisplay) creditsDisplay.textContent = user.credits || 0;
  }

  window.fetchUserData = async function() {
    try {
      const res = await fetch('/api/auth/me');
      if (res.ok) {
        const data = await res.json();
        if (window.historyAccountId && window.historyAccountId !== data.user_id) {
          authCheckSeq++;
          window.historyAccountId = null;
          volatileHistory = null;
          historyFetchSeq++;
          historyFetchInFlight = null;
          restoredLegacyConfirmedTurns = 0;
          resetHistoryDagPreviewAndCache({ clearCache: true });
          workspaceView.reset();
          resetRunTrackingCaches({ clearFirstSaved: true });
          if (typeof window.resetLedgerCache === 'function') window.resetLedgerCache();
          renderHistoryList();
          window.location.reload();
          return;
        }
        authInitState = 'authenticated';
        window.currentUser = data;
        user = data;
        if (!window.historyAccountId && data?.user_id) {
          window.historyAccountId = data.user_id;
        }
        const cd = document.getElementById('credits-display');
        if (cd) cd.textContent = data.credits || 0;
        const dp = document.getElementById('dropdown-points');
        if (dp) dp.textContent = data.credits || 0;
        const sp = document.getElementById('settings-points-display');
        if (sp) sp.textContent = data.credits || 0;
        const fd = document.querySelector('.billing-hero-metric .billing-metric-value.text-muted');
        if (fd) fd.textContent = (data.frozen_credits || 0) + ' ⚡';
        return data;
      }
    } catch (err) {
      console.warn('Failed to fetch user data:', err);
    }
  };

  async function bootstrapAuthSession(prefetchedPromise = null) {
    const reqSeq = ++authCheckSeq;
    authInitState = 'checking';
    renderHistoryList();
    try {
      const res = await (prefetchedPromise || fetch('/api/auth/me'));
      if (reqSeq !== authCheckSeq) return;
      if (res.ok) {
        const authUser = await res.json();
        if (reqSeq !== authCheckSeq) return;
        authInitState = 'authenticated';
        applyAuthenticatedUserUI(authUser);

        // Non-blocking secondary account metadata fetches (never block history or UI interactions)
        if (typeof window.refreshOAuthBindings === 'function') {
          void Promise.resolve(window.refreshOAuthBindings()).catch(err => {
            console.warn('OAuth bindings refresh failed:', err);
          });
        }
        if (typeof window.refreshPasskeys === 'function') {
          void Promise.resolve(window.refreshPasskeys()).catch(err => {
            console.warn('Passkeys refresh failed:', err);
          });
        }

        // Restore persistent chat history from cloud D1 (single deduplicated initial fetch)
        firstRunLoginEntries = firstRuns(authUser.user_id);
      if (typeof fetchCloudHistory === 'function') {
        fetchCloudHistory();
      }
      if (typeof window.fetchNotifications === 'function') {
        window.fetchNotifications();
      }
      } else if (res.status === 401 || res.status === 403) {
        authInitState = 'guest';
        user = null;
        window.currentUser = null;
        window.historyAccountId = null;
        volatileHistory = null;
        historyListStatus = null;
        historyFetchSeq++;
        historyFetchInFlight = null;
        applyGuestMenuState();
        renderHistoryList();
      } else {
        authInitState = 'error';
        user = null;
        window.currentUser = null;
        window.historyAccountId = null;
        volatileHistory = null;
        historyListStatus = null;
        historyFetchSeq++;
        historyFetchInFlight = null;
        applyGuestMenuState();
        renderHistoryList();
      }
    } catch (err) {
      if (reqSeq !== authCheckSeq) return;
      console.warn('Auth check failed:', err);
      authInitState = 'error';
      user = null;
      window.currentUser = null;
      window.historyAccountId = null;
      volatileHistory = null;
      historyListStatus = null;
      historyFetchSeq++;
      historyFetchInFlight = null;
      applyGuestMenuState();
      renderHistoryList();
    }
  }

  document.getElementById('login-btn-guest')?.addEventListener('click', (e) => {
    e.preventDefault();
    window.location.href = '/login.html';
  });

  // User Menu
  const menuBtn = document.getElementById('user-menu-btn');
  const menu = document.getElementById('user-menu');
  menuBtn.addEventListener('click', () => {
    menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
  });
  document.addEventListener('click', (e) => {
    if (!menuBtn.contains(e.target)) menu.style.display = 'none';
  });

  document.getElementById('logout-btn')?.addEventListener('click', async () => {
    authCheckSeq++;
    authInitState = 'guest';
    user = null;
    window.currentUser = null;
    window.historyAccountId = null;
    volatileHistory = null;
    historyFetchSeq++;
    historyFetchInFlight = null;
    historySelection = null;
    clearHistoryOpeningTarget();
    historyRecoverySeq++;
    _historyRecoveryState = null;
    restoredLegacyConfirmedTurns = 0;
    resetHistoryDagPreviewAndCache({ clearCache: true });
    workspaceView.reset();
    resetRunTrackingCaches({ clearFirstSaved: true });
    if (typeof window.resetLedgerCache === 'function') window.resetLedgerCache();
    renderHistoryList();
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
  });

  async function executeDeleteAccount(password) {
    const payload = { confirm: 'DELETE_ACCOUNT' };
    if (typeof password === 'string' && password.length > 0) {
      payload.password = password;
    }
    const res = await fetch('/api/user/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.error === 'error.hasFrozenCredits') {
        window.showModal(
          getLocale() === 'zh' ? '注销受阻' : 'Deletion Blocked',
          t(data.error),
          t('common.gotIt'),
          () => window.hideModal()
        );
      } else {
        localToast(t(data.error || 'error.networkError'));
      }
    } else {
      window.historyAccountId = null;
      volatileHistory = null;
      restoredLegacyConfirmedTurns = 0;
      resetHistoryDagPreviewAndCache({ clearCache: true });
      workspaceView.reset();
      resetRunTrackingCaches({ clearFirstSaved: true });
      if (typeof window.resetLedgerCache === 'function') window.resetLedgerCache();
      window.location.href = '/login.html';
    }
  }

  function showDeleteAccountWarning() {
    const needsPwd = Boolean(user && user.has_password);
    const pwdInputHtml = needsPwd
      ? `<div style="margin-top: 1rem;">
           <label for="delete-account-pwd-input" style="display:block;font-size:0.85rem;margin-bottom:0.4rem;color:var(--text-primary);">${getLocale() === 'zh' ? '请输入当前账号密码以确认注销' : 'Enter your current password to confirm deletion'}</label>
           <input id="delete-account-pwd-input" type="password" autocomplete="current-password" style="width:100%;padding:0.6rem 0.75rem;border-radius:8px;border:1px solid var(--border-color);background:var(--bg-primary);color:var(--text-primary);box-sizing:border-box;" />
         </div>`
      : '';
    const html = `
      <div style="text-align: left; color: var(--text-secondary); font-size: 0.95rem; line-height: 1.6; margin-bottom: 1.5rem;">
        <ul style="padding-left: 1.5rem; margin: 0; display: flex; flex-direction: column; gap: 0.75rem;">
          <li>${t('deleteAccount.warn1')}</li>
          <li>${t('deleteAccount.warn2')}</li>
          <li>${t('deleteAccount.warn3')}</li>
          <li>${t('deleteAccount.warn4')}</li>
        </ul>
        ${pwdInputHtml}
      </div>
    `;
    window.showModal(
      t('deleteAccount.title'),
      html,
      t('deleteAccount.confirm'),
      () => {
        let pwd = '';
        if (needsPwd) {
          const inp = document.getElementById('delete-account-pwd-input');
          pwd = inp ? inp.value : '';
          if (!pwd) {
            localToast(getLocale() === 'zh' ? '请输入当前密码以确认注销' : 'Please enter your current password to confirm');
            return;
          }
        }
        window.hideModal();
        executeDeleteAccount(pwd);
      }
    );
  }

  document.getElementById('delete-account-btn')?.addEventListener('click', showDeleteAccountWarning);
  document.getElementById('delete-account-modal-btn')?.addEventListener('click', showDeleteAccountWarning);

  // ==========================================
  // Zero Balance Guard & Client Shift-Left Engine
  // ==========================================

  window.showZeroBalanceModal = function() {
    const existing = document.getElementById('zero-balance-modal');
    if (existing) existing.remove();

    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    const overlay = document.createElement('div');
    overlay.id = 'zero-balance-modal';
    overlay.className = 'zero-balance-overlay';
    overlay.innerHTML = `
      <div class="zero-balance-card">
        <div class="zero-balance-icon">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
          </svg>
        </div>
        <div class="zero-balance-title">${isEn ? 'Insufficient Quota' : '算力余额不足'}</div>
        <div class="zero-balance-desc">
          ${isEn 
            ? 'Your current balance is 0 ⚡. You cannot upload files or submit new tasks. Redeem a gift code to continue.'
            : '当前可用积分余额为 0 ⚡，无法上传附件或提交模型任务。请使用兑换码获取积分后再试。'}
        </div>
        <div class="zero-balance-actions">
          <button class="btn btn-outline" id="btn-zero-close">${isEn ? 'Cancel' : '取消'}</button>
          <button class="btn btn-primary glow" id="btn-zero-recharge" style="background:linear-gradient(135deg, #f59e0b, #d97706); border-color:#d97706;">${isEn ? 'Redeem credits ⚡' : '兑换积分 ⚡'}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    overlay.querySelector('#btn-zero-close').addEventListener('click', () => overlay.remove());
    overlay.querySelector('#btn-zero-recharge').addEventListener('click', () => {
      overlay.remove();
      if (window.openSettingsModal) {
        window.openSettingsModal('billing');
      }
    });
  };

  // ==========================================
  // Rate Limit Modal (Demo Environment Protection)
  // ==========================================
  window.showRateLimitModal = function(retryAfterSeconds = 5, customMessage = '') {
    const existing = document.getElementById('rate-limit-modal');
    if (existing) {
      if (existing._countdownTimer) clearInterval(existing._countdownTimer);
      existing.remove();
    }

    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    const totalDuration = Math.max(1, parseInt(retryAfterSeconds, 10) || 5);
    let remaining = totalDuration;

    const overlay = document.createElement('div');
    overlay.id = 'rate-limit-modal';
    overlay.className = 'rate-limit-overlay';
    overlay.innerHTML = `
      <div class="rate-limit-card">
        <div class="rate-limit-icon">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"></circle>
            <polyline points="12 6 12 12 16 14"></polyline>
          </svg>
        </div>
        <div class="rate-limit-title">
          <span>⏱️</span>
          <span>${isEn ? 'Request Rate Limited · Demo Protection' : '请求过于频繁 · Demo 环境保护'}</span>
        </div>
        <div class="rate-limit-desc">
          ${isEn 
            ? 'NanoMesh is currently deployed on Cloudflare Workers Free Tier. To preserve community quota and prevent accidental burst abuse, a gentle cooldown is active.' 
            : '当前系统运行在 Cloudflare Workers 免费配额环境中。为保障所有体验者平稳使用并防止额度耗尽，系统启用了温和的频控保护机制。'}
        </div>
        <div class="rate-limit-timer-box">
          <div class="rate-limit-timer-number" id="rate-limit-counter">${remaining}s</div>
          <div class="rate-limit-progress-bar-bg">
            <div class="rate-limit-progress-bar-fill" id="rate-limit-progress" style="width: 100%;"></div>
          </div>
          <div style="font-size: 0.78rem; color: var(--text-secondary); margin-top: 4px;">
            ${isEn ? 'Cooling down, ready soon...' : '正在冷却，倒计时结束后可继续提问...'}
          </div>
        </div>
        <div class="rate-limit-actions">
          <button class="btn btn-outline" id="btn-rate-limit-close" style="border-radius: 8px;">
            ${isEn ? 'Dismiss' : '稍后重试'}
          </button>
          <button class="btn btn-primary" id="btn-rate-limit-action" style="min-width: 140px; border-radius: 8px;">
            ${isEn ? 'Wait' : '请稍候'} (${remaining}s)
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const counterEl = overlay.querySelector('#rate-limit-counter');
    const progressEl = overlay.querySelector('#rate-limit-progress');
    const actionBtn = overlay.querySelector('#btn-rate-limit-action');
    const closeBtn = overlay.querySelector('#btn-rate-limit-close');

    const closeModal = () => {
      if (overlay._countdownTimer) clearInterval(overlay._countdownTimer);
      overlay.remove();
      const inputEl = document.getElementById('chat-input');
      if (inputEl) inputEl.focus();
    };

    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    if (actionBtn) actionBtn.addEventListener('click', closeModal);

    overlay._countdownTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(overlay._countdownTimer);
        overlay._countdownTimer = null;
        if (counterEl) counterEl.textContent = isEn ? 'Ready!' : '准备就绪!';
        if (progressEl) progressEl.style.width = '0%';
        if (actionBtn) {
          actionBtn.textContent = isEn ? 'Continue / Dismiss ➔' : '立即继续提问 ➔';
          actionBtn.style.background = 'var(--accent-primary, #00c9db)';
          actionBtn.style.color = '#000';
          actionBtn.style.fontWeight = '600';
        }
      } else {
        if (counterEl) counterEl.textContent = `${remaining}s`;
        if (progressEl) {
          const pct = Math.max(0, (remaining / totalDuration) * 100);
          progressEl.style.width = `${pct}%`;
        }
        if (actionBtn) {
          actionBtn.textContent = `${isEn ? 'Wait' : '请稍候'} (${remaining}s)`;
        }
      }
    }, 1000);
  };

  // Helper: Canvas Downsampling for Images (Max 2048px, preserves PNG within threshold, JPEG 0.85 when re-encoding)
  function downsampleImage(file, maxDimension = 2048) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          let { width, height } = img;
          const withinBounds = width <= maxDimension && height <= maxDimension;
          if (withinBounds && file.type === 'image/png' && (file.size || 0) <= 4 * 1024 * 1024) {
            resolve(file);
            return;
          }
          if (width > maxDimension || height > maxDimension) {
            if (width > height) {
              height = Math.round((height * maxDimension) / width);
              width = maxDimension;
            } else {
              width = Math.round((width * maxDimension) / height);
              height = maxDimension;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob((blob) => {
            resolve(blob || file);
          }, 'image/jpeg', 0.85);
        };
        img.onerror = () => resolve(file);
        img.src = e.target.result;
      };
      reader.onerror = () => resolve(file);
      reader.readAsDataURL(file);
    });
  }

  // Helper: Parse CSV to Markdown table (RFC 4180 compliant with pipe escaping)
  function parseCsvToMarkdown(csvText) {
    const lines = csvText.trim().split(/\r?\n/).slice(0, 100);
    if (!lines.length) return '';

    function parseCsvLine(line) {
      const cells = [];
      const re = /(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g;
      let match;
      while ((match = re.exec(line)) !== null) {
        let val = match[1] !== undefined ? match[1].replace(/""/g, '"') : match[2];
        cells.push((val || '').trim().replace(/\|/g, '\\|'));
      }
      return cells;
    }

    const rows = lines.map(parseCsvLine);
    if (!rows.length || !rows[0].length) return '';
    let md = '| ' + rows[0].join(' | ') + ' |\n';
    md += '| ' + rows[0].map(() => '---').join(' | ') + ' |\n';
    for (let i = 1; i < rows.length; i++) {
      md += '| ' + rows[i].join(' | ') + ' |\n';
    }
    return md;
  }

  // Mozilla PDF.js Shift-Left Loader & Parser (Client-side 0-server-cost extraction, same-origin self-hosted)
  const PDF_VENDOR_ROOT = '/vendor/pdfjs/6.5.438/';
  let pdfjsLibPromise = null;

  async function getPdfJsLib() {
    pdfjsLibPromise ??= import('/vendor/pdfjs/6.5.438/pdf.min.mjs').then(pdfjs => {
      pdfjs.GlobalWorkerOptions.workerSrc = PDF_VENDOR_ROOT + 'pdf.worker.min.mjs';
      return pdfjs;
    }).catch(error => {
      pdfjsLibPromise = null;
      throw error;
    });
    return pdfjsLibPromise;
  }

  async function parsePdfShiftLeft(file) {
    const pdfjs = await getPdfJsLib();
    const arrayBuffer = await file.arrayBuffer();
    const resourceUrl = directory => new URL(PDF_VENDOR_ROOT + directory, window.location.origin).href;
    const loadingTask = pdfjs.getDocument({
      data: arrayBuffer,
      cMapUrl: resourceUrl('cmaps/'),
      standardFontDataUrl: resourceUrl('standard_fonts/'),
      wasmUrl: resourceUrl('wasm/'),
      iccUrl: resourceUrl('iccs/')
    });
    try {
      const pdf = await loadingTask.promise;
      const numPages = pdf.numPages;

      const pageTexts = [];
      const maxPagesToRead = Math.min(numPages, 40);

      for (let pageNum = 1; pageNum <= maxPagesToRead; pageNum++) {
        try {
          const page = await pdf.getPage(pageNum);
          const textContent = await page.getTextContent();
          const str = textContent.items.map(it => it.str || '').filter(Boolean).join(' ').trim();
          if (str) {
            pageTexts.push(`--- [ 第 ${pageNum} 页 / Page ${pageNum} ] ---\n${str}`);
          }
        } catch (pageErr) {
          console.warn(`Error reading PDF page ${pageNum}:`, pageErr);
        }
      }

      const fullText = pageTexts.join('\n\n').trim();

      // If extractable text was found (digital text PDF)
      if (fullText.length >= 40) {
        return {
          isScanned: false,
          text: fullText,
          pageCount: numPages
        };
      }

      // Scanned / Image-only PDF: render first 3 pages to JPEG images for Vision VLM OCR
      const scannedImages = [];
      const maxScanPages = Math.min(numPages, 3);

      for (let pageNum = 1; pageNum <= maxScanPages; pageNum++) {
        try {
          const page = await pdf.getPage(pageNum);
          const viewport = page.getViewport({ scale: 1.5 });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          const ctx = canvas.getContext('2d');
          await page.render({ canvasContext: ctx, viewport }).promise;

          const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.85));
          if (blob) {
            const imgFile = new File([blob], `${file.name.replace(/\.pdf$/i, '')}_p${pageNum}.jpg`, { type: 'image/jpeg' });
            scannedImages.push(imgFile);
          }
        } catch (renderErr) {
          console.warn(`Error rendering scanned PDF page ${pageNum}:`, renderErr);
        }
      }

      return {
        isScanned: true,
        images: scannedImages,
        pageCount: numPages
      };
    } finally {
      await loadingTask.destroy().catch(error => console.warn('PDF cleanup failed:', error));
    }
  }

  // File Upload Logic with Pre-flight Quota Gatekeeper & Pipelined Uploading
  // File Upload Logic with Pre-flight Quota Gatekeeper & Pipelined Uploading
  document.querySelectorAll('[data-upload-input]').forEach(button => {
    button.addEventListener('click', () => document.getElementById(button.dataset.uploadInput)?.click());
  });
  document.querySelectorAll('.invite-capsule').forEach(button => {
    button.addEventListener('click', event => window.showInviteBubble(button, event));
  });
  document.querySelectorAll('[data-hide-modal]').forEach(button => {
    button.onclick = (e) => {
      if (e) e.stopPropagation();
      window.hideModal({ reason: 'cancel' });
    };
  });
  const inputs = ['upload-image', 'upload-audio', 'upload-text'];
  inputs.forEach(id => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      const files = Array.from(e.target.files);
      e.target.value = '';
      processUploadedFiles(files);
    });
  });

  // Global Drag & Drop Handler
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processUploadedFiles(Array.from(e.dataTransfer.files));
    }
  });

  // Global Clipboard Paste Handler
  document.addEventListener('paste', (e) => {
    if (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length > 0) {
      processUploadedFiles(Array.from(e.clipboardData.files));
    }
  });

  async function processUploadedFiles(newFiles) {
    if (!newFiles || newFiles.length === 0) return;

    if (!user) {
      if (typeof authInitState !== 'undefined' && authInitState === 'checking') {
        localToast(t('history.auth_checking'), 'info');
        return;
      }
      window.showModal(t('chat.loginRequired'), t('chat.loginToUse'), t('auth.goToLogin'), () => { window.location.href = '/login.html'; });
      return;
    }

    // Pre-flight check: If local cached balance is 0, block immediately
    if (user.credits <= 0) {
      window.showZeroBalanceModal();
      return;
    }

    if (selectedFiles.length + newFiles.length > MAX_FILES) {
      localToast(t('error.maxFiles', { n: MAX_FILES }));
      return;
    }

    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';

    for (const file of newFiles) {
      let modality = 'text_doc';
      if (file.type.startsWith('image/')) modality = 'image';
      else if (file.type.startsWith('audio/')) modality = 'audio';

      // 1. Shift-left pre-processing (Browser memory text/image normalization)
      let processedBlob = file;
      let inMemoryText = null;
      let textTruncated = false;

      if (modality === 'image') {
        processedBlob = await downsampleImage(file);
      } else if (modality === 'audio') {
        const audioUrl = URL.createObjectURL(file);
        const tempAudio = new Audio();
        const release = () => {
          tempAudio.onloadedmetadata = tempAudio.onerror = null;
          URL.revokeObjectURL(audioUrl);
        };
        tempAudio.onerror = release;
        tempAudio.onloadedmetadata = () => {
          if (tempAudio.duration > 600) {
            localToast('音频时长超过 10 分钟，模型推理时可能会自动截断。', 'info');
          }
          release();
        };
        tempAudio.preload = 'metadata';
        tempAudio.src = audioUrl;
      } else {
        // Document / Text / PDF
        const fileNameLower = (file.name || '').toLowerCase();
        if (fileNameLower.endsWith('.pdf') || file.type === 'application/pdf') {
          try {
            localToast(isEn ? 'Extracting PDF content (Shift-Left)...' : '正在解析 PDF 文档 (Shift-Left)...', 'info');
            const pdfRes = await parsePdfShiftLeft(file);
            if (pdfRes && !pdfRes.isScanned && pdfRes.text) {
              modality = 'text_doc';
              inMemoryText = pdfRes.text;
              localToast(isEn ? `PDF extracted successfully (${pdfRes.pageCount} pages)` : `已成功提取 PDF 文本 (${pdfRes.pageCount} 页)，就绪`, 'success');
            } else if (pdfRes && pdfRes.isScanned && pdfRes.images.length > 0) {
              localToast(isEn ? 'Scanned PDF detected. Converted to images for OCR.' : '检测到影印扫描版 PDF，已自动将页面转为图像进行视觉 OCR 解析', 'info');
              await processUploadedFiles(pdfRes.images);
              continue;
            }
          } catch (pdfErr) {
            console.error('PDF parsing error:', pdfErr);
            localToast(isEn ? 'PDF parse failed (encrypted or corrupted)' : '该 PDF 文档解析失败（可能受密码保护或文件损坏），已忽略', 'warning');
            continue;
          }
          if (!inMemoryText) {
            localToast(isEn ? 'PDF contains no readable text or scanned pages' : '该 PDF 未包含可提取的文本或页面，已忽略', 'warning');
            continue;
          }
        } else if (fileNameLower.endsWith('.csv')) {
          const rawText = await file.text();
          inMemoryText = parseCsvToMarkdown(rawText);
          modality = 'text_doc';
        } else if (fileNameLower.endsWith('.txt') || fileNameLower.endsWith('.md') || fileNameLower.endsWith('.json')) {
          inMemoryText = await file.text();
          modality = 'text_doc';
        } else {
          localToast(
            isEn
              ? `Unsupported document format "${file.name}". Only PDF, CSV, TXT, JSON, and MD are supported.`
              : `暂不支持文档格式「${file.name}」，仅支持 PDF、CSV、TXT、JSON、MD。`,
            'warning'
          );
          continue;
        }

        if (!inMemoryText || !inMemoryText.trim()) {
          localToast(
            isEn
              ? `Document "${file.name}" has no extractable text content and was skipped.`
              : `文档「${file.name}」正文为空或无可提取文本，已忽略。`,
            'warning'
          );
          continue;
        }

        if (inMemoryText.length > 30000) {
          inMemoryText = inMemoryText.slice(0, 30000) + '\n\n[...内容过长，已就地截取前 30,000 字符...]';
          textTruncated = true;
        }
      }

      // 2. Pre-sign request with server quota validation
      let previewUrl = null;
      if (modality === 'image' || (file.type && file.type.startsWith('image/'))) {
        try {
          previewUrl = URL.createObjectURL(processedBlob || file);
        } catch (e) {}
      }

      const uploadBlob = processedBlob || file;
      const effectiveMimeType = (uploadBlob && uploadBlob.type) ? uploadBlob.type : (file.type || 'application/octet-stream');
      let effectiveFileName = file.name || 'attachment';
      if (modality === 'image' && effectiveMimeType === 'image/jpeg' && !/\.jpe?g$/i.test(effectiveFileName)) {
        effectiveFileName = /\.[a-z0-9]+$/i.test(effectiveFileName)
          ? effectiveFileName.replace(/\.[a-z0-9]+$/i, '.jpg')
          : `${effectiveFileName}.jpg`;
      }

      const fileDesc = {
        name: effectiveFileName,
        size: uploadBlob.size || file.size,
        type: effectiveMimeType,
        modality,
        previewUrl,
        assetId: crypto.randomUUID(),
        r2Key: null,
        inMemoryText, textTruncated,
        rawFile: uploadBlob,
        uploadStatus: inMemoryText ? 'ready' : 'uploading'
      };

      selectedFiles.push(fileDesc);
      renderFileChips();

      // If already parsed text, no remote upload needed
      if (inMemoryText) {
        fileDesc.uploadStatus = 'ready';
        renderFileChips();
        continue;
      }

      try {
        if (uploadBlob.size > 25 * 1024 * 1024) {
          localToast(isEn ? 'File exceeds maximum 25MB limit.' : '单文件超出 25MB 大小限制，请精简后重试。', 'error');
          selectedFiles = selectedFiles.filter(f => f.assetId !== fileDesc.assetId);
          renderFileChips();
          continue;
        }

        const isLargeFile = uploadBlob.size > 4 * 1024 * 1024;
        let uploadedDirectly = false;

        if (isLargeFile) {
          // Tier B: Presigned S3 direct upload for large files (> 4MB and <= 25MB)
          try {
            const presignRes = await fetch('/api/upload/presign', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                file_name: effectiveFileName,
                file_size: uploadBlob.size,
                mime_type: effectiveMimeType,
                modality
              })
            });

            if (presignRes.status === 403) {
              selectedFiles = selectedFiles.filter(f => f.assetId !== fileDesc.assetId);
              renderFileChips();
              window.showZeroBalanceModal();
              return;
            }

            if (presignRes.ok) {
              const presignData = await presignRes.json();
              const putRes = await fetch(presignData.uploadUrl, {
                method: 'PUT',
                body: uploadBlob,
                headers: { 'Content-Type': effectiveMimeType }
              });

              if (putRes.ok) {
                fileDesc.r2Key = presignData.r2Key;
                fileDesc.assetId = presignData.assetId;
                uploadedDirectly = true;
              } else {
                console.warn(`S3 direct upload failed with status ${putRes.status}, falling back to worker proxy upload`);
              }
            } else if (presignRes.status === 400 && (await presignRes.json().catch(() => null))?.error === 'invalid_modality') {
              fileDesc.uploadStatus = 'error';
              renderFileChips();
              localToast(isEn ? 'Unsupported attachment type.' : '不支持此附件类型。', 'error');
              continue;
            } else {
              console.warn('Presign endpoint failed, falling back to worker proxy upload');
            }
          } catch (s3Err) {
            console.warn('S3 direct upload network exception, falling back to worker proxy upload:', s3Err);
          }
        }

        if (!uploadedDirectly) {
          // Tier A: Native same-origin direct upload (<= 25MB or fallback from failed S3 upload)
          const formData = new FormData();
          formData.append('file', uploadBlob, effectiveFileName);
          formData.append('modality', modality);

          const uploadRes = await fetch('/api/upload/file', {
            method: 'POST',
            body: formData
          });

          if (uploadRes.status === 403) {
            selectedFiles = selectedFiles.filter(f => f.assetId !== fileDesc.assetId);
            renderFileChips();
            window.showZeroBalanceModal();
            return;
          }

          if (!uploadRes.ok) {
            const errText = await uploadRes.text();
            throw new Error('Upload failed: ' + errText);
          }

          const uploadData = await uploadRes.json();
          fileDesc.r2Key = uploadData.r2Key;
          fileDesc.assetId = uploadData.assetId;
        }

        fileDesc.uploadStatus = 'ready';
        renderFileChips();
      } catch (uploadErr) {
        console.error('File upload error:', uploadErr);
        fileDesc.uploadStatus = 'error';
        renderFileChips();
        localToast(uploadErr.message || '附件存储失败，请重试', 'error');
      }
    }
  }

  function renderFileChips() {
    const container = document.getElementById('attachments-preview');
    if (!container) return;
    container.innerHTML = '';
    updateEstimation();
    
    if (selectedFiles.length === 0) {
      container.style.display = 'none';
      return;
    }
    container.style.display = 'flex';
    
    selectedFiles.forEach((file, index) => {
      const chip = document.createElement('div');
      chip.className = 'file-chip';
      const isReady = file.uploadStatus === 'ready';
      const isError = file.uploadStatus === 'error';
      const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';

      let statusBadge = '';
      if (isReady && file.textTruncated) {
        statusBadge = '<span class="local-parse-badge is-truncated">' + t('ui.cut') + '</span>';
      } else if (isReady) {
        statusBadge = `<span class="local-parse-badge success-flash">${isEn ? '✓ Ready' : '✓ 已就绪'}</span>`;
      } else if (isError) {
        statusBadge = `<span class="local-parse-badge" style="background:rgba(239,68,68,0.15);color:#ef4444;">${isEn ? '⚠ Failed' : '⚠ 上传失败'}</span>`;
      } else {
        statusBadge = `<span class="local-parse-badge">${isEn ? '⏳ Uploading...' : '⏳ 存储中...'}</span>`;
      }

      chip.innerHTML = `
        ${statusBadge}
        <button type="button" class="file-name" aria-expanded="false">${escapeHtml(file.name)}</button>
        <button type="button" class="file-chip-close" data-index="${index}" aria-label="${escapeHtml(t('ui.remove') + ' ' + file.name)}">✕</button>
      `;
      const name = chip.querySelector('.file-name');
      if (name) name.onclick = () => name.setAttribute('aria-expanded', String(name.getAttribute('aria-expanded') !== 'true'));
      container.appendChild(chip);
    });

    document.querySelectorAll('.file-chip-close').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.target.closest('.file-chip-close').getAttribute('data-index'));
        selectedFiles.splice(idx, 1);
        renderFileChips();
      });
    });
  }

  // ==========================================
  // Interactive DAG Workstation & Chat Orchestration Engine
  // ==========================================

  function createEmptyGitState() {
    return {
      commits: {},
      commitOrder: [],
      branches: {
        main: {
          branchId: 'main',
          topic: '初始任务',
          headCommitId: null,
          isMediaBranch: false,
          lastValidSummary: '',
          lineageAssetIds: []
        }
      },
      activeBranchId: 'main',
      assetVault: {},
      perceptualCacheIndex: {}
    };
  }

  function syncLegacyGlobalsFromGitState() {
    const gs = window.gitState || createEmptyGitState();
    window.gitState = gs;
    window.activeBranchId = gs.activeBranchId || 'main';
    window.sessionBranches = {};
    Object.values(gs.branches || {}).forEach(b => {
      window.sessionBranches[b.branchId] = {
        branchId: b.branchId,
        topic: b.topic,
        isMediaBranch: !!b.isMediaBranch,
        lastValidSummary: b.lastValidSummary || '',
        assetIds: Array.isArray(b.lineageAssetIds) ? [...b.lineageAssetIds] : [],
        headCommitId: b.headCommitId || null
      };
    });
    window.sessionAssets = Object.values(gs.assetVault || {});
    window.lastHadMedia = window.sessionAssets.some(a => {
      const m = a.modality || (a.type && a.type.startsWith('image/') ? 'image' : (a.type && a.type.startsWith('audio/') ? 'audio' : ''));
      return m === 'image' || m === 'audio';
    });
    workspaceView.sync(
      window.historyAccountId ? gs : null,
      typeof getWorkspaceSyncOptions === 'function' ? getWorkspaceSyncOptions() : undefined
    );
  }

  function commitTurnTransaction(tx) {
    const gs = window.gitState || createEmptyGitState();
    window.gitState = gs;
    const commitId = tx.runId || ('commit-' + Date.now());
    // Idempotency & Acyclic Guard: duplicate completion receipt for the same runId must NEVER re-commit or form self-loops
    if (!commitId || gs.commits[commitId]) {
      return;
    }
    const trace = tx.trace || window._pendingRoundTrace || {};
    const intent = trace.intent_state || window.currentRoundIntentState || null;
    const promptSnippet = (tx.userPrompt || window.lastUserPrompt || '').slice(0, 50);
    const stagedUploads = Array.isArray(window._currentStagedNewFiles) ? window._currentStagedNewFiles : [];
    const generatedMedia = Array.isArray(window._currentRoundGeneratedAssets) ? window._currentRoundGeneratedAssets : [];
    const mountedAssets = Array.isArray(window.currentRoundAssets) ? window.currentRoundAssets : [];
    const hasMediaInTurn =
      mountedAssets.some(a => a.modality === 'image' || a.modality === 'audio') ||
      generatedMedia.length > 0;

    // 1. Determine final delivery branch AFTER execution succeeds (never on dag_plan)
    let targetBranchId = trace.target_branch_id || gs.activeBranchId || 'main';
    let parents = [];
    if (intent === 'DETACH_RESET') {
      const isInitialMainEmpty =
        Object.keys(gs.commits).length === 0 &&
        (!gs.branches.main || !gs.branches.main.headCommitId);
      if (isInitialMainEmpty) {
        targetBranchId = 'main';
      } else {
        targetBranchId = (hasMediaInTurn ? 'branch_media_' : 'branch_chat_') + Date.now();
      }
      parents = [];
    } else {
      if (!gs.branches[targetBranchId]) {
        gs.branches[targetBranchId] = {
          branchId: targetBranchId,
          topic: promptSnippet || (hasMediaInTurn ? '多模态媒体分析' : '常规任务对话'),
          headCommitId: null,
          isMediaBranch: hasMediaInTurn,
          lastValidSummary: '',
          lineageAssetIds: []
        };
      }
      const targetHead = gs.branches[targetBranchId].headCommitId;
      if (targetHead && targetHead !== commitId) parents.push(targetHead);
    }
    parents = Array.from(new Set(parents.filter(pid => pid && pid !== commitId)));
    const sourceRefs = (trace.mounted_asset_bindings || [])
      .filter(b => b && b.bind_mode !== 'DROP')
      .map(b => {
        const hist = gs.assetVault[b.asset_id];
        return hist ? {
          asset_id: b.asset_id,
          branch_id: hist.branchId || hist.branch_id || targetBranchId,
          commit_id: hist.introducedCommitId || hist.introduced_commit_id || null,
          bind_mode: b.bind_mode
        } : null;
      })
      .filter(Boolean);
    const introducedIds = [];
    const generatedIds = [];

    const committedRoundIndex = Math.max(
      Number(tx.roundIndex) ||
        Number(window._activeRequestRoundIndex) ||
        Number(window._lastChatEnvelope?.round_index) ||
        (computeConfirmedSessionRoundIndex(gs) + 1),
      1
    );
    // 2. Commit staged uploads & generated media atomically to Asset Vault with exact provenance
    stagedUploads.forEach(f => {
      const aid = f.assetId || f.id;
      if (!aid) return;
      introducedIds.push(aid);
      gs.assetVault[aid] = {
        ...f,
        id: aid,
        assetId: aid,
        origin: 'upload',
        isNew: false,
        branchId: targetBranchId,
        introducedCommitId: commitId,
        introducedRound: committedRoundIndex
      };
    });

    generatedMedia.forEach(g => {
      const aid = g.assetId || g.id;
      if (!aid) return;
      generatedIds.push(aid);
      gs.assetVault[aid] = {
        ...g,
        id: aid,
        assetId: aid,
        origin: 'generated',
        isNew: false,
        branchId: targetBranchId,
        introducedCommitId: commitId,
        introducedRound: committedRoundIndex
      };
    });

    // 3. Merge perceptual L1 cache updates emitted by dispatcher
    if (Array.isArray(tx.perceptualEntries)) {
      tx.perceptualEntries.forEach(entry => {
        if (entry && entry.source_digest) {
          gs.perceptualCacheIndex[entry.source_digest] = entry;
          Object.values(gs.assetVault).forEach(va => {
            const vaDigest = va.sourceDigest || va.r2Key || va.r2_key;
            if (vaDigest === entry.source_digest) {
              va.summarySnippet = entry.summary_snippet;
              va.cachedPerceptualText = entry.extracted_text;
            }
          });
        }
      });
    }

    // 4. Compute branch lineage asset set (bounded by DETACH_RESET)
    const targetBranch = gs.branches[targetBranchId] || {
      branchId: targetBranchId,
      topic: promptSnippet || (hasMediaInTurn ? '多模态媒体分析' : '常规任务对话'),
      headCommitId: null,
      isMediaBranch: hasMediaInTurn,
      lastValidSummary: '',
      lineageAssetIds: []
    };
    const lineageSet = new Set(
      intent === 'DETACH_RESET'
        ? []
        : Array.isArray(targetBranch.lineageAssetIds)
          ? targetBranch.lineageAssetIds
          : []
    );
    (trace.mounted_asset_bindings || []).forEach(b => {
      if (b && b.bind_mode !== 'DROP' && gs.assetVault[b.asset_id]) {
        lineageSet.add(b.asset_id);
      }
    });
    introducedIds.forEach(id => lineageSet.add(id));
    generatedIds.forEach(id => lineageSet.add(id));

    const summaryText = tx.finalOutput ? tx.finalOutput.slice(0, 4000) : '';
    if (
      promptSnippet &&
      (!targetBranch.topic ||
        targetBranch.topic === '初始任务' ||
        targetBranch.topic === '常规任务对话' ||
        targetBranch.topic === '多模态媒体分析')
    ) {
      targetBranch.topic = promptSnippet;
    }
    if (hasMediaInTurn) targetBranch.isMediaBranch = true;
    if (summaryText) targetBranch.lastValidSummary = summaryText;
    targetBranch.headCommitId = commitId;
    targetBranch.lineageAssetIds = Array.from(lineageSet);
    gs.branches[targetBranchId] = targetBranch;

    // 5. Append CommitNode & advance active HEAD pointer
    gs.commits[commitId] = {
      commit_id: commitId,
      parents,
      branch_id: targetBranchId,
      evidence_source_branches: Array.isArray(trace.source_branch_ids) ? [...trace.source_branch_ids] : [],
      source_refs: sourceRefs,
      round_index: committedRoundIndex,
      revision: tx.revision || 1,
      intent_op: intent,
      user_prompt: tx.userPrompt || '',
      mounted_assets: (trace.mounted_asset_bindings || []).filter(b => b.bind_mode !== 'DROP'),
      introduced_asset_ids: introducedIds,
      generated_asset_ids: generatedIds,
      template_id: window.currentRunningTemplateId || null,
      output_summary: summaryText,
      timestamp: Date.now()
    };
    if (!gs.commitOrder.includes(commitId)) {
      gs.commitOrder.push(commitId);
    }
    gs.activeBranchId = targetBranchId;
    window.chatRoundIndex = Math.max(
      Number(window.chatRoundIndex) || 0,
      committedRoundIndex,
      computeConfirmedSessionRoundIndex(gs)
    );
    window._currentPreFlightSnapshot = null;
    window._activeRequestRoundIndex = null;

    if (summaryText) {
      window.lastRoundSummary = summaryText;
      window.currentDagBaseSummary = summaryText;
    }
    window._currentStagedNewFiles = [];
    window._currentRoundGeneratedAssets = [];
    if (typeof clearBrowserLocalNodeExecCache === 'function') clearBrowserLocalNodeExecCache();
    window._pendingRoundTrace = null;
    syncLegacyGlobalsFromGitState();
  }

  function computeConfirmedSessionRoundIndex(gs) {
    if (!gs || typeof gs !== 'object') return 0;
    let maxRound = Array.isArray(gs.commitOrder) ? gs.commitOrder.length : 0;
    if (gs.commits && typeof gs.commits === 'object') {
      for (const commit of Object.values(gs.commits)) {
        const ri = Number(commit?.round_index);
        if (Number.isFinite(ri) && ri > maxRound) {
          maxRound = Math.floor(ri);
        }
      }
    }
    return maxRound;
  }

  // Canvas micro-tuning revision update ("continue from this version"):
  // Updates the displayed revision & active summary WITHOUT appending a new commit to commitOrder or changing parents[].
  function recordCanvasRevisionUpdate(revInfo) {
    const gs = window.gitState || createEmptyGitState();
    window.gitState = gs;
    const baseCommitId = revInfo.baseRunId;
    const summaryText = revInfo.finalOutput ? revInfo.finalOutput.slice(0, 4000) : '';
    const baseCommit = baseCommitId ? gs.commits[baseCommitId] : null;
    if (baseCommit) {
      baseCommit.revision = revInfo.revision || baseCommit.revision || 1;
      baseCommit.template_id = window.currentRunningTemplateId || baseCommit.template_id;
      if (summaryText) {
        baseCommit.output_summary = summaryText;
      }
      const targetBranch = gs.branches[baseCommit.branch_id];
      if (targetBranch && targetBranch.headCommitId === baseCommitId && summaryText) {
        targetBranch.lastValidSummary = summaryText;
      }
    } else if (gs.activeBranchId && gs.branches[gs.activeBranchId] && summaryText) {
      gs.branches[gs.activeBranchId].lastValidSummary = summaryText;
    }
    if (Array.isArray(revInfo.perceptualEntries)) {
      revInfo.perceptualEntries.forEach(entry => {
        if (entry && entry.source_digest) {
          gs.perceptualCacheIndex[entry.source_digest] = entry;
        }
      });
    }
    const confirmedRound = computeConfirmedSessionRoundIndex(gs);
    if (confirmedRound > 0) {
      window.chatRoundIndex = Math.max(Number(window.chatRoundIndex) || 0, confirmedRound);
    }
    window._currentPreFlightSnapshot = null;
    window._activeRequestRoundIndex = null;
    if (summaryText) {
      window.lastRoundSummary = summaryText;
      window.currentDagBaseSummary = summaryText;
    }
    window._currentStagedNewFiles = [];
    window._currentRoundGeneratedAssets = [];
    syncLegacyGlobalsFromGitState();
  }

  function hydrateGitStateFromServer(serverSnap, { preserveCanvasRevision = false } = {}) {
    if (!serverSnap || typeof serverSnap !== 'object') return false;
    const hasData =
      (serverSnap.commit_order && serverSnap.commit_order.length > 0) ||
      (serverSnap.branch_catalog && serverSnap.branch_catalog.length > 0) ||
      (serverSnap.session_asset_ledger && serverSnap.session_asset_ledger.length > 0) ||
      serverSnap.occupancy_phase === 'AWAITING_COMMIT';
    if (!hasData) return false;

    const gs = createEmptyGitState();
    gs.activeBranchId = serverSnap.active_branch_id || 'main';
    gs.commitOrder = Array.isArray(serverSnap.commit_order) ? [...serverSnap.commit_order] : [];
    gs.commits = serverSnap.commits ? JSON.parse(JSON.stringify(serverSnap.commits)) : {};
    if (serverSnap.branches && typeof serverSnap.branches === 'object') {
      Object.values(serverSnap.branches).forEach(b => {
        if (!b || !b.branch_id) return;
        gs.branches[b.branch_id] = {
          branchId: b.branch_id,
          topic: b.topic || '主线任务',
          headCommitId: b.head_commit_id || null,
          isMediaBranch: Array.isArray(b.dominant_modalities) && b.dominant_modalities.some(m => m === 'image' || m === 'audio' || m === 'text_doc'),
          lastValidSummary: b.last_summary || '',
          lineageAssetIds: Array.isArray(b.lineage_asset_ids) ? [...b.lineage_asset_ids] : []
        };
      });
    }
    if (Array.isArray(serverSnap.session_asset_ledger)) {
      serverSnap.session_asset_ledger.forEach(a => {
        if (!a || !a.asset_id) return;
        gs.assetVault[a.asset_id] = {
          id: a.asset_id,
          assetId: a.asset_id,
          name: a.filename || a.asset_id,
          filename: a.filename || a.asset_id,
          modality: a.modality,
          mime_type: a.mime_type,
          type: a.mime_type,
          file_size: a.file_size || 0,
          size: a.file_size || 0,
          r2_key: a.r2_key,
          r2Key: a.r2_key,
          source_digest: a.source_digest,
          sourceDigest: a.source_digest,
          origin: a.origin || 'upload',
          branchId: a.branch_id || gs.activeBranchId,
          introducedCommitId: a.introduced_commit_id,
          introducedRound: a.introduced_round || 1,
          summarySnippet: a.summary_snippet || '',
          cachedPerceptualText: a.cached_perceptual_text
        };
      });
    }
    if (serverSnap.perceptual_cache && typeof serverSnap.perceptual_cache === 'object') {
      gs.perceptualCacheIndex = JSON.parse(JSON.stringify(serverSnap.perceptual_cache));
    }
    window.gitState = gs;
    syncLegacyGlobalsFromGitState();

    // Reconcile active branch summary, round index, and frozen baseline revision
    const activeHeadId = gs.branches[gs.activeBranchId]?.headCommitId || gs.commitOrder[gs.commitOrder.length - 1] || null;
    const activeHeadCommit = activeHeadId ? gs.commits[activeHeadId] : null;
    const hydratedSummary =
      gs.branches[gs.activeBranchId]?.lastValidSummary ||
      activeHeadCommit?.output_summary ||
      '';
    if (activeHeadCommit || hydratedSummary) {
      window.lastRoundSummary = hydratedSummary;
      window.currentDagBaseSummary = hydratedSummary;
      if (window._currentRoundFrozenInput && !window._currentRoundFrozenInput.baseSummary) {
        window._currentRoundFrozenInput.baseSummary = hydratedSummary;
      }
    }
    const confirmedServerRound = computeConfirmedSessionRoundIndex(gs);
    if (confirmedServerRound > 0) {
      window.chatRoundIndex = confirmedServerRound;
    } else if (serverSnap.occupancy_phase !== 'AWAITING_COMMIT' && serverSnap.occupancy_phase !== 'EXECUTING') {
      window.chatRoundIndex = 0;
    }
    const input = window._currentRoundFrozenInput;
    // A failed new question can be retried as a new run. It has no committed base to refresh.
    const frozen = input?.failedAssistantId && !input.baseRunId ? null : input;
    if (frozen && activeHeadCommit && (frozen.baseRunId !== activeHeadId ||
        (preserveCanvasRevision && Number(frozen.committedRevision) !== Number(activeHeadCommit.revision || 1)))) {
      // A newer branch head supplies follow-up context, never the identity of another canvas.
      frozen.readOnly = true;
      window.pendingModifiedRoleIds?.clear();
      renderMacroRoute();
    } else if (frozen && activeHeadCommit) {
      frozen.committedRevision = Number(activeHeadCommit.revision || 1);
      frozen.revision = frozen.committedRevision;
      frozen.candidateRevision = null;
      const headRound = Number(activeHeadCommit.round_index);
      if (Number.isFinite(headRound) && headRound > 0) {
        window._currentRoundFrozenInput.roundIndex = Math.floor(headRound);
      }
    }
    if (serverSnap.occupancy_phase === 'AWAITING_COMMIT' && serverSnap.awaiting_commit) {
      setAwaitingCommitResolutionState(true, serverSnap.awaiting_commit);
      if (typeof document !== 'undefined') {
        const flowEl = document.getElementById('messages-flow');
        if (flowEl && !flowEl.querySelector('.dag-awaiting-commit-recovery-banner')) {
          const banner = document.createElement('div');
          banner.className = 'dag-execution-error-banner dag-awaiting-commit-recovery-banner';
          banner.style.cssText = 'color:#f59e0b; background:rgba(245,158,11,0.1); border:1px solid rgba(245,158,11,0.35); padding:10px 14px; border-radius:8px; margin-top:10px; font-size:0.86rem;';
          const messageKey = serverSnap.awaiting_commit.can_retry_commit ? 'ui.result_waiting' :
            (serverSnap.awaiting_commit.exec_owner === 'BROWSER_TAIL' ? 'ui.pending_browser' : 'ui.pending_unavailable');
          banner.innerHTML = `<div data-i18n="${messageKey}">${t(messageKey)}</div>`;
          const btnRow = document.createElement('div');
          btnRow.style.cssText = 'display:flex; gap:8px; margin-top:8px; flex-wrap:wrap;';
          const pendingRunId = serverSnap.awaiting_commit.run_id;
          banner.dataset.runId = pendingRunId;
          const sessionId = window.chatSessionId;
          const accountId = window.historyAccountId;
          const matchesSession = captureCommitScope().current;
          if (serverSnap.awaiting_commit.can_retry_commit && window.chatSessionId) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'chat-action-btn';
            retryBtn.style.cssText = 'padding:4px 10px;';
            retryBtn.dataset.i18n = 'ui.retry_commit';
            retryBtn.textContent = t('ui.retry_commit');
            retryBtn.onclick = async () => {
              if (!matchesSession() || window._awaitingCommitMeta?.run_id !== pendingRunId) return;
              retryBtn.disabled = true;
              abandonBtn.disabled = true;
              try {
                const r = await fetch('/api/session/' + encodeURIComponent(sessionId) + '/commit-retry', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ run_id: pendingRunId })
                });
                if (!matchesSession() || window._awaitingCommitMeta?.run_id !== pendingRunId) return;
                if (!r.ok) {
                  const error = await r.json().catch(() => null);
                  if (!matchesSession() || window._awaitingCommitMeta?.run_id !== pendingRunId) return;
                  if (error?.error === 'asset_unavailable') rejectUnavailableMedia(banner, pendingRunId);
                  else localToast(t('ui.check_pending_failed'), 'warning');
                  return;
                }
                isAwaitingRunResult = true;
                setAwaitingCommitResolutionState(false);
                banner.remove();
                if (activeRunLookup?.runId === pendingRunId && activeRunLookup.sessionId === sessionId &&
                    activeRunLookup.accountId === accountId) {
                  await activeRunLookup.checkAfterCommit();
                } else {
                  const assistantId = 'recovered-' + crypto.randomUUID();
                  const response = document.createElement('div');
                  response.id = 'response-text-' + assistantId;
                  response.className = 'chat-response-text';
                  flowEl.appendChild(response);
                  currentActiveAssistantId = assistantId;
                  await resolveInterruptedRun({ accountId, sessionId, runId: pendingRunId, assistantId,
                    userText: '', restored: true, signal: new AbortController().signal });
                }
              } catch (error) {
                console.warn('Retry save failed:', error);
              } finally {
                retryBtn.disabled = false;
                abandonBtn.disabled = false;
              }
            };
            btnRow.appendChild(retryBtn);
          }
          const abandonBtn = document.createElement('button');
          abandonBtn.type = 'button';
          abandonBtn.className = 'chat-action-btn';
          abandonBtn.style.cssText = 'padding:4px 10px; color:#ef4444;';
          abandonBtn.dataset.i18n = 'ui.discard';
          abandonBtn.textContent = t('ui.discard');
          abandonBtn.onclick = async () => {
            if (!matchesSession() || window._awaitingCommitMeta?.run_id !== pendingRunId) return;
            abandonBtn.disabled = true;
            const abRes = await abandonPendingCommit(pendingRunId);
            if (abRes?.ok) {
              banner.remove();
              if (activeRunLookup?.runId === pendingRunId && matchesSession()) await activeRunLookup.check();
            }
            else abandonBtn.disabled = false;
          };
          btnRow.appendChild(abandonBtn);
          banner.appendChild(btnRow);
          flowEl.appendChild(banner);
        }
      }
    } else if (!serverSnap.occupancy_phase && isAwaitingCommitResolution) {
      setAwaitingCommitResolutionState(false);
    }
    return true;
  }

  window.chatSessionId = window.chatSessionId || crypto.randomUUID();
  window.chatRoundIndex = window.chatRoundIndex || 0;
  window.lastRoundSummary = window.lastRoundSummary || '';
  window.currentDagBaseSummary = window.currentDagBaseSummary || '';
  window.lastHadMedia = false;
  window.gitState = window.gitState || createEmptyGitState();
  syncLegacyGlobalsFromGitState();
  window._currentPreFlightSnapshot = null;
  window._currentStagedNewFiles = [];
  window._currentRoundGeneratedAssets = [];
  window._pendingRoundTrace = null;
  window._pendingClarificationContext = null;
  window.currentRunningTemplateId = window.currentRunningTemplateId || null;
  window.activeChatAbortController = null;
  let activeDagNodes = [];
  let currentCandidateTemplates = [];
  let macroRouteSnapshot = false;
  let macroRouteStatus = null;
  let currentActiveAssistantId = null;
  let currentActiveRunId = null;

  // Console Back Button & Workflow State Management
  let isWorkflowExecuting = false;
  let isAwaitingCommitResolution = false;
  let activeRunLookup = null;
  let isAwaitingRunResult = false;
  let historyOpenRequest = 0;
  let pendingDownloadCancellation = null;
  window.isAwaitingCommitResolution = false;
  function setWorkflowExecutionLocked(isLocked) {
    const cancellingDownload = pendingDownloadCancellation?.sessionId === window.chatSessionId;
    const effectiveLocked = !!isLocked || !!isAwaitingCommitResolution || isAwaitingRunResult || cancellingDownload;
    isWorkflowExecuting = !!isLocked || isAwaitingRunResult || cancellingDownload;
    window.isWorkflowExecuting = effectiveLocked;
    updateEstimation();
    if (effectiveLocked) {
      historySelection = null;
      if (typeof clearHistoryOpeningTarget === 'function') clearHistoryOpeningTarget();
    }
    updateHistoryNavigation();
    const macroCapsuleBtn = document.getElementById('macro-capsule-btn');
    const macroDropdown = document.getElementById('macro-dropdown');
    const nodesContainer = document.getElementById('dag-nodes-container');
    const rerouteBtn = document.getElementById('macro-reroute-btn');
    const nodeInspector = document.getElementById('node-inspector-popover');
    const sendBtn = document.getElementById('send-btn');
    const chatInput = document.getElementById('chat-input');
    const inputArea = document.getElementById('input-area');
    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';

    if (effectiveLocked) {
      if (macroCapsuleBtn) {
        macroCapsuleBtn.classList.add('is-locked');
        macroCapsuleBtn.setAttribute(
          'title',
          isAwaitingCommitResolution
            ? (isEn ? 'Pending commit must be saved or abandoned first' : '存在待保存结果，请先重试提交或放弃')
            : (isEn ? 'Workflow executing, route locked' : '工作流执行中，暂不可修改路线')
        );
      }
      if (macroDropdown) macroDropdown.style.display = 'none';
      if (nodesContainer) nodesContainer.classList.add('is-executing');
      const sinkAnchor = document.getElementById('dag-sink-anchor');
      if (sinkAnchor) {
        if (isLocked) sinkAnchor.classList.add('is-executing');
        sinkAnchor.classList.remove('completed');
      }
      if (rerouteBtn) rerouteBtn.disabled = true;
      if (nodeInspector) nodeInspector.style.display = 'none';
      if (sendBtn) sendBtn.disabled = true;
      if (chatInput) {
        chatInput.disabled = true;
        chatInput.placeholder = isAwaitingCommitResolution
          ? (isEn ? '⏳ Pending commit: Retry or Abandon before continuing...' : '⏳ 存在待保存结果，请先点击重试提交或放弃此结果...')
          : (isEn ? '⚡ Workflow executing, please wait...' : '⚡ 工作流执行中，请稍候...');
      }
      if (inputArea) inputArea.classList.add('is-locked-input');
      currentInspectedNodeRoleId = null;
    } else {
      if (macroCapsuleBtn) {
        macroCapsuleBtn.classList.remove('is-locked');
        macroCapsuleBtn.setAttribute('title', t('ui.switch'));
      }
      if (nodesContainer) nodesContainer.classList.remove('is-executing');
      const sinkAnchor = document.getElementById('dag-sink-anchor');
      if (sinkAnchor) sinkAnchor.classList.remove('is-executing');
      if (sendBtn) sendBtn.disabled = false;
      if (chatInput) {
        chatInput.disabled = false;
        chatInput.placeholder = isEn 
          ? 'Enter prompt to analyze image, audio or text...' 
          : '输入指令，分析图片，音频或文本。';
      }
      if (inputArea) inputArea.classList.remove('is-locked-input');
      if (typeof updateRerouteButtonState === 'function') updateRerouteButtonState();
      if (
        workspaceView.getViewMode() === 'history_dag' &&
        historyDagPreviewState.commitId &&
        historyDagPreviewState.paginationPaused
      ) {
        historyDagPreviewState.paginationPaused = false;
        const row = workspaceView.getCommitRow(historyDagPreviewState.commitId);
        if (row) {
          const res = resolveCommitHistoryRuns(row, _sessionHistoryCache);
          historyDagPreviewState.lastResolution = res;
          renderHistoryDagView(row, res);
        }
      }
    }

    // Keep live run status visible when inspecting Session Tree or History DAG
    const livePill = document.getElementById('workspace-live-run-pill');
    const livePillText = document.getElementById('workspace-live-run-text');
    const histLivePill = document.getElementById('history-dag-live-pill');
    const histLiveText = document.getElementById('history-dag-live-text');
    const treeLiveBanner = document.getElementById('session-tree-live-banner');
    const treeLiveBannerText = document.getElementById('session-tree-live-banner-text');
    const treeBackLiveBtn = document.getElementById('session-tree-back-live-btn');
    if (treeBackLiveBtn && !treeBackLiveBtn.dataset.boundLiveReturn) {
      treeBackLiveBtn.dataset.boundLiveReturn = '1';
      treeBackLiveBtn.addEventListener('click', () => {
        workspaceView.showTree(false);
      });
    }
    const badgeKey = isAwaitingCommitResolution ? 'workspace.live_awaiting_badge' : 'workspace.live_running_badge';
    const bannerKey = isAwaitingCommitResolution ? 'workspace.live_awaiting_banner' : 'workspace.live_running_banner';
    if (livePill) {
      livePill.hidden = !effectiveLocked;
      livePill.classList.toggle('is-awaiting', !!isAwaitingCommitResolution);
      if (livePillText) {
        livePillText.dataset.i18n = badgeKey;
        livePillText.textContent = t(badgeKey);
      }
    }
    if (histLivePill) {
      histLivePill.hidden = !effectiveLocked;
      histLivePill.classList.toggle('is-awaiting', !!isAwaitingCommitResolution);
      if (histLiveText) {
        histLiveText.dataset.i18n = badgeKey;
        histLiveText.textContent = t(badgeKey);
      }
    }
    if (treeLiveBanner) {
      treeLiveBanner.hidden = !effectiveLocked;
      treeLiveBanner.classList.toggle('is-awaiting', !!isAwaitingCommitResolution);
      if (treeLiveBannerText) {
        treeLiveBannerText.dataset.i18n = bannerKey;
        treeLiveBannerText.textContent = t(bannerKey);
      }
    }
    if (effectiveLocked) {
      const frozenBar = document.getElementById('frozen-rerun-context-bar');
      if (frozenBar) frozenBar.hidden = true;
      document.getElementById('workbench-canvas-pane')?.classList.remove('has-frozen-rerun');
    }
  }

  function setAwaitingCommitResolutionState(awaiting, pendingMeta = null) {
    isAwaitingCommitResolution = !!awaiting;
    window.isAwaitingCommitResolution = isAwaitingCommitResolution;
    window._awaitingCommitMeta = awaiting ? (pendingMeta || null) : null;
    if (isAwaitingCommitResolution) {
      setWorkflowExecutionLocked(true);
    } else {
      setWorkflowExecutionLocked(false);
    }
  }

  function rejectUnavailableMedia(banner, runId) {
    if (!runId || window._awaitingCommitMeta?.run_id !== runId) return;
    if (activeRunLookup?.runId === runId) {
      activeRunLookup = null;
      isAwaitingRunResult = false;
      document.getElementById('response-text-' + currentActiveAssistantId)?.replaceChildren();
    }
    rollbackTurnToPreFlight({ restoreFrozenInput: true });
    setAwaitingCommitResolutionState(false);
    clearFirstRun(window.historyAccountId, window.chatSessionId, runId);
    banner.classList.remove('dag-awaiting-commit-recovery-banner');
    banner.dataset.i18n = 'ui.asset_unavailable';
    banner.textContent = t('ui.asset_unavailable');
  }

  function captureCommitScope() {
    const accountId = window.historyAccountId;
    const sessionId = window.chatSessionId;
    const generation = historyOpenRequest;
    return {
      accountId, sessionId,
      current: () => accountId === window.historyAccountId && sessionId === window.chatSessionId &&
        generation === historyOpenRequest
    };
  }

  async function abandonPendingCommit(runId) {
    const scope = captureCommitScope();
    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    const targetRunId = runId || window._awaitingCommitMeta?.run_id || window._activeServerRunId || '';
    if (!window.chatSessionId || !targetRunId) {
      setAwaitingCommitResolutionState(false);
      rollbackTurnToPreFlight();
      return { ok: true, localOnly: true };
    }
    const res = await fetch('/api/session/' + encodeURIComponent(window.chatSessionId) + '/abandon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: targetRunId })
    });
    const body = await res.json().catch(() => ({}));
    if (!scope.current()) return { ok: false };
    if (res.status === 409 && body.error === 'already_committed' && body.authoritative_git_state) {
      setAwaitingCommitResolutionState(false);
      window._isCurrentTurnRolledBack = false;
      window._currentPreFlightSnapshot = null;
      window._activeRequestRoundIndex = null;
      hydrateGitStateFromServer(body.authoritative_git_state);
      localToast(isEn ? 'Result was already committed to server.' : '该结果此前已成功保存到服务端。', 'info');
      return { ok: true, alreadyCommitted: true };
    }
    if (!res.ok && res.status !== 404) {
      localToast(body.message || (isEn ? 'Failed to abandon pending result.' : '放弃待保存结果失败，请稍后重试。'), 'warning');
      return { ok: false, error: body.message || 'abandon_failed' };
    }
    setAwaitingCommitResolutionState(false);
    rollbackTurnToPreFlight();
    if (body.authoritative_git_state) {
      hydrateGitStateFromServer(body.authoritative_git_state);
    }
    localToast(isEn ? 'Pending result abandoned and restored to last saved revision.' : '已放弃未保存结果，并恢复到上一成功基线。', 'info');
    clearFirstRun(scope.accountId, scope.sessionId, targetRunId);
    return { ok: true };
  }

  function triggerInputAttentionGlow() {
    const inputArea = document.getElementById('input-area');
    const input = document.getElementById('chat-input');
    if (inputArea) {
      inputArea.classList.remove('input-attention-pulse');
      void inputArea.offsetWidth; // Force DOM reflow
      inputArea.classList.add('input-attention-pulse');
      setTimeout(() => {
        inputArea.classList.remove('input-attention-pulse');
      }, 1600);
    }
    if (input) {
      input.focus();
    }
  }

  function setWorkflowActive(active) {
    const viewport = document.getElementById('workspace-viewport');
    const mobileSwitcher = document.getElementById('mobile-tab-switcher');
    const canvasPane = document.getElementById('workbench-canvas-pane');
    const streamPane = document.getElementById('stream-terminal-pane');
    const tabBtnCanvas = document.getElementById('tab-btn-canvas');
    const tabBtnStream = document.getElementById('tab-btn-stream');
    if (viewport) {
      if (active) {
        viewport.classList.add('workflow-active');
        if (canvasPane && streamPane && !canvasPane.classList.contains('tab-active') && !streamPane.classList.contains('tab-active')) {
          canvasPane.classList.add('tab-active');
          tabBtnCanvas?.classList.add('active');
          tabBtnStream?.classList.remove('active');
        }
        if (mobileSwitcher) {
          mobileSwitcher.classList.add('active');
          mobileSwitcher.style.display = '';
        }
        // Multi-frame measurement passes during and after workbench 500ms CSS split transition
        requestAnimationFrame(() => renderDagSvgConnectors());
        setTimeout(() => renderDagSvgConnectors(), 100);
        setTimeout(() => renderDagSvgConnectors(), 250);
        setTimeout(() => renderDagSvgConnectors(), 520);
      } else {
        viewport.classList.remove('workflow-active');
        if (mobileSwitcher) {
          mobileSwitcher.classList.remove('active');
          mobileSwitcher.style.display = 'none';
        }
      }
    }
  }

  function resetToRootInterface() {
    restoredLegacyConfirmedTurns = 0;
    historyRecoverySeq++;
    _historyRecoveryState = null;
    _currentActiveUserRowId = null;
    resetHistoryDagPreviewAndCache({ clearCache: true });
    workspaceView.reset();
    // 1. Abort active execution if running
    pendingDownloadCancellation = null;
    document.querySelector('#tab-btn-stream .run-alert')?.remove();
    historyOpenRequest++;
    activeRunLookup = null;
    isAwaitingRunResult = false;
    isAwaitingCommitResolution = false;
    window.isAwaitingCommitResolution = false;
    window._awaitingCommitMeta = null;
    setWorkflowExecutionLocked(false);
    if (window.activeChatAbortController) {
      try { window.activeChatAbortController.abort(); } catch (err) {}
    }
    // Explicitly terminate local worker thread and reset runner promise
    if (window._localWorker) {
      try { window._localWorker.terminate(); } catch (err) {}
      window._localWorker = null;
    }
    window._activeLocalRunnerPromise = null;

    // 2. Clear conversation messages flow completely so Stage 1 root view is pristine
    const messagesFlow = document.getElementById('messages-flow');
    if (messagesFlow) {
      messagesFlow.innerHTML = '';
    }

    // 3. Clear DAG canvas nodes, SVG lines, edge labels, and edge popover
    const nodesContainer = document.getElementById('dag-nodes-container');
    if (nodesContainer) nodesContainer.innerHTML = '';
    const svgCanvas = document.getElementById('dag-svg-canvas');
    if (svgCanvas) svgCanvas.innerHTML = '';
    const edgeLabelsLayer = document.getElementById('dag-edge-labels-layer');
    if (edgeLabelsLayer) edgeLabelsLayer.replaceChildren();
    closeDagEdgePopover();

    // 4. Hide Unified Control Bar & dropdown
    const controlBar = document.getElementById('unified-control-bar') || document.getElementById('macro-workflow-bar');
    if (controlBar) controlBar.style.display = 'none';
    const macroDropdown = document.getElementById('macro-dropdown');
    if (macroDropdown) macroDropdown.style.display = 'none';

    // 5. Hide arbitration and telemetry pills
    const arbBar = document.getElementById('arbitration-header-bar');
    if (arbBar) arbBar.style.display = 'none';
    const intentPill = document.getElementById('intent-pill');
    if (intentPill) intentPill.style.display = 'none';
    const cacheStreamPill = document.getElementById('cache-stream-pill');
    if (cacheStreamPill) cacheStreamPill.style.display = 'none';

    // 6. Hide Node Inspector
    const inspector = document.getElementById('node-inspector-popover');
    if (inspector) inspector.style.display = 'none';
    currentInspectedNodeRoleId = null;

    // 7. Clear user inputs & file attachments
    const input = document.getElementById('chat-input');
    if (input) {
      input.value = '';
      input.style.height = 'auto';
    }
    selectedFiles.length = 0;
    renderFileChips();
    if (typeof updateEstimation === 'function') updateEstimation();

    // 8. Cancel any active typewriter timer
    stopPromptTyping();

    // 9. Re-enable send button
    const sendBtn = document.getElementById('send-btn');
    if (sendBtn) sendBtn.disabled = false;

    // 10. Reset runtime session states for a fresh round
    window.chatSessionId = crypto.randomUUID();
    window._currentRoundFrozenInput = null;
    window.chatRoundIndex = 0;
    window._activeRequestRoundIndex = null;
    window.lastRoundSummary = '';
    window.currentDagBaseSummary = '';
    window.lastHadMedia = false;
    window.gitState = createEmptyGitState();
    syncLegacyGlobalsFromGitState();
    window._currentPreFlightSnapshot = null;
    window._currentStagedNewFiles = [];
    window._currentRoundGeneratedAssets = [];
    resetRunTrackingCaches({ clearFirstSaved: true });
    window._pendingRoundTrace = null;
    window._pendingClarificationContext = null;
    window.currentRunningTemplateId = null;
    window.currentRunningTemplateObj = null;
    macroRouteSnapshot = false;
    macroRouteStatus = null;
    window.lastUserPrompt = '';
    currentActiveRunId = null;
    currentActiveAssistantId = null;
    activeDagNodes = [];
    currentCandidateTemplates = [];
    renderMacroRoute();
    window.activeCustomRolePrompts = {};
    window.activeChosenRoleModels = {};
    window.originalNodeConfigs = {};

    // 11. Reset mobile tabs to default if switched
    const mobileSwitcher = document.getElementById('mobile-tab-switcher');
    if (mobileSwitcher) {
      mobileSwitcher.classList.remove('active');
      mobileSwitcher.style.display = 'none';
    }
    const tabBtnCanvas = document.getElementById('tab-btn-canvas');
    const tabBtnStream = document.getElementById('tab-btn-stream');
    const canvasPane = document.getElementById('workbench-canvas-pane');
    const streamPane = document.getElementById('stream-terminal-pane');
    if (tabBtnCanvas && tabBtnStream) {
      tabBtnCanvas.classList.add('active');
      tabBtnStream.classList.remove('active');
      canvasPane?.classList.add('tab-active');
      streamPane?.classList.remove('tab-active');
    }

    // 12. Switch viewport back to Stage 1 root interface
    setWorkflowActive(false);

    // 13. Focus input
    if (input) {
      input.focus();
    }
  }

  function initConsoleBackButton() {
    const handleBack = (e) => {
      e.stopPropagation();
      if (window.isWorkflowExecuting) {
        localToast(t(historyNavigationMessage()), 'info');
        return;
      }
      resetToRootInterface();
      triggerInputAttentionGlow();
    };
    const backBtn = document.getElementById('console-back-btn');
    if (backBtn) backBtn.addEventListener('click', handleBack);
    const mobileBackBtn = document.getElementById('mobile-back-to-home-btn');
    if (mobileBackBtn) mobileBackBtn.addEventListener('click', handleBack);
  }

  // Fixed Portal Popover Menu for History Drawer (Expands to the right)
  let currentMenuTarget = null;
  let currentMenuTriggerBtn = null;

  function findHistoryMoreButton(ref) {
    const drawer = document.getElementById('history-drawer');
    if (!drawer || !ref?.sessionId || ref.accountId !== window.historyAccountId) return null;
    const cards = Array.from(drawer.querySelectorAll('.history-trace-card'));
    const card = cards.find(c => c.dataset.sessionId === ref.sessionId);
    return card?.querySelector('.trace-more-btn') || null;
  }

  function resolveHistoryTarget(ref) {
    if (!ref || !ref.accountId || ref.accountId !== window.historyAccountId) return null;
    const history = readLocalHistory(ref.accountId);
    // Only old, unambiguous rows can be opened by their legacy ID.
    const matches = ref.sessionId
      ? history.filter(item => item.sessionId === ref.sessionId)
      : history.filter(item => ref.legacyId && (item.id === ref.legacyId || item.sessionId === ref.legacyId));
    if (matches.length === 1 && (ref.sessionId || !matches[0].sessionId)) {
      return { history, item: matches[0] };
    }
    closeFixedTraceMenu();
    localToast(t('history.target_unavailable'), 'warning');
    void fetchCloudHistory();
    return null;
  }

  function closeFixedTraceMenu(restoreFocus = false) {
    const menu = document.getElementById('trace-menu-popover-fixed');
    const wasOpen = Boolean(menu && menu.style.display !== 'none');
    const prevRef = currentMenuTarget;
    const prevBtn = currentMenuTriggerBtn;
    if (menu) menu.style.display = 'none';
    document.querySelectorAll('.trace-actions').forEach(a => a.classList.remove('menu-open'));
    document.querySelectorAll('.trace-more-btn[aria-expanded="true"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
    currentMenuTarget = null;
    currentMenuTriggerBtn = null;
    if (restoreFocus && wasOpen) {
      const targetBtn =
        (prevBtn && prevBtn.isConnected && !prevBtn.disabled && !prevBtn.closest?.('[inert]') ? prevBtn : null) ||
        findHistoryMoreButton(prevRef) ||
        document.getElementById('history-drawer-close');
      targetBtn?.focus?.();
    }
  }

  function openFixedTraceMenu(ref, moreBtn) {
    const menu = document.getElementById('trace-menu-popover-fixed');
    if (!menu || !moreBtn) return;

    if (currentMenuTarget?.accountId === ref.accountId &&
        currentMenuTarget.sessionId === ref.sessionId && menu.style.display !== 'none') {
      closeFixedTraceMenu(true);
      return;
    }

    const target = resolveHistoryTarget(ref);
    if (!target || !ref.sessionId) return;
    const { item } = target;
    currentMenuTarget = ref;
    currentMenuTriggerBtn = moreBtn;

    const pinText = document.getElementById('trace-menu-pin-text');
    if (pinText) {
      pinText.textContent = item.pinned
        ? (typeof t === 'function' ? t('history.unpin') : '取消固定')
        : (typeof t === 'function' ? t('history.pin') : '固定此条');
    }

    document.querySelectorAll('.trace-actions').forEach(a => a.classList.remove('menu-open'));
    document.querySelectorAll('.trace-more-btn[aria-expanded="true"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
    moreBtn.closest('.trace-actions')?.classList.add('menu-open');
    moreBtn.setAttribute('aria-expanded', 'true');

    // Measure and position to the right of moreBtn into the canvas
    menu.style.display = 'flex';
    menu.style.visibility = 'visible';
    menu.style.opacity = '0';

    const rect = moreBtn.getBoundingClientRect();
    const menuWidth = menu.offsetWidth || 135;
    const menuHeight = menu.offsetHeight || 120;

    let left = rect.right + 8;
    if (left + menuWidth > window.innerWidth - 10) {
      left = Math.max(10, rect.left - menuWidth - 8);
    }

    let top = rect.top - 4;
    if (top + menuHeight > window.innerHeight - 10) {
      top = window.innerHeight - menuHeight - 10;
    }
    if (top < 10) top = 10;

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.opacity = '';

    const firstMenuItem = menu.querySelector('.trace-menu-item:not([disabled])');
    firstMenuItem?.focus?.();
    setTimeout(() => {
      if (menu.style.display !== 'none' && !menu.contains(document.activeElement)) {
        firstMenuItem?.focus?.();
      }
    }, 0);
  }

  function sanitizePromptLeakage(text) {
    if (!text) return '';
    return text.replace(
      /(?:\n+|\r\n)+(?:[#* -]*\**【?(?:铁律|输出语言|内容详略|系统守则|指令规则|全局预设|规则说明|交付铁律)】?\**[:：]?[\s\S]*)$/i,
      ''
    ).replace(
      /(?:\n+|\r\n)+[#* -]*(?:铁律|Ironclad Rule)[:：]?\s*[\s\S]*$/i,
      ''
    ).trim();
  }

  function historyHeaders(accountId) {
    return { 'X-History-Account': accountId, 'X-History-Version': '2' };
  }

  function historyRunPrefix(accountId, sessionId = '') {
    return 'nanomesh_history_run:' + encodeURIComponent(accountId) + ':' +
      (sessionId ? encodeURIComponent(sessionId) + ':' : '');
  }

  function historyRunKeys(prefix) {
    const keys = [];
    try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    } catch (error) { console.warn('Local history keys unavailable', error); }
    return keys;
  }

  // Only identifiers survive a reload. The authenticated result endpoint supplies the content.
  function firstRunPrefix(accountId, sessionId = '') {
    return 'nanomesh_first_run:' + encodeURIComponent(accountId) + ':' +
      (sessionId ? encodeURIComponent(sessionId) + ':' : '');
  }

  function firstRuns(accountId, sessionId) {
    if (!accountId || accountId !== window.historyAccountId) return [];
    try {
      return historyRunKeys(firstRunPrefix(accountId, sessionId)).flatMap(key => {
        try {
          const raw = localStorage.getItem(key);
          const entry = JSON.parse(raw);
          if (typeof entry?.sessionId !== 'string' || !entry.sessionId ||
              typeof entry.clientOpId !== 'string' || !entry.clientOpId ||
              (entry.runId !== undefined && typeof entry.runId !== 'string') ||
              key !== firstRunPrefix(accountId, entry.sessionId) + encodeURIComponent(entry.clientOpId)) return [];
          return [{ ...entry, key, raw, accountId }];
        } catch { return []; }
      });
    } catch { return []; }
  }

  function trackFirstRun({ accountId, sessionId, clientOpId }, runId) {
    if (!accountId || accountId !== window.historyAccountId || !sessionId || !clientOpId) return;
    const key = firstRunPrefix(accountId, sessionId) + encodeURIComponent(clientOpId);
    try {
      if (runId && !localStorage.getItem(key)) return;
      localStorage.setItem(key, JSON.stringify({ sessionId, clientOpId, runId }));
    } catch {
      if (!runId) localToast(t('history.recovery_storage'), 'warning');
    }
  }

  function clearFirstRun(accountId, sessionId, runId, clientOpId) {
    if (!sessionId || (!runId && !clientOpId)) return;
    for (const item of firstRuns(accountId, sessionId)) {
      if (runId ? item.runId !== runId : item.clientOpId !== clientOpId) continue;
      try {
        if (localStorage.getItem(item.key) === item.raw) {
          localStorage.removeItem(item.key);
          firstRunChecks.delete(item.key);
          if (document.querySelector('.first-run-recovery')) renderHistoryList();
        }
      } catch { /* The next authenticated lookup can reconcile this entry. */ }
    }
  }

  function readPendingHistoryRuns(accountId, sessionId) {
    if (!accountId) return [];
    const prefix = historyRunPrefix(accountId, sessionId);
    return historyRunKeys(prefix).flatMap(key => {
      try {
        const item = JSON.parse(localStorage.getItem(key));
        return item?.round?.runId ? [item] : [];
      } catch { return []; }
    });
  }

  function readLocalHistory(accountId = window.historyAccountId) {
    if (!accountId) return [];
    let items = volatileHistory?.accountId === accountId ? volatileHistory.items : null;
    if (!items) {
      try {
        const stored = JSON.parse(localStorage.getItem('nanomesh_trace_history:' + accountId) || '[]');
        items = Array.isArray(stored) ? stored.filter(item => item && typeof item === 'object') : [];
      } catch (error) {
        console.warn('Local history unavailable', error);
        items = [];
      }
    }
    const bySession = new Map(items.filter(item => item.sessionId).map(item => [item.sessionId, item]));
    for (const { round, conflictingCloudRound, historyConflict, ...item } of readPendingHistoryRuns(accountId)) {
      if (!bySession.has(item.sessionId)) bySession.set(item.sessionId, item);
    }
    return [...bySession.values(), ...items.filter(item => !item.sessionId)];
  }

  function writeLocalHistory(history, accountId = window.historyAccountId) {
    if (!accountId || window.historyAccountId !== accountId) return;
    try {
      localStorage.setItem('nanomesh_trace_history:' + accountId, JSON.stringify(history));
      volatileHistory = null;
    } catch (error) {
      volatileHistory = { accountId, items: history };
      console.warn('History metadata kept in memory', error);
    }
  }

  function mergeHistoryRounds(older, newer) {
    const rounds = [...(older || []), ...(newer || [])];
    const legacyContent = round => JSON.stringify([round.roundIndex, round.timestamp, round.userPrompt, round.assistantOutput]);
    const archived = new Set(rounds.filter(round => round?.historyLegacyKey && !round.runId).map(legacyContent));
    const entries = new Map();
    for (const round of rounds) {
      if (!round || typeof round !== 'object') continue;
      const key = round.runId || (round.historyLegacyKey
        ? 'legacy-position:' + round.historyLegacyKey
        : 'legacy:' + legacyContent(round));
      if (!round.runId && !round.historyLegacyKey && archived.has(legacyContent(round))) continue;
      if (!entries.has(key)) entries.set(key, round);
    }
    return [...entries.values()].sort((a, b) =>
      (Number(a.roundIndex) || 0) - (Number(b.roundIndex) || 0) ||
      (Number(a.revision) || 1) - (Number(b.revision) || 1) ||
      (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)
    );
  }

  function historyDisplayRounds(record) {
    return (record.rounds || []).map((round, index) => ({
      ...round,
      legacyDisplayOnly: !round.runId,
      runId: round.runId || 'legacy-history-' + (round.historyLegacyKey || index)
    }));
  }

  function historyHead(snapshot) {
    const id = snapshot?.branches?.[snapshot.active_branch_id]?.head_commit_id ||
      snapshot?.commit_order?.at(-1);
    if (!id) return null;
    const commit = snapshot.commits?.[id];
    return { id, commit, revision: Number(commit?.revision || 1) };
  }

  function matchesHistoryHead(round, head) {
    return !!head?.commit && !!round.runId && !round.legacyDisplayOnly &&
      (round.baseRunId || round.runId) === head.id &&
      Number(round.revision || 1) === head.revision &&
      (head.revision === 1 ? round.runId === head.id : round.runId !== head.id);
  }

  function isFailedHistoryRound(r) {
    return !!(
      r?.isFastFailed ||
      r?.failed === true ||
      r?.status === 'failed' ||
      r?.status === 'error' ||
      r?.status === 'aborted' ||
      (Boolean(r?.error) && !String(r?.assistantOutput || '').trim()) ||
      (Array.isArray(r?.nodes) && r.nodes.some(n =>
        n.role_id === 'role_edge_firewall' ||
        n.role_id === 'role_unreachable' ||
        n.status === 'blocked' ||
        n.status === 'unreachable' ||
        n.status === 'failed' ||
        n.status === 'error'
      ))
    );
  }

  function snapshotConfirmsHistoryRounds(snapshot, rounds) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    if (snapshot.occupancy_phase === 'EXECUTING' || snapshot.occupancy_phase === 'AWAITING_COMMIT') {
      return false;
    }
    const commits = snapshot.commits && typeof snapshot.commits === 'object' ? snapshot.commits : {};
    let maxSnapshotRound = 0;
    for (const c of Object.values(commits)) {
      const ri = Number(c?.round_index);
      if (Number.isFinite(ri) && ri > maxSnapshotRound) {
        maxSnapshotRound = Math.floor(ri);
      }
    }
    for (const r of (rounds || [])) {
      if (!r || typeof r !== 'object' || isFailedHistoryRound(r)) continue;
      const roundIdx = Number(r.roundIndex);
      const normalizedRoundIdx = Number.isFinite(roundIdx) && roundIdx > 0 ? Math.floor(roundIdx) : 0;
      const commitId = r.baseRunId || r.runId || '';
      if (commitId && !r.legacyDisplayOnly) {
        const commit = commits[commitId];
        if (!commit) return false;
        const roundRev = Math.max(1, Math.floor(Number(r.revision) || 1));
        const commitRev = Math.max(1, Math.floor(Number(commit.revision) || 1));
        if (roundRev > commitRev) return false;
        if (normalizedRoundIdx > maxSnapshotRound && maxSnapshotRound > 0) return false;
      } else if (normalizedRoundIdx > maxSnapshotRound) {
        return false;
      }
    }
    return true;
  }

  function historyRoundsConfirmSnapshot(snapshot, rounds) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    const list = Array.isArray(rounds) ? rounds.filter(r => r && typeof r === 'object' && !isFailedHistoryRound(r)) : [];
    const head = historyHead(snapshot);
    if (head?.commit && !list.some(r => matchesHistoryHead(r, head))) {
      return false;
    }
    const commits = snapshot.commits && typeof snapshot.commits === 'object' ? snapshot.commits : {};
    let minLoadedRound = Infinity;
    const maxRevByCommitId = new Map();
    for (const r of list) {
      const ri = Number(r.roundIndex);
      if (Number.isFinite(ri) && ri > 0 && ri < minLoadedRound) {
        minLoadedRound = Math.floor(ri);
      }
      const cid = r.baseRunId || r.runId || '';
      if (cid && !r.legacyDisplayOnly) {
        const rev = Math.max(1, Math.floor(Number(r.revision) || 1));
        const prev = maxRevByCommitId.get(cid) || 0;
        if (rev > prev) maxRevByCommitId.set(cid, rev);
      }
    }
    for (const [cid, commit] of Object.entries(commits)) {
      if (!commit || typeof commit !== 'object') continue;
      const commitRound = Number(commit.round_index) || 0;
      const commitRev = Math.max(1, Math.floor(Number(commit.revision) || 1));
      const loadedRev = maxRevByCommitId.get(cid);
      if (loadedRev !== undefined) {
        if (commitRev > loadedRev) return false;
      } else if (Number.isFinite(minLoadedRound) && commitRound >= minLoadedRound) {
        return false;
      }
    }
    return true;
  }

  // Closing the drawer cancels navigation, not a pending commit or a page read.
  let historySelection = null;
  let historyOpeningTarget = null;
  let historyRecoverySeq = 0;
  let _historyRecoveryState = null;

  function syncHistoryOpeningCardUI() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const active =
      historyOpeningTarget &&
      historyOpeningTarget.selection === historySelection &&
      historyOpeningTarget.accountId === window.historyAccountId
        ? historyOpeningTarget
        : null;
    const cards = document.querySelectorAll('#history-drawer-cards .history-trace-card');
    cards.forEach(card => {
      const isOpening = Boolean(active && card.dataset.sessionId && card.dataset.sessionId === active.sessionId);
      card.classList.toggle('is-opening', isOpening);
      const openBtn = card.querySelector('.trace-open-btn');
      if (openBtn) {
        if (isOpening) openBtn.setAttribute('aria-busy', 'true');
        else openBtn.removeAttribute('aria-busy');
      }
    });
  }

  function clearHistoryOpeningTarget(expectedSelection = null) {
    if (expectedSelection && historyOpeningTarget?.selection !== expectedSelection) return;
    historyOpeningTarget = null;
    syncHistoryOpeningCardUI();
  }

  function historyRecoveryTextKey(status) {
    if (status === 'deleted') return 'history.session_deleted';
    if (status === 'unauthorized') return 'history.access_denied';
    if (status === 'state_failed') return 'history.state_load_failed';
    if (status === 'page_failed') return 'history.messages_load_failed';
    return 'history.partial_load_failed';
  }

  function isHistoryRecoveryIncomplete(state) {
    return !!state && (state.status === 'page_failed' || state.status === 'state_failed' || state.status === 'both_failed');
  }

  function removeDeletedSessionFromLocalHistory(accountId, sessionId) {
    if (!accountId || !sessionId || typeof readLocalHistory !== 'function' || typeof writeLocalHistory !== 'function') return;
    try {
      const stored = readLocalHistory(accountId);
      const filtered = Array.isArray(stored) ? stored.filter(item => item?.sessionId !== sessionId) : [];
      writeLocalHistory(filtered, accountId);
      if (typeof renderHistoryList === 'function') renderHistoryList();
    } catch {}
  }

  async function fetchHistoryPageResult(accountId, sessionId) {
    try {
      const page = await fetchHistoryPage(accountId, sessionId);
      if (page && Array.isArray(page.rounds)) {
        return { ok: true, status: 200, page };
      }
      return { ok: false, status: 500, page: null };
    } catch (err) {
      return { ok: false, status: Number(err?.status) || 0, page: null };
    }
  }

  async function fetchSessionStateSnapshot(sessionId) {
    try {
      const res = await fetch('/api/session/' + encodeURIComponent(sessionId) + '/state?history_media=1');
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && typeof data === 'object') {
          return { ok: true, status: res.status || 200, data };
        }
        return { ok: false, status: res.status || 500, error: 'invalid_state', data: null };
      }
      const body = await res.json().catch(() => null);
      return { ok: false, status: res.status || 500, error: body?.error || null, data: null };
    } catch {
      return { ok: false, status: 0, error: 'network_error', data: null };
    }
  }

  async function fetchCommittedRunResultSnapshot(sessionId, runId) {
    try {
      const res = await fetch('/api/session/' + encodeURIComponent(sessionId) +
        '/run-result?runId=' + encodeURIComponent(runId));
      if (res.ok) {
        const data = await res.json().catch(() => null);
        return { ok: true, status: res.status || 200, data };
      }
      const body = await res.json().catch(() => null);
      return { ok: false, status: res.status || 500, error: body?.error || null, data: null };
    } catch {
      return { ok: false, status: 0, error: 'network_error', data: null };
    }
  }

  function renderPendingHistoryBanners(accountId, sessionId, pending) {
    const flow = document.getElementById('messages-flow');
    if (!flow) return;
    flow.querySelectorAll?.('.history-conflict-download-btn, .history-unsynced-413-wrapper').forEach(el => el.remove());
    for (const item of pending.filter(entry => entry.historyConflict)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'top-action-btn history-conflict-download-btn';
      button.textContent = (getLocale() === 'en' ? 'Download conflicting local round ' : '下载有冲突的本地记录，第 ') + item.round.roundIndex;
      button.onclick = () => {
        if (accountId !== window.historyAccountId || sessionId !== window.chatSessionId) return;
        const url = URL.createObjectURL(new Blob([JSON.stringify(item.round, null, 2)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = item.round.runId + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
      flow.prepend(button);
    }
    for (const item of pending.filter(entry => entry.syncState === 'permanent_413')) {
      const roundLabel = item.round.roundIndex || '';
      const wrapper = document.createElement('div');
      wrapper.className = 'history-unsynced-413-wrapper';

      const banner = document.createElement('div');
      banner.className = 'history-unsynced-413-banner';
      const label = document.createElement('span');
      label.dataset.unsyncedRound = roundLabel;
      label.textContent = t('history.unsynced_size', { round: roundLabel });
      const exportJsonBtn = document.createElement('button');
      exportJsonBtn.type = 'button';
      exportJsonBtn.className = 'top-action-btn';
      exportJsonBtn.dataset.i18n = 'history.export_json';
      exportJsonBtn.textContent = t('history.export_json');
      exportJsonBtn.onclick = () => {
        if (accountId !== window.historyAccountId || sessionId !== window.chatSessionId) return;
        const url = URL.createObjectURL(new Blob([JSON.stringify(item.round, null, 2)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = (item.round.runId || 'round') + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
      const exportMdBtn = document.createElement('button');
      exportMdBtn.type = 'button';
      exportMdBtn.className = 'top-action-btn';
      exportMdBtn.dataset.i18n = 'history.export_md';
      exportMdBtn.textContent = t('history.export_md');
      exportMdBtn.onclick = () => {
        if (accountId !== window.historyAccountId || sessionId !== window.chatSessionId) return;
        const mdText = `# ${item.title || 'NanoMesh Round'}\n\n## User\n\n${item.round.userPrompt || ''}\n\n## Assistant\n\n${item.round.assistantOutput || ''}\n`;
        const url = URL.createObjectURL(new Blob([mdText], { type: 'text/markdown;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = (item.round.runId || 'round') + '.md';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
      const collapsedPill = document.createElement('button');
      collapsedPill.type = 'button';
      collapsedPill.className = 'history-unsynced-413-collapsed';
      collapsedPill.dataset.unsyncedRound = roundLabel;
      collapsedPill.hidden = true;
      collapsedPill.textContent = `📌 ${t('history.show_unsynced_notice', { round: roundLabel })}`;
      collapsedPill.onclick = () => {
        if (accountId !== window.historyAccountId || sessionId !== window.chatSessionId) return;
        banner.hidden = false;
        collapsedPill.hidden = true;
      };
      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'top-action-btn';
      hideBtn.dataset.i18n = 'history.hide_notice';
      hideBtn.textContent = t('history.hide_notice');
      hideBtn.onclick = () => {
        if (accountId !== window.historyAccountId || sessionId !== window.chatSessionId) return;
        // Keep an in-session recovery affordance visible because this browser holds the only copy.
        banner.hidden = true;
        collapsedPill.hidden = false;
      };
      banner.appendChild(label);
      banner.appendChild(exportJsonBtn);
      banner.appendChild(exportMdBtn);
      banner.appendChild(hideBtn);
      wrapper.appendChild(banner);
      wrapper.appendChild(collapsedPill);
      flow.prepend(wrapper);
    }
  }

  async function openHistoryConversation(record) {
    if (window.isWorkflowExecuting || (typeof isAwaitingCommitResolution !== 'undefined' && isAwaitingCommitResolution)) return;
    const accountId = window.historyAccountId;
    const sessionId = record.sessionId || record.id;
    // Deduplicate rapid/repeated clicks on the same session while its load is already in flight.
    if (
      historyOpeningTarget &&
      historyOpeningTarget.accountId === accountId &&
      historyOpeningTarget.sessionId === sessionId &&
      historyOpeningTarget.selection === historySelection
    ) {
      return historyOpeningTarget.promise;
    }
    const selection = { accountId, sessionId };
    historySelection = selection;
    const attemptToken = ++historyRecoverySeq;
    const requestId = historyOpenRequest;
    const previousSessionId = window.chatSessionId;
    const current = () =>
      selection === historySelection &&
      attemptToken === historyRecoverySeq &&
      requestId === historyOpenRequest &&
      accountId === window.historyAccountId &&
      previousSessionId === window.chatSessionId &&
      !window.isWorkflowExecuting &&
      !(typeof isAwaitingCommitResolution !== 'undefined' && isAwaitingCommitResolution);

    const run = (async () => {
      try {
        const [pageRes, stateRes] = await Promise.all([
          fetchHistoryPageResult(accountId, sessionId),
          fetchSessionStateSnapshot(sessionId)
        ]);
        if (!current()) return;

        const isDeleted = stateRes.status === 410 || stateRes.error === 'session_deleted' || pageRes.status === 410;
        const isUnauthorized = !isDeleted && (
          stateRes.status === 401 || stateRes.status === 403 ||
          pageRes.status === 401 || pageRes.status === 403
        );
        if (isDeleted) {
          localToast(t('history.session_deleted'), 'warning');
          removeDeletedSessionFromLocalHistory(accountId, sessionId);
          return;
        }
        if (isUnauthorized) {
          localToast(t('history.access_denied'), 'warning');
          return;
        }

        const page = pageRes.ok ? pageRes.page : null;
        const snapshot = stateRes.ok ? stateRes.data : null;
        const pending = readPendingHistoryRuns(accountId, sessionId);
        const cachedCloud = pending.filter(item => item.conflictingCloudRound).map(item => item.conflictingCloudRound);
        const cloudRounds = [...(Array.isArray(page?.rounds) ? page.rounds : []), ...cachedCloud];
        let rounds = mergeHistoryRounds(page?.rounds, [...cachedCloud, ...(record.rounds || []), ...pending.map(item => item.round)]);
        const head = historyHead(snapshot);
        let runResultOk = true;
        // Only revision 1 has a known run ID when its display record is missing.
        if (head?.revision === 1 && !rounds.some(r => r.runId === head.id)) {
          const runRes = await fetchCommittedRunResultSnapshot(sessionId, head.id);
          if (!current()) return;
          if (runRes.status === 410 || runRes.error === 'session_deleted') {
            localToast(t('history.session_deleted'), 'warning');
            removeDeletedSessionFromLocalHistory(accountId, sessionId);
            return;
          }
          if (!runRes.ok) {
            runResultOk = false;
          } else {
            const result = runRes.data;
            if (result?.status === 'committed' && result.run_id === head.id &&
                result.base_run_id === head.id && result.revision === 1 && typeof result.final_output === 'string') {
              rounds = mergeHistoryRounds(rounds, [{
                runId: result.run_id, baseRunId: head.id, revision: 1, roundIndex: result.round_index,
                userPrompt: result.user_prompt ?? head.commit?.user_prompt ?? '',
                assistantOutput: sanitizePromptLeakage(result.final_output),
                generatedImageIds: (result.generated_media || []).filter(a => a.modality === 'image').map(a => a.asset_id),
                generatedAssetIds: (result.generated_media || []).map(a => a.asset_id),
                generatedAudioIds: (result.generated_media || []).filter(a => a.modality === 'audio').map(a => a.asset_id),
                nodes: []
              }]);
            }
          }
        }
        const recoveryStatus = (pageRes.ok && stateRes.ok && runResultOk)
          ? 'complete'
          : (!pageRes.ok && !stateRes.ok)
            ? 'both_failed'
            : (!stateRes.ok ? 'state_failed' : 'page_failed');
        const recoveryState = {
          accountId,
          sessionId,
          status: recoveryStatus,
          pageOk: pageRes.ok,
          stateOk: stateRes.ok,
          runResultOk,
          recordMeta: { ...record, id: record.id || sessionId, sessionId },
          lastLoadedPage: pageRes.ok ? { rounds: [...page.rounds], nextBefore: page.nextBefore ?? null } : null,
          lastLoadedSnapshot: stateRes.ok ? snapshot : null
        };
        historyOpenRequest++;
        restoreConversationFromHistory(
          { ...record, rounds },
          snapshot,
          pageRes.ok ? page.nextBefore : false,
          pending,
          cloudRounds,
          { recoveryState }
        );
        renderPendingHistoryBanners(accountId, sessionId, pending);
      } finally {
        clearHistoryOpeningTarget(selection);
      }
    })();

    historyOpeningTarget = { accountId, sessionId, selection, promise: run };
    syncHistoryOpeningCardUI();
    return run;
  }

  async function retryHistorySessionRecovery(record, container, button) {
    if (window.isWorkflowExecuting ||
        (typeof isAwaitingCommitResolution !== 'undefined' && isAwaitingCommitResolution) ||
        (typeof isAwaitingRunResult !== 'undefined' && isAwaitingRunResult)) return;
    const accountId = window.historyAccountId;
    const sessionId = record?.sessionId || record?.id;
    if (!accountId || !sessionId || sessionId !== window.chatSessionId) return;
    if (container && container.isConnected === false) return;

    historySelection = null;
    clearHistoryOpeningTarget();
    const attemptToken = ++historyRecoverySeq;
    const requestId = historyOpenRequest;
    const current = () =>
      attemptToken === historyRecoverySeq &&
      requestId === historyOpenRequest &&
      accountId === window.historyAccountId &&
      sessionId === window.chatSessionId &&
      (!container || container.isConnected !== false) &&
      !window.isWorkflowExecuting &&
      !(typeof isAwaitingCommitResolution !== 'undefined' && isAwaitingCommitResolution) &&
      !(typeof isAwaitingRunResult !== 'undefined' && isAwaitingRunResult);

    if (button) button.disabled = true;
    try {
      const [pageRes, stateRes] = await Promise.all([
        fetchHistoryPageResult(accountId, sessionId),
        fetchSessionStateSnapshot(sessionId)
      ]);
      if (!current()) return;

      const prevState = (_historyRecoveryState &&
        _historyRecoveryState.accountId === accountId &&
        _historyRecoveryState.sessionId === sessionId)
        ? _historyRecoveryState
        : null;
      const { rounds: recordInlineRounds, ...recordMetaFields } = record || {};
      const baseRecord = {
        ...(prevState?.recordMeta || {}),
        ...recordMetaFields,
        id: record?.id || prevState?.recordMeta?.id || sessionId,
        sessionId
      };

      const isDeleted = stateRes.status === 410 || stateRes.error === 'session_deleted' || pageRes.status === 410;
      const isUnauthorized = !isDeleted && (
        stateRes.status === 401 || stateRes.status === 403 ||
        pageRes.status === 401 || pageRes.status === 403
      );
      if (isDeleted || isUnauthorized) {
        const terminalStatus = isDeleted ? 'deleted' : 'unauthorized';
        _historyRecoveryState = {
          accountId,
          sessionId,
          status: terminalStatus,
          pageOk: false,
          stateOk: false,
          runResultOk: false,
          recordMeta: baseRecord,
          lastLoadedPage: null,
          lastLoadedSnapshot: null
        };
        if (window._currentRoundFrozenInput) {
          window._currentRoundFrozenInput.readOnly = true;
        }
        if (typeof renderMacroRoute === 'function') renderMacroRoute();
        if (isDeleted) removeDeletedSessionFromLocalHistory(accountId, sessionId);
        localToast(t(historyRecoveryTextKey(terminalStatus)), 'warning');
        if (container) {
          setHistoryPageButton(container, baseRecord, null, null);
        }
        return;
      }

      // If both requests failed again, preserve all currently displayed data without duplicating notices.
      if (!pageRes.ok && !stateRes.ok) {
        localToast(t(historyRecoveryTextKey(prevState?.status || 'both_failed')), 'warning');
        return;
      }

      const prevCache = (typeof _sessionHistoryCache !== 'undefined' &&
        _sessionHistoryCache &&
        _sessionHistoryCache.accountId === accountId &&
        _sessionHistoryCache.sessionId === sessionId)
        ? _sessionHistoryCache
        : null;
      const pending = readPendingHistoryRuns(accountId, sessionId);
      const cachedCloud = pending.filter(item => item.conflictingCloudRound).map(item => item.conflictingCloudRound);
      const hasLoadedCloudCache = Boolean(
        prevCache && Array.isArray(prevCache.rounds) && (prevCache.loadedPages > 0 || prevState?.pageOk)
      );
      const preservedCloudRounds = hasLoadedCloudCache
        ? prevCache.rounds.filter(r => r && (!r.runId || prevCache.cloudRunIds?.has(r.runId)))
        : (prevState?.lastLoadedPage?.rounds || []);
      const freshPageRounds = pageRes.ok ? pageRes.page.rounds : [];
      const cloudRounds = mergeHistoryRounds(
        pageRes.ok ? freshPageRounds : preservedCloudRounds,
        [...(pageRes.ok ? preservedCloudRounds : []), ...cachedCloud]
      );
      let rounds = mergeHistoryRounds(
        cloudRounds,
        [...(Array.isArray(recordInlineRounds) ? recordInlineRounds : (baseRecord.rounds || [])), ...pending.map(item => item.round)]
      );

      // Never treat a stale snapshot from an earlier request as authoritative when /state fails on this retry.
      const prevSnapshot = prevState?.lastLoadedSnapshot || null;
      const prevSnapshotConfirmsRounds = !stateRes.ok && prevSnapshot
        ? snapshotConfirmsHistoryRounds(prevSnapshot, cloudRounds)
        : false;
      const effectiveStateOk = stateRes.ok;
      const effectiveSnapshot = stateRes.ok
        ? stateRes.data
        : (prevSnapshotConfirmsRounds ? prevSnapshot : null);
      const mediaFallbackSnapshot = !effectiveSnapshot && prevSnapshot ? prevSnapshot : null;

      const head = stateRes.ok ? historyHead(effectiveSnapshot) : null;
      let runResultOk = true;
      if (stateRes.ok && head?.revision === 1 && !rounds.some(r => r.runId === head.id)) {
        const runRes = await fetchCommittedRunResultSnapshot(sessionId, head.id);
        if (!current()) return;
        if (runRes.status === 410 || runRes.error === 'session_deleted') {
          _historyRecoveryState = {
            accountId,
            sessionId,
            status: 'deleted',
            pageOk: false,
            stateOk: false,
            runResultOk: false,
            recordMeta: baseRecord,
            lastLoadedPage: null,
            lastLoadedSnapshot: null
          };
          if (window._currentRoundFrozenInput) window._currentRoundFrozenInput.readOnly = true;
          if (typeof renderMacroRoute === 'function') renderMacroRoute();
          removeDeletedSessionFromLocalHistory(accountId, sessionId);
          localToast(t('history.session_deleted'), 'warning');
          if (container) setHistoryPageButton(container, baseRecord, null, null);
          return;
        }
        if (!runRes.ok) {
          runResultOk = false;
        } else {
          const result = runRes.data;
          if (result?.status === 'committed' && result.run_id === head.id &&
              result.base_run_id === head.id && result.revision === 1 && typeof result.final_output === 'string') {
            rounds = mergeHistoryRounds(rounds, [{
              runId: result.run_id, baseRunId: head.id, revision: 1, roundIndex: result.round_index,
              userPrompt: result.user_prompt ?? head.commit?.user_prompt ?? '',
              assistantOutput: sanitizePromptLeakage(result.final_output),
              generatedImageIds: (result.generated_media || []).filter(a => a.modality === 'image').map(a => a.asset_id),
              generatedAssetIds: (result.generated_media || []).map(a => a.asset_id),
              generatedAudioIds: (result.generated_media || []).filter(a => a.modality === 'audio').map(a => a.asset_id),
              nodes: []
            }]);
          }
        }
      }

      const effectivePageOk = pageRes.ok || (
        (!!prevState?.pageOk || hasLoadedCloudCache) &&
        stateRes.ok &&
        historyRoundsConfirmSnapshot(effectiveSnapshot, cloudRounds)
      );

      const prevLoadedPages = Number(prevCache?.loadedPages) || 0;
      const hasAdvancedPagination = Boolean(prevCache && prevLoadedPages > 1 && prevCache.nextBefore !== false);
      const nextBefore = pageRes.ok
        ? (hasAdvancedPagination
            ? prevCache.nextBefore
            : (pageRes.page.nextBefore ?? null))
        : ((prevState?.pageOk || hasLoadedCloudCache)
            ? (prevCache && prevCache.nextBefore !== false
                ? prevCache.nextBefore
                : (prevState?.lastLoadedPage?.nextBefore ?? null))
            : false);
      const preservedLoadedPages = pageRes.ok
        ? Math.max(prevLoadedPages, 1)
        : ((prevState?.pageOk || hasLoadedCloudCache) ? Math.max(prevLoadedPages, 1) : 0);

      const recoveryStatus = (effectivePageOk && effectiveStateOk && runResultOk)
        ? 'complete'
        : (!effectivePageOk && !effectiveStateOk)
          ? 'both_failed'
          : (!effectiveStateOk ? 'state_failed' : 'page_failed');
      const recoveryState = {
        accountId,
        sessionId,
        status: recoveryStatus,
        pageOk: effectivePageOk,
        stateOk: effectiveStateOk,
        runResultOk,
        recordMeta: baseRecord,
        lastLoadedPage: pageRes.ok
          ? { rounds: [...cloudRounds], nextBefore: nextBefore === false ? null : nextBefore }
          : (prevState?.lastLoadedPage || null),
        lastLoadedSnapshot: effectiveSnapshot
      };

      historyOpenRequest++;
      restoreConversationFromHistory(
        { ...baseRecord, rounds },
        effectiveSnapshot,
        nextBefore,
        pending,
        cloudRounds,
        { recoveryState, closeDrawer: false, preservedLoadedPages, mediaFallbackSnapshot }
      );
      renderPendingHistoryBanners(accountId, sessionId, pending);
      if (recoveryStatus !== 'complete') {
        localToast(t(historyRecoveryTextKey(recoveryStatus)), 'warning');
      }
    } finally {
      if (button && button.isConnected !== false) button.disabled = false;
    }
  }

  function setHistoryPageButton(container, record, snapshot, before) {
    if (!container) return;
    container.querySelectorAll?.('.history-recovery-banner, .history-page-button').forEach(el => el.remove());
    const accountId = window.historyAccountId;
    const sessionId = record.sessionId || record.id;
    const activeRecovery = (_historyRecoveryState &&
      _historyRecoveryState.accountId === accountId &&
      _historyRecoveryState.sessionId === sessionId)
      ? _historyRecoveryState
      : (before === false
          ? { accountId, sessionId, status: snapshot ? 'page_failed' : 'both_failed', pageOk: false, stateOk: !!snapshot, runResultOk: true, recordMeta: record }
          : null);

    const hasCursor = typeof before === 'string' && before.length > 0;
    const isTerminal = activeRecovery && (activeRecovery.status === 'deleted' || activeRecovery.status === 'unauthorized');
    const needsRecovery = isHistoryRecoveryIncomplete(activeRecovery);

    if (hasCursor && !isTerminal) {
      const olderButton = document.createElement('button');
      olderButton.type = 'button';
      olderButton.className = 'top-action-btn history-page-button';
      olderButton.dataset.i18n = 'history.load_older';
      olderButton.textContent = t('history.load_older');
      container.prepend(olderButton);
      olderButton.onclick = async () => {
        if (window.isWorkflowExecuting) return;
        const requestId = historyOpenRequest;
        olderButton.disabled = true;
        try {
          const liveCache =
            _sessionHistoryCache &&
            _sessionHistoryCache.accountId === accountId &&
            _sessionHistoryCache.sessionId === sessionId
              ? _sessionHistoryCache
              : null;
          if (liveCache && liveCache.nextBefore === null) {
            if (_historyStreamState?.container === container) {
              syncHistoryStreamFromCache({ accountId, sessionId, preserveScroll: true });
            } else {
              olderButton.remove();
            }
            return;
          }
          const effectiveCursor =
            liveCache && liveCache.nextBefore !== undefined
              ? (liveCache.nextBefore === false ? null : liveCache.nextBefore)
              : (before || null);
          const page = await fetchHistoryPage(accountId, sessionId, effectiveCursor);
          if (requestId !== historyOpenRequest || !container.isConnected || sessionId !== window.chatSessionId ||
              accountId !== window.historyAccountId || window.isWorkflowExecuting) return;
          mergeFetchedHistoryPage(accountId, sessionId, effectiveCursor, page);
          if (_historyStreamState?.container === container) {
            syncHistoryStreamFromCache({ accountId, sessionId, preserveScroll: true });
          } else {
            const scroll = document.getElementById('chat-messages');
            const previousHeight = scroll?.scrollHeight || 0;
            const nextRecord = { ...record, rounds: mergeHistoryRounds(page.rounds, record.rounds) };
            container.replaceChildren();
            const { historyMediaEntries } = renderHistoryRounds(container, historyDisplayRounds(nextRecord));
            renderHistoryMedia(historyMediaEntries, snapshot?.session_asset_ledger || [],
              snapshot?.commits || {}, snapshot?.history_generated_asset_ids_by_run);
            setHistoryPageButton(container, nextRecord, snapshot, page.nextBefore);
            if (scroll) scroll.scrollTop += scroll.scrollHeight - previousHeight;
          }
        } catch {
          localToast(getLocale() === 'en' ? 'Could not load history.' : '加载历史失败。', 'warning');
        } finally {
          olderButton.disabled = false;
        }
      };
    }

    if (isTerminal || needsRecovery) {
      const banner = document.createElement('div');
      banner.className = 'history-recovery-banner' + (isTerminal ? ' is-terminal' : '');
      banner.setAttribute('role', 'status');
      banner.dataset.recoveryStatus = activeRecovery.status;
      const textSpan = document.createElement('span');
      textSpan.className = 'history-recovery-text';
      const textKey = historyRecoveryTextKey(activeRecovery.status);
      textSpan.dataset.i18n = textKey;
      textSpan.textContent = t(textKey);
      banner.appendChild(textSpan);

      if (needsRecovery) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'top-action-btn history-page-button history-retry-recovery-button';
        retryBtn.dataset.i18n = 'history.retry_loading';
        retryBtn.textContent = t('history.retry_loading');
        retryBtn.onclick = () => retryHistorySessionRecovery(record, container, retryBtn);
        banner.appendChild(retryBtn);
      }
      container.prepend(banner);
    }
  }

  async function recoverFirstRuns(accountId, entries = firstRuns(accountId)) {
    for (const entry of entries) {
      if (accountId !== window.historyAccountId) break;
      await checkFirstRun(entry);
    }
  }

  async function checkFirstRun(entry, open = false) {
    const { accountId, sessionId, clientOpId, runId, key, raw } = entry;
    const scope = captureCommitScope();
    const current = () => firstRuns(accountId, sessionId).some(item => item.key === key && item.raw === raw);
    if (firstRunChecks.get(key) === 'loading' || !current()) return;
    if (open && window.isWorkflowExecuting) {
      updateHistoryNavigation();
      return;
    }
    const selection = open ? { accountId, sessionId } : null;
    if (open) {
      historySelection = selection;
      clearHistoryOpeningTarget();
    }
    firstRunChecks.set(key, 'loading');
    let status = 'check';
    try {
      const query = new URLSearchParams(runId ? { runId } : { clientOpId });
      const res = await fetch('/api/session/' + encodeURIComponent(sessionId) + '/run-result?' + query);
      const result = res.status === 410 ? { status: 'failed' } : res.ok ? await res.json() : null;
      if (!current() || !result || (result.state?.session_id && result.state.session_id !== sessionId) ||
          (runId && result.run_id && result.run_id !== runId)) return;
      if (result.status === 'failed') {
        clearFirstRun(accountId, sessionId, null, clientOpId);
        return;
      }
      if (!result.run_id || !result.state) return;
      const canOpen = () => open && selection === historySelection && scope.current() && !window.isWorkflowExecuting;
      if (result.status === 'pending') {
        if (result.state.occupancy_phase === 'AWAITING_COMMIT' &&
            result.state.awaiting_commit?.run_id === result.run_id) {
          status = 'pending';
          if (canOpen()) {
            historyOpenRequest++;
            restoreConversationFromHistory({ sessionId, id: sessionId, rounds: [] }, result.state, null, [], []);
          }
        }
      } else if (result.status === 'committed' && typeof result.final_output === 'string' &&
          result.base_run_id === result.run_id && Number(result.revision) === 1) {
        const commit = result.state.commits?.[result.run_id];
        if (!commit) return;
        const local = readPendingHistoryRuns(accountId, sessionId).find(item => item.round.runId === result.run_id);
        const round = local?.round || {
          runId: result.run_id, baseRunId: result.run_id, revision: 1, roundIndex: result.round_index,
          userPrompt: result.user_prompt || '', assistantOutput: sanitizePromptLeakage(result.final_output),
          assets: restoredRunAssets(result.state, commit),
          generatedImageIds: (result.generated_media || []).filter(a => a.modality === 'image').map(a => a.asset_id),
          generatedAssetIds: (result.generated_media || []).map(a => a.asset_id),
          generatedAudioIds: (result.generated_media || []).filter(a => a.modality === 'audio').map(a => a.asset_id),
          branchId: commit.branch_id, nodes: [], candidateTemplates: []
        };
        const record = { sessionId, title: round.userPrompt.slice(0, 30) || t('ui.untitled'), round };
        trackFirstRun(entry, result.run_id);
        saveTraceToHistory(record);
        if (canOpen()) await openHistoryConversation({ ...record, rounds: [round] });
      }
      if (result.status === 'pending' && !runId && current()) trackFirstRun(entry, result.run_id);
    } catch {
      status = 'check';
    } finally {
      if (firstRuns(accountId, sessionId).some(item => item.key === key)) {
        firstRunChecks.set(key, status);
        if (open && scope.current() && status === 'check') localToast(t('ui.check_pending_failed'), 'warning');
      } else firstRunChecks.delete(key);
      if (accountId === window.historyAccountId) renderHistoryList();
    }
  }

  function restoredRunAssets(state, commit) {
    return (state?.session_asset_ledger || []).filter(a => commit?.introduced_asset_ids?.includes(a.asset_id))
      .map(a => ({ id: a.asset_id, name: a.filename, type: a.mime_type, r2Key: a.r2_key, modality: a.modality }));
  }

  async function fetchCloudHistory(options = {}) {
    const accountId = window.historyAccountId;
    if (!accountId) return;
    const force = Boolean(options?.force);
    if (!force && historyFetchInFlight && historyFetchInFlight.accountId === accountId) {
      return historyFetchInFlight.promise;
    }
    const seq = ++historyFetchSeq;
    const current = () => seq === historyFetchSeq && window.historyAccountId === accountId;
    historyListStatus = { accountId, key: 'ui.loading' };
    renderHistoryList();
    const run = (async () => {
      try {
        const res = await fetch('/api/history', { headers: historyHeaders(accountId) });
        if (!res.ok) throw new Error('history_unavailable');
        const data = await res.json();
        if (!current()) return;
        if (!Array.isArray(data?.sessions)) throw new Error('invalid_history_list');
        historyListStatus = null;
        const merged = new Map(data.sessions.map(item => [item.sessionId, item]));
        const legacy = [];
        for (const item of readLocalHistory(accountId)) {
          if (!item.sessionId) {
            legacy.push(item);
            continue;
          }
          const cloud = merged.get(item.sessionId);
          const update = historyUpdates.get(historyUpdateKey(accountId, item.sessionId || item.id));
          merged.set(item.sessionId, { ...item, ...cloud, ...update?.patch });
        }
        const sorted = [...merged.values(), ...legacy].sort((a, b) => {
          if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
          return (b.timestamp || 0) - (a.timestamp || 0);
        });
        writeLocalHistory(sorted, accountId);
        renderHistoryList();

        for (const record of readPendingHistoryRuns(accountId)) {
          if (record.syncState === 'permanent_413') continue;
          void syncSaveHistoryToCloud(record, accountId);
        }
        // Upgrade runs still queued by the old client. Keep its complete local copy,
        // including legacy rounds for which it never generated a run ID.
        for (const item of sorted.filter(item => item.pendingHistoryVersion)) {
          void syncLegacyPendingHistory(item, accountId)
            .catch(error => console.warn('Failed to sync previous pending history:', error));
        }
      } catch (e) {
        if (!current()) return;
        historyListStatus = { accountId, key: 'ui.page_error' };
        renderHistoryList();
        console.warn('Failed to sync cloud history:', e);
      } finally {
        if (historyFetchInFlight && historyFetchInFlight.seq === seq) {
          historyFetchInFlight = null;
        }
        if (current() && firstRunLoginEntries.length) {
          const entries = firstRunLoginEntries;
          firstRunLoginEntries = [];
          void recoverFirstRuns(accountId, entries);
        }
      }
    })();
    historyFetchInFlight = { accountId, seq, promise: run };
    return run;
  }

  const historySavesInFlight = new Map();

  async function syncLegacyPendingHistory(item, accountId) {
    const rounds = (item.rounds || []).filter(round => round?.runId);
    for (const round of rounds) {
      if (accountId !== window.historyAccountId || !await syncSaveHistoryToCloud({ ...item, round }, accountId)) return;
    }
    if (accountId !== window.historyAccountId) return;
    const history = readLocalHistory(accountId);
    const current = history.find(entry => entry.sessionId === item.sessionId);
    if (current?.pendingHistoryVersion === item.pendingHistoryVersion) {
      delete current.pendingHistoryVersion;
      writeLocalHistory(history, accountId);
    }
  }

  async function reconcileHistoryConflict(accountId, key, entry) {
    // Preserve the pending round across failed reads. A subsequent sync retries only the GET.
    let before = null;
    const stored = localStorage.getItem(key);
    do {
      const page = await fetchHistoryPage(accountId, entry.sessionId, before);
      if (window.historyAccountId !== accountId || localStorage.getItem(key) !== stored) return false;
      const cloudRound = page.rounds.find(r => r.runId === entry.round.runId);
      if (cloudRound) {
        localStorage.setItem(key, JSON.stringify({ ...entry, conflictingCloudRound: cloudRound }));
        const history = readLocalHistory(accountId);
        const session = history.find(item => item.sessionId === entry.sessionId);
        if (session) {
          session.rounds = mergeHistoryRounds(page.rounds, session.rounds);
          writeLocalHistory(history, accountId);
        }
        localToast(getLocale() === 'en' ? 'History conflict. Open history to download the local copy.' :
          '历史记录有冲突。打开该会话历史可下载本地副本。', 'warning');
        return false;
      }
      if (before === page.nextBefore) break;
      before = page.nextBefore;
    } while (before);
    return false;
  }

  async function syncSaveHistoryToCloud(record, accountId = window.historyAccountId) {
    if (!accountId || !record?.sessionId || !record.round?.runId) return false;
    const { round, sessionId, id, title, cost, duration, nodesCount, cached } = record;
    const { gitStateSnapshot: _roundSnapshot, ...fields } = round;
    const pendingKey = historyRunPrefix(accountId, sessionId) + encodeURIComponent(round.runId);
    const payload = JSON.stringify({ sessionId, id, title, cost, duration, nodesCount, cached, round: fields });
    if (historySavesInFlight.has(pendingKey)) return historySavesInFlight.get(pendingKey);
    const save = (async () => {
      if (accountId !== window.historyAccountId) return false;
      let pending = payload;
      let savedOnDevice = false;
      try {
        // Preserve the original payload if another completion or recovery path already queued it.
        const existing = localStorage.getItem(pendingKey);
        if (existing) pending = existing;
        else localStorage.setItem(pendingKey, pending);
        savedOnDevice = true;
      } catch (e) {
        console.warn('Could not queue history on this device:', e);
      }
      try {
        const queued = JSON.parse(pending);
        if (queued.syncState === 'permanent_413') return false;
        if (queued.conflictingCloudRound) return false;
        if (queued.historyConflict) return await reconcileHistoryConflict(accountId, pendingKey, queued);
        const res = await fetch('/api/history', {
          method: 'POST',
          headers: { ...historyHeaders(accountId), 'Content-Type': 'application/json' },
          body: pending
        });
        if (historySavesInFlight.get(pendingKey) !== save) return false;
        if (res.status === 413 && accountId === window.historyAccountId) {
          const marked413 = { ...queued, syncState: 'permanent_413' };
          let stored413 = false;
          try {
            if (savedOnDevice && localStorage.getItem(pendingKey) !== pending) return false;
            localStorage.setItem(pendingKey, JSON.stringify(marked413));
            stored413 = true;
          } catch (quotaErr) {
            console.warn('Local storage quota exceeded while preserving 413 round:', quotaErr);
          }
          const isEnToast = typeof getLocale === 'function' && getLocale() === 'en';
          const toastKey = stored413 ? 'history.unsynced_413_toast' : 'history.unsynced_413_quota_toast';
          const fallbackToast = stored413
            ? (isEnToast
                ? 'This round exceeds the cloud history limit and was kept locally in this browser. Export the text copy when ready.'
                : '本轮结果超出云端历史大小限制，已完整保留在此浏览器本地，请及时导出文本记录。')
            : (isEnToast
                ? 'This round exceeds the cloud history limit and browser storage is full. Please export or copy the text before leaving.'
                : '本轮结果超出云端大小限制且浏览器本地空间不足，请在离开前导出或复制文本内容。');
          localToast(typeof t === 'function' ? t(toastKey) : fallbackToast, 'warning');
          return false;
        }
        const ack = res.ok || res.status === 409 ? await res.json().catch(() => null) : null;
        if (res.status === 409 && accountId === window.historyAccountId) {
          if (ack?.error === 'history_run_conflict' && ack.sessionId === sessionId && ack.runId === round.runId) {
            if (localStorage.getItem(pendingKey) !== pending) return false;
            const conflicted = { ...JSON.parse(pending), historyConflict: true };
            localStorage.setItem(pendingKey, JSON.stringify(conflicted));
            return await reconcileHistoryConflict(accountId, pendingKey, conflicted);
          } else if (ack?.error === 'history_account_mismatch' || ack?.error === 'history_version_required') {
            localToast(getLocale() === 'en' ? 'Reload the page to sync history.' : '请刷新页面以同步历史。', 'warning');
            return false;
          }
        }
        if (ack?.success === true && ack.sessionId === sessionId && ack.runId === round.runId) {
          clearFirstRun(accountId, sessionId, round.runId);
          if (savedOnDevice && localStorage.getItem(pendingKey) === pending) localStorage.removeItem(pendingKey);
          return true;
        }
      } catch (e) {
        console.warn('Failed to persist history to cloud:', e);
      }
      if (accountId === window.historyAccountId) {
        const isEn = getLocale() === 'en';
        const warning = savedOnDevice
          ? (isEn ? 'History did not sync. The pending round is saved on this device.' : '本次历史未同步，该轮已保留在此设备。')
          : (isEn ? 'History could not be saved. Copy this response before leaving.' : '历史保存失败，请在离开前复制本次回复。');
        localToast(warning, 'warning');
      }
      return false;
    })();
    historySavesInFlight.set(pendingKey, save);
    try { return await save; }
    finally {
      if (historySavesInFlight.get(pendingKey) === save) historySavesInFlight.delete(pendingKey);
    }
  }

  async function fetchHistoryPage(accountId, sessionId, before = null) {
    const key = JSON.stringify([accountId, sessionId, before]);
    if (historyPagesInFlight.has(key)) return historyPagesInFlight.get(key);
    const request = readHistoryPage(accountId, sessionId, before);
    historyPagesInFlight.set(key, request);
    try {
      return await request;
    } finally {
      if (historyPagesInFlight.get(key) === request) historyPagesInFlight.delete(key);
    }
  }

  async function readHistoryPage(accountId, sessionId, before) {
    const params = new URLSearchParams({ sessionId });
    if (before) params.set('before', before);
    const res = await fetch('/api/history?' + params, { headers: historyHeaders(accountId) });
    if (!res.ok) {
      const err = new Error('history_page_unavailable');
      err.status = res.status;
      throw err;
    }
    const page = await res.json();
    if (!Array.isArray(page.rounds)) throw new Error('invalid_history_page');
    return page;
  }

  function mergeFetchedHistoryPage(accountId, sessionId, cursor, page) {
    const cache = getOrCreateSessionHistoryCache(accountId, sessionId);
    // Another view may have consumed the same response or advanced further.
    if (!cache || (cache.nextBefore === false ? null : cache.nextBefore) !== cursor ||
        cache.nextBefore === null) return cache;
    _sessionHistoryCache = mergeRoundsIntoHistoryCache(cache, {
      rounds: page.rounds,
      nextBefore: page.nextBefore ?? null,
      replaceCursor: true,
      markPageLoaded: true
    });
    return _sessionHistoryCache;
  }


  async function syncHistoryItemUpdate(sessionId, patchData) {
    const accountId = window.historyAccountId;
    if (!sessionId || !accountId) return;
    const key = historyUpdateKey(accountId, sessionId);
    const previous = historyUpdates.get(key);
    const update = { patch: { ...previous?.patch, ...patchData }, failed: false };
    historyUpdates.set(key, update);
    renderHistoryList();
    // Preserve click order across a rename and a pin on the same conversation.
    update.request = (async () => {
      await previous?.request;
      if (accountId !== window.historyAccountId || historyUpdates.get(key) !== update) return;
      try {
        const res = await fetch('/api/history/' + encodeURIComponent(sessionId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-History-Account': accountId },
          body: JSON.stringify(update.patch)
        });
        if (!res.ok) throw new Error('history_update_failed');
      } catch {
        update.failed = true;
      }
      if (accountId !== window.historyAccountId || historyUpdates.get(key) !== update) return;
      if (!update.failed) {
        historyUpdates.delete(key);
        // A list read begun before this write may return an older title.
        if (historyListStatus?.key === 'ui.loading') void fetchCloudHistory({ force: true });
      }
      renderHistoryList();
    })();
    await update.request;
  }

  async function syncHistoryItemDelete(sessionId) {
    const accountId = window.historyAccountId;
    if (!sessionId || !accountId) return { ok: false, status: 401 };
    try {
      const res = await fetch('/api/history/' + encodeURIComponent(sessionId), {
        method: 'DELETE',
        headers: { 'X-History-Account': accountId }
      });
      if (accountId !== window.historyAccountId) return { ok: false, status: 409 };
      if (res.ok || res.status === 404) {
        const prefix = historyRunPrefix(accountId, sessionId);
        for (const entry of firstRuns(accountId, sessionId)) localStorage.removeItem(entry.key);
        for (const key of historySavesInFlight.keys()) {
          if (key.startsWith(prefix)) historySavesInFlight.delete(key);
        }
        for (const key of historyRunKeys(prefix)) localStorage.removeItem(key);
        return { ok: true, status: res.status };
      }
      const errBody = await res.json().catch(() => ({}));
      return {
        ok: false,
        status: res.status,
        error: errBody.error || 'delete_failed',
        message: t(res.status === 409 ? 'ui.deleting_busy' : 'ui.delete_error')
      };
    } catch (e) {
      console.warn('Failed to delete history on cloud:', e);
      return {
        ok: false,
        status: 0,
        error: 'network_error',
        message: t('ui.delete_error')
      };
    }
  }

  function initFixedTraceMenuActions() {
    const pinBtn = document.getElementById('trace-menu-pin-btn');
    pinBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const ref = currentMenuTarget;
      closeFixedTraceMenu(true);
      const resolved = resolveHistoryTarget(ref);
      if (resolved) {
        const { history, item: target } = resolved;
        target.pinned = !target.pinned;
        writeLocalHistory(history, ref.accountId);
        renderHistoryList();
        syncHistoryItemUpdate(ref.sessionId, { pinned: target.pinned });
      }
    });

    const renameBtn = document.getElementById('trace-menu-rename-btn');
    renameBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const ref = currentMenuTarget;
      closeFixedTraceMenu(true);
      const resolved = resolveHistoryTarget(ref);
      if (resolved) {
        const { item: target } = resolved;
        const promptMsg = (typeof t === 'function' && t('history.renamePrompt')) || '重命名此条记录:';
        const newTitle = window.prompt(promptMsg, target.title || '');
        if (newTitle !== null && newTitle.trim() && newTitle.trim() !== target.title) {
          const latest = resolveHistoryTarget(ref);
          if (!latest) return;
          latest.item.title = newTitle.trim();
          writeLocalHistory(latest.history, ref.accountId);
          renderHistoryList();
          syncHistoryItemUpdate(ref.sessionId, { title: latest.item.title });
        }
      }
    });

    function inspectSessionLocalRecoveryState(accountId, sessionId) {
      if (!accountId || !sessionId) return { total: 0, oversized413: 0, conflict: 0, pending: 0 };
      const prefix = historyRunPrefix(accountId, sessionId);
      let oversized413 = 0;
      let conflict = 0;
      let pending = 0;
      for (const key of historyRunKeys(prefix)) {
        try {
          const raw = localStorage.getItem(key);
          if (!raw) continue;
          const parsed = JSON.parse(raw);
          if (parsed?.syncState === 'permanent_413') oversized413 += 1;
          else if (parsed?.historyConflict || parsed?.conflictingCloudRound) conflict += 1;
          else pending += 1;
        } catch {
          pending += 1;
        }
      }
      const firstRunPending = firstRuns(accountId, sessionId).length;
      return {
        total: oversized413 + conflict + pending + firstRunPending,
        oversized413,
        conflict,
        pending: pending + firstRunPending
      };
    }

    const traceMenuEl = document.getElementById('trace-menu-popover-fixed');
    traceMenuEl?.addEventListener('keydown', (e) => {
      if (traceMenuEl.style.display === 'none') return;
      const items = Array.from(traceMenuEl.querySelectorAll('.trace-menu-item:not([disabled])'));
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(idx + 1 + items.length) % items.length].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(idx - 1 + items.length) % items.length].focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1].focus();
      } else if (e.key === 'Tab') {
        closeFixedTraceMenu(false);
      }
    });

    const deleteBtn = document.getElementById('trace-menu-delete-btn');
    deleteBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const ref = currentMenuTarget;
      const drawerCards = Array.from(document.querySelectorAll('#history-drawer .history-trace-card'));
      const fallbackIndex = ref?.sessionId
        ? Math.max(0, drawerCards.findIndex(c => c.dataset.sessionId === ref.sessionId))
        : 0;
      closeFixedTraceMenu(false);
      const itemToDelete = resolveHistoryTarget(ref)?.item;
      if (!itemToDelete) return;
      const targetSessionId = ref.sessionId;
      if (targetSessionId === window.chatSessionId && window.isWorkflowExecuting) {
        localToast(t('ui.deleting_busy'), 'info');
        return;
      }
      const localState = inspectSessionLocalRecoveryState(window.historyAccountId, targetSessionId);
      const safeTitle = escapeHtml(itemToDelete.title || targetSessionId);
      let modalBody = `<p>${t('history.delete_confirm_body', { title: safeTitle })}</p>`;
      if (localState.total > 0) {
        modalBody += `<div class="history-delete-local-warning" role="alert">${escapeHtml(
          t('history.delete_confirm_local_warning', { count: localState.total })
        )}</div>`;
      }
      window.showModal(
        t('history.delete_confirm_title'),
        modalBody,
        t('history.delete_confirm_btn'),
        async () => {
          window.hideModal({ reason: 'primary', restoreFocus: false });
          if (!resolveHistoryTarget(ref)) return;
          if (targetSessionId === window.chatSessionId && window.isWorkflowExecuting) {
            localToast(t('ui.deleting_busy'), 'info');
            return;
          }
          if (historySelection?.sessionId === targetSessionId) {
            historySelection = null;
            clearHistoryOpeningTarget();
          }
          if (_historyRecoveryState?.sessionId === targetSessionId) historyRecoverySeq++;
          const deleteRes = await syncHistoryItemDelete(targetSessionId);
          if (ref.accountId !== window.historyAccountId) return;
          if (!deleteRes.ok) {
            localToast(deleteRes.message || t('ui.delete_error'), 'warning');
            const retryFocus = findHistoryMoreButton(ref) || document.getElementById('history-drawer-close');
            retryFocus?.focus?.();
            return;
          }
          historyUpdates.delete(historyUpdateKey(window.historyAccountId, targetSessionId));
          if (historySelection?.sessionId === targetSessionId) {
            historySelection = null;
            clearHistoryOpeningTarget();
          }
          const nextHistory = readLocalHistory().filter(x => x.sessionId !== targetSessionId);
          writeLocalHistory(nextHistory);
          if (targetSessionId === window.chatSessionId && !window.isWorkflowExecuting) {
            resetToRootInterface();
          }
          renderHistoryList();
          const drawer = document.getElementById('history-drawer');
          if (drawer?.classList.contains('open') && !drawer.inert) {
            const remaining = Array.from(drawer.querySelectorAll('.history-trace-card'));
            const nextCard = remaining[Math.min(fallbackIndex, Math.max(0, remaining.length - 1))];
            const nextTarget =
              nextCard?.querySelector('.trace-open-btn:not([disabled])') ||
              nextCard?.querySelector('.trace-more-btn:not([disabled])') ||
              document.getElementById('history-drawer-close') ||
              document.getElementById('history-drawer-toggle');
            nextTarget?.focus?.();
          }
        },
        true,
        {
          danger: true,
          returnFocusTarget: {
            kind: 'history-card',
            accountId: ref.accountId,
            sessionId: targetSessionId,
            fallbackIndex
          }
        }
      );
    });
  }

  function historyNavigationMessage() {
    if (isAwaitingCommitResolution || isAwaitingRunResult) return 'history.navigation_pending';
    if (pendingDownloadCancellation?.sessionId === window.chatSessionId) return 'history.navigation_cancelling';
    return 'history.navigation_busy';
  }

  function updateHistoryNavigation() {
    const locked = !!window.isWorkflowExecuting;
    const drawer = document.getElementById('history-drawer');
    const status = document.getElementById('history-navigation-status');
    const newChat = document.getElementById('history-new-chat-btn');
    if (newChat) newChat.disabled = locked;
    if (drawer) {
      drawer.classList.toggle('navigation-locked', locked);
      drawer.querySelectorAll('.trace-open-btn').forEach(btn => {
        btn.disabled = locked;
        btn.setAttribute('aria-disabled', String(locked));
      });
      drawer.querySelectorAll('.trace-title').forEach(title => title.setAttribute('aria-disabled', String(locked)));
      drawer.querySelectorAll('.first-run-recovery').forEach(button => {
        button.disabled = locked || button.dataset.checking === 'true';
      });
    }
    if (status) {
      status.hidden = !locked;
      if (locked) {
        status.dataset.i18n = historyNavigationMessage();
        status.textContent = t(status.dataset.i18n);
      }
    }
  }

  let activeHistoryPointer = null;
  let deferredHistoryListRender = false;

  function finishHistoryPointer(cancelled = false) {
    // An invalidated press must not click a replacement row. Don't retain the old account or DOM.
    activeHistoryPointer = cancelled ? { cancelled: true } : null;
    if (deferredHistoryListRender) {
      deferredHistoryListRender = false;
      renderHistoryList();
    }
  }

  function historyPointerAction(target, card) {
    return target?.closest?.('button') || card;
  }

  function beginHistoryPointer(e) {
    if (e.isPrimary === false || e.button !== 0) return;
    const card = e.target?.closest?.('.history-trace-card');
    const action = historyPointerAction(e.target, card);
    if (!card || action.disabled) {
      finishHistoryPointer();
      return;
    }
    activeHistoryPointer = {
      pointerId: e.pointerId,
      action,
      cardKey: card.dataset.cardKey,
      accountId: window.historyAccountId,
      sessionId: card.dataset.sessionId
    };
  }

  function matchesHistoryPress(target, press) {
    const card = target?.closest?.('.history-trace-card');
    return !press.cancelled && press.accountId === window.historyAccountId &&
      card?.dataset.cardKey === press.cardKey && card?.dataset.sessionId === press.sessionId &&
      historyPointerAction(target, card) === press.action && !press.action.disabled;
  }

  function releaseHistoryPointer(e) {
    const press = activeHistoryPointer;
    if (!press || press.cancelled || press.pointerId !== e.pointerId) return;
    // A touch click may be hit-tested after pointerup. Keep the list still through dispatch.
    if (e.type === 'pointercancel') finishHistoryPointer();
    else if (!matchesHistoryPress(e.target, press)) cancelHistoryPress();
  }

  function cancelHistoryPress() {
    if (activeHistoryPointer) finishHistoryPointer(true);
  }

  function guardHistoryClick(e) {
    const press = activeHistoryPointer;
    if (!press || e.detail === 0) return;
    if (!matchesHistoryPress(e.target, press)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      finishHistoryPointer();
    }
  }

  function bindHistoryClick(element, handler) {
    element.addEventListener('click', (e) => {
      try {
        handler(e);
      } finally {
        finishHistoryPointer();
      }
    });
  }

  function initHistoryDrawer() {
    const toggleBtn = document.getElementById('history-drawer-toggle');
    const drawer = document.getElementById('history-drawer');
    const closeBtn = document.getElementById('history-drawer-close');
    const listEl = document.getElementById('history-drawer-list');
    const newChatBtn = document.getElementById('history-new-chat-btn');
    if (!toggleBtn || !drawer) return;

    if (newChatBtn) {
      newChatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (window.isWorkflowExecuting) return;
        resetToRootInterface();
        closeHistoryDrawer();
        triggerInputAttentionGlow();
      });
    }

    // Toggle on click only (no hover timers to prevent accidental triggers)
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (drawer.classList.contains('open')) {
        closeHistoryDrawer();
      } else {
        openHistoryDrawer();
      }
    });

    closeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeHistoryDrawer(true);
    });

    document.addEventListener('pointerdown', beginHistoryPointer, true);
    document.addEventListener('pointerup', releaseHistoryPointer, true);
    document.addEventListener('pointercancel', releaseHistoryPointer, true);
    document.addEventListener('click', guardHistoryClick, true);
    listEl?.addEventListener('contextmenu', cancelHistoryPress);
    window.addEventListener('blur', cancelHistoryPress);

    // Close only when clicking anywhere outside of the drawer, toggle button, fixed popover, and active modals
    document.addEventListener('click', (e) => {
      if (window.isSharedModalOpen?.()) return;
      if (drawer.classList.contains('open')) {
        if (!e.target.closest('#history-drawer') &&
            !e.target.closest('#history-drawer-toggle') &&
            !e.target.closest('#trace-menu-popover-fixed') &&
            !e.target.closest('#modal-overlay') &&
            !e.target.closest('#recharge-modal-overlay') &&
            !e.target.closest('#settings-modal-overlay') &&
            !e.target.closest('#zero-balance-modal')) {
          closeHistoryDrawer();
        }
      }
      if (!e.target.closest('#trace-menu-popover-fixed') && !e.target.closest('.trace-more-btn')) {
        closeFixedTraceMenu(false);
      }
    });

    // Close fixed menu on drawer scroll
    listEl?.addEventListener('scroll', () => {
      cancelHistoryPress();
      closeFixedTraceMenu(false);
    }, { passive: true });

    // Ensure initial closed state is inert and non-focusable
    if (!drawer.classList.contains('open')) {
      drawer.inert = true;
      drawer.setAttribute('aria-hidden', 'true');
      toggleBtn.setAttribute('aria-expanded', 'false');
    }

    initFixedTraceMenuActions();
    renderHistoryList();
  }

  function openHistoryDrawer() {
    const drawer = document.getElementById('history-drawer');
    const toggleBtn = document.getElementById('history-drawer-toggle');
    if (drawer) {
      drawer.inert = false;
      drawer.setAttribute('aria-hidden', 'false');
      drawer.classList.add('open');
      toggleBtn?.setAttribute('aria-expanded', 'true');
      renderHistoryList();
      const firstDrawerFocus = (!document.getElementById('history-new-chat-btn')?.disabled
        ? document.getElementById('history-new-chat-btn')
        : null) || document.getElementById('history-drawer-close');
      if (firstDrawerFocus && typeof firstDrawerFocus.focus === 'function') {
        firstDrawerFocus.focus({ preventScroll: true });
      }
      if (window.historyAccountId) {
        void fetchCloudHistory();
      }
    }
  }

  function closeHistoryDrawer(restoreFocus = false) {
    historySelection = null;
    clearHistoryOpeningTarget();
    activeHistoryPointer = null;
    deferredHistoryListRender = false;
    const drawer = document.getElementById('history-drawer');
    const toggleBtn = document.getElementById('history-drawer-toggle');
    if (drawer) {
      const hadFocusInside = typeof drawer.contains === 'function' && drawer.contains(document.activeElement);
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'true');
      drawer.inert = true;
      toggleBtn?.setAttribute('aria-expanded', 'false');
      closeFixedTraceMenu(false);
      if ((restoreFocus || hadFocusInside) && toggleBtn) {
        toggleBtn.focus();
      }
    }
  }

  const ALLOWED_NODE_INPUT_KINDS = new Set([
    'user_prompt',
    'raw_media',
    'cached_text',
    'document_text',
    'upstream_text',
    'generated_media',
    'history_context'
  ]);
  const ALLOWED_NODE_OUTPUT_KINDS = new Set(['text', 'image', 'audio']);
  const ALLOWED_NODE_COVERAGES = new Set(['full', 'partial', 'unknown']);
  const ALLOWED_NODE_MEDIA_STATUSES = new Set(['local_uploaded', 'staging', 'committed']);
  const ALLOWED_NODE_CACHE_SOURCES = new Set(['historical_asset', 'deterministic_cache']);
  const ALLOWED_NODE_EXEC_MODES = new Set(['sequential', 'parallel', 'cached', 'browser']);
  const ALLOWED_NODE_IO_FACT_SOURCES = new Set(['actual', 'planned', 'unknown']);
  const ALLOWED_FACT_MODALITIES = new Set(['text', 'image', 'audio', 'text_doc']);
  const MAX_NODE_INPUT_FACTS = 24;
  const MAX_NODE_OUTPUT_FACTS = 8;
  const MAX_FACT_FILENAME_CHARS = 80;
  const HISTORY_ROUND_UTF8_LIMIT = 512 * 1024;
  const HISTORY_REQUEST_UTF8_LIMIT = 1024 * 1024;
  const _utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  function utf8ByteLength(str) {
    if (typeof str !== 'string') return 0;
    if (_utf8Encoder) return _utf8Encoder.encode(str).byteLength;
    return unescape(encodeURIComponent(str)).length;
  }

  function findActiveDagNode(nodes, { nodeId, roleId } = {}) {
    if (!Array.isArray(nodes) || nodes.length === 0) return null;
    const cleanNodeId = typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : '';
    if (cleanNodeId) {
      return nodes.find(nd => nd && (nd.node_id || nd.role_id) === cleanNodeId) || null;
    }
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : '';
    if (!cleanRoleId) return null;
    const matches = nodes.filter(nd => nd && (nd.role_id || nd.role?.role_id) === cleanRoleId);
    return matches.length === 1 ? matches[0] : null;
  }

  function isMatchingActiveRunEvent(data, assistantId) {
    if (data?.account_id && window.historyAccountId && data.account_id !== window.historyAccountId) {
      return false;
    }
    if (data?.session_id && window.chatSessionId && data.session_id !== window.chatSessionId) {
      return false;
    }
    if (
      data?.run_id &&
      window._activeDagRunId &&
      data.run_id !== window._activeDagRunId
    ) {
      return false;
    }
    return true;
  }

  function browserLocalExecCacheKey({ accountId, sessionId, runId, nodeId, handshakeId }) {
    return `${accountId || ''}::${sessionId || ''}::${runId || ''}::${nodeId || ''}::${handshakeId || ''}`;
  }

  function clearBrowserLocalNodeExecCache(scope = null) {
    if (!scope) {
      _browserLocalNodeExecCache.clear();
      return;
    }
    const filters = [
      scope.accountId ? ['accountId', scope.accountId] : null,
      scope.sessionId ? ['sessionId', scope.sessionId] : null,
      scope.runId ? ['runId', scope.runId] : null,
      scope.nodeId ? ['nodeId', scope.nodeId] : null,
      scope.handshakeId ? ['handshakeId', scope.handshakeId] : null
    ].filter(Boolean);
    if (filters.length === 0) return;
    for (const [k, v] of _browserLocalNodeExecCache.entries()) {
      if (filters.every(([field, expected]) => v[field] === expected)) {
        _browserLocalNodeExecCache.delete(k);
      }
    }
  }

  function resetRunTrackingCaches({ clearFirstSaved = false } = {}) {
    window._activeDagRunId = null;
    clearBrowserLocalNodeExecCache();
    if (typeof closeDagEdgePopover === 'function') {
      closeDagEdgePopover();
    }
    if (clearFirstSaved) {
      _firstSavedRoundCache.clear();
    }
  }

  function recordBrowserLocalNodeExec(entry) {
    if (!entry?.nodeId) return;
    const key = browserLocalExecCacheKey(entry);
    _browserLocalNodeExecCache.set(key, {
      accountId: entry.accountId || '',
      sessionId: entry.sessionId || '',
      runId: entry.runId || '',
      nodeId: entry.nodeId,
      handshakeId: entry.handshakeId || '',
      actual_inputs: entry.actual_inputs,
      omitted_inputs_count: entry.omitted_inputs_count,
      duration_ms: entry.duration_ms,
      model_id: entry.model_id,
      model_name: entry.model_name,
      was_failover: Boolean(entry.was_failover)
    });
    if (_browserLocalNodeExecCache.size > 40) {
      const oldestKey = _browserLocalNodeExecCache.keys().next().value;
      if (oldestKey) _browserLocalNodeExecCache.delete(oldestKey);
    }
  }

  function lookupBrowserLocalNodeExec({ accountId, sessionId, runId, nodeId, handshakeId }) {
    if (!nodeId) return null;
    const exactKey = browserLocalExecCacheKey({ accountId, sessionId, runId, nodeId, handshakeId });
    if (_browserLocalNodeExecCache.has(exactKey)) {
      return _browserLocalNodeExecCache.get(exactKey);
    }
    for (const entry of _browserLocalNodeExecCache.values()) {
      if (
        entry.nodeId === nodeId &&
        (!accountId || !entry.accountId || entry.accountId === accountId) &&
        (!sessionId || !entry.sessionId || entry.sessionId === sessionId) &&
        (!runId || !entry.runId || entry.runId === runId) &&
        (!handshakeId || !entry.handshakeId || entry.handshakeId === handshakeId)
      ) {
        return entry;
      }
    }
    return null;
  }

  function truncateDisplayFilename(name) {
    if (typeof name !== 'string') return undefined;
    const clean = name.replace(/[\r\n\t]+/g, ' ').trim();
    if (!clean) return undefined;
    if (/^(https?:|data:|blob:|tmp\/|assets\/)/i.test(clean)) return undefined;
    const chars = Array.from(clean);
    if (chars.length <= MAX_FACT_FILENAME_CHARS) return clean;
    const dotIdx = clean.lastIndexOf('.');
    const ext = dotIdx > 0 && clean.length - dotIdx <= 10 ? clean.slice(dotIdx) : '';
    const keepLen = Math.max(1, MAX_FACT_FILENAME_CHARS - Array.from(ext).length - 1);
    return chars.slice(0, keepLen).join('') + '…' + ext;
  }

  function sanitizeNodeInputFacts(list, options = {}) {
    if (!Array.isArray(list)) return { items: undefined, omittedCount: 0 };
    const maxItems = typeof options.maxItems === 'number' ? options.maxItems : MAX_NODE_INPUT_FACTS;
    const seen = new Set();
    const seenFilenames = options.seenFilenames || new Set();
    const deduped = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const kind = typeof raw.kind === 'string' ? raw.kind : '';
      if (!ALLOWED_NODE_INPUT_KINDS.has(kind)) continue;
      const sourceNodeId =
        typeof raw.source_node_id === 'string' && raw.source_node_id.trim()
          ? raw.source_node_id.trim().slice(0, 128)
          : '';
      if (!sourceNodeId) continue;
      const allowAssetId =
        kind !== 'user_prompt' && kind !== 'upstream_text' && kind !== 'history_context';
      const assetId =
        allowAssetId && typeof raw.asset_id === 'string' && raw.asset_id.trim()
          ? raw.asset_id.trim().slice(0, 128)
          : undefined;
      const dedupeKey = `${sourceNodeId}::${kind}::${assetId || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const item = { source_node_id: sourceNodeId, kind };
      if (assetId) item.asset_id = assetId;
      if (!options.omitAllFilenames) {
        const shortName = truncateDisplayFilename(raw.filename);
        if (shortName) {
          if (!options.omitDuplicateFilenames || !seenFilenames.has(shortName)) {
            item.filename = shortName;
            seenFilenames.add(shortName);
          }
        }
      }
      if (typeof raw.modality === 'string' && ALLOWED_FACT_MODALITIES.has(raw.modality)) {
        item.modality = raw.modality;
      }
      if (typeof raw.coverage === 'string' && ALLOWED_NODE_COVERAGES.has(raw.coverage)) {
        item.coverage = raw.coverage;
      }
      deduped.push(item);
    }
    const items = deduped.slice(0, Math.max(0, maxItems));
    const omittedCount = Math.max(0, deduped.length - items.length);
    return { items, omittedCount };
  }

  function sanitizeNodeOutputFacts(list, options = {}) {
    if (!Array.isArray(list)) return { items: undefined, omittedCount: 0 };
    const maxItems = typeof options.maxItems === 'number' ? options.maxItems : MAX_NODE_OUTPUT_FACTS;
    const seen = new Set();
    const seenFilenames = options.seenFilenames || new Set();
    const deduped = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const kind = typeof raw.kind === 'string' ? raw.kind : '';
      if (!ALLOWED_NODE_OUTPUT_KINDS.has(kind)) continue;
      const producerNodeId =
        typeof raw.producer_node_id === 'string' && raw.producer_node_id.trim()
          ? raw.producer_node_id.trim().slice(0, 128)
          : undefined;
      const assetId =
        kind !== 'text' && typeof raw.asset_id === 'string' && raw.asset_id.trim()
          ? raw.asset_id.trim().slice(0, 128)
          : undefined;
      const dedupeKey = `${producerNodeId || ''}::${kind}::${assetId || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const item = { kind };
      if (producerNodeId) item.producer_node_id = producerNodeId;
      if (assetId) item.asset_id = assetId;
      if (!options.omitAllFilenames) {
        const shortName = truncateDisplayFilename(raw.filename);
        if (shortName) {
          if (!options.omitDuplicateFilenames || !seenFilenames.has(shortName)) {
            item.filename = shortName;
            seenFilenames.add(shortName);
          }
        }
      }
      if (typeof raw.modality === 'string' && ALLOWED_FACT_MODALITIES.has(raw.modality)) {
        item.modality = raw.modality;
      }
      if (typeof raw.status === 'string' && ALLOWED_NODE_MEDIA_STATUSES.has(raw.status)) {
        item.status = raw.status;
      }
      if (typeof raw.cache_source === 'string' && ALLOWED_NODE_CACHE_SOURCES.has(raw.cache_source)) {
        item.cache_source = raw.cache_source;
      }
      deduped.push(item);
    }
    const items = deduped.slice(0, Math.max(0, maxItems));
    const omittedCount = Math.max(0, deduped.length - items.length);
    return { items, omittedCount };
  }

  function stripBatch3NodeDisplayFields(rawNode) {
    if (!rawNode || typeof rawNode !== 'object') return rawNode;
    const copy = JSON.parse(JSON.stringify(rawNode));
    delete copy._allCandidateModels;
    delete copy.claimed_inputs;
    delete copy.actual_inputs;
    delete copy.actual_outputs;
    delete copy.exec_mode;
    delete copy.cache_source;
    delete copy.was_failover;
    delete copy.io_fact_source;
    delete copy.omitted_inputs_count;
    delete copy.omitted_outputs_count;
    delete copy.inputs_omitted_count;
    delete copy.outputs_omitted_count;
    delete copy._claimed_omitted_inputs_count;
    delete copy.details_incomplete;
    return copy;
  }

  function setNodeOmittedInputsCount(node, count) {
    if (!node || typeof node !== 'object') return;
    const n = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.floor(Number(count)) : 0;
    if (n > 0) {
      node.omitted_inputs_count = n;
    } else {
      delete node.omitted_inputs_count;
    }
    delete node.inputs_omitted_count;
  }

  function setNodeOmittedOutputsCount(node, count) {
    if (!node || typeof node !== 'object') return;
    const n = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.floor(Number(count)) : 0;
    if (n > 0) {
      node.omitted_outputs_count = n;
    } else {
      delete node.omitted_outputs_count;
    }
    delete node.outputs_omitted_count;
  }

  function sanitizeNodeForHistory(rawNode, options = {}) {
    if (!rawNode || typeof rawNode !== 'object') return rawNode;
    const base = stripBatch3NodeDisplayFields(rawNode);
    const seenFilenames = options.seenFilenames || new Set();
    const factOpts = {
      maxInputs: typeof options.maxInputs === 'number' ? options.maxInputs : MAX_NODE_INPUT_FACTS,
      maxOutputs: typeof options.maxOutputs === 'number' ? options.maxOutputs : MAX_NODE_OUTPUT_FACTS,
      omitDuplicateFilenames: Boolean(options.omitDuplicateFilenames),
      omitAllFilenames: Boolean(options.omitAllFilenames),
      seenFilenames
    };

    const claimed = sanitizeNodeInputFacts(rawNode.claimed_inputs, {
      ...factOpts,
      maxItems: factOpts.maxInputs
    });
    const actualIn = sanitizeNodeInputFacts(rawNode.actual_inputs, {
      ...factOpts,
      maxItems: factOpts.maxInputs
    });
    const actualOut = sanitizeNodeOutputFacts(rawNode.actual_outputs, {
      ...factOpts,
      maxItems: factOpts.maxOutputs
    });

    if (claimed.items !== undefined) base.claimed_inputs = claimed.items;
    if (actualIn.items !== undefined) base.actual_inputs = actualIn.items;
    if (actualOut.items !== undefined) base.actual_outputs = actualOut.items;

    const priorOmittedIn = Math.max(
      0,
      Math.floor(
        Number.isFinite(Number(rawNode.omitted_inputs_count))
          ? Number(rawNode.omitted_inputs_count)
          : (Number(rawNode.inputs_omitted_count) || 0)
      )
    );
    const priorOmittedOut = Math.max(
      0,
      Math.floor(
        Number.isFinite(Number(rawNode.omitted_outputs_count))
          ? Number(rawNode.omitted_outputs_count)
          : (Number(rawNode.outputs_omitted_count) || 0)
      )
    );
    const hasActualInputs = Array.isArray(rawNode.actual_inputs) || rawNode.io_fact_source === 'actual';
    const additionalOmittedIn = hasActualInputs ? actualIn.omittedCount : claimed.omittedCount;
    const totalOmittedIn = priorOmittedIn + additionalOmittedIn;
    const totalOmittedOut = priorOmittedOut + actualOut.omittedCount;
    if (totalOmittedIn > 0) base.omitted_inputs_count = totalOmittedIn;
    if (totalOmittedOut > 0) base.omitted_outputs_count = totalOmittedOut;

    if (typeof rawNode.exec_mode === 'string' && ALLOWED_NODE_EXEC_MODES.has(rawNode.exec_mode)) {
      base.exec_mode = rawNode.exec_mode;
    }
    if (typeof rawNode.cache_source === 'string' && ALLOWED_NODE_CACHE_SOURCES.has(rawNode.cache_source)) {
      base.cache_source = rawNode.cache_source;
    }
    if (typeof rawNode.was_failover === 'boolean') {
      base.was_failover = rawNode.was_failover;
    }
    if (typeof rawNode.duration_ms === 'number' && Number.isFinite(rawNode.duration_ms) && rawNode.duration_ms >= 0) {
      base.duration_ms = Math.round(rawNode.duration_ms);
    }
    if (
      typeof rawNode.io_fact_source === 'string' &&
      ALLOWED_NODE_IO_FACT_SOURCES.has(rawNode.io_fact_source)
    ) {
      base.io_fact_source = rawNode.io_fact_source;
    } else if (actualIn.items !== undefined) {
      base.io_fact_source = 'actual';
    } else if (claimed.items !== undefined) {
      base.io_fact_source = 'planned';
    }
    if (options.markIncomplete || rawNode.details_incomplete) {
      base.details_incomplete = true;
    }
    return base;
  }

  function applyHistoryRoundDisplayBudget(envelopeMeta, rawRound) {
    if (!rawRound || typeof rawRound !== 'object') return rawRound;
    const rawNodes = Array.isArray(rawRound.nodes) ? rawRound.nodes : [];
    const { gitStateSnapshot: _ignoredSnap, ...baseRoundFields } = rawRound;

    const legacyRound = {
      ...baseRoundFields,
      nodes: rawNodes.map(stripBatch3NodeDisplayFields)
    };
    const legacyRoundBytes = utf8ByteLength(JSON.stringify(legacyRound));
    const legacyReqBytes = utf8ByteLength(JSON.stringify({ ...envelopeMeta, round: legacyRound }));
    if (legacyRoundBytes > HISTORY_ROUND_UTF8_LIMIT || legacyReqBytes > HISTORY_REQUEST_UTF8_LIMIT) {
      // Original record already exceeds limits: preserve original data untouched for existing 413 handling.
      return legacyRound;
    }

    const fitsBudget = (candidateRound) => {
      const roundBytes = utf8ByteLength(JSON.stringify(candidateRound));
      if (roundBytes > HISTORY_ROUND_UTF8_LIMIT) return false;
      const reqBytes = utf8ByteLength(JSON.stringify({ ...envelopeMeta, round: candidateRound }));
      return reqBytes <= HISTORY_REQUEST_UTF8_LIMIT;
    };

    const tiers = [
      { maxInputs: MAX_NODE_INPUT_FACTS, maxOutputs: MAX_NODE_OUTPUT_FACTS, omitDuplicateFilenames: false, omitAllFilenames: false, markIncomplete: false },
      { maxInputs: MAX_NODE_INPUT_FACTS, maxOutputs: MAX_NODE_OUTPUT_FACTS, omitDuplicateFilenames: true, omitAllFilenames: false, markIncomplete: false },
      { maxInputs: 8, maxOutputs: 4, omitDuplicateFilenames: true, omitAllFilenames: true, markIncomplete: true },
      { maxInputs: 2, maxOutputs: 2, omitDuplicateFilenames: true, omitAllFilenames: true, markIncomplete: true }
    ];

    for (const tier of tiers) {
      const sharedSeenFilenames = new Set();
      const candidateNodes = rawNodes.map(n =>
        sanitizeNodeForHistory(n, { ...tier, seenFilenames: sharedSeenFilenames })
      );
      const anyTruncated =
        tier.markIncomplete ||
        candidateNodes.some(n => (n?.omitted_inputs_count || 0) > 0 || (n?.omitted_outputs_count || 0) > 0);
      const candidateRound = {
        ...baseRoundFields,
        nodes: candidateNodes,
        ...(anyTruncated ? { displayDetailsIncomplete: true } : {})
      };
      if (fitsBudget(candidateRound)) {
        return candidateRound;
      }
    }

    // Final fallback: revert to legacy node structure while marking incomplete display details if budget allows.
    const markedFallback = {
      ...legacyRound,
      displayDetailsIncomplete: true,
      nodes: legacyRound.nodes.map(n => (n && typeof n === 'object' ? { ...n, details_incomplete: true } : n))
    };
    if (fitsBudget(markedFallback)) return markedFallback;
    const minimalMarkedFallback = { ...legacyRound, displayDetailsIncomplete: true };
    if (fitsBudget(minimalMarkedFallback)) return minimalMarkedFallback;
    return legacyRound;
  }

  function buildBrowserActualInputsResult(handoverData, actualInputChannels) {
    if (!actualInputChannels || typeof actualInputChannels !== 'object') {
      return null;
    }
    const claimedInputs = Array.isArray(handoverData?.claimed_inputs)
      ? handoverData.claimed_inputs
      : null;
    const promptActualInputs = Array.isArray(handoverData?.prompt_actual_inputs)
      ? handoverData.prompt_actual_inputs
      : null;
    const usedMediaModality = actualInputChannels.used_media_modality || null;
    const usedPrompt = Boolean(actualInputChannels.used_prompt);
    const collected = [];

    if (usedMediaModality === 'image' || usedMediaModality === 'audio') {
      if (claimedInputs) {
        for (const item of claimedInputs) {
          if (
            (item.kind === 'raw_media' || item.kind === 'generated_media') &&
            (!item.modality || item.modality === usedMediaModality)
          ) {
            collected.push(item);
          }
        }
      }
      if (collected.length === 0 && Array.isArray(handoverData?.claimed_assets)) {
        for (const asset of handoverData.claimed_assets) {
          if (asset?.modality === usedMediaModality && asset.asset_id) {
            collected.push({
              source_node_id: asset.source_node_id || '__ORIGIN__',
              kind: asset.input_kind || (asset.origin === 'generated' ? 'generated_media' : 'raw_media'),
              asset_id: asset.asset_id,
              filename: asset.filename,
              modality: asset.modality
            });
          }
        }
      }
    }

    if (usedPrompt) {
      if (!promptActualInputs) {
        // Legacy handover event lacks server-confirmed trimmed prompt inputs:
        // treat as unknown rather than promoting full claimed_inputs as actual inputs.
        return null;
      }
      for (const item of promptActualInputs) {
        if (
          item &&
          (item.kind === 'user_prompt' ||
            item.kind === 'upstream_text' ||
            item.kind === 'history_context' ||
            item.kind === 'document_text' ||
            item.kind === 'cached_text')
        ) {
          collected.push(item);
        }
      }
    }

    if (!usedPrompt && usedMediaModality !== 'image' && usedMediaModality !== 'audio') {
      return { items: [], omittedCount: 0 };
    }

    const sanitized = sanitizeNodeInputFacts(collected);
    return {
      items: sanitized.items || [],
      omittedCount: sanitized.omittedCount || 0
    };
  }

  function buildBrowserActualInputs(handoverData, actualInputChannels) {
    const res = buildBrowserActualInputsResult(handoverData, actualInputChannels);
    return res ? res.items : undefined;
  }

  function confirmCommittedMediaForRun(nodes, { accountId, sessionId, runId, confirmedAssetIds } = {}) {
    if (!Array.isArray(nodes) || !accountId || !sessionId || !runId) return;
    if (window.historyAccountId && accountId !== window.historyAccountId) return;
    if (window.chatSessionId && sessionId !== window.chatSessionId) return;
    const confirmedSet = new Set(
      Array.isArray(confirmedAssetIds)
        ? confirmedAssetIds.filter(id => typeof id === 'string' && id.length > 0)
        : []
    );
    if (confirmedSet.size === 0) return;
    markCommittedNodeMedia(nodes, confirmedSet);
    if (Array.isArray(window._currentRoundGeneratedAssets)) {
      for (const item of window._currentRoundGeneratedAssets) {
        const aid = item?.assetId || item?.id;
        if (!aid || !confirmedSet.has(aid)) continue;
        if (item.runId && item.runId !== runId) continue;
        item.assetStatus = 'committed';
      }
    }
    if (typeof scheduleDagConnectorsRefresh === 'function') {
      scheduleDagConnectorsRefresh();
    }
    if (typeof refreshAssetDetailDrawerIfOpen === 'function') {
      refreshAssetDetailDrawerIfOpen({ gentle: true });
    }
  }

  function getRunScopedGeneratedAssetIds(runId, modalityFilter = null) {
    const cleanRunId = typeof runId === 'string' && runId.trim() ? runId.trim() : '';
    return (window._currentRoundGeneratedAssets || [])
      .filter(asset => {
        if (!asset?.assetId) return false;
        if (modalityFilter && asset.modality !== modalityFilter) return false;
        if (cleanRunId && asset.runId && asset.runId !== cleanRunId) return false;
        return true;
      })
      .map(asset => asset.assetId);
  }

  function saveTraceToHistory(record) {
    const accountId = window.historyAccountId;
    const sessionId = record.sessionId || window.chatSessionId;
    if (!accountId || !sessionId || !record.round?.runId) return;
    const history = readLocalHistory(accountId);
    const previous = history.find(item => item.sessionId === sessionId);
    const item = {
      ...previous,
      id: previous?.id || record.id || sessionId,
      sessionId,
      title: previous?.title || record.title || '多模态任务编排',
      cost: record.cost ?? previous?.cost,
      duration: record.duration ?? previous?.duration,
      nodesCount: record.nodesCount ?? previous?.nodesCount,
      cached: record.cached ?? previous?.cached,
      timestamp: Date.now()
    };
    const roundCacheKey = `${accountId}::${sessionId}::${record.round.runId}`;
    let finalRound = _firstSavedRoundCache.get(roundCacheKey);
    if (!finalRound) {
      const envelopeMeta = {
        sessionId: item.sessionId,
        id: item.id,
        title: item.title,
        cost: item.cost,
        duration: item.duration,
        nodesCount: item.nodesCount,
        cached: item.cached
      };
      finalRound = applyHistoryRoundDisplayBudget(envelopeMeta, record.round);
      _firstSavedRoundCache.set(roundCacheKey, finalRound);
      if (_firstSavedRoundCache.size > 30) {
        const oldestKey = _firstSavedRoundCache.keys().next().value;
        if (oldestKey) _firstSavedRoundCache.delete(oldestKey);
      }
      if (finalRound?.displayDetailsIncomplete) {
        const isEn = typeof getLocale === 'function' && getLocale() === 'en';
        localToast(
          isEn
            ? 'Node display details were partially omitted to stay within history size limits.'
            : '为满足历史体积限制，部分节点展示详情未完整保存。',
          'info'
        );
      }
    }
    // Keep the (accountId, sessionId)-scoped in-memory read cache up to date for read-only history DAG inspection.
    if (sessionId === window.chatSessionId) {
      const liveCache = getOrCreateSessionHistoryCache(accountId, sessionId);
      if (liveCache) {
        _sessionHistoryCache = mergeRoundsIntoHistoryCache(liveCache, {
          rounds: [finalRound],
          source: 'local'
        });
      }
    }
    // The outbox is keyed per run so separate tabs never replace each other's pending rounds.
    void syncSaveHistoryToCloud({ ...item, round: finalRound }, accountId);
    try {
      writeLocalHistory([item, ...history.filter(entry => entry.sessionId !== sessionId)], accountId);
      renderHistoryList();
      if (localStorage.getItem(historyRunPrefix(accountId, sessionId) + encodeURIComponent(finalRound.runId))) {
        clearFirstRun(accountId, sessionId, finalRound.runId);
      }

    } catch (e) {
      console.warn('Failed to save history metadata:', e);
    }
  }


  function historyAssetUrl(asset) {
    return resolveAuthorizedAssetUrl(asset, window.historyAccountId);
  }

  function showUnavailableImage(container) {
    const message = document.createElement('span');
    message.textContent = getLocale() === 'en' ? 'Image unavailable' : '图片不可用';
    container.replaceChildren(message);
  }

  function generatedImageExtension(mimeType) {
    switch (mimeType) {
      case 'image/jpeg': return 'jpg';
      case 'image/gif': return 'gif';
      case 'image/webp': return 'webp';
      default: return 'png';
    }
  }

  function appendGeneratedImage(gallery, { url, id, name, mimeType, runId = '', disambiguator = '' }) {
    const isEn = getLocale() === 'en';
    const card = document.createElement('div');
    card.className = 'generated-image-card';
    if (id) card.dataset.assetId = String(id);
    if (runId) card.dataset.runId = String(runId);
    card.style.cssText = 'max-width:360px;border-radius:8px;overflow:hidden;border:1px solid var(--border-color,#e2e8f0);';
    gallery.appendChild(card);
    if (!url) {
      showUnavailableImage(card);
      if (id) {
        const footer = document.createElement('div');
        footer.style.cssText = 'padding:6px 10px;font-size:11px;color:var(--text-secondary,#64748b);background:var(--bg-secondary,#f8fafc);display:flex;justify-content:space-between;align-items:center;gap:8px;';
        const title = document.createElement('span');
        const baseName = name || (isEn ? 'AI image' : 'AI 生成图片');
        title.textContent = `🖼️ ${disambiguator ? `${baseName} #${disambiguator}` : baseName}`;
        footer.appendChild(title);
        const traceBtn = document.createElement('button');
        traceBtn.type = 'button';
        traceBtn.className = 'msg-asset-trace-btn';
        traceBtn.dataset.action = 'trace-asset';
        traceBtn.dataset.assetId = String(id);
        if (runId) traceBtn.dataset.runId = String(runId);
        traceBtn.title = t('workspace.asset.trace_title');
        traceBtn.textContent = t('workspace.asset.trace_btn');
        footer.appendChild(traceBtn);
        card.appendChild(footer);
      }
      return;
    }
    const image = document.createElement('img');
    const baseName = name || (isEn ? 'AI image' : 'AI 生成图片');
    image.alt = disambiguator ? `${baseName} #${disambiguator}` : baseName;
    image.style.cssText = 'width:100%;height:auto;display:block;';
    image.loading = 'lazy';
    image.addEventListener('error', () => {
      const msg = document.createElement('span');
      msg.textContent = getLocale() === 'en' ? 'Image unavailable' : '图片不可用';
      msg.style.cssText = 'display:block;padding:10px;font-size:12px;color:var(--text-secondary,#64748b);';
      if (typeof image.replaceWith === 'function') {
        image.replaceWith(msg);
      } else {
        showUnavailableImage(card);
      }
    }, { once: true });
    image.src = url;
    const footer = document.createElement('div');
    footer.style.cssText = 'padding:6px 10px;font-size:11px;color:var(--text-secondary,#64748b);background:var(--bg-secondary,#f8fafc);display:flex;justify-content:space-between;align-items:center;gap:8px;';
    const title = document.createElement('span');
    title.style.cssText = 'margin-right:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    title.textContent = '🖼️ ' + image.alt;
    const download = document.createElement('a');
    download.href = url;
    download.download = `generated-${id.slice(0, 8)}.${generatedImageExtension(mimeType)}`;
    download.textContent = isEn ? 'Download' : '下载';
    download.style.cssText = 'flex-shrink:0;';
    footer.appendChild(title);
    footer.appendChild(download);
    if (id) {
      const traceBtn = document.createElement('button');
      traceBtn.type = 'button';
      traceBtn.className = 'msg-asset-trace-btn';
      traceBtn.dataset.action = 'trace-asset';
      traceBtn.dataset.assetId = String(id);
      if (runId) traceBtn.dataset.runId = String(runId);
      traceBtn.title = t('workspace.asset.trace_title');
      traceBtn.textContent = t('workspace.asset.trace_btn');
      footer.appendChild(traceBtn);
    }
    card.appendChild(image);
    card.appendChild(footer);
  }

  function appendGeneratedMedia(gallery, item) {
    if (item.modality !== 'audio') {
      appendGeneratedImage(gallery, item);
      return;
    }
    const { id, runId, url, name } = item;
    const card = document.createElement('div');
    card.className = 'generated-audio-card';
    card.dataset.assetId = id;
    if (runId) card.dataset.runId = runId;
    const isEn = getLocale() === 'en';
    const player = document.createElement(url ? 'audio' : 'span');
    if (url) {
      player.controls = true;
      player.style.width = '100%';
      player.src = url;
    } else player.textContent = isEn ? 'Audio unavailable' : '音频不可用';
    card.appendChild(player);
    const footer = document.createElement('div');
    footer.className = 'generated-audio-footer';
    const label = document.createElement('span');
    label.textContent = name || (isEn ? 'Generated audio' : '生成音频');
    footer.appendChild(label);
    const trace = document.createElement('button');
    trace.type = 'button';
    trace.className = 'msg-asset-trace-btn';
    trace.dataset.action = 'trace-asset';
    trace.dataset.assetId = id;
    if (runId) trace.dataset.runId = runId;
    trace.title = t('workspace.asset.trace_title');
    trace.textContent = t('workspace.asset.trace_btn');
    footer.appendChild(trace);
    card.appendChild(footer);
    gallery.appendChild(card);
  }

  function renderHistoryMedia(entries, ledger, commits, generatedByRun = {}) {
    const byId = new Map(ledger.map(asset => [asset.assetId || asset.asset_id || asset.id, asset]));
    const byKey = new Map(ledger.filter(asset => asset.r2Key || asset.r2_key)
      .map(asset => [asset.r2Key || asset.r2_key, asset]));
    const allDisambiguators = computeSessionAssetPrefixes([
      ...ledger,
      ...(Array.isArray(window.currentRoundAssets) ? window.currentRoundAssets : []),
      ...(Array.isArray(window._currentRoundGeneratedAssets) ? window._currentRoundGeneratedAssets : [])
    ], 6);
    const isImage = asset => asset?.modality === 'image' || String(asset?.type || asset?.mime_type || '').startsWith('image/');
    for (const { round, row, isUser } of entries) {
      if (row.isConnected === false) continue;
      const commit = commits[round.runId] || commits[round.baseRunId];
      if (isUser) {
        const grid = row.querySelector('.history-round-attachments');
        if (!grid) continue;
        const originalUploads = (commit?.introduced_asset_ids || [])
          .map(id => byId.get(id)).filter(asset => asset && asset.origin !== 'generated');
        const used = new Set();
        const files = (Array.isArray(round.assets) ? round.assets : []).filter(Boolean).map(file => {
          const id = file.assetId || file.asset_id || file.id;
          let saved = byId.get(id) || byKey.get(file.r2Key || file.r2_key);
          if (!saved && !historyAssetUrl(file) && isImage(file)) {
            const matches = originalUploads.filter(asset => (asset.filename || asset.name) === (file.name || file.filename));
            if (matches.length === 1) saved = matches[0];
          }
          if (saved) used.add(saved.assetId || saved.asset_id || saved.id);
          return { ...file, ...saved, r2Key: saved?.r2_key || saved?.r2Key || file.r2Key };
        });
        files.push(...originalUploads.filter(asset => isImage(asset) && !used.has(asset.assetId || asset.asset_id || asset.id)));
        grid.innerHTML = files.map(file => {
          const aid = String(file.assetId || file.asset_id || file.id || '');
          const baseName = String(file.name || file.filename || (getLocale() === 'en' ? 'Attachment' : '附件'));
          const prefix = aid ? (allDisambiguators.get(aid) || '') : '';
          const displayName = prefix && baseName !== aid ? `${baseName} #${prefix}` : baseName;
          const size = formatFileSize(file.size ?? file.file_size);
          const url = historyAssetUrl(file);
          const traceBtnHtml = aid
            ? `<button type="button" class="msg-asset-trace-btn" data-action="trace-asset" data-asset-id="${escapeHtml(aid)}" data-run-id="${escapeHtml(round.runId || round.baseRunId || '')}" title="${escapeHtml(t('workspace.asset.trace_title'))}">${escapeHtml(t('workspace.asset.trace_btn'))}</button>`
            : '';
          const details = `<div class="user-asset-meta-col"><span class="user-asset-filename">${escapeHtml(displayName)}</span><span class="user-asset-filesize">${size}</span></div>${traceBtnHtml}`;
          const icon = file.modality === 'audio' ? '🎙️' : baseName.toLowerCase().endsWith('.pdf') ? '📄' : '📎';
          const thumb = isImage(file) && url
            ? `<a class="user-asset-thumb-box" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(url)}" class="user-asset-thumb-img" alt="${escapeHtml(displayName)}" /></a>`
            : `<div class="user-asset-thumb-box is-doc"><span class="user-asset-doc-icon">${isImage(file) ? (getLocale() === 'en' ? 'Image unavailable' : '图片不可用') : icon}</span></div>`;
          const assetAttr = aid ? ` data-asset-id="${escapeHtml(aid)}"` : '';
          const runAttr = (round.runId || round.baseRunId) ? ` data-run-id="${escapeHtml(round.runId || round.baseRunId)}"` : '';
          return `<div class="user-asset-card"${assetAttr}${runAttr} title="${escapeHtml(displayName)} (${size})">${thumb}${details}</div>`;
        }).join('');
        for (const image of grid.querySelectorAll('img')) {
          image.addEventListener('error', () => {
            const link = image.parentElement;
            if (!link) return;
            link.removeAttribute('href');
            showUnavailableImage(link);
          }, { once: true });
          if (image.complete && !image.naturalWidth) image.dispatchEvent(new Event('error'));
        }
      } else {
        const gallery = row.querySelector('.history-generated-media');
        if (!gallery) continue;
        gallery.innerHTML = '';
        const hasRunMediaMap =
          Boolean(round.runId) &&
          Object.prototype.hasOwnProperty.call(generatedByRun, round.runId) &&
          Array.isArray(generatedByRun[round.runId]);
        const localIds = round.generatedAssetIds || round.generatedImageIds;
        const hasLocalMediaIds = Array.isArray(localIds);
        const commitEntry = round.runId ? commits[round.runId] : null;
        const roundRev = Number(round.revision || 1);
        const canFallbackToCommit =
          Boolean(commitEntry && Array.isArray(commitEntry.generated_asset_ids)) &&
          Number(commitEntry.revision || 1) === roundRev &&
          (!round.baseRunId || round.baseRunId === round.runId);
        const ids = hasRunMediaMap
          ? generatedByRun[round.runId]
          : hasLocalMediaIds
            ? localIds
            : canFallbackToCommit
              ? commitEntry.generated_asset_ids
              : [];
        if (!Array.isArray(ids)) continue;
        for (const id of new Set(ids.filter(id => typeof id === 'string'))) {
          const asset = byId.get(id);
          if (!asset && !localIds?.includes(id)) continue;
          const modality = asset?.modality || (round.generatedAudioIds?.includes(id) ? 'audio' : 'image');
          if (asset && (asset.origin !== 'generated' || (!isImage(asset) && modality !== 'audio'))) continue;
          appendGeneratedMedia(gallery, {
            modality,
            id: String(id),
            url: historyAssetUrl(asset),
            name: asset?.name || asset?.filename,
            mimeType: asset?.mime_type || asset?.type,
            runId: round.runId || '',
            disambiguator: allDisambiguators.get(String(id)) || ''
          });
        }
      }
    }
  }

  function nodeDuration(node) {
    const ms = node.duration_ms;
    const duration = Number.isFinite(ms) && ms >= 0 ? ms + 'ms' : '';
    return node.cache_hit ? ('⚡ ' + duration).trim() : duration;
  }

  function stoppedWorkflowBanner(blocked) {
    const title = blocked ? 'arb.denied' : 'arb.unreachable';
    const help = blocked ? 'arb.denied_help' : 'arb.no_match_help';
    const terms = blocked ? ` <a href="/terms" target="_blank" rel="noopener" class="guardrail-link" data-i18n="terms.title">${t('terms.title')}</a>` : '';
    return `<div class="${blocked ? 'security' : 'capability'}-guardrail-banner">
      <div class="guardrail-header"><span data-i18n="${title}">${t(title)}</span></div>
      <div class="guardrail-body"><span data-i18n="${help}">${t(help)}</span>${terms}</div>
    </div>`;
  }

  function renderHistoryRounds(messagesFlow, rawRounds) {
    // 6. User avatar
    const u = window.currentUser;
    let userAvatarHtml = '<span class="msg-avatar-initial">U</span>';
    if (u && u.avatar_url) {
      userAvatarHtml = `<img src="${escapeHtml(u.avatar_url)}" class="msg-avatar-img" alt="User">`;
    } else if (u && u.username) {
      userAvatarHtml = `<span class="msg-avatar-initial">${escapeHtml(u.username.charAt(0).toUpperCase())}</span>`;
    }

    // 7. Group rounds by baseRunId / original round (synthesize for legacy entries if needed)
    const historyMediaEntries = [];
    const roundGroups = new Map();
    rawRounds.forEach(r => {
      const groupKey = r.baseRunId || (r.roundIndex ? 'round-' + r.roundIndex : r.runId);
      if (!roundGroups.has(groupKey)) {
        roundGroups.set(groupKey, []);
      }
      roundGroups.get(groupKey).push(r);
    });

    // 8. Render each round group into messages-flow
    roundGroups.forEach((groupRounds) => {
      const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
      const baseRound = groupRounds[0];

      // 8a. User row rendered ONCE per round group
      const userRow = document.createElement('div');
      userRow.className = 'chat-msg-row user';
      userRow.id = 'user-row-' + baseRound.runId;
      userRow.dataset.runId = baseRound.runId || '';
      userRow.dataset.baseRunId = baseRound.baseRunId || baseRound.runId || '';

      let intentPillHtml = '';
      if (baseRound.intentState) {
        const compactIntent = getCompactIntentName(baseRound.intentState, isEn);
        const stateClass = baseRound.intentState === 'ANCHOR_TAIL' ? 'state-a' :
          baseRound.intentState === 'REBIND_ROOT' ? 'state-b' :
          baseRound.intentState === 'CROSS_FUSION' ? 'state-d' :
          baseRound.intentState === 'SWITCH_BRANCH' ? 'state-e' : 'state-c';
        intentPillHtml = `<div class="telemetry-pill intent-telemetry-pill ${escapeHtml(stateClass)}" data-intent="${escapeHtml(baseRound.intentState)}">${escapeHtml(compactIntent)}</div>`;
      }

      const cachePillHtml = baseRound.cached ? `<div class="telemetry-pill cache-telemetry-pill"><span data-i18n="arb.cache_hit">${t('arb.cache_hit')}</span></div>` : '';
      const safeRunId = escapeHtml(baseRound.runId);
      const arbStatus = baseRound.nodes?.some(n => n.role_id === 'role_edge_firewall') ? 'blocked'
        : baseRound.nodes?.some(n => n.role_id === 'role_unreachable') ? 'unreachable' : 'selected';
      const safeCompactArb = escapeHtml(getCompactArbitrationText(arbStatus === 'blocked', arbStatus === 'unreachable', undefined, isEn));

      userRow.innerHTML = `
        <div class="msg-avatar-col">
          <div class="msg-avatar-badge user-avatar-badge">${userAvatarHtml}</div>
        </div>
        <div class="msg-content-col">
          <div class="telemetry-meta-bar" id="telemetry-bar-${safeRunId}">
            <div class="telemetry-pill arb-telemetry-pill locked" id="arb-pill-${safeRunId}">
              <span class="arb-text" data-arb-status="${arbStatus}" id="arb-text-${safeRunId}">${safeCompactArb}</span>
            </div>
            ${intentPillHtml}
            ${cachePillHtml}
          </div>
          <div class="chat-bubble-user">
            <div class="user-attachments-grid history-round-attachments"></div>
            <div class="chat-user-text">${escapeHtml(baseRound.userPrompt)}</div>
            <div class="user-action-row">
              <button class="chat-action-btn copy-btn" data-i18n-title="chat.copy" data-i18n-aria-label="chat.copy" title="${t('chat.copy')}" aria-label="${t('chat.copy')}">
                <svg class="copy-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                <svg class="check-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#10b981" stroke-width="2.5" style="display:none;"><polyline points="20 6 9 17 4 12"></polyline></svg>
                <span class="btn-text" data-i18n="chat.copy">${t('chat.copy')}</span>
              </button>
            </div>
          </div>
        </div>
      `;
      messagesFlow.appendChild(userRow);
      historyMediaEntries.push({ row: userRow, round: baseRound, isUser: true });

      // 8b. Assistant row for each revision in this round group
      groupRounds.forEach((rnd, revIdx) => {
        const assistantRow = document.createElement('div');
        assistantRow.className = 'chat-msg-row assistant';
        const assistantId = 'assistant-msg-' + rnd.runId;
        assistantRow.id = assistantId;
        assistantRow.dataset.runId = rnd.runId || '';
        assistantRow.dataset.baseRunId = rnd.baseRunId || baseRound.runId || '';
        assistantRow.dataset.revision = String(Number(rnd.revision) || 1);
        if (rnd.legacyDisplayOnly) assistantRow.dataset.legacyPosition = rnd.historyLegacyKey || '';
        if (isHistoryRoundFailed(rnd)) {
          assistantRow.dataset.failed = '1';
        }

      let stepsHtml = '';
      const sanitizeStepHtml = (rawHtml) => {
        if (!rawHtml) return '';
        if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
          return window.DOMPurify.sanitize(String(rawHtml), {
            ALLOWED_TAGS: ['span', 'b', 'strong', 'i', 'em', 'small'],
            ALLOWED_ATTR: ['class']
          });
        }
        return escapeHtml(String(rawHtml));
      };
      if (rnd.steps && rnd.steps.length > 0) {
        stepsHtml = rnd.steps.map(s => {
          if (typeof s === 'string') return escapeHtml(s);
          if (s && s.html) return `<div class="${escapeHtml(s.className || 'assistant-step-badge completed')}">${sanitizeStepHtml(s.html)}</div>`;
          const timeStr = nodeDuration(s);
          const roleLabel = isEn ? (s.role_name_en || getCompactRoleName(s.role_id, s.role_name)) : (s.role_name || '节点');
          return `<div class="assistant-step-badge completed"><span class="step-check">✓</span> <span>${escapeHtml(roleLabel)} <span data-i18n="step.done">${t('step.done')}</span></span> ${timeStr ? `<span class="step-time">${escapeHtml(timeStr)}</span>` : ''}</div>`;
        }).join('');
      } else if (rnd.nodes && rnd.nodes.length > 0) {
        stepsHtml = rnd.nodes.map(n => {
          const timeStr = nodeDuration(n);
          const roleLabel = isEn ? (n.name_en || getCompactRoleName(n.role_id, n.name_zh)) : (n.name_zh || '节点');
          return `<div class="assistant-step-badge completed"><span class="step-check">✓</span> <span>${escapeHtml(roleLabel)} <span data-i18n="step.done">${t('step.done')}</span></span> ${timeStr ? `<span class="step-time">${escapeHtml(timeStr)}</span>` : ''}</div>`;
        }).join('');
      }

      let parsedOutput = '';
      const isFirewallRun = (rnd.nodes && rnd.nodes.some(n => n.role_id === 'role_edge_firewall' || n.status === 'blocked'));
      const isUnreachableRun = (rnd.nodes && rnd.nodes.some(n => n.role_id === 'role_unreachable' || n.status === 'unreachable'));

      if (isFirewallRun || isUnreachableRun) {
        parsedOutput = stoppedWorkflowBanner(isFirewallRun);
      } else if (rnd.assistantOutput) {
        const cleanOutput = sanitizePromptLeakage(rnd.assistantOutput);
        parsedOutput = safeRenderMarkdown(cleanOutput);
      }

      const actionsVisibility = (isFirewallRun || isUnreachableRun || !parsedOutput) ? 'style="display:none;"' : '';

      assistantRow.innerHTML = `
        <div class="msg-avatar-col">
          <div class="msg-avatar-badge mesh-avatar-badge" title="NanoMesh Engine">
            <span class="mesh-logo-glyph">◎</span>
          </div>
        </div>
        <div class="msg-content-col">
          <div class="chat-bubble-assistant">
            <div class="assistant-steps-stream" id="assistant-steps-${escapeHtml(assistantId)}">${stepsHtml}</div>
            <div class="chat-response-wrapper">
              <div class="chat-response-text" id="response-text-${escapeHtml(assistantId)}">${parsedOutput}</div>
              <div class="history-generated-media"></div>
              <div class="chat-response-actions is-visible" id="actions-${escapeHtml(assistantId)}" ${actionsVisibility}>
                <button class="chat-action-btn copy-btn" data-i18n-title="chat.copy" data-i18n-aria-label="chat.copy" title="${t('chat.copy')}" aria-label="${t('chat.copy')}">
                  <svg class="copy-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                  <svg class="check-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="#10b981" stroke-width="2.5" style="display:none;"><polyline points="20 6 9 17 4 12"></polyline></svg>
                  <span class="btn-text" data-i18n="chat.copy">${t('chat.copy')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      `;
      messagesFlow.appendChild(assistantRow);
      if (!rnd.isFastFailed) historyMediaEntries.push({ row: assistantRow, round: rnd, isUser: false });
      });
    });

    return { roundGroups, historyMediaEntries };
  }

  function restoreConversationFromHistory(record, snapshot = null, before = null, pendingEntries = null, cloudRounds = null, options = {}) {
    if (!record) return;
    const targetSessionId = record.sessionId || record.id;
    const recoveryState = options?.recoveryState || {
      accountId: window.historyAccountId,
      sessionId: targetSessionId,
      status: before === false ? (snapshot ? 'page_failed' : 'both_failed') : 'complete',
      pageOk: before !== false,
      stateOk: before !== false || !!snapshot,
      runResultOk: true,
      recordMeta: { ...record, id: record.id || targetSessionId, sessionId: targetSessionId },
      lastLoadedPage: before !== false ? { rounds: Array.isArray(cloudRounds) ? [...cloudRounds] : [...(record.rounds || [])], nextBefore: before } : null,
      lastLoadedSnapshot: snapshot || null
    };
    _historyRecoveryState = recoveryState;
    restoredLegacyConfirmedTurns = 0;
    _currentActiveUserRowId = null;
    resetHistoryDagPreviewAndCache({ clearCache: true });
    workspaceView.reset();

    // 1. Abort any currently running chat stream
    if (window.activeChatAbortController) {
      try { window.activeChatAbortController.abort(); } catch (e) {}
    }

    // 2. Close drawer (unless restoring via in-stream retry)
    if (options?.closeDrawer !== false) {
      closeHistoryDrawer();
    }

    // 3. Switch to workbench split view
    setWorkflowActive(true);

    // 4. Reveal Unified Control Bar
    const controlBar = document.getElementById('unified-control-bar') || document.getElementById('macro-workflow-bar');
    if (controlBar) controlBar.style.display = 'inline-flex';

    // 5. Empty messages flow
    const messagesFlow = document.getElementById('messages-flow');
    if (!messagesFlow) return;
    if (typeof messagesFlow.replaceChildren === 'function') {
      messagesFlow.replaceChildren();
    } else {
      messagesFlow.innerHTML = '';
    }

    const rawRounds = historyDisplayRounds(record);
    const historyMessages = document.createElement('div');
    historyMessages.className = 'history-messages-container';
    historyMessages.style.display = 'contents';
    messagesFlow.appendChild(historyMessages);
    _historyStreamState = {
      accountId: window.historyAccountId,
      sessionId: record.sessionId || record.id,
      container: historyMessages,
      snapshot: snapshot || null,
      recordMeta: { id: record.id, sessionId: record.sessionId || record.id }
    };
    const { historyMediaEntries, roundGroups } = renderHistoryRounds(historyMessages, rawRounds);

    // 9. Restore DAG canvas from the last SUCCESSFUL run (avoid restoring fast-failed/blocked revisions)
    const isRoundFailed = isFailedHistoryRound;
    const allGroups = Array.from(roundGroups.values());
    const lastGroup = allGroups[allGroups.length - 1] || [];
    const lastSuccessfulInGroup = [...lastGroup].reverse().find(r => !isRoundFailed(r));
    const lastSuccessfulOverall = [...rawRounds].reverse().find(r => !isRoundFailed(r));
    const head = historyHead(snapshot);
    const matching = head ? rawRounds.filter(r => matchesHistoryHead(r, head) && !isRoundFailed(r)) : [];
    const lastRound = head
      ? (matching.length === 1 ? matching[0] : {})
      : (lastSuccessfulInGroup || lastSuccessfulOverall || lastGroup[lastGroup.length - 1] || {});
    const readOnly = !recoveryState.stateOk || (cloudRounds !== null && !head) || !!(head &&
      (matching.length !== 1 || !lastRound.nodes?.length ||
       pendingEntries?.some(item => item.historyConflict && item.round.runId === lastRound.runId &&
         !cloudRounds?.some(r => r.runId === lastRound.runId))));
    const targetGroup = allGroups.find(g => g.includes(lastRound)) || lastGroup;
    const firstOfLastGroup = head ? lastRound : (targetGroup[0] || lastRound);
    // Never borrow another run's record.nodes when this round lacks trusted node records.
    const nodesToRender = Array.isArray(lastRound.nodes) ? lastRound.nodes : [];
    activeDagNodes = JSON.parse(JSON.stringify(nodesToRender));
    window._activeDagRunId = lastRound.runId || null;
    window._activeServerRunId = window._activeDagRunId;

    window.activeRoundPayload = {
      prompt: lastRound.userPrompt || (head ? head.commit?.user_prompt : record.title) || '',
      files: lastRound.assets || []
    };
    window.currentRoundIntentState = lastRound.intentState || null;

    if (nodesToRender.length > 0) {
      renderDagNodesWithAnchors(nodesToRender, {
        prompt: window.activeRoundPayload.prompt,
        assets: lastRound.assets || [],
        intentState: lastRound.intentState || null,
        isFirewall: nodesToRender.some(n => n.role_id === 'role_edge_firewall'),
        isUnreachable: nodesToRender.some(n => n.role_id === 'role_unreachable'),
        isFailed: isRoundFailed(lastRound),
        isHistory: true
      });
      // Ensure curves are drawn across animation frames after history snapshot loads
      requestAnimationFrame(() => renderDagSvgConnectors());
      setTimeout(() => renderDagSvgConnectors(), 80);
      setTimeout(() => renderDagSvgConnectors(), 220);
      setTimeout(() => renderDagSvgConnectors(), 520);
    } else {
      const nodesContainer = document.getElementById('dag-nodes-container');
      const svgCanvas = document.getElementById('dag-svg-canvas');
      const edgeLabelsLayer = document.getElementById('dag-edge-labels-layer');
      if (svgCanvas) svgCanvas.innerHTML = '';
      if (edgeLabelsLayer) edgeLabelsLayer.replaceChildren();
      closeDagEdgePopover();
      if (nodesContainer) {
        const isEn = typeof getLocale === 'function' && getLocale() === 'en';
        nodesContainer.innerHTML = `<div class="dag-nodes-unavailable" style="padding:18px 20px;border-radius:10px;border:1px dashed var(--border-color,rgba(148,163,184,0.35));color:var(--text-secondary,#64748b);font-size:0.86rem;text-align:center;">${isEn ? 'Node execution details unavailable for this historical round.' : '当前历史轮次的节点执行详情不可用。'}</div>`;
      }
    }

    window.currentRunningTemplateObj = lastRound.template || null;
    window.currentRunningTemplateId = window.currentRunningTemplateObj?.template_id || null;
    currentCandidateTemplates = lastRound.candidateTemplates || [];
    macroRouteSnapshot = true;
    macroRouteStatus = lastRound.isFastFailed
      ? (nodesToRender.some(n => n.role_id === 'role_edge_firewall' || n.status === 'blocked') ? 'blocked' : 'unreachable')
      : null;
    // 11. Restore session parameters & full Git tree topology for next follow-up round
    const successfulGroupsCount = allGroups.filter(g => g.some(r => !isRoundFailed(r))).length;
    const latestRoundIndex = Number(lastRound.roundIndex) || 0;
    restoredLegacyConfirmedTurns =
      successfulGroupsCount >= 2
        ? successfulGroupsCount
        : (before && successfulGroupsCount >= 1 && latestRoundIndex >= 2 ? latestRoundIndex : successfulGroupsCount);
    window.chatSessionId = record.sessionId || record.id;
    if (window.historyAccountId && window.chatSessionId) {
      const pendingForCache = Array.isArray(pendingEntries)
        ? pendingEntries
        : readPendingHistoryRuns(window.historyAccountId, window.chatSessionId);
      const baseCache = createSessionHistoryCache(window.historyAccountId, window.chatSessionId);
      if (Array.isArray(cloudRounds)) {
        const withCloud = mergeRoundsIntoHistoryCache(baseCache, {
          rounds: cloudRounds,
          source: 'cloud',
          nextBefore: before,
          replaceCursor: true,
          markPageLoaded: before !== false
        });
        _sessionHistoryCache = mergeRoundsIntoHistoryCache(withCloud, {
          rounds: record.rounds,
          pendingEntries: pendingForCache,
          source: 'local'
        });
      } else {
        const localOnlyPendingIds = new Set(
          pendingForCache
            .filter(entry => entry?.round?.runId && !entry.conflictingCloudRound)
            .map(entry => entry.round.runId)
        );
        const inferredCloudRounds =
          before === false
            ? []
            : (record.rounds || []).filter(r => !r?.runId || !localOnlyPendingIds.has(r.runId));
        const withCloud = mergeRoundsIntoHistoryCache(baseCache, {
          rounds: inferredCloudRounds,
          source: 'cloud',
          nextBefore: before,
          replaceCursor: true,
          markPageLoaded: before !== false
        });
        _sessionHistoryCache = mergeRoundsIntoHistoryCache(withCloud, {
          rounds: record.rounds,
          pendingEntries: pendingForCache,
          source: 'local'
        });
      }
      if (Number.isFinite(options?.preservedLoadedPages) &&
          Math.floor(options.preservedLoadedPages) > (_sessionHistoryCache?.loadedPages || 0)) {
        _sessionHistoryCache = {
          ..._sessionHistoryCache,
          loadedPages: Math.floor(options.preservedLoadedPages)
        };
      }
    }
    const maxSuccessfulRoundIndex = rawRounds.reduce((max, r) => {
      if (isRoundFailed(r)) return max;
      const ri = Number(r?.roundIndex);
      return Number.isFinite(ri) && ri > max ? Math.floor(ri) : max;
    }, 0);
    window.chatRoundIndex = maxSuccessfulRoundIndex || successfulGroupsCount || 0;
    window._activeRequestRoundIndex = null;
    window.lastRoundSummary = lastRound.assistantOutput ? lastRound.assistantOutput.slice(0, 4000) : '';
    window.currentDagBaseSummary = window.lastRoundSummary;
    window.lastUserPrompt = window.activeRoundPayload.prompt;
    window._currentPreFlightSnapshot = null;
    window._currentStagedNewFiles = [];
    window._currentRoundGeneratedAssets = [];
    resetRunTrackingCaches({ clearFirstSaved: true });
    window._pendingRoundTrace = null;
    window._pendingClarificationContext = null;

    const restoredGitSnapshot = record.gitStateSnapshot || lastRound.gitStateSnapshot;
    if (!recoveryState.stateOk && !snapshot) {
      // Never fabricate branch ownership or authoritative commits from transcript rounds while /state is unavailable.
      window.gitState = createEmptyGitState();
    } else if (restoredGitSnapshot && restoredGitSnapshot.branches && restoredGitSnapshot.assetVault) {
      window.gitState = JSON.parse(JSON.stringify(restoredGitSnapshot));
      const snapConfirmedRound = computeConfirmedSessionRoundIndex(window.gitState);
      if (snapConfirmedRound > 0) {
        window.chatRoundIndex = Math.max(window.chatRoundIndex || 0, snapConfirmedRound);
      }
    } else {
      window.gitState = createEmptyGitState();
      window.gitState.branches.main.lastValidSummary = window.lastRoundSummary;
      rawRounds.forEach(r => {
        if (isRoundFailed(r)) return;
        const bid = r.branchId || 'main';
        if (r.assets && Array.isArray(r.assets)) {
          r.assets.forEach(a => {
            const aid = a.assetId || a.id || a.name;
            if (aid && !window.gitState.assetVault[aid]) {
              window.gitState.assetVault[aid] = { ...a, id: aid, assetId: aid, branchId: bid };
            }
          });
        }
        window.gitState.branches[bid] = {
          branchId: bid,
          topic: (r.userPrompt || '历史分支').slice(0, 50),
          headCommitId: r.runId || null,
          isMediaBranch: !!(r.assets && r.assets.some(a => a.modality === 'image' || a.modality === 'audio')),
          lastValidSummary: r.assistantOutput ? r.assistantOutput.slice(0, 4000) : '',
          lineageAssetIds: (r.assets || []).map(a => a.assetId || a.id || a.name).filter(Boolean)
        };
        window.gitState.activeBranchId = bid;
      });
    }
    syncLegacyGlobalsFromGitState();
    // Reconstitute frozen input baseline from last successful round group
    window._currentRoundFrozenInput = {
      readOnly,
      userText: firstOfLastGroup.userPrompt || window.lastUserPrompt || '',
      selectedFiles: JSON.parse(JSON.stringify(firstOfLastGroup.assets || [])),
      frozenAssets: JSON.parse(JSON.stringify(firstOfLastGroup.assets || [])),
      targetLanguage: lastRound.targetLanguage || firstOfLastGroup.targetLanguage || readPreference('nanomesh_lang') || 'auto',
      outputStyle: lastRound.outputStyle || firstOfLastGroup.outputStyle || readPreference('nanomesh_style') || 'concise',
      baseSummary: window.currentDagBaseSummary || '',
      roundIndex: window.chatRoundIndex,
      baseRunId: firstOfLastGroup.baseRunId || firstOfLastGroup.runId,
      revision: lastRound.revision || 1,
      committedRevision: lastRound.revision || 1,
      frozenResolvedPlan: lastRound.resolvedPlan || null
    };
    renderMacroRoute();
    if (readOnly && !isHistoryRecoveryIncomplete(recoveryState) && snapshot?.occupancy_phase !== 'AWAITING_COMMIT') {
      const notice = document.createElement('div');
      notice.className = 'history-sync-status';
      notice.dataset.i18n = 'history.read_only_canvas';
      notice.textContent = t('history.read_only_canvas');
      messagesFlow.appendChild(notice);
    }

    const hydratedServerState = (snapshot?.commit_order?.length || snapshot?.branch_catalog?.length || snapshot?.session_asset_ledger?.length || snapshot?.occupancy_phase)
      ? hydrateGitStateFromServer(snapshot)
      : false;
    const mediaSnap = hydratedServerState ? snapshot : (options?.mediaFallbackSnapshot || snapshot || null);
    if (hydratedServerState || (mediaSnap && (mediaSnap.session_asset_ledger?.length || mediaSnap.commits || mediaSnap.history_generated_asset_ids_by_run))) {
      renderHistoryMedia(historyMediaEntries, mediaSnap.session_asset_ledger || [], mediaSnap.commits || {}, mediaSnap.history_generated_asset_ids_by_run);
    } else {
      renderHistoryMedia(historyMediaEntries, Object.values(window.gitState.assetVault || {}), window.gitState.commits || {}, snapshot?.history_generated_asset_ids_by_run);
    }
    setHistoryPageButton(historyMessages, record, snapshot, before);

    window.originalNodeConfigs = {};
    window.activeChosenRoleModels = {};
    window.activeCustomRolePrompts = {};
    (nodesToRender || []).forEach(n => {
      const nKey = n && (n.node_id || n.role_id);
      if (nKey) {
        window.originalNodeConfigs[nKey] = {
          model_id: n.selected_model?.model_id || '',
          custom_prompt: n.custom_prompt || ''
        };
        window.activeChosenRoleModels[nKey] = n.selected_model?.model_id || '';
        window.activeCustomRolePrompts[nKey] = n.custom_prompt || '';
      }
    });
    if (window.pendingModifiedRoleIds) {
      window.pendingModifiedRoleIds.clear();
    }
    updateRerouteButtonState();

    const sendBtn = document.getElementById('send-btn');
    if (sendBtn) sendBtn.disabled = !!window.isWorkflowExecuting;

    // 12. Re-render drawer list to mark active card
    renderHistoryList();

    // 13. Scroll to bottom
    const scrollContainer = document.getElementById('chat-messages');
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  const historyCardNodes = new Map();
  const historyCardState = new WeakMap();

  function buildHistoryCardKey(accountId, item, legacyCounters) {
    if (item.sessionId) {
      return `s:${accountId}:${item.sessionId}`;
    }
    const base = `l:${accountId}:${item.id || ''}`;
    const occ = (legacyCounters.get(base) || 0) + 1;
    legacyCounters.set(base, occ);
    return occ === 1 ? base : `${base}#${occ}`;
  }

  function createHistoryTraceCardElement(cardKey) {
    const card = document.createElement('div');
    card.className = 'history-trace-card';
    card.dataset.cardKey = cardKey;

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'trace-open-btn';

    const dot = document.createElement('span');
    dot.className = 'trace-dot green';
    dot.setAttribute('aria-hidden', 'true');

    const body = document.createElement('span');
    body.className = 'trace-body';

    const titleRow = document.createElement('span');
    titleRow.className = 'trace-title-row';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'trace-title';

    const pinIcon = document.createElement('span');
    pinIcon.className = 'trace-pin-icon';
    pinIcon.textContent = '📌';
    pinIcon.hidden = true;

    titleRow.appendChild(titleSpan);
    titleRow.appendChild(pinIcon);

    const meta = document.createElement('span');
    meta.className = 'trace-meta';

    const costSpan = document.createElement('span');
    costSpan.className = 'cost';
    const sep1 = document.createElement('span');
    sep1.setAttribute('aria-hidden', 'true');
    sep1.textContent = '·';
    const durSpan = document.createElement('span');
    durSpan.className = 'trace-duration';
    const sep2 = document.createElement('span');
    sep2.setAttribute('aria-hidden', 'true');
    sep2.textContent = '·';
    const nodesSpan = document.createElement('span');
    nodesSpan.className = 'trace-nodes';

    meta.appendChild(costSpan);
    meta.appendChild(sep1);
    meta.appendChild(durSpan);
    meta.appendChild(sep2);
    meta.appendChild(nodesSpan);

    body.appendChild(titleRow);
    body.appendChild(meta);
    openBtn.appendChild(dot);
    openBtn.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'trace-actions';

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'trace-more-btn';
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2.2"></circle><circle cx="12" cy="12" r="2.2"></circle><circle cx="12" cy="19" r="2.2"></circle></svg>`;
    actions.appendChild(moreBtn);

    const syncStatus = document.createElement('div');
    syncStatus.className = 'history-sync-status trace-sync-status';
    syncStatus.setAttribute('role', 'status');
    syncStatus.hidden = true;

    const syncText = document.createElement('span');
    syncText.className = 'trace-sync-text';
    const retrySaveBtn = document.createElement('button');
    retrySaveBtn.type = 'button';
    retrySaveBtn.className = 'retry-history-save';
    retrySaveBtn.hidden = true;
    syncStatus.appendChild(syncText);
    syncStatus.appendChild(document.createTextNode(' '));
    syncStatus.appendChild(retrySaveBtn);

    card.appendChild(openBtn);
    card.appendChild(actions);
    card.appendChild(syncStatus);

    const state = {
      ref: null,
      els: { openBtn, dot, titleSpan, pinIcon, costSpan, durSpan, nodesSpan, actions, moreBtn, syncStatus, syncText, retrySaveBtn }
    };
    historyCardState.set(card, state);

    const triggerOpenCard = () => {
      closeFixedTraceMenu(false);
      if (window.isWorkflowExecuting) return;
      const curState = historyCardState.get(card);
      if (!curState?.ref) return;
      const target = resolveHistoryTarget(curState.ref)?.item;
      if (target) {
        void openHistoryConversation(target);
      } else {
        historySelection = null;
        clearHistoryOpeningTarget();
      }
    };

    // Bind handlers ONCE per reused DOM element to prevent listener accumulation across refreshes.
    bindHistoryClick(openBtn, (e) => {
      e.stopPropagation();
      triggerOpenCard();
    });

    // Cover minor card padding/gap areas outside interactive child buttons so clicks never silently drop.
    bindHistoryClick(card, (e) => {
      if (e.target?.closest?.('.trace-open-btn, .trace-more-btn, .retry-history-save')) return;
      e.stopPropagation();
      triggerOpenCard();
    });

    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Resolve the clicked row first, then measure the button at its final position.
      const ref = historyCardState.get(card)?.ref;
      finishHistoryPointer();
      if (!ref || !moreBtn.isConnected || moreBtn.disabled) return;
      openFixedTraceMenu(ref, moreBtn);
    });

    bindHistoryClick(retrySaveBtn, (e) => {
      e.stopPropagation();
      const curState = historyCardState.get(card);
      if (!curState?.ref?.sessionId || !resolveHistoryTarget(curState.ref)) return;
      const update = historyUpdates.get(historyUpdateKey(curState.ref.accountId, curState.ref.sessionId));
      if (update?.failed) void syncHistoryItemUpdate(curState.ref.sessionId, update.patch);
    });

    return card;
  }

  function patchHistoryTraceCard(card, accountId, item) {
    const state = historyCardState.get(card);
    if (!state) return;
    const { openBtn, dot, titleSpan, pinIcon, costSpan, durSpan, nodesSpan, moreBtn, syncStatus, syncText, retrySaveBtn } = state.els;
    const ref = { accountId, sessionId: item.sessionId || '', legacyId: item.id || '' };
    state.ref = ref;

    const rawTitle = item.title || t('ui.untitled');
    const isActive = Boolean(window.chatSessionId && item.sessionId && item.sessionId === window.chatSessionId);
    const isPinned = Boolean(item.pinned);
    const update = historyUpdates.get(historyUpdateKey(accountId, item.sessionId || item.id));

    const isOpening = Boolean(
      historyOpeningTarget &&
      historyOpeningTarget.selection === historySelection &&
      historyOpeningTarget.accountId === accountId &&
      item.sessionId &&
      historyOpeningTarget.sessionId === item.sessionId
    );
    card.classList.toggle('is-pinned', isPinned);
    card.classList.toggle('is-active', isActive);
    card.classList.toggle('is-opening', isOpening);
    if (isOpening) openBtn.setAttribute('aria-busy', 'true');
    else openBtn.removeAttribute('aria-busy');
    if (card.dataset.traceId !== (item.id || '')) card.dataset.traceId = item.id || '';
    if (card.dataset.sessionId !== (item.sessionId || '')) card.dataset.sessionId = item.sessionId || '';

    if (openBtn.title !== rawTitle) openBtn.title = rawTitle;
    if (isActive) openBtn.setAttribute('aria-current', 'true');
    else openBtn.removeAttribute('aria-current');

    const dotClass = `trace-dot ${item.cached ? 'amber' : 'green'}`;
    if (dot.className !== dotClass) dot.className = dotClass;
    if (titleSpan.textContent !== rawTitle) titleSpan.textContent = rawTitle;
    if (titleSpan.title !== rawTitle) titleSpan.title = rawTitle;

    pinIcon.hidden = !isPinned;
    const pinLabel = t('ui.pinned');
    if (pinIcon.title !== pinLabel) pinIcon.title = pinLabel;

    const costText = `${String(item.cost ?? '—')} ⚡`;
    if (costSpan.textContent !== costText) costSpan.textContent = costText;
    const durText = item.duration || '—';
    if (durSpan.textContent !== durText) durSpan.textContent = durText;
    const nodesText = `${String(item.nodesCount ?? '—')} ${item.nodesCount === 1 && getLocale() === 'en' ? 'node' : t('ui.nodes')}`;
    if (nodesSpan.textContent !== nodesText) nodesSpan.textContent = nodesText;

    const moreLabel = t('ui.more');
    if (moreBtn.title !== moreLabel) moreBtn.title = moreLabel;
    if (moreBtn.getAttribute('aria-label') !== moreLabel) moreBtn.setAttribute('aria-label', moreLabel);
    moreBtn.disabled = !item.sessionId;

    if (update) {
      syncStatus.hidden = false;
      const nextText = update.failed ? t('ui.not_saved') : t('ui.saving');
      if (syncText.textContent !== nextText) syncText.textContent = nextText;
      retrySaveBtn.hidden = !update.failed;
      const retryLabel = t('ui.retry_save');
      if (retrySaveBtn.textContent !== retryLabel) retrySaveBtn.textContent = retryLabel;
    } else {
      syncStatus.hidden = true;
      retrySaveBtn.hidden = true;
    }
  }

  function renderHistoryList() {
    const listEl = document.getElementById('history-drawer-list');
    if (!listEl) return;
    try {
      const accountId = window.historyAccountId || null;
      const history = accountId ? readLocalHistory(accountId) : [];

      // Sort pinned items to the very top, then descending by timestamp
      history.sort((a, b) => {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });

      // Security/deletion check during active pointer press:
      // Defer non-destructive refreshes until pointerup/click completes, EXCEPT immediately
      // update if the account changed or the pressed session was deleted.
      if (activeHistoryPointer && !activeHistoryPointer.cancelled) {
        const accountChanged = activeHistoryPointer.accountId !== accountId;
        const pressedDeleted = Boolean(
          activeHistoryPointer.sessionId &&
          !history.some(item => item.sessionId === activeHistoryPointer.sessionId)
        );
        if (accountChanged || pressedDeleted) {
          activeHistoryPointer = { cancelled: true };
          deferredHistoryListRender = false;
        } else {
          deferredHistoryListRender = true;
          return;
        }
      }

      const prevScrollTop = listEl.scrollTop;
      const activeEl = document.activeElement;
      const focusWasInList = Boolean(activeEl && typeof listEl.contains === 'function' && listEl.contains(activeEl));

      const syncPill = document.getElementById('history-drawer-sync-pill');
      const statusRegion = document.getElementById('history-drawer-status-region');
      let cardsContainer = document.getElementById('history-drawer-cards');
      if (!cardsContainer) {
        cardsContainer = document.createElement('div');
        cardsContainer.id = 'history-drawer-cards';
        cardsContainer.className = 'history-drawer-cards';
        listEl.appendChild(cardsContainer);
      }
      let emptyEl = document.getElementById('history-empty-state');
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.id = 'history-empty-state';
        emptyEl.className = 'history-empty';
        emptyEl.dataset.i18n = 'history.empty';
        listEl.appendChild(emptyEl);
      }

      const status = accountId && historyListStatus?.accountId === accountId ? historyListStatus?.key : null;
      const recoveries = accountId ? firstRuns(accountId) : [];

      // Non-layout-shifting background refresh pill when cards are already visible
      const showHeaderSyncPill = Boolean(accountId && status === 'ui.loading' && history.length > 0);
      if (syncPill) {
        syncPill.hidden = !showHeaderSyncPill;
        if (showHeaderSyncPill) {
          const pillText = t('ui.loading');
          if (syncPill.textContent !== pillText) syncPill.textContent = pillText;
        }
      }

      // Dedicated status & first-run recovery region (separate from cards container so cards stay stable)
      const statusTarget = statusRegion || listEl;
      if (statusRegion) {
        statusRegion.replaceChildren();
      } else {
        listEl.querySelectorAll(':scope > .history-sync-status, :scope > .first-run-recovery').forEach(el => el.remove());
      }

      let hasBlockingStatus = false;
      if (!accountId && authInitState === 'checking') {
        hasBlockingStatus = true;
        const noticeEl = document.createElement('div');
        noticeEl.className = 'history-sync-status history-auth-status';
        noticeEl.setAttribute('role', 'status');
        noticeEl.dataset.i18n = 'history.auth_checking';
        noticeEl.textContent = t('history.auth_checking');
        statusTarget.prepend(noticeEl);
      } else if (!accountId && authInitState === 'error') {
        hasBlockingStatus = true;
        const noticeEl = document.createElement('div');
        noticeEl.className = 'history-sync-status history-auth-status';
        noticeEl.setAttribute('role', 'status');
        const txt = document.createElement('span');
        txt.dataset.i18n = 'history.auth_error';
        txt.textContent = t('history.auth_error') + ' ';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'retry-auth-check';
        retryBtn.dataset.i18n = 'history.auth_retry';
        retryBtn.textContent = t('history.auth_retry');
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void bootstrapAuthSession();
        });
        noticeEl.appendChild(txt);
        noticeEl.appendChild(retryBtn);
        statusTarget.prepend(noticeEl);
      } else if (status === 'ui.page_error' || (status === 'ui.loading' && history.length === 0)) {
        hasBlockingStatus = true;
        const noticeEl = document.createElement('div');
        noticeEl.className = 'history-sync-status';
        noticeEl.setAttribute('role', 'status');
        noticeEl.appendChild(document.createTextNode(t(status)));
        if (status === 'ui.page_error') {
          noticeEl.appendChild(document.createTextNode(' '));
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'retry-history-load';
          retryBtn.textContent = t('ui.retry_load');
          retryBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void fetchCloudHistory({ force: true });
          });
          noticeEl.appendChild(retryBtn);
        }
        statusTarget.prepend(noticeEl);
      }

      for (const entry of recoveries) {
        const button = document.createElement('button');
        const phase = firstRunChecks.get(entry.key);
        button.type = 'button';
        button.className = 'top-action-btn first-run-recovery';
        button.dataset.checking = String(phase === 'loading');
        button.disabled = window.isWorkflowExecuting || phase === 'loading';
        button.dataset.i18n = phase === 'pending' ? 'history.recovery_pending' : 'history.recovery_check';
        button.textContent = t(button.dataset.i18n);
        button.onclick = () => checkFirstRun(entry, true);
        statusTarget.prepend(button);
      }

      if (statusRegion) {
        statusRegion.hidden = statusRegion.childElementCount === 0;
      }

      // Keyed reconciliation for session cards
      const nextKeys = new Set();
      const legacyCounters = new Map();
      const desiredOrder = [];
      for (const item of history) {
        const key = buildHistoryCardKey(accountId, item, legacyCounters);
        nextKeys.add(key);
        let card = historyCardNodes.get(key);
        if (!card) {
          card = createHistoryTraceCardElement(key);
          historyCardNodes.set(key, card);
        }
        patchHistoryTraceCard(card, accountId, item);
        desiredOrder.push(card);
      }

      // Remove stale cards no longer present
      for (const [key, card] of historyCardNodes.entries()) {
        if (!nextKeys.has(key)) {
          if (card.parentNode === cardsContainer) {
            cardsContainer.removeChild(card);
          }
          historyCardNodes.delete(key);
        }
      }

      // Apply minimal DOM moves so unchanged order preserves DOM nodes, focus, and hover
      for (let i = 0; i < desiredOrder.length; i++) {
        const card = desiredOrder[i];
        const currentAtSlot = cardsContainer.children[i];
        if (currentAtSlot !== card) {
          cardsContainer.insertBefore(card, currentAtSlot || null);
        }
      }

      const showEmpty = !history.length && !hasBlockingStatus && !recoveries.length;
      emptyEl.hidden = !showEmpty;
      if (showEmpty) {
        const emptyText = t('history.empty');
        if (emptyEl.textContent !== emptyText) emptyEl.textContent = emptyText;
      }

      updateHistoryNavigation();

      if (listEl.scrollTop !== prevScrollTop) {
        listEl.scrollTop = prevScrollTop;
      }
      if (focusWasInList && activeEl && activeEl.isConnected && document.activeElement !== activeEl && !activeEl.disabled) {
        activeEl.focus({ preventScroll: true });
      }
    } catch (e) {
      console.warn('Failed to render history list:', e);
    }
  }

  // ==========================================================
  // Stage 3: Industrial-Grade DAG Dataflow Engine
  // ==========================================================

  window.stateAConsecutiveCount = 0;
  window.isStackExpanded = false;

  function renderDagNodesWithAnchors(nodesToRender, options = {}) {
    return renderDagNodesForSurface(liveDagSurface, nodesToRender, options);
  }

  function renderDagNodesForSurface(surface, nodesToRender, options = {}) {
    const isReadOnly = Boolean(surface.readOnly);
    const p = surface.idPrefix || 'dag';
    if (!isReadOnly) {
      window.lastDagNodesToRender = nodesToRender;
      window.lastDagOptions = options;
    } else {
      surface.nodes = Array.isArray(nodesToRender) ? nodesToRender : [];
      surface.options = options || {};
    }
    const nodesContainer = document.getElementById(surface.nodesId);
    if (!nodesContainer) return;

    const isFirewall = options.isFirewall || false;
    const isUnreachable = options.isUnreachable || false;
    const intentState = isReadOnly
      ? (options.intentState || null)
      : (options.intentState || window.currentRoundIntentState || null);
    const promptText = isReadOnly
      ? (options.prompt || '')
      : (options.prompt || window.lastUserPrompt || '');
    const assets = isReadOnly
      ? (options.assets || [])
      : (options.assets || (window.activeRoundPayload && window.activeRoundPayload.files) || []);
    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';

    // State C: Smooth Canvas Sweep Transition (live surface only)
    if (!isReadOnly && options.doSweep) {
      nodesContainer.classList.add('dag-sweep-exit');
      setTimeout(() => {
        nodesContainer.classList.remove('dag-sweep-exit');
        nodesContainer.classList.add('dag-sweep-enter');
        setTimeout(() => nodesContainer.classList.remove('dag-sweep-enter'), 350);
      }, 300);
    }

    const isStateA = intentState === 'ANCHOR_TAIL';
    const isStateB = intentState === 'REBIND_ROOT';
    const hasSupplements = assets && assets.some(a => a.isNew);

    // 1. Build Origin Anchor (Head Node: Input Payload)
    let promptSnippet = promptText.trim().replace(/\s+/g, ' ');
    if (promptSnippet.length > 20) promptSnippet = promptSnippet.slice(0, 19) + '…';

    let inventoryItemsHtml = '';
    if (isStateA) {
      const textDocItems = (assets || []).filter(a => a.modality === 'text' || a.modality === 'text_doc').map(f => {
        const sizeStr = formatFileSize(f.size);
        return `
          <div class="origin-payload-item is-supplemented" title="${isEn ? 'Supplement Doc: ' : '补充文档: '}${escapeHtml(f.name)} (${sizeStr})">
            <span class="payload-badge file-badge">📄</span>
            <span class="payload-filename">${escapeHtml(f.name)}</span>
            <span class="payload-filesize font-mono">${sizeStr}</span>
          </div>
        `;
      }).join('');

      inventoryItemsHtml = `
        <div class="origin-payload-item" title="${isEn ? 'Inherited Previous Output Context (Text)' : '继承上轮模型交付物基底'}">
          <span class="payload-badge">📄</span>
          <span class="payload-filename">${isEn ? 'Upstream Turn Output' : '上轮产物基底'}</span>
          <span class="payload-filesize font-mono">${isEn ? 'Ready' : '基底就绪'}</span>
        </div>
        ${textDocItems}
      `;
    } else if (isStateB && hasSupplements) {
      const assetCards = (assets || []).map(f => {
        const sizeStr = formatFileSize(f.size);
        const isImg = f.previewUrl || (f.type && f.type.startsWith('image/')) || f.modality === 'image';
        const isPdf = (f.name || '').toLowerCase().endsWith('.pdf') || f.modality === 'pdf';
        const isAudio = (f.name || '').toLowerCase().endsWith('.mp3') || (f.name || '').toLowerCase().endsWith('.wav') || f.modality === 'audio';
        const badgeIcon = isImg ? '🖼️' : isPdf ? '📄' : isAudio ? '🎙️' : '📎';
        const prefix = f.isNew ? (isEn ? 'New: ' : '补充: ') : (isEn ? 'Prior: ' : '原素材: ');
        return `
          <div class="origin-payload-item ${f.isNew ? 'is-supplemented' : ''}" title="${escapeHtml(f.name)} (${sizeStr})">
            <span class="payload-badge file-badge">${f.isNew ? '➕ ' : ''}${badgeIcon}</span>
            <span class="payload-filename">${prefix}${escapeHtml(f.name)}</span>
            <span class="payload-filesize font-mono">${sizeStr}</span>
          </div>
        `;
      }).join('');

      inventoryItemsHtml = `
        <div class="origin-payload-item" title="${isEn ? 'Inherited Previous Output Summary for cross-asset fusion' : '继承上轮交付基底，用于跨素材联合比对/推理'}">
          <span class="payload-badge">📄</span>
          <span class="payload-filename">${isEn ? 'Prior Turn Context' : '上轮产物基底'}</span>
          <span class="payload-filesize font-mono">${isEn ? 'Ready' : '基底就绪'}</span>
        </div>
        ${assetCards}
      `;
    } else if (assets && assets.length > 0) {
      inventoryItemsHtml = assets.map(f => {
        const sizeStr = formatFileSize(f.size);
        const isImg = f.previewUrl || (f.type && f.type.startsWith('image/')) || f.modality === 'image';
        const isPdf = (f.name || '').toLowerCase().endsWith('.pdf') || f.modality === 'pdf';
        const isAudio = (f.name || '').toLowerCase().endsWith('.mp3') || (f.name || '').toLowerCase().endsWith('.wav') || f.modality === 'audio';
        const badgeIcon = isImg ? '🖼️' : isPdf ? '📄' : isAudio ? '🎙️' : '📎';
        return `
          <div class="origin-payload-item" title="${escapeHtml(f.name)} (${sizeStr})">
            <span class="payload-badge file-badge">${badgeIcon}</span>
            <span class="payload-filename">${escapeHtml(f.name)}</span>
            <span class="payload-filesize font-mono">${sizeStr}</span>
          </div>
        `;
      }).join('');
    } else {
      inventoryItemsHtml = `
        <div class="origin-payload-item muted">
          <span class="payload-badge">📎</span>
          <span class="payload-filename">${isEn ? 'Plain Text' : '纯文本无多模态'}</span>
        </div>
      `;
    }

    const originAnchorHtml = `
      <div class="dag-origin-anchor ${intentState === 'REBIND_ROOT' ? 'origin-rebind-active' : ''}" id="${p}-origin-anchor" title="${isEn ? 'Origin Input Payload (Immutable)' : '初始输入载荷清单 (不可修改既定事实)'}">
        <div class="origin-header">
          <span class="origin-title">
            <span>📥</span>
            <span>${isEn ? 'Input Payload' : '初始载荷'}</span>
          </span>
          <span class="origin-meta font-mono">${isEn ? 'P₀ Root' : 'P₀ 源头'}</span>
        </div>
        <div class="origin-payload-inventory">
          <div class="origin-payload-item" title="${escapeHtml(promptText)}">
            <span class="payload-badge">💬</span>
            <span class="payload-text-preview">${isStateA ? (isEn ? 'Delta: ' : '增量诉求: ') : (isStateB && hasSupplements ? (isEn ? 'Fusion: ' : '联合诉求: ') : '')}${escapeHtml(promptSnippet || (isEn ? 'Directive' : '原始指令'))}</span>
          </div>
          ${inventoryItemsHtml}
        </div>
      </div>
    `;

    // 2. Build Work Nodes
    let workNodesHtml = '';
    const metaIdPrefix = isReadOnly ? `${p}-meta-` : 'node-meta-';
    const modelLabelIdPrefix = isReadOnly ? `${p}-model-label-` : 'node-model-label-';
    if (isFirewall) {
      workNodesHtml = `
        <div class="dag-node-card dag-work-node is-firewall" id="${p}-node-role_edge_firewall" data-role-id="role_edge_firewall">
          <span class="dag-blocked-stamp">🛑 ${isEn ? 'Blocked' : '已拦截'}</span>
          <div class="node-card-header">
            <span class="node-card-title">
              <span class="status-dot"></span>
              ${isEn ? 'Edge Firewall' : '边界防御网关'}
            </span>
            <span class="node-card-meta" id="${metaIdPrefix}role_edge_firewall">${isEn ? 'BLOCKED' : '拦截阻断'}</span>
          </div>
          <div class="dag-consumption-receipt font-mono">
            ↳ ${isEn ? 'Safety audit: Request Terminated' : '安全审计阻断：执行已终止'}
          </div>
          <div class="node-card-model" id="${modelLabelIdPrefix}role_edge_firewall">
            🛡️ ${isEn ? 'Edge Security Firewall' : '边界防御网关'}
          </div>
        </div>
      `;
    } else if (isUnreachable) {
      workNodesHtml = `
        <div class="dag-node-card dag-work-node is-unreachable" id="${p}-node-role_unreachable" data-role-id="role_unreachable">
          <span class="dag-zero-cost-stamp">0 ⚡</span>
          <div class="node-card-header">
            <span class="node-card-title">
              <span class="status-dot"></span>
              ${t('arb.unreachable')}
            </span>
            <span class="node-card-meta" id="${metaIdPrefix}role_unreachable">—</span>
          </div>
          <div class="dag-consumption-receipt font-mono">
            ↳ ${isEn ? 'Workflow not started' : '工作流未启动'}
          </div>
          <div class="node-card-model" id="${modelLabelIdPrefix}role_unreachable">
            ∅ ${isEn ? 'No model selected' : '未选择模型'}
          </div>
        </div>
      `;
    } else {
      const isExecuting = isReadOnly ? false : !!(window.isWorkflowExecuting || isWorkflowExecuting);
      const consecutiveA = isReadOnly ? 0 : (window.stateAConsecutiveCount || 0);
      const isStackExpanded = isReadOnly ? Boolean(surface.stackExpanded) : Boolean(window.isStackExpanded);
      const shouldCollapse = !isReadOnly && isStateA && consecutiveA >= 2 && !isStackExpanded;

      let collapseCardHtml = '';
      const nodesArray = nodesToRender || [];

      if (shouldCollapse && nodesArray.length > 1) {
        collapseCardHtml = `
          <div class="dag-stack-collapse-card" id="${p}-stack-collapse" title="${isEn ? 'Click to expand historical revisions' : '点击展开前序历史修正'}">
            <span>🗂️</span>
            <span>${isEn ? `${consecutiveA} Revisions Folded` : `${consecutiveA} 次历史修正已折叠`}</span>
          </div>
        `;
      }

      const buildWorkNodeCardHtml = (n, idx) => {
        const nodeKey = n.node_id || n.role_id;
        const isNodeFirewall = (n.role_id === 'role_edge_firewall') || n.status === 'blocked';
        const isNodeUnreachable = (n.role_id === 'role_unreachable') || n.status === 'unreachable';
        const isNodeFailed = !isNodeFirewall && !isNodeUnreachable && (n.status === 'failed' || n.status === 'error');
        const isPending = !isReadOnly && !isNodeFirewall && !isNodeUnreachable && !isNodeFailed && window.pendingModifiedRoleIds && window.pendingModifiedRoleIds.has(nodeKey);
        const isCached = !isNodeFirewall && !isNodeUnreachable && !isNodeFailed && !isPending && (!!n.cache_hit || !!n.perceptual_cache_hit);
        const isGhost = !isReadOnly && isStateA && idx < nodesArray.length - 1;
        const isParallelCapable = !!n.parallel_group;
        const isWaiting = !isReadOnly && !isCached && !isNodeFailed && !n.duration_ms && n.status !== 'completed' && isExecuting && Array.isArray(n.depends_on) && n.depends_on.some(d => d !== '__ORIGIN__');

        let stampHtml = '';
        let cardClasses = 'dag-node-card dag-work-node';
        if (n.is_reducer && n.stage_group === 'reducer_merge') cardClasses += ' is-reducer-card';
        if (isWaiting) cardClasses += ' is-waiting-resource';
        let metaText = isNodeFailed
          ? (n.duration_ms ? `${n.duration_ms}ms · ${isEn ? 'Failed' : '失败'}` : (isEn ? 'Failed' : '执行失败'))
          : isCached
            ? nodeDuration({ ...n, cache_hit: true })
            : (n.duration_ms ? `${n.duration_ms}ms` : (isWaiting ? (isEn ? 'Waiting' : '等待资源') : (isEn ? 'Wait' : '待执行')));

        if (isPending) {
          cardClasses += ' is-pending';
          stampHtml = `<span class="dag-node-pending-stamp">${isEn ? 'Pending' : '待更新 (Pending)'}</span>`;
        } else if (isNodeFailed) {
          cardClasses += ' error';
        } else if (isCached) {
          cardClasses += ' cached';
          stampHtml = '<span class="dag-cache-hit-stamp">⚡ HIT</span>';
        } else if (n.status === 'completed' || n.duration_ms) {
          cardClasses += ' completed';
        }

        if (isGhost) {
          cardClasses += ' is-ghost-card';
        }

        let receiptText = '';
        if (n.cache_source === 'deterministic_cache') {
          receiptText = t('dag.card.status_l2');
        } else if (n.cache_source === 'historical_asset' || (n.perceptual_cache_hit && !n.is_reducer && n.role_id !== 'role_doc_reader')) {
          receiptText = t('dag.card.status_l1');
        } else if (n.is_reducer && n.stage_group === 'reducer_merge') {
          const depCount = Array.isArray(n.depends_on) ? n.depends_on.length : 0;
          receiptText = t('dag.card.status_reducer').replace('{n}', String(depCount));
        } else if (n.role_id === 'role_doc_reader') {
          receiptText = t('dag.card.status_doc_reader');
        } else if (n.was_failover) {
          receiptText = t('dag.card.status_failover');
        } else {
          receiptText = t('dag.card.status_ready');
        }

        const rawModelId = (n.selected_model && (n.selected_model.id || n.selected_model.model_id)) || n.model_id || '';
        const rawDisplayName = (n.selected_model && n.selected_model.display_name) || n.model_name || '';
        const isBrowserModel = (n.selected_model && n.selected_model.inference_target === 'browser') || rawModelId.startsWith('browser-');
        const modelIcon = n.is_reducer ? '🔀' : (isBrowserModel ? '💻' : '⚙️');
        const modelName = getCompactModelName(rawModelId, rawDisplayName);
        const displayName = getCompactRoleName(n.role_id, n.name_zh, n.name_en);
        const stateTagHtml = isCached
          ? `<span class="dag-state-badge is-cached">${isEn ? 'Cached' : '缓存命中'}</span>`
          : (isParallelCapable ? `<span class="dag-state-badge is-parallel">${isEn ? 'Parallel' : '可并发'}</span>` : '');
        const microBadgeHtml = isBrowserModel 
          ? `<span class="dag-card-micro-badge font-mono" title="${isEn ? 'Downloaded once, cached locally' : '仅首次需下载，随后持久化至浏览器本地'}">⚡ ${isEn ? 'Cached locally on device' : '仅首次需下载，随后持久化至本地'}</span>` 
          : '';

        const depsJson = escapeHtml(JSON.stringify(n.depends_on || []));
        const safeNodeKey = escapeHtml(nodeKey);
        return `
          <div class="${cardClasses}" id="${p}-node-${safeNodeKey}" data-node-id="${safeNodeKey}" data-role-id="${escapeHtml(n.role_id)}" data-stage-group="${escapeHtml(n.stage_group || '')}" data-depends-on="${depsJson}" ${shouldCollapse && isGhost ? 'style="display:none;"' : ''}>
            ${stampHtml}
            <div class="node-card-header">
              <span class="node-card-title">
                <span class="status-dot"></span>
                ${escapeHtml(displayName || n.role_id)}${stateTagHtml}
              </span>
              <span class="node-card-meta" id="${metaIdPrefix}${safeNodeKey}">${escapeHtml(metaText)}</span>
            </div>
            <div class="dag-consumption-receipt font-mono" title="↳ ${escapeHtml(receiptText)}">
              ↳ ${escapeHtml(receiptText)}
            </div>
            <div class="node-card-model" id="${modelLabelIdPrefix}${safeNodeKey}">
              ${modelIcon} ${escapeHtml(modelName)}
            </div>
            ${microBadgeHtml}
          </div>
        `;
      };

      const prepNodes = nodesArray.filter(n => n.stage_group === 'evidence_prep');
      const reducerNodes = nodesArray.filter(n => n.stage_group === 'reducer_merge');
      const synthNodes = nodesArray.filter(n => n.stage_group !== 'evidence_prep' && n.stage_group !== 'reducer_merge');
      const useTopologicalGrouping = prepNodes.length > 1 || reducerNodes.length > 0;

      if (useTopologicalGrouping) {
        const canvasContainerEl = document.getElementById(surface.canvasId);
        const isNarrow = !!(canvasContainerEl && canvasContainerEl.clientWidth > 0 && canvasContainerEl.clientWidth < 760);
        const isCollapsed = isReadOnly ? Boolean(surface.evidenceGroupCollapsed) : Boolean(window.isEvidenceGroupCollapsed);
        const prepCardsHtml = prepNodes.map((n, idx) => buildWorkNodeCardHtml(n, idx)).join('');
        const reducerHtml = reducerNodes.map((n, idx) => buildWorkNodeCardHtml(n, prepNodes.length + idx)).join('');
        const synthHtml = synthNodes.map((n, idx) => buildWorkNodeCardHtml(n, prepNodes.length + reducerNodes.length + idx)).join('');

        const prepGroupHtml = `
          <div class="dag-stage-group is-evidence-prep ${isNarrow ? 'is-narrow-stack' : ''} ${isCollapsed ? 'is-collapsed' : ''}" id="${p}-group-evidence-prep" data-stage-group="evidence_prep" data-depends-on='["__ORIGIN__"]'>
            <div class="dag-stage-group-header" id="${p}-group-prep-toggle" title="${isEn ? 'Toggle Evidence Prep details' : '展开/折叠证据准备细节'}">
              <span>🗂️ ${isEn ? `Evidence Prep (${prepNodes.length})` : `证据准备 (${prepNodes.length}路)`} ${isCollapsed ? '▸' : '▾'}</span>
              <span class="dag-stage-group-summary" id="${p}-group-prep-status">${isEn ? 'Ready' : '拓扑就绪'}</span>
            </div>
            <div class="dag-stage-group-children">
              ${prepCardsHtml}
            </div>
          </div>
        `;
        workNodesHtml = collapseCardHtml + prepGroupHtml + reducerHtml + synthHtml;
      } else {
        workNodesHtml = collapseCardHtml + nodesArray.map((n, idx) => buildWorkNodeCardHtml(n, idx)).join('');
      }
    }

    // 3. Build Output Sink Anchor
    const isExecuting = isReadOnly ? false : !!(window.isWorkflowExecuting || isWorkflowExecuting);
    const isFirewallOrUnreachable = isFirewall || isUnreachable;
    const isFailedRun =
      Boolean(options.isFailed) ||
      (Array.isArray(nodesToRender) && nodesToRender.some(n => n?.status === 'failed' || n?.status === 'error'));
    const allWorkDone =
      !isFirewallOrUnreachable &&
      !isFailedRun &&
      nodesToRender &&
      nodesToRender.length > 0 &&
      nodesToRender.every(n => n.status === 'completed' || n.duration_ms || n.cache_hit);
    const isSinkCompleted = !isExecuting && !isFirewallOrUnreachable && !isFailedRun && (options.isHistory || allWorkDone);

    const sinkAnchorHtml = `
      <div class="dag-sink-anchor ${isExecuting ? 'is-executing' : ''} ${isSinkCompleted ? 'completed' : ''}" id="${p}-sink-anchor" title="${isEn ? 'Final Convergence: Render to terminal stream' : '终局汇聚：平滑渲染至终端对话流'}">
        <span class="sink-funnel-icon">➔</span>
        <span class="sink-label">${isEn ? 'Terminal Stream' : '渲染至终端'}</span>
      </div>
    `;

    nodesContainer.innerHTML = originAnchorHtml + workNodesHtml + sinkAnchorHtml;

    // Bind evidence prep group expand/collapse toggle (surface-scoped)
    const prepToggleBtn = document.getElementById(`${p}-group-prep-toggle`);
    if (prepToggleBtn) {
      prepToggleBtn.onclick = (e) => {
        e.stopPropagation();
        let nextCollapsed;
        if (isReadOnly) {
          surface.evidenceGroupCollapsed = !surface.evidenceGroupCollapsed;
          nextCollapsed = surface.evidenceGroupCollapsed;
        } else {
          window.isEvidenceGroupCollapsed = !window.isEvidenceGroupCollapsed;
          nextCollapsed = !!window.isEvidenceGroupCollapsed;
        }
        const grp = document.getElementById(`${p}-group-evidence-prep`);
        if (grp) grp.classList.toggle('is-collapsed', nextCollapsed);
        const label = prepToggleBtn.querySelector('span');
        if (label) {
          const count = nodesContainer.querySelectorAll('.dag-stage-group .dag-work-node').length;
          label.textContent = `🗂️ ${isEn ? `Evidence Prep (${count})` : `证据准备 (${count}路)`} ${nextCollapsed ? '▸' : '▾'}`;
        }
        closeDagEdgePopoverForSurface(surface);
        scheduleDagConnectorsRefreshForSurface(surface);
      };
    }

    // Bind stack collapse card toggle
    const collapseBtn = document.getElementById(`${p}-stack-collapse`);
    if (collapseBtn) {
      collapseBtn.onclick = (e) => {
        e.stopPropagation();
        if (isReadOnly) {
          surface.stackExpanded = !surface.stackExpanded;
        } else {
          window.isStackExpanded = !window.isStackExpanded;
        }
        renderDagNodesForSurface(surface, nodesToRender, options);
      };
    }

    // Bind click on work nodes: live opens Node Inspector; history opens read-only Node Asset Drawer
    if (!isReadOnly) {
      nodesContainer.querySelectorAll('.dag-work-node').forEach(card => {
        if (!['role_edge_firewall', 'role_unreachable', 'role_branch_clarification', 'role_evidence_reducer', 'role_doc_reader'].includes(card.dataset.roleId)) {
          card.setAttribute('tabindex', '0');
          card.setAttribute('role', 'button');
          card.onkeydown = activateControl;
        }
        card.onclick = (e) => {
          e.stopPropagation();
          if (window.isWorkflowExecuting || window.isAwaitingCommitResolution) return;
          const nodeId = card.getAttribute('data-node-id');
          const roleId = card.getAttribute('data-role-id');
          if (roleId === 'role_edge_firewall' || roleId === 'role_unreachable' || roleId === 'role_branch_clarification' || roleId === 'role_evidence_reducer' || roleId === 'role_doc_reader') return;
          const nodeData = findActiveDagNode(activeDagNodes, { nodeId, roleId });
          if (nodeData) openNodeInspector(card, nodeData);
        };
      });
    } else {
      nodesContainer.querySelectorAll('.dag-work-node').forEach(card => {
        card.setAttribute('tabindex', '0');
        card.setAttribute('role', 'button');
        const openReadOnlyNode = (e) => {
          e.stopPropagation();
          const nodeId = card.getAttribute('data-node-id');
          const roleId = card.getAttribute('data-role-id');
          const nodeData = findActiveDagNode(surface.nodes, { nodeId, roleId });
          if (nodeData) openHistoryNodeAssetDrawer(nodeData, card);
        };
        card.onclick = openReadOnlyNode;
        card.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openReadOnlyNode(e);
          }
        };
      });
    }

    closeDagEdgePopoverForSurface(surface);
    refreshEvidencePrepGroupSummaryForSurface(surface);

    // Multi-phase measurement passes to guarantee connector curves across layout & animation frames
    scheduleDagConnectorsRefreshForSurface(surface);
    setTimeout(() => scheduleDagConnectorsRefreshForSurface(surface), 60);
    setTimeout(() => scheduleDagConnectorsRefreshForSurface(surface), 200);
    setTimeout(() => scheduleDagConnectorsRefreshForSurface(surface), 520);
  }

  function refreshEvidencePrepGroupSummary() {
    refreshEvidencePrepGroupSummaryForSurface(liveDagSurface);
  }

  function refreshEvidencePrepGroupSummaryForSurface(surface) {
    const p = surface.idPrefix || 'dag';
    const grp = document.getElementById(`${p}-group-evidence-prep`);
    const summaryEl = document.getElementById(`${p}-group-prep-status`);
    if (!grp || !summaryEl) return;
    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    const childCards = Array.from(grp.querySelectorAll('.dag-work-node'));
    const parallelCount = childCards.filter(c => c.classList.contains('is-parallel-running')).length;
    const cachedCount = childCards.filter(c => c.classList.contains('cached')).length;
    const waitingCount = childCards.filter(c => c.classList.contains('is-waiting-resource')).length;
    const doneCount = childCards.filter(c => c.classList.contains('completed') || c.classList.contains('cached')).length;

    if (parallelCount > 0) {
      summaryEl.textContent = isEn ? `${parallelCount} parallel` : `⚡ ${parallelCount}路并行中`;
    } else if (doneCount === childCards.length && childCards.length > 0) {
      summaryEl.textContent = cachedCount > 0
        ? (isEn ? `${doneCount} done (${cachedCount} cached)` : `✅ 全部就绪 (${cachedCount}路缓存)`)
        : (isEn ? 'All ready' : '✅ 全部就绪');
    } else if (cachedCount > 0 || waitingCount > 0) {
      const parts = [];
      if (cachedCount > 0) parts.push(isEn ? `${cachedCount} cached` : `${cachedCount}缓存`);
      if (waitingCount > 0) parts.push(isEn ? `${waitingCount} wait` : `${waitingCount}等待`);
      summaryEl.textContent = parts.join(' · ');
    }
  }

  function scheduleDagConnectorsRefresh(isReverse = false) {
    scheduleDagConnectorsRefreshForSurface(liveDagSurface, isReverse);
  }

  function scheduleDagConnectorsRefreshForSurface(surface, isReverse = false) {
    if (typeof requestAnimationFrame !== 'function') {
      try {
        renderDagConnectorsForSurface(surface, isReverse);
      } catch (err) {
        console.warn('[DAG] Edge render failed safely:', err);
      }
      return;
    }
    if (surface.connectorRefreshRaf !== null) return;
    surface.connectorRefreshRaf = requestAnimationFrame(() => {
      surface.connectorRefreshRaf = null;
      try {
        renderDagConnectorsForSurface(surface, isReverse);
      } catch (err) {
        console.warn('[DAG] Edge render failed safely:', err);
      }
    });
  }

  function highlightDagEdge(edgeKey, active) {
    highlightDagEdgeForSurface(liveDagSurface, edgeKey, active);
  }

  function highlightDagEdgeForSurface(surface, edgeKey, active) {
    const svg = document.getElementById(surface.svgId);
    if (svg && edgeKey) {
      svg.querySelectorAll('.dag-edge-group').forEach((g) => {
        if (g.getAttribute('data-edge-key') === edgeKey) {
          g.classList.toggle('is-highlighted', !!active);
        }
      });
    }
    const labelsLayer = document.getElementById(surface.labelsId);
    if (labelsLayer && edgeKey) {
      labelsLayer.querySelectorAll('.dag-edge-pill').forEach((btn) => {
        if (btn.getAttribute('data-edge-key') === edgeKey) {
          btn.classList.toggle('is-active', !!active || surface.openEdgeKey === edgeKey);
        }
      });
    }
  }

  function clearDagEdgeHoverTimersForSurface(surface) {
    if (surface.hoverOpenTimer) {
      clearTimeout(surface.hoverOpenTimer);
      surface.hoverOpenTimer = null;
    }
    if (surface.hoverCloseTimer) {
      clearTimeout(surface.hoverCloseTimer);
      surface.hoverCloseTimer = null;
    }
  }

  function isNodeInspectorOpen() {
    const inspector = document.getElementById('node-inspector-popover');
    return !!(inspector && inspector.style.display && inspector.style.display !== 'none');
  }

  function closeDagEdgePopover(restoreFocus = false) {
    closeDagEdgePopoverForSurface(liveDagSurface, restoreFocus);
  }

  function closeDagEdgePopoverForSurface(surface, restoreFocus = false) {
    clearDagEdgeHoverTimersForSurface(surface);
    const popover = document.getElementById(surface.popoverId);
    const prevKey = surface.openEdgeKey;
    const prevAnchor = surface.openAnchorEl;
    surface.openEdgeKey = null;
    surface.openEdgeMode = null;
    surface.openAnchorEl = null;
    if (prevKey) {
      highlightDagEdgeForSurface(surface, prevKey, false);
    }
    if (prevAnchor && typeof prevAnchor.setAttribute === 'function') {
      prevAnchor.setAttribute('aria-expanded', 'false');
      prevAnchor.classList.remove('is-active');
    }
    if (popover) {
      popover.hidden = true;
      if (typeof popover.replaceChildren === 'function') {
        popover.replaceChildren();
      } else {
        popover.textContent = '';
      }
    }
    if (restoreFocus && prevAnchor && prevAnchor.isConnected && typeof prevAnchor.focus === 'function') {
      surface.isRestoringEdgeFocus = true;
      try {
        prevAnchor.focus({ preventScroll: true });
      } catch {
        prevAnchor.focus();
      } finally {
        surface.isRestoringEdgeFocus = false;
      }
    }
  }

  function positionDagEdgePopover(popover, anchorBtn) {
    if (!popover || popover.hidden || !anchorBtn) return;
    const pane = popover.closest('#history-dag-container') || document.getElementById('workbench-canvas-pane');
    if (!pane || typeof pane.getBoundingClientRect !== 'function') return;
    if (typeof window !== 'undefined' && window.innerWidth <= 760) {
      popover.style.left = '';
      popover.style.top = '';
      return;
    }
    const paneRect = pane.getBoundingClientRect();
    const anchorRect = anchorBtn.getBoundingClientRect();
    if (!paneRect.width || !paneRect.height) return;

    const popW = Math.min(340, Math.max(240, popover.offsetWidth || 320));
    const popH = Math.min(360, Math.max(140, popover.offsetHeight || 220));
    const pad = 12;

    let left = anchorRect.left - paneRect.left + anchorRect.width / 2 - popW / 2;
    let top = anchorRect.bottom - paneRect.top + 10;

    if (top + popH > paneRect.height - pad) {
      const aboveTop = anchorRect.top - paneRect.top - popH - 10;
      top = aboveTop >= pad ? aboveTop : Math.max(pad, paneRect.height - popH - pad);
    }
    left = Math.min(Math.max(pad, left), Math.max(pad, paneRect.width - popW - pad));

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function resolveAuthorizedAssetPreview(assetId, modality, extraCandidates = []) {
    if (!assetId || typeof assetId !== 'string') return null;
    const candidates = [
      ...(Array.isArray(extraCandidates) ? extraCandidates : []),
      ...(Array.isArray(window._currentRoundGeneratedAssets) ? window._currentRoundGeneratedAssets : []),
      ...(Array.isArray(window.currentRoundAssets) ? window.currentRoundAssets : []),
      ...(window.gitState?.assetVault ? Object.values(window.gitState.assetVault) : [])
    ];
    for (const item of candidates) {
      if (!item || typeof item !== 'object') continue;
      const id = item.assetId || item.asset_id || item.id;
      if (id !== assetId) continue;
      const rawUrl = resolveAuthorizedAssetUrl(item, window.historyAccountId);
      if (!rawUrl) continue;
      if (isSafeLocalOrInlineImageSrc(rawUrl) || /^\/api\/assets?(?:\/|\?)/.test(rawUrl)) {
        return {
          url: rawUrl,
          modality: item.modality || modality || 'image',
          name: item.name || item.filename || assetId
        };
      }
    }
    return null;
  }

  function resolveEdgeEndpointDisplayName(rawId, fallbackLabel, surface = liveDagSurface) {
    if (rawId === '__ORIGIN__') return t('dag.edge.origin');
    if (rawId === '__HISTORY__') return t('dag.edge.history_origin');
    if (rawId === '__SINK__') return t('dag.edge.sink');
    const pool = surface?.readOnly ? surface.nodes : activeDagNodes;
    const node = findActiveDagNode(pool, { nodeId: rawId, roleId: rawId });
    if (node) {
      return getCompactRoleName(node.role_id, node.name_zh, node.name_en) || node.role_id || rawId;
    }
    return fallbackLabel || rawId;
  }

  function getEdgeFactKindLabel(kind) {
    const key = `dag.edge.kind.${kind}`;
    const translated = t(key);
    return translated && translated !== key ? translated : kind;
  }

  function getEdgeStateLabel(state) {
    const key = `dag.edge.state.${state}`;
    const translated = t(key);
    return translated && translated !== key ? translated : state;
  }

  function getEdgeMediaStatusLabel(status) {
    if (!status) return '';
    const key = `dag.edge.media_status.${status}`;
    const translated = t(key);
    return translated && translated !== key ? translated : status;
  }

  function getEdgeCoverageLabel(coverage) {
    if (!coverage) return '';
    const key = `dag.edge.coverage.${coverage}`;
    const translated = t(key);
    return translated && translated !== key ? translated : coverage;
  }

  function createEdgePopoverFactList(facts, surface = liveDagSurface) {
    const list = document.createElement('ul');
    list.className = 'dag-edge-popover-list';
    for (const fact of facts) {
      const li = document.createElement('li');
      li.className = 'dag-edge-popover-item';

      const main = document.createElement('div');
      main.className = 'dag-edge-popover-item-main';

      const nameEl = document.createElement('div');
      nameEl.className = 'dag-edge-popover-item-name';
      const icon =
        fact.kind === 'cached_text'
          ? '⚡'
          : fact.kind === 'document_text'
            ? '📄'
            : fact.kind === 'user_prompt'
              ? '💬'
              : fact.kind === 'history_context'
                ? '🕒'
                : fact.kind === 'upstream_text' || fact.kind === 'text'
                  ? '📝'
                  : fact.kind === 'audio' || fact.modality === 'audio'
                    ? '🎙️'
                    : fact.kind === 'image' || fact.modality === 'image'
                      ? '🖼️'
                      : '📎';
      const primaryTitle = fact.displayName || fact.filename || getEdgeFactKindLabel(fact.kind);
      nameEl.textContent = `${icon} ${primaryTitle}`;
      main.appendChild(nameEl);

      const metaParts = [getEdgeFactKindLabel(fact.kind)];
      if (fact.isHistory || fact.source_node_id === '__HISTORY__') {
        metaParts.push(t('dag.edge.history_origin'));
      } else if (
        fact.producer_node_id &&
        fact.producer_node_id !== '__ORIGIN__' &&
        fact.producer_node_id !== '__HISTORY__'
      ) {
        metaParts.push(resolveEdgeEndpointDisplayName(fact.producer_node_id, null, surface));
      } else if (
        fact.source_node_id &&
        fact.source_node_id !== '__ORIGIN__' &&
        fact.source_node_id !== '__HISTORY__'
      ) {
        metaParts.push(resolveEdgeEndpointDisplayName(fact.source_node_id, null, surface));
      }
      if (fact.coverage) {
        metaParts.push(getEdgeCoverageLabel(fact.coverage));
      }
      if (fact.status) {
        metaParts.push(getEdgeMediaStatusLabel(fact.status));
      }

      const metaEl = document.createElement('div');
      metaEl.className = 'dag-edge-popover-item-meta';
      metaEl.textContent = metaParts.filter(Boolean).join(' · ');
      main.appendChild(metaEl);

      li.appendChild(main);

      const actionWrap = document.createElement('div');
      actionWrap.className = 'dag-edge-popover-item-actions';

      // Optional on-demand preview button: uses only already-authorized local/same-origin URLs, never prefetches
      if (
        fact.asset_id &&
        (fact.kind === 'image' ||
          fact.kind === 'audio' ||
          fact.kind === 'raw_media' ||
          fact.kind === 'generated_media')
      ) {
        const extraCandidates = surface?.readOnly ? surface.generatedAssets : [];
        const preview = resolveAuthorizedAssetPreview(
          fact.asset_id,
          fact.modality || fact.kind,
          extraCandidates
        );
        if (preview && (preview.modality === 'image' || preview.modality === 'audio')) {
          const previewBtn = document.createElement('button');
          previewBtn.type = 'button';
          previewBtn.className = 'dag-edge-popover-preview-btn';
          previewBtn.setAttribute('data-popover-focus-role', `preview:${fact.asset_id}`);
          previewBtn.textContent = t('dag.edge.preview');
          previewBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (typeof window.showModal !== 'function') return;
            const titleText = fact.displayName || fact.filename || preview.name;
            window.showModal(titleText, '', null, null, false);
            const modalBody = document.getElementById('modal-body');
            if (modalBody) {
              modalBody.replaceChildren();
              const showFallback = () => {
                const msg = document.createElement('p');
                msg.className = 'dag-edge-popover-note';
                msg.textContent = t('workspace.history_dag.media_unavailable');
                modalBody.replaceChildren(msg);
              };
              if (preview.modality === 'audio') {
                const audio = document.createElement('audio');
                audio.controls = true;
                audio.src = preview.url;
                audio.style.width = '100%';
                audio.addEventListener('error', showFallback, { once: true });
                modalBody.appendChild(audio);
              } else {
                const img = document.createElement('img');
                img.src = preview.url;
                img.alt = titleText;
                img.style.maxWidth = '100%';
                img.style.borderRadius = '8px';
                img.style.display = 'block';
                img.style.margin = '0 auto';
                img.addEventListener('error', showFallback, { once: true });
                modalBody.appendChild(img);
              }
            }
          });
          actionWrap.appendChild(previewBtn);
        }
      }

      // Asset detail & cross-surface highlight trigger for any fact carrying an asset_id
      if (fact.asset_id) {
        const detailBtn = document.createElement('button');
        detailBtn.type = 'button';
        detailBtn.className = 'dag-edge-popover-preview-btn';
        detailBtn.setAttribute('data-popover-focus-role', `detail:${fact.asset_id}`);
        detailBtn.setAttribute('data-asset-id', fact.asset_id);
        detailBtn.textContent = t('workspace.asset.details_btn');
        detailBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeDagEdgePopoverForSurface(surface, false);
          openAssetDetailDrawer(fact.asset_id, {
            source: surface?.readOnly ? 'history_dag' : 'live_dag',
            commitId: surface?.commitId || null,
            runId: surface?.activeRunId || null,
            triggerEl: surface?.openAnchorEl || detailBtn
          });
        });
        actionWrap.appendChild(detailBtn);
      }

      // Confirmed asset origin jump (strictly from explicit source_refs / assetVault.introducedCommitId)
      if (fact.asset_id && surface?.readOnly && surface.commitId && window.gitState) {
        const origin = resolveAssetOriginCommit(
          fact.asset_id,
          surface.commitId,
          workspaceView.getCommitRow(surface.commitId),
          window.gitState
        );
        if (origin && workspaceView.getCommitRow(origin.commitId)) {
          const originBtn = document.createElement('button');
          originBtn.type = 'button';
          originBtn.className = 'dag-edge-popover-preview-btn';
          originBtn.setAttribute('data-popover-focus-role', `origin:${fact.asset_id}`);
          originBtn.setAttribute('data-origin-commit-id', origin.commitId);
          originBtn.textContent =
            origin.roundIndex !== null
              ? t('workspace.tree.trace_origin_round', { round: origin.roundIndex })
              : t('workspace.history_dag.trace_origin_btn');
          originBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            closeDagEdgePopoverForSurface(surface, false);
            workspaceView.selectAndShowCommit(origin.commitId);
          });
          actionWrap.appendChild(originBtn);
        }
      }

      if (actionWrap.childNodes.length > 0) {
        li.appendChild(actionWrap);
      }

      list.appendChild(li);
    }
    return list;
  }

  function openDagEdgePopover(edge, anchorBtn, opts = {}) {
    return openDagEdgePopoverForSurface(liveDagSurface, edge, anchorBtn, opts);
  }

  function openDagEdgePopoverForSurface(
    surface,
    edge,
    anchorBtn,
    { mode = 'pinned', preserveFocusRole = null } = {}
  ) {
    const popover = document.getElementById(surface.popoverId);
    if (!popover || !edge) return;
    const isReadOnly = Boolean(surface.readOnly);
    const p = surface.idPrefix || 'dag';

    // Preview mode (hover/focus) never steals focus or dismisses an actively open Node Inspector
    if (!isReadOnly && mode === 'preview' && isNodeInspectorOpen()) return;

    clearDagEdgeHoverTimersForSurface(surface);

    // Pinned mode on live surface is mutually exclusive with Node Inspector and route dropdown
    if (!isReadOnly && mode === 'pinned') {
      const inspector = document.getElementById('node-inspector-popover');
      if (inspector) inspector.style.display = 'none';
      currentInspectedNodeRoleId = null;
      const macroDropdown = document.getElementById('macro-dropdown');
      if (macroDropdown) macroDropdown.style.display = 'none';
    }

    if (surface.openEdgeKey && surface.openEdgeKey !== edge.edgeKey) {
      highlightDagEdgeForSurface(surface, surface.openEdgeKey, false);
      if (surface.openAnchorEl && typeof surface.openAnchorEl.setAttribute === 'function') {
        surface.openAnchorEl.setAttribute('aria-expanded', 'false');
        surface.openAnchorEl.classList.remove('is-active');
      }
    }

    surface.openEdgeKey = edge.edgeKey;
    surface.openEdgeMode = mode;
    surface.openAnchorEl = anchorBtn || null;
    if (anchorBtn && typeof anchorBtn.setAttribute === 'function') {
      anchorBtn.setAttribute('aria-expanded', 'true');
      anchorBtn.classList.add('is-active');
    }
    highlightDagEdgeForSurface(surface, edge.edgeKey, true);

    if (typeof popover.replaceChildren === 'function') {
      popover.replaceChildren();
    } else {
      popover.textContent = '';
    }

    // Header
    const header = document.createElement('div');
    header.className = 'dag-edge-popover-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'dag-edge-popover-title-wrap';

    const routeEl = document.createElement('div');
    routeEl.className = 'dag-edge-popover-route';
    const resolvePopoverEndpointTitle = (visKey, rawId, fallbackLabel) => {
      if (visKey === `${p}-group-evidence-prep`) {
        return getLocale() === 'en' ? 'Evidence Prep' : '证据准备组';
      }
      if (visKey === `${p}-stack-collapse`) {
        return t('dag.edge.collapsed_stack');
      }
      return resolveEdgeEndpointDisplayName(rawId, fallbackLabel, surface);
    };
    const srcText = resolvePopoverEndpointTitle(edge.sourceKey, edge.sourceNodeId, edge.sourceLabel);
    const tgtText = resolvePopoverEndpointTitle(edge.targetKey, edge.targetNodeId, edge.targetLabel);
    routeEl.textContent = `${srcText} → ${tgtText}`;
    titleWrap.appendChild(routeEl);

    const badges = document.createElement('div');
    badges.className = 'dag-edge-popover-badges';
    const stateBadge = document.createElement('span');
    stateBadge.className = `dag-edge-popover-badge is-${edge.state}`;
    stateBadge.textContent = getEdgeStateLabel(edge.state);
    badges.appendChild(stateBadge);

    if (edge.edgeKind === 'asset_transfer') {
      const transferBadge = document.createElement('span');
      transferBadge.className = 'dag-edge-popover-badge';
      transferBadge.textContent = t('dag.edge.transfer_badge');
      badges.appendChild(transferBadge);
    } else if (edge.edgeKind === 'media_delivery') {
      const deliveryBadge = document.createElement('span');
      deliveryBadge.className = 'dag-edge-popover-badge';
      deliveryBadge.textContent = t('dag.edge.media_delivery_badge');
      badges.appendChild(deliveryBadge);
    }

    if (edge.mediaStatus) {
      const statusBadge = document.createElement('span');
      statusBadge.className = `dag-edge-popover-badge is-${edge.mediaStatus}`;
      statusBadge.textContent = getEdgeMediaStatusLabel(edge.mediaStatus);
      badges.appendChild(statusBadge);
    }
    titleWrap.appendChild(badges);
    header.appendChild(titleWrap);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dag-edge-popover-close';
    closeBtn.setAttribute('data-popover-focus-role', 'close');
    closeBtn.setAttribute('aria-label', t('dag.edge.close'));
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeDagEdgePopoverForSurface(surface, true);
    });
    header.appendChild(closeBtn);
    popover.appendChild(header);

    // Body
    const body = document.createElement('div');
    body.className = 'dag-edge-popover-body';

    if (edge.state === 'l2_cached') {
      const note = document.createElement('p');
      note.className = 'dag-edge-popover-note';
      note.textContent = t('dag.edge.l2_note');
      body.appendChild(note);
      if (Array.isArray(edge.plannedFacts) && edge.plannedFacts.length > 0) {
        const subTitle = document.createElement('div');
        subTitle.className = 'dag-edge-popover-section-title';
        subTitle.textContent = t('dag.edge.planned_claims_title');
        body.appendChild(subTitle);
        body.appendChild(createEdgePopoverFactList(edge.plannedFacts, surface));
      }
    } else if (edge.isAggregated && Array.isArray(edge.constituentEdges) && edge.constituentEdges.length > 1) {
      const breakdownTitle = document.createElement('div');
      breakdownTitle.className = 'dag-edge-popover-section-title';
      breakdownTitle.textContent = t('dag.edge.child_breakdown_title');
      body.appendChild(breakdownTitle);

      for (const sub of edge.constituentEdges) {
        if (!sub || (!sub.facts?.length && sub.state !== 'l2_cached')) continue;
        const subHeader = document.createElement('div');
        subHeader.className = 'dag-edge-popover-section-title';
        subHeader.textContent = `${resolveEdgeEndpointDisplayName(sub.sourceNodeId, sub.sourceLabel, surface)} → ${resolveEdgeEndpointDisplayName(sub.targetNodeId, sub.targetLabel, surface)}`;
        body.appendChild(subHeader);
        if (sub.state === 'l2_cached') {
          const note = document.createElement('p');
          note.className = 'dag-edge-popover-note';
          note.textContent = t('dag.edge.l2_note');
          body.appendChild(note);
        } else if (sub.facts?.length) {
          body.appendChild(createEdgePopoverFactList(sub.facts, surface));
        }
      }
    } else if (Array.isArray(edge.facts) && edge.facts.length > 0) {
      body.appendChild(createEdgePopoverFactList(edge.facts, surface));
    }

    if (Array.isArray(edge.originContextFacts) && edge.originContextFacts.length > 0) {
      const ctxTitle = document.createElement('div');
      ctxTitle.className = 'dag-edge-popover-section-title';
      ctxTitle.textContent = t('dag.edge.origin_context_title');
      body.appendChild(ctxTitle);
      body.appendChild(createEdgePopoverFactList(edge.originContextFacts, surface));
    }

    popover.appendChild(body);

    if (edge.omittedCount > 0) {
      const footer = document.createElement('div');
      footer.className = 'dag-edge-popover-footer';
      footer.textContent = t('dag.edge.omitted_footer').replace('{n}', String(edge.omittedCount));
      popover.appendChild(footer);
    }

    if (!popover._hasStopPropagation) {
      popover.addEventListener('click', (ev) => ev.stopPropagation());
      popover.addEventListener('mousedown', (ev) => ev.stopPropagation());
      popover.addEventListener('mouseenter', () => {
        clearDagEdgeHoverTimersForSurface(surface);
      });
      popover.addEventListener('mouseleave', () => {
        if (surface.openEdgeMode === 'preview') {
          clearDagEdgeHoverTimersForSurface(surface);
          surface.hoverCloseTimer = setTimeout(() => {
            if (surface.openEdgeMode === 'preview') closeDagEdgePopoverForSurface(surface, false);
          }, 200);
        }
      });
      popover.addEventListener('focusout', (ev) => {
        if (surface.openEdgeMode !== 'preview') return;
        const next = ev.relatedTarget;
        if (next && (popover.contains(next) || next === surface.openAnchorEl)) return;
        closeDagEdgePopoverForSurface(surface, false);
      });
      popover._hasStopPropagation = true;
    }

    popover.hidden = false;
    positionDagEdgePopover(popover, anchorBtn);

    if (preserveFocusRole) {
      const targetFocusEl = popover.querySelector(
        `[data-popover-focus-role="${CSS?.escape ? CSS.escape(preserveFocusRole) : preserveFocusRole.replace(/"/g, '\\"')}"]`
      );
      if (targetFocusEl && typeof targetFocusEl.focus === 'function') {
        try {
          targetFocusEl.focus({ preventScroll: true });
        } catch {
          targetFocusEl.focus();
        }
      }
    }
  }

  function updateNodeCardTruthfulReceipt(card, node) {
    if (!card || !node) return;
    if (node.role_id === 'role_edge_firewall' || node.role_id === 'role_unreachable') return;
    const receiptEl = card.querySelector('.dag-consumption-receipt');
    if (!receiptEl) return;
    let text = '';
    if (node.cache_source === 'deterministic_cache') {
      text = t('dag.card.status_l2');
    } else if (node.cache_source === 'historical_asset' || (node.perceptual_cache_hit && !node.is_reducer && node.role_id !== 'role_doc_reader')) {
      text = t('dag.card.status_l1');
    } else if (node.is_reducer && node.stage_group === 'reducer_merge') {
      const depCount = Array.isArray(node.depends_on) ? node.depends_on.length : 0;
      text = t('dag.card.status_reducer').replace('{n}', String(depCount));
    } else if (node.role_id === 'role_doc_reader') {
      text = t('dag.card.status_doc_reader');
    } else if (node.was_failover) {
      text = t('dag.card.status_failover');
    } else {
      text = t('dag.card.status_ready');
    }
    receiptEl.textContent = `↳ ${text}`;
    receiptEl.setAttribute('title', `↳ ${text}`);
  }

  // Stage 3/4: Smooth Cubic Bézier Connectors + Directional Arrowheads + Interactive Asset Labels on DAG Canvas
  function renderDagSvgConnectors(isReverse = false) {
    return renderDagConnectorsForSurface(liveDagSurface, isReverse);
  }

  function renderDagConnectorsForSurface(surface, isReverse = false) {
    const isReadOnly = Boolean(surface.readOnly);
    const p = surface.idPrefix || 'dag';
    const mp = surface.markerPrefix || 'dag-arrow';
    const svg = document.getElementById(surface.svgId);
    const container = document.getElementById(surface.nodesId);
    const canvasContainer = document.getElementById(surface.canvasId);
    const labelsLayer = document.getElementById(surface.labelsId);
    if (!svg || !container) return;

    const prepGroup = document.getElementById(`${p}-group-evidence-prep`);
    if (prepGroup && canvasContainer) {
      const isNarrow = canvasContainer.clientWidth > 0 && canvasContainer.clientWidth < 760;
      prepGroup.classList.toggle('is-narrow-stack', isNarrow);
    }

    const originAnchor = document.getElementById(`${p}-origin-anchor`);
    const visibleWorkCards = Array.from(container.querySelectorAll('.dag-work-node:not([style*="display: none"]):not([style*="display:none"])'));
    const sinkAnchor = document.getElementById(`${p}-sink-anchor`);
    const collapseCard = document.getElementById(`${p}-stack-collapse`);

    const chain = [];
    if (originAnchor) chain.push(originAnchor);
    chain.push(...visibleWorkCards);
    if (sinkAnchor) chain.push(sinkAnchor);

    if (chain.length < 2) {
      svg.innerHTML = '';
      if (labelsLayer) labelsLayer.replaceChildren();
      surface.edgeMap = new Map();
      closeDagEdgePopoverForSurface(surface);
      return;
    }

    let canvasW = 0;
    let canvasH = 0;
    if (canvasContainer) {
      canvasW = Math.max(canvasContainer.scrollWidth || 0, canvasContainer.clientWidth || 0);
      canvasH = Math.max(canvasContainer.scrollHeight || 0, canvasContainer.clientHeight || 0);
      if (canvasW > 0 && canvasH > 0) {
        svg.style.width = canvasW + 'px';
        svg.style.height = canvasH + 'px';
        if (labelsLayer) {
          labelsLayer.style.width = canvasW + 'px';
          labelsLayer.style.height = canvasH + 'px';
        }
        surface.lastCanvasScrollSize = { w: canvasW, h: canvasH };
      }
    }

    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width === 0 || svgRect.height === 0) {
      if (!surface.retryScheduled) {
        surface.retryScheduled = true;
        requestAnimationFrame(() => {
          surface.retryScheduled = false;
          renderDagConnectorsForSurface(surface, isReverse);
        });
      }
      return;
    }

    const firstRect = chain[0].getBoundingClientRect();
    const lastRect = chain[chain.length - 1].getBoundingClientRect();
    if (firstRect.width === 0 || lastRect.width === 0) {
      if (!surface.retryScheduled) {
        surface.retryScheduled = true;
        setTimeout(() => {
          surface.retryScheduled = false;
          renderDagConnectorsForSurface(surface, isReverse);
        }, 50);
      }
      return;
    }

    const isGroupCollapsed = !!(prepGroup && prepGroup.classList.contains('is-collapsed'));
    const hasExplicitDeps = !!(prepGroup || visibleWorkCards.some(c => {
      try {
        const deps = JSON.parse(c.getAttribute('data-depends-on') || '[]');
        return Array.isArray(deps) && deps.length > 0;
      } catch { return false; }
    }));

    let activeNodesSnapshot = [];
    if (isReadOnly) {
      activeNodesSnapshot = Array.isArray(surface.nodes) ? surface.nodes : [];
    } else {
      try {
        if (Array.isArray(activeDagNodes)) activeNodesSnapshot = activeDagNodes;
      } catch {
        activeNodesSnapshot = [];
      }
    }
    const nodesForModel =
      activeNodesSnapshot.length > 0
        ? activeNodesSnapshot
        : visibleWorkCards.map((card) => {
            let deps = [];
            try {
              deps = JSON.parse(card.getAttribute('data-depends-on') || '[]');
            } catch {
              deps = [];
            }
            return {
              node_id: card.getAttribute('data-node-id') || card.getAttribute('data-role-id'),
              role_id: card.getAttribute('data-role-id') || '',
              stage_group: card.getAttribute('data-stage-group') || '',
              depends_on: deps
            };
          });

    const surfaceOpts = isReadOnly ? (surface.options || {}) : (window.lastDagOptions || {});
    const isFirewallOrUnreachable = !!(surfaceOpts.isFirewall || surfaceOpts.isUnreachable);
    const edgeModel = buildDagEdgeModel(nodesForModel, {
      hasExplicitDeps,
      isFirewall: isFirewallOrUnreachable,
      isUnreachable: isFirewallOrUnreachable,
      liveGeneratedAssets: isReadOnly ? (surface.generatedAssets || []) : (window._currentRoundGeneratedAssets || []),
      activeRunId: isReadOnly ? (surface.activeRunId || '') : (window._activeServerRunId || window._activeDagRunId || '')
    });

    const elementByKey = new Map();
    if (originAnchor) elementByKey.set(`${p}-origin-anchor`, originAnchor);
    if (sinkAnchor) elementByKey.set(`${p}-sink-anchor`, sinkAnchor);
    if (prepGroup) elementByKey.set(`${p}-group-evidence-prep`, prepGroup);
    if (collapseCard) elementByKey.set(`${p}-stack-collapse`, collapseCard);

    const cardByNodeId = new Map();
    container.querySelectorAll('.dag-work-node').forEach((card) => {
      const nid = card.getAttribute('data-node-id');
      if (nid) cardByNodeId.set(nid, card);
    });

    const resolveVisibleEndpoint = (rawId) => {
      if (rawId === '__ORIGIN__' || rawId === '__HISTORY__') {
        return originAnchor ? { key: `${p}-origin-anchor`, label: t('dag.edge.origin') } : null;
      }
      if (rawId === '__SINK__') {
        return sinkAnchor ? { key: `${p}-sink-anchor`, label: t('dag.edge.sink') } : null;
      }
      const card = cardByNodeId.get(rawId);
      if (!card) return null;
      const isHiddenGhost = card.style.display === 'none';
      if (isHiddenGhost) {
        return collapseCard ? { key: `${p}-stack-collapse`, label: collapseCard.textContent?.trim() || rawId } : null;
      }
      if (isGroupCollapsed && prepGroup && card.closest(`#${p}-group-evidence-prep`)) {
        return {
          key: `${p}-group-evidence-prep`,
          label: getLocale() === 'en' ? 'Evidence Prep' : '证据准备组'
        };
      }
      const key = card.id || `${p}-node-${rawId}`;
      elementByKey.set(key, card);
      return { key };
    };

    const visibleEdges = projectDagEdgesToVisible(edgeModel.rawEdges, resolveVisibleEndpoint);

    const targetEdgeCounts = new Map();
    const targetEdgeIndex = new Map();
    visibleEdges.forEach((edge) => {
      targetEdgeCounts.set(edge.targetKey, (targetEdgeCounts.get(edge.targetKey) || 0) + 1);
    });

    const obstacleRects = [];
    const registerObstacle = (el) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (!r || r.width === 0 || r.height === 0) return;
      obstacleRects.push({
        left: r.left - svgRect.left,
        right: r.right - svgRect.left,
        top: r.top - svgRect.top,
        bottom: r.bottom - svgRect.top,
        width: r.width,
        height: r.height
      });
    };
    registerObstacle(originAnchor);
    registerObstacle(sinkAnchor);
    registerObstacle(collapseCard);
    if (isGroupCollapsed && prepGroup) {
      registerObstacle(prepGroup);
    } else {
      if (prepGroup) {
        registerObstacle(prepGroup.querySelector('.dag-stage-group-header'));
      }
      visibleWorkCards.forEach((card) => registerObstacle(card));
    }

    const locale = typeof getLocale === 'function' ? getLocale() : 'zh';
    const renderedEdgeRecords = [];
    let paths = `
      <defs>
        <marker id="${mp}-default" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="rgba(148, 163, 184, 0.72)" />
        </marker>
        <marker id="${mp}-executing" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#10b981" />
        </marker>
        <marker id="${mp}-completed" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="rgba(129, 140, 248, 0.85)" />
        </marker>
        <marker id="${mp}-transfer" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#38bdf8" />
        </marker>
        <marker id="${mp}-media" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#10b981" />
        </marker>
      </defs>
    `;

    let minObstacleY = Infinity;
    let maxObstacleY = -Infinity;
    for (const obs of obstacleRects) {
      if (obs.top < minObstacleY) minObstacleY = obs.top;
      if (obs.bottom > maxObstacleY) maxObstacleY = obs.bottom;
    }

    let transferLaneIdx = 0;
    let mediaDeliveryLaneIdx = 0;

    for (const edge of visibleEdges) {
      const c1 = elementByKey.get(edge.sourceKey);
      const c2 = elementByKey.get(edge.targetKey);
      if (!c1 || !c2) continue;
      const r1 = c1.getBoundingClientRect();
      const r2 = c2.getBoundingClientRect();
      if (r1.width === 0 || r2.width === 0) continue;

      const fanInTotal = targetEdgeCounts.get(edge.targetKey) || 1;
      const fanInIdx = targetEdgeIndex.get(edge.targetKey) || 0;
      targetEdgeIndex.set(edge.targetKey, fanInIdx + 1);
      const ySpreadOffset =
        fanInTotal > 1
          ? (fanInIdx - (fanInTotal - 1) / 2) * Math.min(12, (r2.height * 0.5) / fanInTotal)
          : 0;

      const x1 = r1.right - svgRect.left;
      const y1 = r1.top + r1.height / 2 - svgRect.top;
      const x2 = r2.left - svgRect.left - 2;
      const y2 = r2.top + r2.height / 2 - svgRect.top + ySpreadOffset;

      const dx = Math.max(32, Math.abs(x2 - x1) * 0.45);
      let cp1x = x1 + dx;
      let cp1y = y1;
      let cp2x = x2 - dx;
      let cp2y = y2;

      if (edge.edgeKind === 'asset_transfer') {
        const arcOffset = 42 + transferLaneIdx * 28;
        transferLaneIdx++;
        const arcY = Number.isFinite(minObstacleY)
          ? Math.max(24, minObstacleY - arcOffset)
          : Math.min(y1, y2) - arcOffset;
        cp1x = x1 + Math.max(40, (x2 - x1) * 0.3);
        cp2x = x2 - Math.max(40, (x2 - x1) * 0.3);
        cp1y = arcY;
        cp2y = arcY;
      } else if (edge.edgeKind === 'media_delivery') {
        const arcOffset = 38 + mediaDeliveryLaneIdx * 28;
        mediaDeliveryLaneIdx++;
        const arcY = Number.isFinite(maxObstacleY)
          ? maxObstacleY + arcOffset
          : Math.max(y1, y2) + arcOffset;
        cp1x = x1 + Math.max(40, (x2 - x1) * 0.32);
        cp2x = x2 - Math.max(40, (x2 - x1) * 0.32);
        cp1y = arcY;
        cp2y = arcY;
      }

      const d = `M ${x1} ${y1} C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${x2} ${y2}`;

      const isTargetExecuting =
        !isReadOnly &&
        (c2.classList.contains('running') ||
          c2.classList.contains('is-parallel-running') ||
          c2.classList.contains('is-executing'));
      const isTargetPending =
        !isReadOnly &&
        (c2.classList.contains('is-pending') || c2.classList.contains('is-waiting-resource'));
      const isTargetCompleted =
        c2.classList.contains('completed') || c2.classList.contains('cached');
      const isTargetGhost = c2.classList.contains('is-ghost-card');

      let groupClass = 'dag-edge-group';
      let markerId = `${mp}-default`;
      if (edge.edgeKind === 'asset_transfer') {
        groupClass += ' is-transfer';
        markerId = `${mp}-transfer`;
      } else if (edge.edgeKind === 'media_delivery') {
        groupClass += ' is-media-delivery';
        markerId = `${mp}-media`;
      } else if (edge.state === 'control_only') {
        groupClass += ' is-control-only';
      }
      if (isTargetExecuting) {
        groupClass += ' is-executing';
        if (edge.edgeKind === 'dependency' || edge.edgeKind === 'delivery') {
          markerId = `${mp}-executing`;
        }
      } else if (isTargetPending) {
        groupClass += ' is-pending';
      } else if (isTargetCompleted) {
        groupClass += ' is-completed';
        if (edge.edgeKind === 'dependency' || edge.edgeKind === 'delivery') {
          markerId = `${mp}-completed`;
        }
      }
      if (surface.openEdgeKey === edge.edgeKey) {
        groupClass += ' is-highlighted';
      }

      const safeKeyAttr = escapeHtml(edge.edgeKey);
      if (isTargetGhost) {
        paths += `
          <g class="${groupClass}" data-edge-key="${safeKeyAttr}">
            <path class="dag-edge-ghost" d="${d}" />
          </g>
        `;
      } else {
        paths += `
          <g class="${groupClass}" data-edge-key="${safeKeyAttr}">
            <path class="dag-edge-base" d="${d}" marker-end="url(#${markerId})" />
            <path class="dag-edge-flow" d="${d}" />
          </g>
        `;
      }

      const summary = formatEdgeLabelSummary(edge, { locale, compact: false });
      const compactSummary = formatEdgeLabelSummary(edge, { locale, compact: true });
      if (summary) {
        const estimatePillWidth = (str, cap) => {
          let units = 0;
          for (const ch of String(str || '')) {
            const cp = ch.codePointAt(0) || 0;
            if (cp === 0xfe0f || cp === 0x200d) continue;
            units += cp > 255 ? 11.5 : 6.8;
          }
          return Math.min(cap, Math.max(50, Math.ceil(units + 20)));
        };
        const estWidth = estimatePillWidth(summary.text, 148);
        const estCompactW = estimatePillWidth(compactSummary?.text || summary.text, 96);
        renderedEdgeRecords.push({
          edge,
          summary,
          compactSummary: compactSummary || summary,
          geom: {
            edgeKey: edge.edgeKey,
            sourceKey: edge.sourceKey,
            x1,
            y1,
            cp1x,
            cp1y,
            cp2x,
            cp2y,
            x2,
            y2,
            pillWidth: estWidth,
            compactWidth: estCompactW,
            pillHeight: 26,
            isCrossEdge: edge.edgeKind === 'asset_transfer' || edge.edgeKind === 'media_delivery'
          }
        });
      }
    }

    const activeIntentForBranch = isReadOnly
      ? (surface.options?.intentState || null)
      : window.currentRoundIntentState;
    if (activeIntentForBranch === 'REBIND_ROOT' && originAnchor && visibleWorkCards.length > 0) {
      const r0 = originAnchor.getBoundingClientRect();
      const targetCard = visibleWorkCards[0];
      const rt = targetCard.getBoundingClientRect();
      const bx1 = r0.right - svgRect.left;
      const by1 = r0.top + r0.height * 0.75 - svgRect.top;
      const bx2 = rt.left - svgRect.left;
      const by2 = rt.top + rt.height * 0.75 - svgRect.top;
      const bdx = Math.max(40, (bx2 - bx1) * 0.5);
      const bd = `M ${bx1} ${by1} C ${bx1 + bdx} ${by1 + 25}, ${bx2 - bdx} ${by2 + 25}, ${bx2} ${by2}`;
      paths += `
        <g class="dag-edge-group">
          <path class="dag-branch-edge" d="${bd}" />
        </g>
      `;
    }

    svg.innerHTML = paths;

    surface.edgeMap = new Map();
    if (labelsLayer) {
      let focusedPillKey = null;
      let focusedPopoverRole = null;
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl) {
        if (typeof labelsLayer.contains === 'function' && labelsLayer.contains(activeEl)) {
          focusedPillKey = activeEl.getAttribute?.('data-edge-key') || null;
        } else {
          const popoverEl = document.getElementById(surface.popoverId);
          if (popoverEl && typeof popoverEl.contains === 'function' && popoverEl.contains(activeEl)) {
            focusedPopoverRole = activeEl.getAttribute?.('data-popover-focus-role') || null;
          }
        }
      }

      labelsLayer.setAttribute('aria-label', t('dag.edge.labels_aria'));
      const placements = computeEdgeLabelPlacement(
        renderedEdgeRecords.map((rec) => rec.geom),
        obstacleRects,
        {
          width: canvasW || svgRect.width,
          height: canvasH || svgRect.height
        }
      );
      const placementByKey = new Map(placements.map((pItem) => [pItem.edgeKey, pItem]));
      const pillNodes = [];
      let newOpenAnchor = null;
      let newFocusedAnchor = null;

      for (const rec of renderedEdgeRecords) {
        const edge = rec.edge;
        surface.edgeMap.set(edge.edgeKey, edge);
        const pos = placementByKey.get(edge.edgeKey);
        if (!pos) continue;
        const activeSummary = pos.compact ? rec.compactSummary : rec.summary;
        const fullTooltip = formatEdgeTooltipSummary(edge, { locale }) || rec.summary.text;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `dag-edge-pill tone-${activeSummary.tone}${pos.compact ? ' is-compact' : ''}${surface.openEdgeKey === edge.edgeKey ? ' is-active' : ''}`;
        btn.style.left = `${pos.x}px`;
        btn.style.top = `${pos.y}px`;
        btn.setAttribute('data-edge-key', edge.edgeKey);
        btn.setAttribute('data-edge-kind', edge.edgeKind);
        btn.setAttribute('data-edge-state', edge.state);
        btn.setAttribute('aria-expanded', surface.openEdgeKey === edge.edgeKey ? 'true' : 'false');
        btn.setAttribute('aria-controls', surface.popoverId);
        btn.setAttribute('aria-label', fullTooltip);
        btn.setAttribute('title', fullTooltip);
        if (activeSummary.tag) {
          const caption = document.createElement('span');
          caption.className = 'dag-edge-caption';
          caption.textContent = activeSummary.caption;
          const tag = document.createElement('span');
          tag.className = 'dag-edge-asset-id';
          tag.textContent = activeSummary.tag;
          btn.append(caption, tag);
        } else {
          btn.textContent = activeSummary.text;
        }

        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          clearDagEdgeHoverTimersForSurface(surface);
          if (surface.openEdgeKey === edge.edgeKey && surface.openEdgeMode === 'pinned') {
            closeDagEdgePopoverForSurface(surface, false);
          } else {
            openDagEdgePopoverForSurface(surface, edge, btn, { mode: 'pinned' });
          }
        });
        btn.addEventListener('mouseenter', () => {
          highlightDagEdgeForSurface(surface, edge.edgeKey, true);
          clearDagEdgeHoverTimersForSurface(surface);
          if (surface.openEdgeMode === 'pinned' || (!isReadOnly && isNodeInspectorOpen())) return;
          if (surface.openEdgeKey === edge.edgeKey && surface.openEdgeMode === 'preview') return;
          surface.hoverOpenTimer = setTimeout(() => {
            if (surface.openEdgeMode === 'pinned' || (!isReadOnly && isNodeInspectorOpen())) return;
            openDagEdgePopoverForSurface(surface, edge, btn, { mode: 'preview' });
          }, 150);
        });
        btn.addEventListener('mouseleave', () => {
          if (surface.openEdgeKey !== edge.edgeKey) highlightDagEdgeForSurface(surface, edge.edgeKey, false);
          clearDagEdgeHoverTimersForSurface(surface);
          if (surface.openEdgeMode === 'preview' && surface.openEdgeKey === edge.edgeKey) {
            surface.hoverCloseTimer = setTimeout(() => {
              if (surface.openEdgeMode === 'preview' && surface.openEdgeKey === edge.edgeKey) {
                closeDagEdgePopoverForSurface(surface, false);
              }
            }, 220);
          }
        });
        btn.addEventListener('focus', () => {
          highlightDagEdgeForSurface(surface, edge.edgeKey, true);
          if (surface.isRestoringEdgeFocus || surface.openEdgeMode === 'pinned' || (!isReadOnly && isNodeInspectorOpen())) return;
          openDagEdgePopoverForSurface(surface, edge, btn, { mode: 'preview' });
        });
        btn.addEventListener('blur', (ev) => {
          if (surface.openEdgeKey !== edge.edgeKey) highlightDagEdgeForSurface(surface, edge.edgeKey, false);
          if (surface.openEdgeMode === 'preview' && surface.openEdgeKey === edge.edgeKey) {
            const popoverEl = document.getElementById(surface.popoverId);
            const next = ev.relatedTarget;
            if (next && popoverEl && typeof popoverEl.contains === 'function' && popoverEl.contains(next)) {
              return;
            }
            closeDagEdgePopoverForSurface(surface, false);
          }
        });

        if (surface.openEdgeKey === edge.edgeKey) {
          newOpenAnchor = btn;
        }
        if (focusedPillKey && focusedPillKey === edge.edgeKey) {
          newFocusedAnchor = btn;
        }
        pillNodes.push(btn);
      }

      if (typeof labelsLayer.replaceChildren === 'function') {
        labelsLayer.replaceChildren(...pillNodes);
      } else {
        labelsLayer.innerHTML = '';
        for (const pNode of pillNodes) {
          labelsLayer.appendChild(pNode);
        }
      }

      if (surface.openEdgeKey) {
        const refreshedEdge = surface.edgeMap.get(surface.openEdgeKey);
        if (refreshedEdge && newOpenAnchor) {
          openDagEdgePopoverForSurface(surface, refreshedEdge, newOpenAnchor, {
            mode: surface.openEdgeMode || 'pinned',
            preserveFocusRole: focusedPopoverRole
          });
        } else {
          closeDagEdgePopoverForSurface(surface, false);
        }
      }

      if (newFocusedAnchor && typeof newFocusedAnchor.focus === 'function') {
        surface.isRestoringEdgeFocus = true;
        try {
          newFocusedAnchor.focus({ preventScroll: true });
        } catch {
          newFocusedAnchor.focus();
        } finally {
          surface.isRestoringEdgeFocus = false;
        }
      }
    }

    if (assetInspectorState.highlightActive && assetInspectorState.assetId) {
      applyAssetHighlightToSurface(surface, assetInspectorState.assetId);
      if (assetInspectorState.mode === 'asset') {
        refreshAssetDetailDrawerIfOpen({ gentle: true });
      }
    } else if (surface.readOnly && assetInspectorState.mode === 'history_node' && assetInspectorState.focusedHistoryNodeId) {
      applyHistoryNodeFocus(assetInspectorState.focusedHistoryNodeId);
    }
  }

  // Only one copy per run is rendered in the stream. Keep conflict inspection
  // separate so it cannot select a different copy or feed the next turn.
  function inspectConflictMessage(candidate, assetId) {
    const dialog = document.createElement('dialog');
    dialog.className = 'history-copy-dialog';
    const title = document.createElement('h3');
    const label = candidate.isConflictLocal ? 'rev_conflict_local' : 'rev_conflict_cloud';
    title.textContent = 'v' + candidate.revision + ' · ' + t('workspace.history_dag.' + label);
    dialog.setAttribute('aria-label', title.textContent);
    const body = document.createElement('pre');
    body.textContent = [candidate.round.userPrompt, candidate.round.assistantOutput]
      .filter(Boolean).join('\n\n') || t('workspace.history_dag.message_not_loaded');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'history-dag-action-btn';
    close.textContent = t('ui.close');
    close.onclick = () => dialog.close();
    dialog.append(title, body);
    if (assetId) {
      const note = document.createElement('p');
      note.textContent = t('ui.message_only');
      dialog.appendChild(note);
    }
    dialog.appendChild(close);
    dialog.onclose = () => dialog.remove();
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  async function locateCommitMessageInStream(commitRow, selectedRound = null, options = {}) {
    const commitId = commitRow?.commitId || commitRow?.commit_id || '';
    const explicitSelection = !!options?.explicitSelection;
    const explicitRunId = explicitSelection && selectedRound?.runId ? selectedRound.runId : '';
    const explicitLegacyKey = explicitSelection && !explicitRunId && selectedRound?.historyLegacyKey;
    const messagesFlow = document.getElementById('messages-flow');
    if (!messagesFlow || (!commitId && !explicitRunId)) return false;

    const reqSeq = ++_locateMessageRequestSeq;
    const accountId = window.historyAccountId;
    const sessionId = window.chatSessionId;
    const isStillValid = () =>
      reqSeq === _locateMessageRequestSeq &&
      accountId === window.historyAccountId &&
      sessionId === window.chatSessionId;

    const esc = (val) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(val)
      : String(val).replace(/"/g, '\\"'));

    const findAssistantRowByRunId = (rid) => {
      if (!rid) return null;
      return messagesFlow.querySelector(`.chat-msg-row.assistant[data-run-id="${esc(rid)}"]:not([data-legacy-position])`);
    };

    const highlightTarget = (targetEl) => {
      if (!targetEl || !isStillValid()) return false;
      if (typeof window !== 'undefined' && window.innerWidth <= 1024) {
        const tabStream = document.getElementById('tab-btn-stream');
        if (tabStream && !tabStream.classList.contains('active')) {
          tabStream.click();
        }
      }
      messagesFlow.querySelectorAll('.is-asset-located-flash').forEach(el => {
        el.classList.remove('is-asset-located-flash');
      });
      const card = options.assetId
        ? findMessageAssetCard(messagesFlow, targetEl, options.assetId, options.preferUser)
        : null;
      const scrollTarget = card || targetEl;
      if (card) {
        card.classList.add('is-asset-located-flash');
        if (_locatedAssetFlashTimer) clearTimeout(_locatedAssetFlashTimer);
        _locatedAssetFlashTimer = setTimeout(() => {
          card.classList.remove('is-asset-located-flash');
          _locatedAssetFlashTimer = null;
        }, 1800);
      }
      if (typeof scrollTarget.scrollIntoView === 'function') {
        try {
          scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch {
          scrollTarget.scrollIntoView();
        }
      }
      messagesFlow.querySelectorAll('.chat-msg-row.is-located-flash').forEach(el => {
        el.classList.remove('is-located-flash');
      });
      targetEl.classList.add('is-located-flash');
      if (_locatedFlashTimer) clearTimeout(_locatedFlashTimer);
      _locatedFlashTimer = setTimeout(() => {
        targetEl.classList.remove('is-located-flash');
        _locatedFlashTimer = null;
      }, 1800);
      return true;
    };

    let cache = (accountId && sessionId) ? getOrCreateSessionHistoryCache(accountId, sessionId) : null;
    if (cache && accountId && sessionId) {
      const pending = readPendingHistoryRuns(accountId, sessionId);
      if (pending.length > 0) {
        _sessionHistoryCache = mergeRoundsIntoHistoryCache(cache, { pendingEntries: pending });
        cache = _sessionHistoryCache;
      }
    }

    const resolved = cache && resolveCommitHistoryRuns(commitRow, cache);
    const variant = options.candidateKey
      ? resolved?.candidates.find(c => c.key === options.candidateKey)
      : explicitRunId ? resolved?.candidates.find(c => c.runId === explicitRunId) : resolved?.defaultRun;
    if (variant?.isConflictLocal || variant?.isConflictCloud) {
      inspectConflictMessage(variant, options.assetId);
      return true;
    }
    if (options.candidateKey && !variant) {
      localToast(t('workspace.history_dag.message_not_loaded'), 'info');
      return false;
    }
    const rawTargetRev = Number(commitRow?.revision);
    const targetRevision = Number.isFinite(rawTargetRev) && rawTargetRev > 0 ? Math.floor(rawTargetRev) : 1;

    const findTarget = () => {
      if (explicitRunId) return findAssistantRowByRunId(explicitRunId);
      const resolution = cache ? resolveCommitHistoryRuns(commitRow, cache) : null;
      const matched = resolution?.defaultRun;
      if (!explicitLegacyKey && matched?.runId) return findAssistantRowByRunId(matched.runId);

      const rows = Array.from(messagesFlow.querySelectorAll(
        `.chat-msg-row.assistant[data-base-run-id="${esc(commitId)}"]`
      ));
      if (explicitLegacyKey) {
        return rows.find(el => el.dataset.legacyPosition === explicitLegacyKey);
      }
      const successful = rows.filter(el => el.dataset.failed !== '1' &&
        (Number(el.dataset.revision) === targetRevision ||
          (!el.dataset.revision && targetRevision === 1 && el.dataset.runId === commitId)));
      const identified = successful.filter(el => el.dataset.legacyPosition === undefined && el.dataset.runId);
      if (identified.length === 1) return identified[0];
      if (cache && cache.nextBefore !== null) return null;
      // A filtered DOM can contain only one of several legacy copies in the cache.
      if (successful.length === 1 && (!resolution?.hasAnyRun || matched)) return successful[0];
      return null;
    };

    let target = findTarget();
    if (target) return highlightTarget(target);
    const hasCachedTarget = () => {
      if (!cache) return false;
      if (explicitRunId) return cache.rounds.some(r => r.runId === explicitRunId);
      if (explicitLegacyKey) return cache.rounds.some(r =>
        r.baseRunId === commitId && r.historyLegacyKey === explicitLegacyKey);
      return Boolean(resolveCommitHistoryRuns(commitRow, cache).defaultRun);
    };
    if (hasCachedTarget()) {
      syncHistoryStreamFromCache({ accountId, sessionId, preserveScroll: true });
      target = findTarget();
      if (target) return highlightTarget(target);
    }

    if (cache && cache.nextBefore !== null) {
      if (window.isWorkflowExecuting) {
        localToast(t('workspace.history_dag.pagination_paused'), 'info');
        return false;
      }
      let pagesFetched = 0;
      try {
        while (pagesFetched < 8 && isStillValid() && !window.isWorkflowExecuting) {
          const current = getOrCreateSessionHistoryCache(accountId, sessionId);
          if (!current || current.nextBefore === null) break;
          const cursor = current.nextBefore === false ? null : current.nextBefore;
          const page = await fetchHistoryPage(accountId, sessionId, cursor);
          if (!isStillValid() || window.isWorkflowExecuting) return false;
          cache = mergeFetchedHistoryPage(accountId, sessionId, cursor, page);
          pagesFetched++;
          if (hasCachedTarget()) break;
        }
      } catch {
        if (!isStillValid()) return false;
        localToast(t('ui.page_error'), 'warning');
        return false;
      }
      if (!isStillValid()) return false;
      if (pagesFetched > 0) {
        syncHistoryStreamFromCache({ accountId, sessionId, preserveScroll: true });
        target = findTarget();
        if (target) return highlightTarget(target);
      }
    }

    if (!isStillValid()) return false;
    if (!explicitSelection && commitId && targetRevision === 1) {
      const legacyExact = findAssistantRowByRunId(commitId);
      if (legacyExact && legacyExact.dataset.failed !== '1' && Number(legacyExact.dataset.revision || 1) === 1) {
        return highlightTarget(legacyExact);
      }
      const anyAssistantForCommit = messagesFlow.querySelectorAll(`.chat-msg-row.assistant[data-base-run-id="${esc(commitId)}"]`);
      if (anyAssistantForCommit.length === 0) {
        const legacyUser =
          messagesFlow.querySelector(`.chat-msg-row.user[data-base-run-id="${esc(commitId)}"]`) ||
          document.getElementById('user-row-' + commitId);
        if (legacyUser) return highlightTarget(legacyUser);
      }
    }

    localToast(t('workspace.history_dag.message_not_loaded'), 'info');
    return false;
  }

  function buildHistoryGeneratedAssetsForCandidate(commitRow, candidate) {
    const vault = window.gitState?.assetVault || {};
    const round = candidate?.round || null;
    const ids = new Set();
    const savedMedia = round?.generatedAssetIds || round?.generatedImageIds;
    if (Array.isArray(savedMedia)) {
      for (const id of savedMedia) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
    if (Array.isArray(round?.nodes)) {
      for (const n of round.nodes) {
        if (!Array.isArray(n?.actual_outputs)) continue;
        for (const out of n.actual_outputs) {
          if (out?.asset_id) ids.add(out.asset_id);
        }
      }
    }
    if (
      ids.size === 0 &&
      candidate &&
      !candidate.failed &&
      Number(candidate.revision || 1) === Number(commitRow?.revision || 1) &&
      !Array.isArray(savedMedia) &&
      Array.isArray(commitRow?.generatedAssets)
    ) {
      for (const a of commitRow.generatedAssets) {
        if (a?.assetId) ids.add(a.assetId);
      }
    }
    const result = [];
    for (const aid of ids) {
      const meta = vault[aid] || {};
      result.push({
        assetId: aid,
        id: aid,
        runId: candidate?.runId || '',
        filename: meta.filename || meta.name || aid,
        name: meta.filename || meta.name || aid,
        modality: meta.modality || 'image',
        r2Key: meta.r2Key || meta.r2_key || '',
        previewUrl: meta.previewUrl || '',
        assetStatus: candidate?.failed ? 'staging' : 'committed'
      });
    }
    return result;
  }

  function renderHistoryDagView(commitRow, resolution) {
    const titleEl = document.getElementById('history-dag-title');
    const metaEl = document.getElementById('history-dag-meta');
    const revisionsEl = document.getElementById('history-dag-revisions');
    const noticeEl = document.getElementById('history-dag-notice');
    const canvasEl = document.getElementById('history-dag-canvas-container');
    const emptyEl = document.getElementById('history-dag-empty');
    const locateCurrentBtn = document.getElementById('history-dag-locate-current');
    if (!titleEl || !canvasEl || !emptyEl) return;

    const candidates = Array.isArray(resolution?.candidates) ? resolution.candidates : [];
    let selectedCandidate = null;
    if (historyDagPreviewState.selectedCandidateKey) {
      selectedCandidate =
        candidates.find(c => c.key === historyDagPreviewState.selectedCandidateKey) || null;
    }
    if (!selectedCandidate && resolution?.defaultRun) {
      selectedCandidate = resolution.defaultRun;
      historyDagPreviewState.selectedCandidateKey = selectedCandidate.key;
    }

    const displayRev = selectedCandidate ? selectedCandidate.revision : (resolution?.targetRevision || commitRow?.revision || 1);
    titleEl.textContent =
      commitRow?.roundIndex !== null && commitRow?.roundIndex !== undefined
        ? t('workspace.history_dag.title_round', { round: commitRow.roundIndex, revision: displayRev })
        : t('workspace.history_dag.title_rev_only', { revision: displayRev });

    if (locateCurrentBtn) {
      locateCurrentBtn.disabled = !workspaceView.getCurrentCommitRow();
    }

    if (metaEl) {
      metaEl.replaceChildren();
      const addPill = (text) => {
        if (!text) return;
        const span = document.createElement('span');
        span.className = 'history-dag-meta-pill';
        span.textContent = text;
        metaEl.appendChild(span);
      };
      addPill(commitRow?.branchTopic || commitRow?.branchId || '');
      if (commitRow?.intentOp) {
        addPill(getCompactIntentName(commitRow.intentOp));
      }
      const tpl = selectedCandidate?.round?.template;
      if (tpl) {
        const tplName = getLocale() === 'en' ? (tpl.name_en || tpl.name_zh || tpl.template_id) : (tpl.name_zh || tpl.name_en || tpl.template_id);
        addPill(tplName);
      }
      if (commitRow?.commitId) {
        addPill(`#${commitRow.commitId.slice(0, 8)}`);
      }
    }

    if (revisionsEl) {
      revisionsEl.replaceChildren();
      const showRevBar =
        candidates.length > 1 ||
        candidates.some(c => c.failed || c.isConflictLocal || c.isConflictCloud) ||
        (resolution?.missingExactRevision && candidates.length > 0);
      revisionsEl.hidden = !showRevBar;
      if (showRevBar) {
        const lbl = document.createElement('span');
        lbl.className = 'history-dag-rev-label';
        lbl.textContent = t('workspace.history_dag.revisions_label');
        revisionsEl.appendChild(lbl);

        for (const cand of candidates) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'history-dag-rev-btn';
          btn.dataset.candidateKey = cand.key;
          btn.dataset.runId = cand.runId;
          btn.dataset.revision = String(cand.revision);
          const isSelected = Boolean(selectedCandidate && selectedCandidate.key === cand.key);
          if (isSelected) btn.classList.add('is-active');
          if (cand.failed) btn.classList.add('is-failed');
          if (cand.isConflictLocal || cand.isConflictCloud) btn.classList.add('is-conflict');
          btn.setAttribute('aria-pressed', String(isSelected));

          const parts = [t('workspace.history_dag.rev_pill', { revision: cand.revision })];
          if (cand === resolution?.exactMatch) parts.push(t('workspace.history_dag.rev_latest'));
          if (cand.failed) parts.push(t('workspace.history_dag.rev_failed'));
          if (cand.isConflictLocal) parts.push(t('workspace.history_dag.rev_conflict_local'));
          else if (cand.isConflictCloud) parts.push(t('workspace.history_dag.rev_conflict_cloud'));
          btn.textContent = parts.join(' · ');

          btn.onclick = () => {
            _locateMessageRequestSeq++;
            historyDagPreviewState.selectedCandidateKey = cand.key;
            renderHistoryDagView(commitRow, resolution);
          };
          revisionsEl.appendChild(btn);
        }
      }
    }

    if (noticeEl) {
      noticeEl.replaceChildren();
      const notices = [];
      let isInfoOnly = false;
      if (historyDagPreviewState.loading) {
        notices.push(t('workspace.history_dag.loading'));
        isInfoOnly = true;
      } else {
        if (historyDagPreviewState.paginationPaused) {
          notices.push(t('workspace.history_dag.pagination_paused'));
        }
        if (historyDagPreviewState.pageError && resolution?.missingExactRevision) {
          notices.push(t('ui.page_error'));
        } else if (resolution?.missingExactRevision && !historyDagPreviewState.paginationPaused) {
          notices.push(
            t(_sessionHistoryCache?.nextBefore != null ? 'ui.rev_pending' : 'workspace.history_dag.missing_exact_rev', {
              revision: resolution?.targetRevision || commitRow?.revision || 1
            })
          );
        }
        if (selectedCandidate?.failed) {
          notices.push(t('workspace.history_dag.failed_notice'));
        }
        if (selectedCandidate?.isConflictLocal || selectedCandidate?.isConflictCloud) {
          notices.push(t('workspace.history_dag.conflict_notice'));
        }
        if (selectedCandidate?.displayDetailsIncomplete) {
          notices.push(t('workspace.history_dag.incomplete_details'));
        }
      }
      noticeEl.hidden = notices.length === 0;
      noticeEl.classList.toggle('is-info', isInfoOnly);
      if (notices.length > 0) {
        const textSpan = document.createElement('span');
        textSpan.textContent = notices.join(' ');
        noticeEl.appendChild(textSpan);

        const canLoadMore =
          !historyDagPreviewState.loading &&
          !window.isWorkflowExecuting &&
          resolution?.missingExactRevision &&
          _sessionHistoryCache &&
          _sessionHistoryCache.nextBefore !== null;
        if (canLoadMore) {
          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'history-dag-action-btn';
          moreBtn.textContent = t(historyDagPreviewState.pageError ? 'ui.retry_load' : 'workspace.history_dag.load_more');
          moreBtn.onclick = () => {
            void loadMoreHistoryPagesForPreview(commitRow, _historyDagRequestSeq);
          };
          noticeEl.appendChild(moreBtn);
        }
      }
    }

    if (selectedCandidate && selectedCandidate.hasNodes) {
      canvasEl.hidden = false;
      emptyEl.hidden = true;
      emptyEl.replaceChildren();

      const round = selectedCandidate.round;
      historyDagSurface.commitId = commitRow?.commitId || null;
      historyDagSurface.activeRunId = selectedCandidate.runId || '';
      historyDagSurface.generatedAssets = buildHistoryGeneratedAssetsForCandidate(commitRow, selectedCandidate);
      historyDagSurface.evidenceGroupCollapsed = false;
      historyDagSurface.stackExpanded = false;

      const nodesCopy = Array.isArray(round.nodes) ? round.nodes : [];
      renderDagNodesForSurface(historyDagSurface, nodesCopy, {
        prompt: round.userPrompt || commitRow?.prompt || '',
        assets: Array.isArray(round.assets) ? round.assets : [],
        intentState: round.intentState || commitRow?.intentOp || null,
        isFirewall: nodesCopy.some(n => n?.role_id === 'role_edge_firewall' || n?.status === 'blocked'),
        isUnreachable: nodesCopy.some(n => n?.role_id === 'role_unreachable' || n?.status === 'unreachable'),
        isFailed: Boolean(selectedCandidate.failed),
        isHistory: true
      });
    } else {
      closeDagEdgePopoverForSurface(historyDagSurface, false);
      historyDagSurface.nodes = [];
      historyDagSurface.edgeMap = new Map();
      historyDagSurface.commitId = commitRow?.commitId || null;
      historyDagSurface.activeRunId = selectedCandidate?.runId || '';
      const histNodes = document.getElementById(historyDagSurface.nodesId);
      if (histNodes) histNodes.replaceChildren();
      const histSvg = document.getElementById(historyDagSurface.svgId);
      if (histSvg) histSvg.replaceChildren();
      const histLabels = document.getElementById(historyDagSurface.labelsId);
      if (histLabels) histLabels.replaceChildren();

      canvasEl.hidden = true;
      emptyEl.hidden = false;
      emptyEl.replaceChildren();

      const msgP = document.createElement('p');
      if (selectedCandidate && !selectedCandidate.hasNodes) {
        msgP.textContent = t('workspace.history_dag.summary_only');
      } else if (!resolution?.missingExactRevision && !historyDagPreviewState.loading) {
        msgP.textContent = t('workspace.history_dag.unavailable');
      }
      if (msgP.textContent) emptyEl.appendChild(msgP);

      const summaryText = selectedCandidate?.round?.assistantOutput || commitRow?.outputSummary || '';
      const promptPreview = selectedCandidate?.round?.userPrompt || commitRow?.prompt || '';
      if (promptPreview || summaryText) {
        const box = document.createElement('div');
        box.className = 'history-dag-empty-summary';
        const lines = [];
        if (promptPreview) lines.push(`${t('workspace.tree.prompt_label')}: ${promptPreview}`);
        if (summaryText) lines.push(`${t('workspace.tree.summary_label')}: ${summaryText.slice(0, 600)}`);
        box.textContent = lines.join('\n\n');
        emptyEl.appendChild(box);
      }
    }
  }

  async function loadMoreHistoryPagesForPreview(commitRow, reqSeq, maxPages = 8) {
    const accountId = window.historyAccountId;
    const sessionId = window.chatSessionId;
    if (!accountId || !sessionId || !commitRow?.commitId) return;
    const isStillValid = () =>
      reqSeq === _historyDagRequestSeq &&
      accountId === window.historyAccountId &&
      sessionId === window.chatSessionId &&
      workspaceView.getViewMode() === 'history_dag' &&
      !window.isWorkflowExecuting;

    if (!isStillValid()) {
      if (window.isWorkflowExecuting && reqSeq === _historyDagRequestSeq) {
        historyDagPreviewState.paginationPaused = true;
        renderHistoryDagView(commitRow, historyDagPreviewState.lastResolution);
      }
      return;
    }

    const cache = getOrCreateSessionHistoryCache(accountId, sessionId);
    if (!cache || cache.nextBefore === null) return;

    historyDagPreviewState.loading = true;
    historyDagPreviewState.paginationPaused = false;
    historyDagPreviewState.pageError = false;
    renderHistoryDagView(commitRow, historyDagPreviewState.lastResolution);

    let pagesFetched = 0;
    try {
      while (pagesFetched < maxPages && isStillValid()) {
        const currentCache = getOrCreateSessionHistoryCache(accountId, sessionId);
        if (!currentCache || currentCache.nextBefore === null) break;
        const cursor = currentCache.nextBefore === false ? null : currentCache.nextBefore;
        const page = await fetchHistoryPage(accountId, sessionId, cursor);
        if (!isStillValid()) return;
        mergeFetchedHistoryPage(accountId, sessionId, cursor, page);
        pagesFetched++;
        const updatedRes = resolveCommitHistoryRuns(commitRow, _sessionHistoryCache);
        historyDagPreviewState.lastResolution = updatedRes;
        if (!updatedRes.missingExactRevision || _sessionHistoryCache.nextBefore === null) {
          break;
        }
      }
    } catch {
      if (!isStillValid()) return;
      historyDagPreviewState.pageError = true;
    } finally {
      if (
        reqSeq === _historyDagRequestSeq &&
        accountId === window.historyAccountId &&
        sessionId === window.chatSessionId &&
        workspaceView.getViewMode() === 'history_dag'
      ) {
        historyDagPreviewState.loading = false;
        if (window.isWorkflowExecuting) {
          historyDagPreviewState.paginationPaused = true;
        }
        const finalRes = resolveCommitHistoryRuns(commitRow, _sessionHistoryCache);
        historyDagPreviewState.lastResolution = finalRes;
        if (pagesFetched > 0 && !window.isWorkflowExecuting && _historyStreamState?.container?.isConnected) {
          syncHistoryStreamFromCache({ accountId, sessionId, preserveScroll: true });
        }
        renderHistoryDagView(commitRow, finalRes);
      }
    }
  }

  async function openCommitHistoryDag(
    commitRow,
    { preferCandidateKey = null, preferRunId = null, autoLoadPages = true, highlightAssetId = null } = {}
  ) {
    if (!commitRow || !commitRow.commitId) return;
    const accountId = window.historyAccountId;
    const sessionId = window.chatSessionId;
    if (!accountId || !sessionId) return;

    const reqSeq = ++_historyDagRequestSeq;
    _locateMessageRequestSeq++;
    historyDagPreviewState.commitId = commitRow.commitId;
    historyDagPreviewState.selectedCandidateKey = preferCandidateKey;
    historyDagPreviewState.pageError = false;
    historyDagPreviewState.loading = false;
    historyDagPreviewState.paginationPaused = false;

    const cache = getOrCreateSessionHistoryCache(accountId, sessionId);
    const pending = readPendingHistoryRuns(accountId, sessionId);
    if (pending.length > 0 && cache) {
      _sessionHistoryCache = mergeRoundsIntoHistoryCache(cache, { pendingEntries: pending });
    }

    const resolution = resolveCommitHistoryRuns(commitRow, _sessionHistoryCache);
    if (!historyDagPreviewState.selectedCandidateKey && preferRunId && Array.isArray(resolution?.candidates)) {
      const byRun = resolution.candidates.find(c => c.runId === preferRunId);
      if (byRun) historyDagPreviewState.selectedCandidateKey = byRun.key;
    }
    historyDagPreviewState.lastResolution = resolution;
    workspaceView.showHistoryDag(true);
    for (const id of ['history-dag-back-tree', 'history-dag-locate-current']) {
      const button = document.getElementById(id);
      if (button) button.hidden = !workspaceView.isSwitcherVisible();
    }

    if (highlightAssetId) {
      assetInspectorState.assetId = highlightAssetId;
      assetInspectorState.highlightActive = true;
      assetInspectorState.mode = 'asset';
    }

    if (autoLoadPages && resolution.missingExactRevision) {
      if (window.isWorkflowExecuting) {
        historyDagPreviewState.paginationPaused = true;
        renderHistoryDagView(commitRow, resolution);
        if (highlightAssetId) {
          applyAssetHighlightToSurface(historyDagSurface, highlightAssetId);
          renderAssetDetailDrawer();
        }
        return;
      }
      if (_sessionHistoryCache && _sessionHistoryCache.nextBefore !== null) {
        renderHistoryDagView(commitRow, resolution);
        await loadMoreHistoryPagesForPreview(commitRow, reqSeq);
        if (highlightAssetId && reqSeq === _historyDagRequestSeq && workspaceView.getViewMode() === 'history_dag') {
          applyAssetHighlightToSurface(historyDagSurface, highlightAssetId);
          renderAssetDetailDrawer();
        }
        return;
      }
    }

    renderHistoryDagView(commitRow, resolution);
    if (highlightAssetId) {
      applyAssetHighlightToSurface(historyDagSurface, highlightAssetId);
      renderAssetDetailDrawer();
    }
  }

  // =========================================================================
  // Read-only asset detail drawer and cross-view navigation
  // =========================================================================
  const assetInspectorState = {
    mode: null, // 'asset' | 'history_node' | null
    assetId: null,
    highlightActive: false,
    focusedHistoryNodeId: null,
    focusedCommitId: null,
    focusedRunId: null,
    previewLoaded: false,
    textExpanded: false,
    lastTriggerEl: null
  };
  let _locatedAssetFlashTimer = null;

  function getCurrentAssetCatalog() {
    const mediaByRun = _historyStreamState?.accountId === window.historyAccountId &&
      _historyStreamState?.sessionId === window.chatSessionId
      ? _historyStreamState?.snapshot?.history_generated_asset_ids_by_run
      : null;
    return buildSessionAssetCatalog(window.gitState, _sessionHistoryCache, {
      mediaByRun,
      currentRoundAssets: window.currentRoundAssets,
      generatedAssets: window._currentRoundGeneratedAssets,
      activeNodes: activeDagNodes,
      activeRunId: window._activeServerRunId || window._activeDagRunId || ''
    });
  }

  function clearSurfaceAssetHighlight(surface) {
    if (!surface) return;
    const svg = document.getElementById(surface.svgId);
    if (svg) {
      svg.querySelectorAll('.dag-edge-group').forEach((g) => {
        g.classList.remove('is-asset-highlighted', 'is-asset-dimmed');
      });
    }
    const labelsLayer = document.getElementById(surface.labelsId);
    if (labelsLayer) {
      labelsLayer.querySelectorAll('.dag-edge-pill').forEach((btn) => {
        btn.classList.remove('is-asset-highlighted', 'is-asset-dimmed');
      });
    }
    const nodesContainer = document.getElementById(surface.nodesId);
    if (nodesContainer) {
      nodesContainer
        .querySelectorAll('.dag-work-node, .dag-stage-group, .dag-stack-collapse-card, .dag-anchor-pill')
        .forEach((el) => {
          el.classList.remove('is-asset-highlighted', 'is-asset-dimmed', 'is-node-focused');
        });
    }
  }

  function applyAssetHighlightToSurface(surface, assetId) {
    if (!surface) return null;
    if (!assetId || !assetInspectorState.highlightActive) {
      clearSurfaceAssetHighlight(surface);
      return null;
    }
    const hits = computeSurfaceAssetHits(assetId, surface);
    const hasAnyHit = hits.edgeKeys.size > 0 || hits.nodeKeys.size > 0;
    const svg = document.getElementById(surface.svgId);
    if (svg) {
      svg.querySelectorAll('.dag-edge-group').forEach((g) => {
        const key = g.getAttribute('data-edge-key');
        const matched = Boolean(key && hits.edgeKeys.has(key));
        g.classList.toggle('is-asset-highlighted', matched);
        g.classList.toggle('is-asset-dimmed', hasAnyHit && !matched);
      });
    }
    const labelsLayer = document.getElementById(surface.labelsId);
    if (labelsLayer) {
      labelsLayer.querySelectorAll('.dag-edge-pill').forEach((btn) => {
        const key = btn.getAttribute('data-edge-key');
        const matched = Boolean(key && hits.edgeKeys.has(key));
        btn.classList.toggle('is-asset-highlighted', matched);
        btn.classList.toggle('is-asset-dimmed', hasAnyHit && !matched);
      });
    }
    const nodesContainer = document.getElementById(surface.nodesId);
    if (nodesContainer) {
      const p = surface.idPrefix || 'dag';
      nodesContainer
        .querySelectorAll('.dag-work-node, .dag-stage-group, .dag-stack-collapse-card, .dag-anchor-pill')
        .forEach((el) => {
          el.classList.remove('is-node-focused');
          const elId = el.id || '';
          const rawNodeId = el.getAttribute('data-node-id') || '';
          const matched =
            (elId && hits.nodeKeys.has(elId)) ||
            (rawNodeId &&
              (hits.producerNodeIds.has(rawNodeId) ||
                hits.consumerNodeIds.has(rawNodeId) ||
                hits.nodeKeys.has(`${p}-node-${rawNodeId}`)));
          el.classList.toggle('is-asset-highlighted', Boolean(matched));
          el.classList.toggle(
            'is-asset-dimmed',
            hasAnyHit && !matched && (el.classList.contains('dag-work-node') || el.classList.contains('dag-stage-group'))
          );
        });
    }
    return hits;
  }

  function applyHistoryNodeFocus(nodeId) {
    clearSurfaceAssetHighlight(historyDagSurface);
    if (!nodeId) return;
    const nodesContainer = document.getElementById(historyDagSurface.nodesId);
    if (nodesContainer) {
      nodesContainer.querySelectorAll('.dag-work-node').forEach((card) => {
        card.classList.toggle('is-node-focused', card.getAttribute('data-node-id') === nodeId);
      });
    }
    const p = historyDagSurface.idPrefix || 'hist-dag';
    const targetKey = `${p}-node-${nodeId}`;
    const connectedKeys = new Set();
    for (const [edgeKey, edge] of historyDagSurface.edgeMap.entries()) {
      if (
        edge.sourceKey === targetKey ||
        edge.targetKey === targetKey ||
        edge.sourceNodeId === nodeId ||
        edge.targetNodeId === nodeId ||
        (Array.isArray(edge.constituentEdges) &&
          edge.constituentEdges.some((s) => s.sourceNodeId === nodeId || s.targetNodeId === nodeId))
      ) {
        connectedKeys.add(edgeKey);
      }
    }
    const svg = document.getElementById(historyDagSurface.svgId);
    if (svg) {
      svg.querySelectorAll('.dag-edge-group').forEach((g) => {
        const key = g.getAttribute('data-edge-key');
        g.classList.toggle('is-asset-highlighted', Boolean(key && connectedKeys.has(key)));
      });
    }
    const labelsLayer = document.getElementById(historyDagSurface.labelsId);
    if (labelsLayer) {
      labelsLayer.querySelectorAll('.dag-edge-pill').forEach((btn) => {
        const key = btn.getAttribute('data-edge-key');
        btn.classList.toggle('is-asset-highlighted', Boolean(key && connectedKeys.has(key)));
      });
    }
  }

  function applySurfaceAssetHighlightForMode(mode = workspaceView.getViewMode()) {
    if (!assetInspectorState.highlightActive || !assetInspectorState.assetId) {
      clearSurfaceAssetHighlight(liveDagSurface);
      clearSurfaceAssetHighlight(historyDagSurface);
      workspaceView.clearHighlightedAsset();
      return;
    }
    const aid = assetInspectorState.assetId;
    if (mode === 'tree') {
      clearSurfaceAssetHighlight(liveDagSurface);
      clearSurfaceAssetHighlight(historyDagSurface);
      workspaceView.setHighlightedAsset(aid);
    } else if (mode === 'history_dag') {
      clearSurfaceAssetHighlight(liveDagSurface);
      workspaceView.setHighlightedAsset(aid);
      applyAssetHighlightToSurface(historyDagSurface, aid);
    } else {
      clearSurfaceAssetHighlight(historyDagSurface);
      workspaceView.setHighlightedAsset(aid);
      applyAssetHighlightToSurface(liveDagSurface, aid);
    }
  }

  function clearAllAssetHighlights() {
    assetInspectorState.highlightActive = false;
    assetInspectorState.focusedHistoryNodeId = null;
    clearSurfaceAssetHighlight(liveDagSurface);
    clearSurfaceAssetHighlight(historyDagSurface);
    workspaceView.clearHighlightedAsset();
  }

  function closeAssetDetailDrawer(restoreFocus = false) {
    const drawer = document.getElementById('asset-detail-drawer');
    const prevTrigger = assetInspectorState.lastTriggerEl;
    assetInspectorState.mode = null;
    assetInspectorState.assetId = null;
    assetInspectorState.focusedHistoryNodeId = null;
    assetInspectorState.focusedCommitId = null;
    assetInspectorState.focusedRunId = null;
    assetInspectorState.previewLoaded = false;
    assetInspectorState.textExpanded = false;
    assetInspectorState.lastTriggerEl = null;
    clearAllAssetHighlights();
    if (drawer) {
      drawer.hidden = true;
      if (typeof drawer.replaceChildren === 'function') {
        drawer.replaceChildren();
      } else {
        drawer.textContent = '';
      }
    }
    if (restoreFocus && prevTrigger && prevTrigger.isConnected && typeof prevTrigger.focus === 'function') {
      try {
        prevTrigger.focus({ preventScroll: true });
      } catch {
        prevTrigger.focus();
      }
    }
  }

  function getAssetModalityIcon(modality) {
    if (modality === 'image') return '🖼️';
    if (modality === 'audio') return '🎙️';
    if (modality === 'document') return '📄';
    if (modality === 'text') return '📝';
    return '📎';
  }

  function getAssetRoleChipLabel(role) {
    const key = `workspace.asset.role_${role}`;
    const val = t(key);
    return val && val !== key ? val : role;
  }

  function formatAssetCommitHeading(usage) {
    const parts = [];
    if (usage.roundIndex !== null && usage.roundIndex > 0) {
      parts.push(t('workspace.head', { round: usage.roundIndex, revision: usage.revision || 1 }));
    } else {
      parts.push(`v${usage.revision || 1}`);
    }
    if (usage.branchTopic || usage.branchId) {
      parts.push(usage.branchTopic || usage.branchId);
    }
    return parts.join(' · ');
  }

  function findMessageAssetCard(flow, targetRow, assetId, preferUser) {
    // Generated cards belong to one revision. Upload cards are shared by its turn.
    const generated = Array.from(targetRow.querySelectorAll('.generated-image-card, .generated-audio-card'))
      .find(card => card.dataset.assetId === assetId &&
        (!card.dataset.runId || card.dataset.runId === targetRow.dataset.runId));
    if (generated && !preferUser) return generated;
    const base = targetRow.dataset.baseRunId || targetRow.dataset.runId;
    const userRow = base && Array.from(flow.querySelectorAll('.chat-msg-row.user')).find(row =>
      (row.dataset.baseRunId || row.dataset.runId) === base);
    const upload = userRow && Array.from(userRow.querySelectorAll('.user-asset-card'))
      .find(card => card.dataset.assetId === assetId);
    return upload || generated || null;
  }

  async function locateAssetInMessageStream(assetId, commitRow, { runId = null, candidateKey = null, preferUser = false } = {}) {
    return locateCommitMessageInStream(commitRow, runId ? { runId } : null, {
      explicitSelection: Boolean(runId), candidateKey, assetId, preferUser
    });
  }

  function renderAssetDetailDrawer() {
    const drawer = document.getElementById('asset-detail-drawer');
    if (!drawer || !assetInspectorState.mode) return;

    if (!drawer._hasStopPropagation) {
      drawer.addEventListener('click', (ev) => ev.stopPropagation());
      drawer.addEventListener('mousedown', (ev) => ev.stopPropagation());
      drawer._hasStopPropagation = true;
    }

    if (typeof drawer.replaceChildren === 'function') {
      drawer.replaceChildren();
    } else {
      drawer.textContent = '';
    }

    if (assetInspectorState.mode === 'history_node') {
      renderHistoryNodeDrawerContent(drawer);
      drawer.hidden = false;
      return;
    }

    const catalog = getCurrentAssetCatalog();
    const dossier = assetInspectorState.assetId ? catalog.byId.get(assetInspectorState.assetId) : null;

    // Header
    const header = document.createElement('header');
    header.className = 'asset-detail-header';
    const titleGroup = document.createElement('div');
    titleGroup.className = 'asset-detail-title-group';
    const titleEl = document.createElement('h3');
    titleEl.id = 'asset-detail-title';
    titleEl.className = 'asset-detail-title';
    titleEl.textContent = dossier
      ? `${getAssetModalityIcon(dossier.modality)} ${dossier.displayName}`
      : t('workspace.asset.drawer_label');
    titleGroup.appendChild(titleEl);

    if (dossier) {
      const badges = document.createElement('div');
      badges.className = 'asset-detail-badges';

      const originBadge = document.createElement('span');
      originBadge.className = `asset-detail-badge ${dossier.origin === 'generated' ? 'is-generated' : ''}`;
      originBadge.textContent =
        dossier.origin === 'generated'
          ? t('workspace.asset.origin_generated')
          : dossier.origin === 'upload'
            ? t('workspace.asset.origin_upload')
            : t('workspace.asset.origin_unknown');
      badges.appendChild(originBadge);

      const statusBadge = document.createElement('span');
      statusBadge.className = `asset-detail-badge is-${dossier.status}`;
      statusBadge.textContent = t(`workspace.asset.status_${dossier.status}`);
      badges.appendChild(statusBadge);

      if (dossier.cachedPerceptualText) {
        const l1Badge = document.createElement('span');
        l1Badge.className = 'asset-detail-badge is-cached';
        l1Badge.textContent = t('workspace.asset.l1_cached_badge');
        badges.appendChild(l1Badge);
      }
      titleGroup.appendChild(badges);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'asset-detail-close';
    closeBtn.setAttribute('aria-label', t('workspace.asset.close'));
    closeBtn.textContent = '✕';
    closeBtn.onclick = () => closeAssetDetailDrawer(true);

    header.appendChild(titleGroup);
    header.appendChild(closeBtn);
    drawer.appendChild(header);

    const body = document.createElement('div');
    body.className = 'asset-detail-body';

    if (!dossier) {
      const note = document.createElement('p');
      note.className = 'asset-detail-note';
      note.textContent = t('workspace.asset.not_found');
      body.appendChild(note);
      drawer.appendChild(body);
      drawer.hidden = false;
      return;
    }

    // 1. Surface linkage bar
    const viewMode = workspaceView.getViewMode();
    const linkageBar = document.createElement('div');
    linkageBar.className = 'asset-detail-linkage-bar';
    const linkageText = document.createElement('span');
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'asset-detail-btn';
    toggleBtn.dataset.action = 'toggle-highlight';

    if (viewMode === 'tree') {
      const matchedCount = assetInspectorState.highlightActive
        ? workspaceView.setHighlightedAsset(dossier.assetId)
        : 0;
      linkageText.textContent = t('workspace.asset.tree_hits').replace('{n}', String(matchedCount));
      if (!assetInspectorState.highlightActive) linkageBar.classList.add('is-muted');
      toggleBtn.textContent = assetInspectorState.highlightActive
        ? t('workspace.asset.highlight_clear')
        : t('workspace.asset.highlight_on');
      toggleBtn.onclick = () => {
        assetInspectorState.highlightActive = !assetInspectorState.highlightActive;
        applySurfaceAssetHighlightForMode('tree');
        renderAssetDetailDrawer();
      };
      linkageBar.appendChild(linkageText);
      linkageBar.appendChild(toggleBtn);
    } else {
      const activeSurface = viewMode === 'history_dag' ? historyDagSurface : liveDagSurface;
      const hits = computeSurfaceAssetHits(dossier.assetId, activeSurface);
      if (hits.totalHitEdges > 0 || hits.totalHitNodes > 0) {
        const key =
          hits.collapsedHitCount > 0
            ? 'workspace.asset.surface_hits_collapsed'
            : 'workspace.asset.surface_hits';
        linkageText.textContent = t(key)
          .replace('{nodes}', String(hits.totalHitNodes))
          .replace('{edges}', String(hits.totalHitEdges))
          .replace('{collapsed}', String(hits.collapsedHitCount));
        if (!assetInspectorState.highlightActive) linkageBar.classList.add('is-muted');
        toggleBtn.textContent = assetInspectorState.highlightActive
          ? t('workspace.asset.highlight_clear')
          : t('workspace.asset.highlight_on');
        toggleBtn.onclick = () => {
          assetInspectorState.highlightActive = !assetInspectorState.highlightActive;
          applySurfaceAssetHighlightForMode(viewMode);
          renderAssetDetailDrawer();
        };
        linkageBar.appendChild(linkageText);
        linkageBar.appendChild(toggleBtn);
      } else {
        linkageBar.classList.add('is-muted');
        linkageText.textContent = t('workspace.asset.surface_no_hit');
        linkageBar.appendChild(linkageText);
        if (dossier.originCommit) {
          const originRow = workspaceView.getCommitRow(dossier.originCommit.commitId);
          if (originRow) {
            const jumpDagBtn = document.createElement('button');
            jumpDagBtn.type = 'button';
            jumpDagBtn.className = 'asset-detail-btn is-primary';
            jumpDagBtn.dataset.action = 'jump-origin-dag';
            jumpDagBtn.textContent = t('workspace.asset.action_dag');
            jumpDagBtn.onclick = () => {
              void openCommitHistoryDag(originRow, {
                preferCandidateKey: dossier.originCommit.candidateKey || null,
                preferRunId: dossier.originCommit.runId || assetInspectorState.focusedRunId || null,
                highlightAssetId: dossier.assetId
              });
            };
            linkageBar.appendChild(jumpDagBtn);
          }
        }
      }
    }
    body.appendChild(linkageBar);

    // 2. On-demand safe media preview / cached text summary
    const authUrl = resolveAuthorizedAssetUrl(dossier, window.historyAccountId);
    const isLocalDirect = Boolean(dossier.previewUrl && authUrl === dossier.previewUrl);
    if (dossier.modality === 'image' || dossier.modality === 'audio') {
      const previewBox = document.createElement('div');
      previewBox.className = 'asset-detail-preview-box';

      if (!authUrl) {
        const missingP = document.createElement('p');
        missingP.className = 'asset-detail-note';
        missingP.dataset.previewState = 'missing';
        missingP.textContent = t('workspace.asset.preview_missing');
        previewBox.appendChild(missingP);
      } else {
        let retryAttempt = 0;
        const mountPreviewMedia = () => {
          previewBox.replaceChildren();
          const showErr = () => {
            const errWrap = document.createElement('div');
            errWrap.className = 'asset-detail-preview-error-wrap';
            const errP = document.createElement('p');
            errP.className = 'asset-detail-note';
            errP.dataset.previewError = 'true';
            errP.textContent = t('workspace.asset.preview_unavailable');
            errWrap.appendChild(errP);

            const errActions = document.createElement('div');
            errActions.className = 'asset-detail-preview-actions';
            errActions.style.marginTop = '8px';

            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'asset-detail-btn is-primary';
            retryBtn.dataset.action = 'retry-media-preview';
            retryBtn.textContent = t('workspace.asset.retry_preview');
            retryBtn.onclick = () => {
              retryAttempt += 1;
              mountPreviewMedia();
            };
            errActions.appendChild(retryBtn);

            const dlLink = document.createElement('a');
            dlLink.className = 'asset-detail-btn';
            dlLink.href = authUrl;
            dlLink.download = dossier.filename || dossier.assetId;
            dlLink.textContent = t('workspace.asset.download');
            errActions.appendChild(dlLink);

            errWrap.appendChild(errActions);
            previewBox.replaceChildren(errWrap);
          };
          const resolvedSrc =
            retryAttempt > 0 && authUrl.startsWith('/')
              ? `${authUrl}${authUrl.includes('?') ? '&' : '?'}_retry=${retryAttempt}`
              : authUrl;
          if (dossier.modality === 'audio') {
            const audio = document.createElement('audio');
            audio.className = 'asset-detail-preview-audio';
            audio.controls = true;
            audio.src = resolvedSrc;
            audio.addEventListener('error', showErr, { once: true });
            previewBox.appendChild(audio);
          } else {
            const img = document.createElement('img');
            img.className = 'asset-detail-preview-img';
            img.alt = dossier.displayName;
            img.src = resolvedSrc;
            img.addEventListener('error', showErr, { once: true });
            previewBox.appendChild(img);
          }
        };

        if (isLocalDirect || assetInspectorState.previewLoaded) {
          mountPreviewMedia();
        } else {
          const previewActions = document.createElement('div');
          previewActions.className = 'asset-detail-preview-actions';
          const loadBtn = document.createElement('button');
          loadBtn.type = 'button';
          loadBtn.className = 'asset-detail-btn is-primary';
          loadBtn.dataset.action = 'load-media-preview';
          loadBtn.textContent = t('workspace.asset.load_preview');
          loadBtn.onclick = () => {
            assetInspectorState.previewLoaded = true;
            renderAssetDetailDrawer();
          };
          previewActions.appendChild(loadBtn);

          const dlLink = document.createElement('a');
          dlLink.className = 'asset-detail-btn';
          dlLink.href = authUrl;
          dlLink.download = dossier.filename || dossier.assetId;
          dlLink.textContent = t('workspace.asset.download');
          previewActions.appendChild(dlLink);
          previewBox.appendChild(previewActions);
        }
      }
      body.appendChild(previewBox);
    }

    const cachedPreviewText = dossier.cachedPerceptualText || dossier.summarySnippet || '';
    if (cachedPreviewText) {
      const details = document.createElement('details');
      details.className = 'asset-detail-cached-details';
      const summary = document.createElement('summary');
      summary.textContent = t('workspace.asset.cached_text_title');
      details.appendChild(summary);
      const textP = document.createElement('p');
      textP.className = 'asset-detail-cached-text';
      const limit = 600;
      const truncated = cachedPreviewText.length > limit && !assetInspectorState.textExpanded;
      textP.textContent = truncated ? `${cachedPreviewText.slice(0, limit)}…` : cachedPreviewText;
      details.appendChild(textP);
      if (cachedPreviewText.length > limit) {
        const expBtn = document.createElement('button');
        expBtn.type = 'button';
        expBtn.className = 'asset-detail-btn';
        expBtn.style.marginTop = '6px';
        expBtn.textContent = assetInspectorState.textExpanded
          ? t('workspace.asset.collapse_text')
          : t('workspace.asset.expand_text');
        expBtn.onclick = () => {
          assetInspectorState.textExpanded = !assetInspectorState.textExpanded;
          renderAssetDetailDrawer();
        };
        details.appendChild(expBtn);
      }
      body.appendChild(details);
    }

    // 3. Metadata section
    const metaSec = document.createElement('section');
    metaSec.className = 'asset-detail-section';
    const metaH = document.createElement('h4');
    metaH.textContent = t('workspace.asset.meta_section');
    metaSec.appendChild(metaH);

    const dl = document.createElement('dl');
    dl.className = 'asset-detail-meta';
    const appendMeta = (label, valueNodeOrText) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      if (typeof valueNodeOrText === 'string') {
        dd.textContent = valueNodeOrText;
      } else if (valueNodeOrText) {
        dd.appendChild(valueNodeOrText);
      }
      dl.appendChild(dt);
      dl.appendChild(dd);
    };

    const idWrap = document.createElement('span');
    idWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;';
    const idCode = document.createElement('code');
    idCode.textContent = dossier.assetId.length > 16 ? `${dossier.assetId.slice(0, 16)}…` : dossier.assetId;
    idCode.title = dossier.assetId;
    idWrap.appendChild(idCode);
    const copyIdBtn = document.createElement('button');
    copyIdBtn.type = 'button';
    copyIdBtn.className = 'asset-detail-btn';
    copyIdBtn.textContent = t('workspace.asset.copy_id');
    copyIdBtn.onclick = () => {
      if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(dossier.assetId).catch(() => {});
      }
      copyIdBtn.textContent = t('workspace.asset.copied');
      setTimeout(() => {
        if (copyIdBtn.isConnected) copyIdBtn.textContent = t('workspace.asset.copy_id');
      }, 1400);
    };
    idWrap.appendChild(copyIdBtn);
    appendMeta(t('workspace.asset.meta_id'), idWrap);

    const modParts = [dossier.modality];
    if (dossier.mimeType) modParts.push(dossier.mimeType);
    if (dossier.fileSize) modParts.push(formatFileSize(dossier.fileSize));
    appendMeta(t('workspace.asset.meta_modality'), modParts.filter(Boolean).join(' · '));

    if (dossier.digestShort) {
      appendMeta(t('workspace.asset.meta_digest'), dossier.digestShort);
    }

    if (dossier.originCommit) {
      const oc = dossier.originCommit;
      const originLabel = oc.roundIndex !== null
        ? `${t(oc.revision ? 'workspace.head' : 'workspace.asset.origin_turn', { round: oc.roundIndex, revision: oc.revision })} · ${oc.branchTopic || oc.branchId}`
        : oc.commitId;
      const originRow = workspaceView.getCommitRow(oc.commitId);
      if (originRow && workspaceView.isSwitcherVisible()) {
        const originJump = document.createElement('button');
        originJump.type = 'button';
        originJump.className = 'asset-detail-btn';
        originJump.dataset.action = 'jump-origin-tree';
        originJump.textContent = originLabel;
        originJump.onclick = () => {
          workspaceView.selectAndShowCommit(oc.commitId);
          applySurfaceAssetHighlightForMode('tree');
          renderAssetDetailDrawer();
        };
        appendMeta(t('workspace.asset.meta_origin_commit'), originJump);
      } else {
        appendMeta(t('workspace.asset.meta_origin_commit'), originLabel);
      }
    } else {
      appendMeta(t('workspace.asset.meta_origin_commit'), t('workspace.asset.origin_unknown'));
    }

    if (dossier.producerNodeId) {
      const surfaceRef = viewMode === 'history_dag' ? historyDagSurface : liveDagSurface;
      appendMeta(
        t('workspace.asset.meta_producer'),
        resolveEdgeEndpointDisplayName(dossier.producerNodeId, dossier.producerNodeId, surfaceRef)
      );
    }

    metaSec.appendChild(dl);
    body.appendChild(metaSec);

    // 4. Cross-commit usage timeline
    const tlSec = document.createElement('section');
    tlSec.className = 'asset-detail-section';
    const tlH = document.createElement('h4');
    tlH.textContent = `${t('workspace.asset.timeline_section')} (${dossier.usages.length})`;
    tlSec.appendChild(tlH);

    if (dossier.usages.length === 0) {
      const emptyP = document.createElement('p');
      emptyP.className = 'asset-detail-note';
      emptyP.textContent = t('workspace.asset.timeline_empty');
      tlSec.appendChild(emptyP);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'asset-detail-timeline';
      const showTreeAction = workspaceView.isSwitcherVisible();

      for (const usage of dossier.usages) {
        const li = document.createElement('li');
        li.className = 'asset-detail-timeline-item';
        li.dataset.commitId = usage.commitId;

        const head = document.createElement('div');
        head.className = 'asset-detail-timeline-head';
        const headingText = document.createElement('span');
        headingText.textContent = formatAssetCommitHeading(usage);
        head.appendChild(headingText);
        li.appendChild(head);

        if (usage.roles.length > 0) {
          const rolesRow = document.createElement('div');
          rolesRow.className = 'asset-detail-timeline-roles';
          for (const r of usage.roles) {
            const chip = document.createElement('span');
            chip.className = 'asset-detail-role-chip';
            chip.textContent = getAssetRoleChipLabel(r);
            rolesRow.appendChild(chip);
          }
          li.appendChild(rolesRow);
        }

        if (usage.nodeUsages.length > 0) {
          const nUl = document.createElement('ul');
          nUl.className = 'asset-detail-node-hits';
          for (const nu of usage.nodeUsages) {
            const nLi = document.createElement('li');
            const dirLabel =
              nu.direction === 'output'
                ? t('workspace.asset.dir_output')
                : t('workspace.asset.dir_input');
            const parts = [
              resolveEdgeEndpointDisplayName(nu.nodeId, nu.roleId, historyDagSurface),
              dirLabel,
              getEdgeFactKindLabel(nu.kind)
            ];
            if (nu.coverage) parts.push(getEdgeCoverageLabel(nu.coverage));
            if (nu.cacheSource === 'historical_asset') parts.push(t('workspace.asset.l1_cached_badge'));
            nLi.textContent = `• ${parts.filter(Boolean).join(' · ')}`;
            nUl.appendChild(nLi);
          }
          li.appendChild(nUl);
        } else {
          const hint = document.createElement('p');
          hint.className = 'asset-detail-note';
          hint.textContent = t('workspace.asset.timeline_note_unloaded');
          li.appendChild(hint);
        }

        const commitRow = workspaceView.getCommitRow(usage.commitId) || {
          commitId: usage.commitId,
          revision: usage.revision,
          roundIndex: usage.roundIndex,
          branchId: usage.branchId,
          branchTopic: usage.branchTopic
        };

        const actions = document.createElement('div');
        actions.className = 'asset-detail-actions';

        if (showTreeAction && workspaceView.getCommitRow(usage.commitId)) {
          const treeBtn = document.createElement('button');
          treeBtn.type = 'button';
          treeBtn.className = 'asset-detail-btn';
          treeBtn.dataset.action = 'view-in-tree';
          treeBtn.dataset.commitId = usage.commitId;
          treeBtn.textContent = t('workspace.asset.action_tree');
          treeBtn.onclick = () => {
            workspaceView.selectAndShowCommit(usage.commitId);
            applySurfaceAssetHighlightForMode('tree');
            renderAssetDetailDrawer();
          };
          actions.appendChild(treeBtn);
        }

        if (workspaceView.getCommitRow(usage.commitId)) {
          const dagBtn = document.createElement('button');
          dagBtn.type = 'button';
          dagBtn.className = 'asset-detail-btn';
          dagBtn.dataset.action = 'view-turn-dag';
          dagBtn.dataset.commitId = usage.commitId;
          dagBtn.textContent = t('workspace.asset.action_dag');
          dagBtn.onclick = () => {
            void openCommitHistoryDag(commitRow, {
              preferCandidateKey: usage.candidateKey || null,
              preferRunId: usage.runId || null,
              highlightAssetId: dossier.assetId
            });
          };
          actions.appendChild(dagBtn);
        }

        const msgBtn = document.createElement('button');
        msgBtn.type = 'button';
        msgBtn.className = 'asset-detail-btn';
        msgBtn.dataset.action = 'locate-asset-msg';
        msgBtn.dataset.commitId = usage.commitId;
        msgBtn.textContent = t('workspace.asset.action_msg');
        msgBtn.onclick = () => {
          const preferUser = usage.roles.includes('introduced') && !usage.roles.includes('generated');
          void locateAssetInMessageStream(dossier.assetId, commitRow, {
            runId: usage.runId || null,
            candidateKey: usage.candidateKey,
            preferUser
          });
        };
        actions.appendChild(msgBtn);

        li.appendChild(actions);
        ul.appendChild(li);
      }
      tlSec.appendChild(ul);
    }
    body.appendChild(tlSec);

    drawer.appendChild(body);
    drawer.hidden = false;
  }

  function renderHistoryNodeDrawerContent(drawer) {
    const nodeId = assetInspectorState.focusedHistoryNodeId;
    const nodeData = findActiveDagNode(historyDagSurface.nodes, { nodeId, roleId: nodeId });
    const summary = collectNodeAssetSummary(nodeData);
    const catalog = getCurrentAssetCatalog();

    const header = document.createElement('header');
    header.className = 'asset-detail-header';
    const titleGroup = document.createElement('div');
    titleGroup.className = 'asset-detail-title-group';
    const titleEl = document.createElement('h3');
    titleEl.id = 'asset-detail-title';
    titleEl.className = 'asset-detail-title';
    titleEl.textContent = nodeData
      ? resolveEdgeEndpointDisplayName(summary.nodeId, summary.roleId, historyDagSurface)
      : t('workspace.asset.node_drawer_badge');
    titleGroup.appendChild(titleEl);

    const badges = document.createElement('div');
    badges.className = 'asset-detail-badges';
    const roBadge = document.createElement('span');
    roBadge.className = 'asset-detail-badge';
    roBadge.textContent = t('workspace.asset.node_drawer_badge');
    badges.appendChild(roBadge);
    if (nodeData?.selected_model?.model_name || nodeData?.selected_model?.model_id) {
      const mBadge = document.createElement('span');
      mBadge.className = 'asset-detail-badge is-generated';
      mBadge.textContent = String(
        nodeData.selected_model.model_name || nodeData.selected_model.model_id
      );
      badges.appendChild(mBadge);
    }
    titleGroup.appendChild(badges);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'asset-detail-close';
    closeBtn.setAttribute('aria-label', t('workspace.asset.close'));
    closeBtn.textContent = '✕';
    closeBtn.onclick = () => closeAssetDetailDrawer(true);
    header.appendChild(titleGroup);
    header.appendChild(closeBtn);
    drawer.appendChild(header);

    const body = document.createElement('div');
    body.className = 'asset-detail-body';

    const appendFactSection = (headingText, facts, omittedCount, stateHint) => {
      const sec = document.createElement('section');
      sec.className = 'asset-detail-section';
      const h = document.createElement('h4');
      h.textContent = `${headingText} (${facts.length})`;
      sec.appendChild(h);

      if (facts.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'asset-detail-note';
        empty.textContent = t(stateHint === 'unknown' ? 'dag.edge.state.unknown' : 'workspace.asset.node_empty');
        sec.appendChild(empty);
      } else {
        const ul = document.createElement('ul');
        ul.className = 'asset-detail-node-list';
        for (const fact of facts) {
          const li = document.createElement('li');
          li.className = 'asset-detail-node-item';
          const main = document.createElement('div');
          main.className = 'asset-detail-node-item-main';
          const nameEl = document.createElement('div');
          nameEl.className = 'asset-detail-node-item-name';
          const dossier = fact.asset_id ? catalog.byId.get(fact.asset_id) : null;
          const label = dossier?.displayName || fact.filename || getEdgeFactKindLabel(fact.kind || 'raw_media');
          nameEl.textContent = `${getAssetModalityIcon(dossier?.modality || fact.modality || fact.kind)} ${label}`;
          main.appendChild(nameEl);

          const metaParts = [getEdgeFactKindLabel(fact.kind || 'raw_media')];
          if (stateHint) metaParts.push(getEdgeStateLabel(stateHint));
          if (fact.coverage) metaParts.push(getEdgeCoverageLabel(fact.coverage));
          if (fact.status) metaParts.push(getEdgeMediaStatusLabel(fact.status));
          const metaEl = document.createElement('div');
          metaEl.className = 'asset-detail-node-item-meta';
          metaEl.textContent = metaParts.filter(Boolean).join(' · ');
          main.appendChild(metaEl);
          li.appendChild(main);

          if (fact.asset_id) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'asset-detail-btn';
            btn.dataset.assetId = fact.asset_id;
            btn.textContent = t('workspace.asset.details_btn');
            btn.onclick = () => {
              openAssetDetailDrawer(fact.asset_id, {
                source: 'history_node',
                commitId: historyDagSurface.commitId,
                runId: historyDagSurface.activeRunId,
                triggerEl: btn
              });
            };
            li.appendChild(btn);
          }
          ul.appendChild(li);
        }
        sec.appendChild(ul);
      }

      if (omittedCount > 0) {
        const om = document.createElement('p');
        om.className = 'asset-detail-note';
        om.textContent = t('workspace.asset.node_omitted').replace('{n}', String(omittedCount));
        sec.appendChild(om);
      }
      body.appendChild(sec);
    };

    appendFactSection(
      t('workspace.asset.node_inputs'),
      summary.inputs,
      summary.omittedInputsCount,
      summary.inputSource === 'actual' ? null : summary.inputSource
    );
    appendFactSection(
      t('workspace.asset.node_outputs'),
      summary.outputs,
      summary.omittedOutputsCount,
      null
    );

    drawer.appendChild(body);
  }

  function openAssetDetailDrawer(
    assetId,
    { source = 'unknown', commitId = null, runId = null, triggerEl = null, ensureCanvasTab = false } = {}
  ) {
    if (!assetId || typeof assetId !== 'string') return;
    _locateMessageRequestSeq++;
    // Dismiss popovers & node inspector without writing back untouched node drafts
    const inspector = document.getElementById('node-inspector-popover');
    if (inspector) inspector.style.display = 'none';
    currentInspectedNodeRoleId = null;
    const macroDropdown = document.getElementById('macro-dropdown');
    if (macroDropdown) macroDropdown.style.display = 'none';
    closeDagEdgePopover(false);
    closeDagEdgePopoverForSurface(historyDagSurface, false);

    if (ensureCanvasTab && typeof window !== 'undefined' && window.innerWidth <= 1024) {
      const tabCanvas = document.getElementById('tab-btn-canvas');
      if (tabCanvas && !tabCanvas.classList.contains('active')) tabCanvas.click();
    }

    const switchingAsset = assetInspectorState.assetId !== assetId || assetInspectorState.mode !== 'asset';
    assetInspectorState.mode = 'asset';
    assetInspectorState.assetId = assetId;
    assetInspectorState.highlightActive = true;
    assetInspectorState.focusedHistoryNodeId = null;
    assetInspectorState.focusedCommitId = commitId || null;
    assetInspectorState.focusedRunId = runId || null;
    if (switchingAsset) {
      assetInspectorState.previewLoaded = false;
      assetInspectorState.textExpanded = false;
    }
    if (triggerEl) {
      assetInspectorState.lastTriggerEl = triggerEl;
    }

    applySurfaceAssetHighlightForMode(workspaceView.getViewMode());
    renderAssetDetailDrawer();
  }

  function openHistoryNodeAssetDrawer(nodeData, triggerEl = null) {
    if (!nodeData || workspaceView.getViewMode() !== 'history_dag') return;
    closeDagEdgePopoverForSurface(historyDagSurface, false);
    const nid = nodeData.node_id || nodeData.role_id || '';
    if (!nid) return;
    assetInspectorState.mode = 'history_node';
    assetInspectorState.assetId = null;
    assetInspectorState.highlightActive = false;
    assetInspectorState.focusedHistoryNodeId = nid;
    assetInspectorState.lastTriggerEl = triggerEl || null;
    workspaceView.clearHighlightedAsset();
    applyHistoryNodeFocus(nid);
    renderAssetDetailDrawer();
  }

  function refreshAssetDetailDrawerIfOpen({ gentle = false } = {}) {
    const drawer = document.getElementById('asset-detail-drawer');
    if (!drawer || drawer.hidden || !assetInspectorState.mode) return;
    if (gentle && assetInspectorState.mode === 'asset') {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const focusInsideDrawer = Boolean(activeEl && drawer.contains(activeEl));
      if (focusInsideDrawer && assetInspectorState.previewLoaded) return;
    }
    renderAssetDetailDrawer();
  }

  const messagesFlowForAssetTrace = document.getElementById('messages-flow');
  if (messagesFlowForAssetTrace && !messagesFlowForAssetTrace._hasAssetTraceListener) {
    messagesFlowForAssetTrace.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('.msg-asset-trace-btn[data-action="trace-asset"]');
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();
      const assetId = btn.dataset.assetId || '';
      const runId = btn.dataset.runId || btn.closest?.('[data-run-id]')?.dataset?.runId || null;
      if (!assetId) return;
      openAssetDetailDrawer(assetId, {
        source: 'stream',
        runId,
        triggerEl: btn,
        ensureCanvasTab: true
      });
    });
    messagesFlowForAssetTrace._hasAssetTraceListener = true;
  }

  document.getElementById('history-dag-back-live')?.addEventListener('click', () => {
    workspaceView.showHistoryDag(false);
  });
  document.getElementById('history-dag-back-tree')?.addEventListener('click', () => {
    workspaceView.showTree(true);
  });
  document.getElementById('history-dag-locate-current')?.addEventListener('click', () => {
    workspaceView.locateCurrentInTree();
  });
  document.getElementById('history-dag-locate-msg')?.addEventListener('click', () => {
    const row = historyDagPreviewState.commitId
      ? workspaceView.getCommitRow(historyDagPreviewState.commitId)
      : null;
    if (!row) return;
    const candidates = historyDagPreviewState.lastResolution?.candidates || [];
    const activeCand =
      candidates.find(c => c.key === historyDagPreviewState.selectedCandidateKey) ||
      historyDagPreviewState.lastResolution?.defaultRun ||
      null;
    void locateCommitMessageInStream(row, activeCand?.round || null, {
      candidateKey: activeCand?.key,
      explicitSelection: Boolean(activeCand?.round?.runId || activeCand?.round?.historyLegacyKey)
    });
  });

  const historyCanvasContainerEl = document.getElementById(historyDagSurface.canvasId);
  if (historyCanvasContainerEl) {
    historyCanvasContainerEl.addEventListener('scroll', () => {
      if (workspaceView.getViewMode() !== 'history_dag') return;
      const w = Math.max(historyCanvasContainerEl.scrollWidth || 0, historyCanvasContainerEl.clientWidth || 0);
      const h = Math.max(historyCanvasContainerEl.scrollHeight || 0, historyCanvasContainerEl.clientHeight || 0);
      if (w !== historyDagSurface.lastCanvasScrollSize.w || h !== historyDagSurface.lastCanvasScrollSize.h) {
        scheduleDagConnectorsRefreshForSurface(historyDagSurface);
      } else if (historyDagSurface.openEdgeKey && historyDagSurface.openAnchorEl) {
        const popover = document.getElementById(historyDagSurface.popoverId);
        positionDagEdgePopover(popover, historyDagSurface.openAnchorEl);
      }
    }, { passive: true });
  }

  window.addEventListener('resize', () => {
    scheduleDagConnectorsRefresh();
    if (workspaceView.getViewMode() === 'history_dag') {
      scheduleDagConnectorsRefreshForSurface(historyDagSurface);
    }
  });

  let dagResizeObserver = null;
  function initDagResizeObserver() {
    const container = document.getElementById('dag-nodes-container');
    const canvasContainer = document.getElementById('dag-canvas-container');
    const workbenchPane = document.querySelector('.workbench-canvas-pane');
    if (dagResizeObserver) return;
    if (window.ResizeObserver) {
      dagResizeObserver = new ResizeObserver(() => {
        scheduleDagConnectorsRefresh();
      });
      if (container) dagResizeObserver.observe(container);
      if (canvasContainer) dagResizeObserver.observe(canvasContainer);
      if (workbenchPane) dagResizeObserver.observe(workbenchPane);
    }
    if (workbenchPane) {
      workbenchPane.addEventListener('transitionend', (e) => {
        if (e.propertyName === 'width' || e.propertyName === 'opacity') {
          scheduleDagConnectorsRefresh();
        }
      });
    }
    if (canvasContainer) {
      canvasContainer.addEventListener('scroll', () => {
        const w = Math.max(canvasContainer.scrollWidth || 0, canvasContainer.clientWidth || 0);
        const h = Math.max(canvasContainer.scrollHeight || 0, canvasContainer.clientHeight || 0);
        if (w !== liveDagSurface.lastCanvasScrollSize.w || h !== liveDagSurface.lastCanvasScrollSize.h) {
          scheduleDagConnectorsRefresh();
        } else if (liveDagSurface.openEdgeKey && liveDagSurface.openAnchorEl) {
          const popover = document.getElementById('dag-edge-popover');
          if (popover && !popover.hidden) {
            positionDagEdgePopover(popover, liveDagSurface.openAnchorEl);
          }
        }
      }, { passive: true });
    }
  }

  let currentInspectedNodeRoleId = null;
  window.originalNodeConfigs = window.originalNodeConfigs || {};
  window.pendingModifiedRoleIds = window.pendingModifiedRoleIds || new Set();

  function updateNodeDirtyState(roleId) {
    const orig = window.originalNodeConfigs?.[roleId] || {};
    const currentModel = window.activeChosenRoleModels?.[roleId] || orig.model_id;
    const currentPrompt = (window.activeCustomRolePrompts?.[roleId] !== undefined)
      ? window.activeCustomRolePrompts[roleId]
      : (orig.custom_prompt || '');

    const isDirty = (orig.model_id && currentModel !== orig.model_id) ||
                    (currentPrompt !== (orig.custom_prompt || ''));

    const card = document.getElementById('dag-node-' + roleId);
    if (isDirty) {
      window.pendingModifiedRoleIds.add(roleId);
      if (card) {
        card.classList.add('is-pending');
        // Hide/remove green cache hit stamp if any
        const hitStamp = card.querySelector('.dag-cache-hit-stamp');
        if (hitStamp) hitStamp.remove();
        // Add pending stamp if not exists
        if (!card.querySelector('.dag-node-pending-stamp')) {
          const stamp = document.createElement('span');
          stamp.className = 'dag-node-pending-stamp';
          stamp.textContent = (typeof getLocale === 'function' && getLocale() === 'en') ? 'Pending' : '待更新 (Pending)';
          card.appendChild(stamp);
        }
      }
    } else {
      window.pendingModifiedRoleIds.delete(roleId);
      if (card) {
        card.classList.remove('is-pending');
        const pendingStamp = card.querySelector('.dag-node-pending-stamp');
        if (pendingStamp) pendingStamp.remove();
      }
    }

    updateRerouteButtonState();
  }

  function updateFrozenRerunContextBar(hasPending, canRetry) {
    const bar = document.getElementById('frozen-rerun-context-bar');
    const canvasPane = document.getElementById('workbench-canvas-pane');
    if (!bar) return;
    const frozen = window._currentRoundFrozenInput;
    const shouldShow = !isWorkflowExecuting && !isAwaitingCommitResolution && !frozen?.readOnly && (hasPending || canRetry) && Boolean(frozen);
    bar.hidden = !shouldShow;
    canvasPane?.classList.toggle('has-frozen-rerun', shouldShow);
    if (!shouldShow) return;

    const targetEl = document.getElementById('frozen-rerun-target');
    const inputEl = document.getElementById('frozen-rerun-input');
    const pendingEl = document.getElementById('frozen-rerun-pending-count');
    const roundNum = Number(frozen.roundIndex || window.chatRoundIndex || 1);
    const baseRev = Number(frozen.committedRevision || frozen.revision || 1);
    const nextRev = baseRev + 1;
    if (targetEl) {
      targetEl.textContent = hasPending
        ? t('dag.frozen_target_rev', { round: roundNum, nextRev, baseRev })
        : t('dag.frozen_target_retry', { round: roundNum });
    }
    const rawPrompt = String(frozen.userText || window.lastUserPrompt || '').trim();
    const shortPrompt = rawPrompt.length > 48 ? `${rawPrompt.slice(0, 48)}…` : (rawPrompt || '—');
    const assetList = Array.isArray(frozen.frozenAssets) && frozen.frozenAssets.length > 0
      ? frozen.frozenAssets
      : (Array.isArray(frozen.selectedFiles) ? frozen.selectedFiles : []);
    if (inputEl) {
      inputEl.textContent = assetList.length > 0
        ? t('dag.frozen_input_summary', { prompt: shortPrompt, assets: assetList.length })
        : t('dag.frozen_input_no_assets', { prompt: shortPrompt });
      inputEl.title = rawPrompt;
    }
    if (pendingEl) {
      const pendingCount = window.pendingModifiedRoleIds ? window.pendingModifiedRoleIds.size : 0;
      pendingEl.hidden = pendingCount === 0;
      if (pendingCount > 0) {
        pendingEl.textContent = t('dag.frozen_pending_nodes', { count: pendingCount });
      }
    }
  }

  function updateRerouteButtonState() {
    const rerouteBtn = document.getElementById('macro-reroute-btn');
    const labelEl = document.getElementById('macro-reroute-label');
    const inputArea = document.getElementById('input-area');
    const chatInput = document.getElementById('chat-input');
    const sendBtn = document.getElementById('send-btn');

    const hasPending = Boolean(window.pendingModifiedRoleIds && window.pendingModifiedRoleIds.size > 0);
    const retry = !hasPending && canRetryFailedCanvas();

    if (hasPending) {
      if (rerouteBtn) {
        rerouteBtn.disabled = false;
        rerouteBtn.classList.add('active');
        if (labelEl) labelEl.textContent = t('dag.reroute.apply');
      }
      if (inputArea) {
        inputArea.classList.add('pending-canvas-sync');
      }
      if (chatInput) {
        chatInput.disabled = true;
        chatInput.placeholder = t('dag.reroute.pending_placeholder');
      }
      if (sendBtn) {
        sendBtn.classList.add('btn-morph-pending');
        sendBtn.innerHTML = `
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <polygon points="5 3 19 12 5 21 5 3"></polygon>
          </svg>
        `;
        sendBtn.setAttribute('title', t('dag.reroute.run_changes_title'));
      }
    } else {
      if (rerouteBtn) {
        rerouteBtn.disabled = !retry;
        rerouteBtn.classList.toggle('active', retry);
        if (labelEl) labelEl.textContent = retry ? t('dag.reroute.retry') : t('dag.reroute.idle');
      }
      if (inputArea) {
        inputArea.classList.remove('pending-canvas-sync');
      }
      if (chatInput && !isWorkflowExecuting) {
        chatInput.disabled = false;
        chatInput.placeholder = t('chat.placeholder');
      }
      if (sendBtn) {
        sendBtn.classList.remove('btn-morph-pending');
        sendBtn.innerHTML = `
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="22" y1="2" x2="11" y2="13"></line>
            <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
          </svg>
        `;
        sendBtn.setAttribute('title', t('dag.reroute.send_title'));
      }
    }
    updateFrozenRerunContextBar(hasPending, retry);
  }

  function activateControl(event) {
    if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.click();
  }

  function renderMacroRoute() {
    const isEn = getLocale() === 'en';
    const template = window.currentRunningTemplateObj;
    const templateId = template?.template_id;
    const templateName = (item) => (isEn ? item.name_en || item.name_zh : item.name_zh || item.name_en) || item.template_id;
    const label = document.getElementById('macro-label');
    const route = document.getElementById('macro-route-chain');
    const lockIcon = document.getElementById('macro-lock-icon');
    const button = document.getElementById('macro-capsule-btn');
    const dropdown = document.getElementById('macro-dropdown');

    if (label) label.textContent = macroRouteSnapshot ? (isEn ? 'Snapshot:' : '快照:') : t('dag.route_label');
    if (lockIcon) lockIcon.style.display = window._currentRoundFrozenInput?.readOnly ||
      (macroRouteSnapshot && !currentCandidateTemplates.length) ? 'inline' : 'none';
    if (route) {
      if (macroRouteStatus === 'blocked') {
        route.textContent = t('arb.denied');
      } else if (macroRouteStatus === 'unreachable') {
        route.textContent = t('arb.unreachable');
      } else if (macroRouteStatus === 'clarification') {
        route.textContent = isEn ? 'Confirm branch' : '待确认分支';
      } else {
        route.textContent = templateId ? templateName(template) : '—';
      }
    }
    if (!button || !dropdown) return;

    const candidates = currentCandidateTemplates.filter(candidate => candidate?.template_id);
    if (templateId && candidates.length && !candidates.some(candidate => candidate.template_id === templateId)) {
      candidates.unshift(template);
    }
    const canOpen = !window._currentRoundFrozenInput?.readOnly && !macroRouteStatus && candidates.length > 0;
    button.disabled = !canOpen;
    button.setAttribute('aria-expanded', 'false');
    dropdown.style.display = 'none';
    dropdown.onkeydown = e => {
      if (e.key === 'Escape') {
        dropdown.style.display = 'none';
        button.setAttribute('aria-expanded', 'false');
        button.focus();
      }
    };
    button.style.pointerEvents = canOpen ? '' : 'none';
    button.style.opacity = canOpen ? '1' : '0.6';
    if (!canOpen) {
      button.onclick = null;
      dropdown.style.display = 'none';
      dropdown.innerHTML = '';
      return;
    }

    button.onclick = (event) => {
      event.stopPropagation();
      if (isWorkflowExecuting || isAwaitingCommitResolution) return;
      dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
      button.setAttribute('aria-expanded', String(dropdown.style.display === 'block'));
      if (event.detail === 0 && dropdown.style.display === 'block') dropdown.querySelector('button')?.focus();
    };
    dropdown.innerHTML = candidates.map((candidate, index) => {
      const id = candidate.template_id;
      const active = id === templateId;
      const title = templateName(active ? template : candidate);
      return `<button type="button" class="macro-dropdown-item${active ? ' active' : ''}" data-tpl-id="${escapeHtml(id)}"${active ? ' aria-current="true"' : ''}>
        <div style="font-weight:600; font-size:0.85rem; color:var(--text-primary);">
          ${isEn ? 'Route' : '路线'} ${index + 1}: ${escapeHtml(title)}
          <small style="display:block">${active ? (isEn ? 'Current template' : '当前模板') : t('ui.switch')}</small>
        </div>
      </button>`;
    }).join('');
    dropdown.querySelectorAll('.macro-dropdown-item').forEach(item => {
      item.onclick = (event) => {
        event.stopPropagation();
        if (isWorkflowExecuting || isAwaitingCommitResolution) return;
        dropdown.style.display = 'none';
        button.setAttribute('aria-expanded', 'false');
        triggerTemplateSwitch(item.getAttribute('data-tpl-id'), window.lastUserPrompt);
      };
    });
  }

  function captureCanvasSnapshotDraft(mode) {
    return {
      mode,
      pendingRoleIds: new Set(window.pendingModifiedRoleIds || []),
      chosenRoleModels: { ...(window.activeChosenRoleModels || {}) },
      customRolePrompts: { ...(window.activeCustomRolePrompts || {}) },
      prevTemplateId: window.currentRunningTemplateId,
      prevTemplateObj: window.currentRunningTemplateObj || null,
      prevMacroRouteSnapshot: macroRouteSnapshot,
      prevMacroRouteStatus: macroRouteStatus,
      prevCandidateTemplates: Array.isArray(currentCandidateTemplates) ? [...currentCandidateTemplates] : [],
      prevOriginalNodeConfigs: JSON.parse(JSON.stringify(window.originalNodeConfigs || {})),
      prevActiveDagNodes: JSON.parse(JSON.stringify(activeDagNodes || [])),
      prevRoundPayload: window.activeRoundPayload ? JSON.parse(JSON.stringify(window.activeRoundPayload)) : null,
      prevIntentState: window.currentRoundIntentState ?? null
    };
  }

  function rollbackStagedCanvasDraft() {
    if (window._stagedCanvasDraft) {
      const draft = window._stagedCanvasDraft;
      if (draft.prevTemplateId !== undefined) {
        window.currentRunningTemplateId = draft.prevTemplateId;
        window.currentRunningTemplateObj = draft.prevTemplateObj || null;
      }
      if (Array.isArray(draft.prevCandidateTemplates)) {
        currentCandidateTemplates = draft.prevCandidateTemplates;
      }
      if (draft.prevOriginalNodeConfigs) {
        window.originalNodeConfigs = JSON.parse(JSON.stringify(draft.prevOriginalNodeConfigs));
      }
      if (Array.isArray(draft.prevActiveDagNodes) && draft.prevActiveDagNodes.length > 0) {
        const currentIds = (activeDagNodes || []).map(n => n.node_id || n.role_id).join(',');
        const prevIds = draft.prevActiveDagNodes.map(n => n.node_id || n.role_id).join(',');
        activeDagNodes = JSON.parse(JSON.stringify(draft.prevActiveDagNodes));
        window.currentRoundIntentState = draft.prevIntentState ?? null;
        if ((currentIds !== prevIds || draft.didRenderDagPlan) && typeof renderDagNodesWithAnchors === 'function') {
          renderDagNodesWithAnchors(activeDagNodes, {
            prompt: draft.prevRoundPayload?.prompt || window._currentRoundFrozenInput?.userText || '',
            assets: draft.prevRoundPayload?.files || window._currentRoundFrozenInput?.frozenAssets || [],
            intentState: draft.prevIntentState || null,
            isHistory: false
          });
          requestAnimationFrame(() => renderDagSvgConnectors());
        }
      }
      macroRouteSnapshot = draft.prevMacroRouteSnapshot ?? false;
      macroRouteStatus = draft.prevMacroRouteStatus ?? null;
      renderMacroRoute();

      window.pendingModifiedRoleIds = new Set(draft.pendingRoleIds || []);
      window.activeChosenRoleModels = { ...(draft.chosenRoleModels || {}) };
      window.activeCustomRolePrompts = { ...(draft.customRolePrompts || {}) };
      if (window.pendingModifiedRoleIds) {
        window.pendingModifiedRoleIds.forEach(roleId => {
          const card = document.getElementById('dag-node-' + roleId);
          if (card) {
            card.classList.add('is-pending');
            if (!card.querySelector('.dag-node-pending-stamp')) {
              const stamp = document.createElement('span');
              stamp.className = 'dag-node-pending-stamp';
              const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
              stamp.textContent = isEn ? 'Pending' : '待更新 (Pending)';
              card.appendChild(stamp);
            }
          }
        });
      }
      window._stagedCanvasDraft = null;
      updateRerouteButtonState();
    }
    if (window._currentRoundFrozenInput) {
      window._currentRoundFrozenInput.candidateRevision = null;
      const baseId = window._currentRoundFrozenInput.baseRunId;
      if (baseId && !window.gitState?.commits?.[baseId]) {
        window._currentRoundFrozenInput.baseRunId = null;
        window._currentRoundFrozenInput.frozenResolvedPlan = null;
      }
    }
  }

  function commitStagedCanvasDraft(nodes) {
    window.originalNodeConfigs = {};
    window.activeChosenRoleModels = {};
    window.activeCustomRolePrompts = {};
    (nodes || activeDagNodes || []).forEach(n => {
      const nodeKey = n && (n.node_id || n.role_id);
      if (nodeKey) {
        const committedModelId = n.selected_model?.model_id || '';
        const committedPrompt = n.custom_prompt || '';
        window.originalNodeConfigs[nodeKey] = {
          model_id: committedModelId,
          custom_prompt: committedPrompt
        };
        window.activeChosenRoleModels[nodeKey] = committedModelId;
        window.activeCustomRolePrompts[nodeKey] = committedPrompt;
      }
    });
    if (window.pendingModifiedRoleIds) {
      window.pendingModifiedRoleIds.forEach(roleId => {
        const card = document.getElementById('dag-node-' + roleId);
        if (card) {
          card.classList.remove('is-pending');
          const stamp = card.querySelector('.dag-node-pending-stamp');
          if (stamp) stamp.remove();
        }
      });
      window.pendingModifiedRoleIds.clear();
    }
    window._stagedCanvasDraft = null;
    updateRerouteButtonState();
  }

  function triggerTemplateSwitch(chosenId, promptFallback) {
    if (window._currentRoundFrozenInput?.readOnly) return;
    if (isWorkflowExecuting || isAwaitingCommitResolution || !chosenId || chosenId === window.currentRunningTemplateId) return;
    if (window.pendingModifiedRoleIds && window.pendingModifiedRoleIds.size > 0) {
      const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
      const msg = isEn
        ? 'Switching workflow routes will discard unsaved node modifications. Proceed?'
        : '切换工作流路线将放弃当前节点未应用的微调，是否确认切换？';
      if (!confirm(msg)) return;
    }

    // 2-Phase Commit: capture old template draft & canvas snapshot before clearing for switch_template
    window._stagedCanvasDraft = captureCanvasSnapshotDraft('switch_template');

    // Reset old canvas customizations to isolate new template
    if (window.pendingModifiedRoleIds) window.pendingModifiedRoleIds.clear();
    window.activeChosenRoleModels = {};
    window.activeCustomRolePrompts = {};
    updateRerouteButtonState();
    sendChatMessage({
      isSwitch: true,
      reRouteMode: 'switch_template',
      chosenTemplateId: chosenId,
      customPrompt: (window._currentRoundFrozenInput?.userText) || promptFallback || window.lastUserPrompt || '切换工作流'
    });
  }

  function canRetryFailedCanvas() {
    return !!(!window._currentRoundFrozenInput?.readOnly && currentActiveAssistantId && window.currentRunningTemplateId &&
      window._currentRoundFrozenInput?.failedAssistantId === currentActiveAssistantId &&
      !isWorkflowExecuting && !isAwaitingCommitResolution);
  }

  function applyPendingCanvasChanges() {
    if (window._currentRoundFrozenInput?.readOnly) return;
    if (isWorkflowExecuting || isAwaitingCommitResolution ||
        (!window.pendingModifiedRoleIds?.size && !canRetryFailedCanvas())) return;

    // 2-Phase Commit Step 1: Stash draft copy before in-flight dispatch
    window._stagedCanvasDraft = captureCanvasSnapshotDraft('switch_model');

    // Ensure ALL active DAG nodes have their model ID captured
    const completeRoleModels = { ...(window.activeChosenRoleModels || {}) };
    activeDagNodes.forEach(n => {
      const nodeKey = n.node_id || n.role_id;
      if (!completeRoleModels[nodeKey] && n.selected_model?.model_id) {
        completeRoleModels[nodeKey] = n.selected_model.model_id;
      }
    });

    // Trigger execution with active customizations (Re-running frozen input)
    sendChatMessage({
      isSwitch: true,
      reRouteMode: 'switch_model',
      chosenTemplateId: window.currentRunningTemplateId,
      chosenRoleModels: completeRoleModels,
      customRolePrompts: window.activeCustomRolePrompts,
      customPrompt: (window._currentRoundFrozenInput?.userText) || window.lastUserPrompt || '执行任务'
    });
  }

  function initMacroRerouteButton() {
    const rerouteBtn = document.getElementById('macro-reroute-btn');
    if (!rerouteBtn) return;
    rerouteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applyPendingCanvasChanges();
    });
  }

  // Stage 3: Node Inspector Popover (Lightweight Properties Panel with Auto-save)
  function openNodeInspector(cardEl, nodeData) {
    if (window._currentRoundFrozenInput?.readOnly) return;
    if (isWorkflowExecuting || isAwaitingCommitResolution) return;
    closeDagEdgePopover();
    closeAssetDetailDrawer(false);
    const popover = document.getElementById('node-inspector-popover');
    if (!popover) return;

    const nodeKey = nodeData.node_id || nodeData.role_id;
    currentInspectedNodeRoleId = nodeKey;

    // Prevent clicks inside inspector from bubbling to document and closing itself
    if (!popover._hasStopPropagation) {
      popover.addEventListener('click', (e) => e.stopPropagation());
      popover.addEventListener('mousedown', (e) => e.stopPropagation());
      popover._hasStopPropagation = true;
    }

    const titleEl = document.getElementById('inspector-node-title');
    const statusEl = document.getElementById('inspector-save-status');
    const selectEl = document.getElementById('inspector-model-select');
    const promptEl = document.getElementById('inspector-prompt-input');
    const closeBtn = document.getElementById('inspector-close-btn');

    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    if (titleEl) titleEl.textContent = isEn ? getCompactRoleName(nodeData.role_id, nodeData.name_zh, nodeData.name_en) : (nodeData.name_zh || '综合理解与生成');
    if (statusEl) {
      statusEl.style.display = 'none';
      statusEl.textContent = '';
      statusEl.className = 'inspector-save-status';
    }

    let statusTimer = null;
    function showSaveStatus(type) {
      if (!statusEl) return;
      clearTimeout(statusTimer);
      if (type === 'editing') {
        statusEl.style.display = 'inline-block';
        statusEl.className = 'inspector-save-status editing';
        statusEl.textContent = isEn ? '(Editing...)' : '(编辑中...)';
      } else if (type === 'saved') {
        statusEl.style.display = 'inline-block';
        statusEl.className = 'inspector-save-status saved';
        statusEl.textContent = isEn ? '✓ Staged' : '✓ 已暂存';
        statusTimer = setTimeout(() => {
          statusEl.style.display = 'none';
        }, 1600);
      }
    }

    // Populate immutable deduplicated candidate models pool for that role
    if (!Array.isArray(nodeData._allCandidateModels) || nodeData._allCandidateModels.length === 0) {
      const seenModelIds = new Set();
      nodeData._allCandidateModels = [nodeData.selected_model, ...(nodeData.standby_models || [])]
        .filter(Boolean)
        .filter(m => {
          if (!m.model_id || seenModelIds.has(m.model_id)) return false;
          seenModelIds.add(m.model_id);
          return true;
        });
    }
    const allModels = nodeData._allCandidateModels;
    const currentModelId = window.activeChosenRoleModels?.[nodeKey] || nodeData.selected_model?.model_id || '';
    if (selectEl) {
      selectEl.innerHTML = allModels.map((m, idx) => {
        const isLocal = m.inference_target === 'browser' || (m.model_id && m.model_id.startsWith('browser-'));
        const icon = isLocal ? '💻' : '☁️';
        const mLabel = isEn ? getCompactModelName(m.model_id, m.display_name) : (m.display_name || m.model_id);
        const tag = isLocal 
          ? (isEn ? 'Local 0-pt' : '本地 0点') 
          : (idx === 0 ? (isEn ? 'Recommended' : '智能推荐') : (isEn ? 'Standby' : '备选'));
        return `
          <option value="${escapeHtml(m.model_id)}" ${m.model_id === currentModelId ? 'selected' : ''}>
            ${icon} ${escapeHtml(mLabel)} (${tag})
              ${!isLocal && Number.isFinite(m.estimated_cost) ? escapeHtml(`${Number(m.cost_per_1k_tokens ?? m.cost ?? 0)} ⚡/1K · ${Number(m.cost_per_invocation ?? 0)} ⚡/${isEn ? 'call' : '次'} · ${t('chat.estCost',{ n: m.estimated_cost })}`) : ''}
          </option>
        `;
      }).join('');
    }

    if (promptEl) {
      promptEl.value = (window.activeCustomRolePrompts?.[nodeKey] !== undefined)
        ? window.activeCustomRolePrompts[nodeKey]
        : (nodeData.custom_prompt || '');
    }

    function autoSaveNodeConfig() {
      const chosenModelId = selectEl ? selectEl.value : currentModelId;
      const customPrompt = promptEl ? promptEl.value.trim() : '';

      window.activeCustomRolePrompts = window.activeCustomRolePrompts || {};
      window.activeCustomRolePrompts[nodeKey] = customPrompt;
      nodeData.custom_prompt = customPrompt;

      window.activeChosenRoleModels = window.activeChosenRoleModels || {};
      window.activeChosenRoleModels[nodeKey] = chosenModelId;

      const chosenModelObj = allModels.find(m => m.model_id === chosenModelId);
      if (chosenModelObj) {
        nodeData.selected_model = chosenModelObj;
        const modelLabel = document.getElementById('node-model-label-' + nodeKey);
        if (modelLabel) {
          const compactMName = isEn ? getCompactModelName(chosenModelObj.model_id, chosenModelObj.display_name) : (chosenModelObj.display_name || chosenModelObj.model_id);
          const isLocal = chosenModelObj.inference_target === 'browser' || (chosenModelObj.model_id && chosenModelObj.model_id.startsWith('browser-'));
          const modelIcon = isLocal ? '💻' : '⚙️';
          modelLabel.innerHTML = `${modelIcon} ${escapeHtml(compactMName)}`;
        }
      }

      updateNodeDirtyState(nodeKey);
      updateEstimation();
    }

    if (selectEl) {
      selectEl.onchange = (e) => {
        e.stopPropagation();
        autoSaveNodeConfig();
        showSaveStatus('saved');
      };
    }

    if (promptEl) {
      promptEl.oninput = () => {
        autoSaveNodeConfig();
        if (window.pendingModifiedRoleIds?.has(nodeKey)) {
          showSaveStatus('editing');
        } else if (statusEl) {
          clearTimeout(statusTimer);
          statusEl.style.display = 'none';
        }
      };
      promptEl.onblur = (event) => {
        if (event?.relatedTarget?.closest?.('#workspace-view-switcher')) return;
        autoSaveNodeConfig();
        if (window.pendingModifiedRoleIds?.has(nodeKey)) {
          showSaveStatus('saved');
        } else if (statusEl) {
          clearTimeout(statusTimer);
          statusEl.style.display = 'none';
        }
      };
    }

    // Smart Viewport & Clamping Position Calculation for compact popover panel
    const cardRect = cardEl.getBoundingClientRect();
    const canvasPane = document.getElementById('workbench-canvas-pane');
    const parentRect = canvasPane ? canvasPane.getBoundingClientRect() : { top: 0, left: 0, width: 600, height: 600 };

    const popoverWidth = 310;
    const popoverHeight = 210;

    let leftPos = (cardRect.left - parentRect.left) + (cardRect.width - popoverWidth) / 2;
    leftPos = Math.max(16, Math.min(parentRect.width - popoverWidth - 16, leftPos));

    const spaceBelow = parentRect.height - (cardRect.bottom - parentRect.top);
    const spaceAbove = cardRect.top - parentRect.top;
    let topPos;

    if (spaceBelow >= popoverHeight + 15) {
      topPos = (cardRect.bottom - parentRect.top) + 10;
    } else if (spaceAbove >= popoverHeight + 15) {
      topPos = (cardRect.top - parentRect.top) - popoverHeight - 10;
    } else {
      topPos = Math.max(16, parentRect.height - popoverHeight - 16);
    }

    topPos = Math.max(16, Math.min(parentRect.height - popoverHeight - 16, topPos));

    if (window.innerWidth <= 768) {
      popover.style.left = '';
      popover.style.top = '';
    } else {
      popover.style.left = `${Math.round(leftPos)}px`;
      popover.style.top = `${Math.round(topPos)}px`;
    }
    popover.style.display = 'flex';

    if (closeBtn) {
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        autoSaveNodeConfig();
        popover.style.display = 'none';
        currentInspectedNodeRoleId = null;
      };
    }
  }

  function rollbackTurnToPreFlight(opts = {}) {
    const expectedAssistantId = opts?.assistantId || null;
    const expectedRunId = opts?.runId || null;
    const snap = window._currentPreFlightSnapshot;
    if (!snap) {
      if (expectedRunId && window._activeDagRunId && expectedRunId !== window._activeDagRunId && expectedRunId !== window._activeServerRunId) {
        return false;
      }
      if (!isWorkflowExecuting || !expectedAssistantId || !currentActiveAssistantId || expectedAssistantId === currentActiveAssistantId) {
        window._activeRequestRoundIndex = null;
        window._currentStagedNewFiles = [];
        window._currentRoundGeneratedAssets = [];
        resetRunTrackingCaches();
        window._pendingRoundTrace = null;
        window._pendingClientTailCommit = null;
        rollbackStagedCanvasDraft();
      }
      return false;
    }
    if (expectedAssistantId && snap.assistantId && expectedAssistantId !== snap.assistantId) {
      return false;
    }
    if (expectedAssistantId && currentActiveAssistantId && expectedAssistantId !== currentActiveAssistantId) {
      return false;
    }
    if (expectedRunId && snap.runId && expectedRunId !== snap.runId && expectedRunId !== window._activeServerRunId) {
      return false;
    }
    if (snap.sessionId && window.chatSessionId && snap.sessionId !== window.chatSessionId) {
      return false;
    }
    window._isCurrentTurnRolledBack = true;
    window.chatRoundIndex = Number.isFinite(Number(snap.chatRoundIndex)) ? Number(snap.chatRoundIndex) : 0;
    window._activeRequestRoundIndex = null;
    if (snap.gitStateSnapshot) {
      window.gitState = JSON.parse(JSON.stringify(snap.gitStateSnapshot));
    }
    window.sessionAssets = JSON.parse(JSON.stringify(snap.sessionAssets || []));
    window.currentRoundAssets = JSON.parse(JSON.stringify(snap.currentRoundAssets || []));
    window.lastRoundSummary = snap.lastRoundSummary;
    window.currentDagBaseSummary = snap.currentDagBaseSummary;
    window.activeBranchId = snap.activeBranchId;
    window.sessionBranches = JSON.parse(JSON.stringify(snap.sessionBranches || { 'main': { branchId: 'main', isMediaBranch: false, lastValidSummary: '' } }));
    if (opts?.restoreFrozenInput && snap.frozenInputSnapshot !== undefined) {
      window._currentRoundFrozenInput = snap.frozenInputSnapshot
        ? JSON.parse(JSON.stringify(snap.frozenInputSnapshot))
        : null;
      window.lastUserPrompt = snap.lastUserPrompt || '';
    } else if (window._currentRoundFrozenInput) {
      window._currentRoundFrozenInput.candidateRevision = null;
      const baseId = window._currentRoundFrozenInput.baseRunId;
      if (baseId && !window.gitState?.commits?.[baseId]) {
        window._currentRoundFrozenInput.baseRunId = null;
        window._currentRoundFrozenInput.frozenResolvedPlan = null;
      }
    }
    window._currentPreFlightSnapshot = null;
    window._currentStagedNewFiles = [];
    window._currentRoundGeneratedAssets = [];
    resetRunTrackingCaches();
    window._pendingRoundTrace = null;
    window._pendingClientTailCommit = null;
    rollbackStagedCanvasDraft();
    syncLegacyGlobalsFromGitState();
    return true;
  }

  // Stage 1 & 2: Chat Sending & Panic Transition
  async function readChatSSESegment(stream, dispatch) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let event = 'message';
    let dataLines = [];
    let hasEndEvent = false;
    let output = '';
    const consume = async rawLine => {
      const line = rawLine.replace(/\r$/, '');
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      if (line !== '') return;

      const kind = event;
      const payload = dataLines.join('\n');
      event = 'message';
      dataLines = [];
      if (!payload) return;
      let data;
      try { data = JSON.parse(payload); }
      catch { return; }
      if (!data || typeof data !== 'object') return;
      if (kind === 'text_chunk' && data.chunk) output += data.chunk;
      if (kind === 'dag_complete' && typeof data.final_output === 'string') output = data.final_output;
      await dispatch(kind, data);
      if (kind === 'dag_complete' || kind === 'dag_error' || kind === 'error' || kind === 'clarification_required' ||
          kind === 'dag_handover' || kind === 'client_exec_request') {
        hasEndEvent = true;
      }
    };

    try {
      while (true) {
        let chunk;
        try { chunk = await reader.read(); }
        catch (error) { return { hasEndEvent, output, error }; }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) await consume(line);
      }
      // SSE dispatches only frames followed by an empty line. A truncated final
      // event cannot acknowledge a commit or a handover.
      return { hasEndEvent, output };
    } finally {
      reader.releaseLock();
    }
  }

  function markCommittedNodeMedia(nodes, confirmed) {
    for (const node of nodes || []) {
      for (const out of node?.actual_outputs || []) {
        if ((out?.kind === 'image' || out?.kind === 'audio') && out.asset_id && confirmed.has(out.asset_id)) {
          out.status = 'committed';
        }
      }
    }
  }

  // A successful response can outlive its canvas. Only the original account may save this copy.
  function captureCommitHistory(round, title) {
    const scope = captureCommitScope();
    const copy = JSON.parse(JSON.stringify(round));
    return {
      ...scope,
      saveIfDetached(snap) {
        if (scope.current()) return false;
        if (scope.accountId && scope.accountId === window.historyAccountId && scope.sessionId) {
          const confirmed = new Set(snap?.committed_generated_asset_ids || copy.generatedAssetIds || copy.generatedImageIds);
          markCommittedNodeMedia(copy.nodes, confirmed);
          copy.generatedImageIds = copy.generatedImageIds.filter(id => confirmed.has(id));
          if (copy.generatedAssetIds) copy.generatedAssetIds = copy.generatedAssetIds.filter(id => confirmed.has(id));
          if (copy.generatedAudioIds) copy.generatedAudioIds = copy.generatedAudioIds.filter(id => confirmed.has(id));
          for (const asset of copy.assets) asset.isNew = false;
          saveTraceToHistory({
            sessionId: scope.sessionId, title, cost: copy.cost, duration: copy.duration,
            nodesCount: copy.nodes.length, cached: copy.cached, round: copy
          });
        }
        return true;
      }
    };
  }

  function buildHistoryRound(data) {
    const frozen = window._currentRoundFrozenInput;
    const constraints = window._lastChatEnvelope?.constraint_context;
    const sourceNodes = Array.isArray(data.nodes) ? data.nodes : (activeDagNodes || []);
    const audioIds = data.isFastFailed ? [] : (data.generatedAudioIds || getRunScopedGeneratedAssetIds(data.runId, 'audio'));
    return {
      ...(audioIds.length ? { generatedAudioIds: audioIds, generatedAssetIds: [...(data.generatedImageIds || []), ...audioIds] } : {}),
      runId: data.runId,
      baseRunId: data.baseRunId || data.runId,
      revision: data.revision || 1,
      isReRun: data.revision > 1,
      roundIndex: data.roundIndex || window._activeRequestRoundIndex || window._lastChatEnvelope?.round_index || window.chatRoundIndex || 1,
      userPrompt: data.userPrompt,
      assistantOutput: data.finalOutput,
      assets: window.currentRoundAssets || [],
      targetLanguage: frozen?.targetLanguage || constraints?.target_language || 'auto',
      outputStyle: frozen?.outputStyle || constraints?.output_style || 'concise',
      generatedImageIds: data.isFastFailed ? [] : (data.generatedImageIds || []),
      template: window.currentRunningTemplateObj || null,
      candidateTemplates: currentCandidateTemplates || [],
      nodes: JSON.parse(JSON.stringify(sourceNodes)),
      steps: data.steps || [],
      intentState: window.currentRoundIntentState || null,
      branchId: window.activeBranchId,
      resolvedPlan: frozen?.frozenResolvedPlan || null,
      isFastFailed: !!data.isFastFailed,
      cost: data.cost,
      duration: data.duration,
      cached: !!data.cached,
      timestamp: Date.now()
    };
  }

  async function resolveInterruptedRun(context) {
    const { sessionId, assistantId, accountId, clientOpId, userText, isSwitch, signal } = context;
    const isCurrent = () => window.chatSessionId === sessionId && window.historyAccountId === accountId &&
      currentActiveAssistantId === assistantId && !signal.aborted;
    if (!isCurrent()) return '';
    isAwaitingRunResult = true;
    setWorkflowExecutionLocked(true);
    if (streamingRafMap.has(assistantId)) cancelAnimationFrame(streamingRafMap.get(assistantId));
    streamingRafMap.delete(assistantId);
    streamingTextBuffers.delete(assistantId);
    const isEn = getLocale() === 'en';
    const response = document.getElementById('response-text-' + assistantId);
    document.getElementById('gallery-' + assistantId)?.remove();
    const actions = document.getElementById('actions-' + assistantId);
    if (actions) actions.classList.remove('is-visible');
    const pending = document.createElement('div');
    pending.className = 'dag-execution-error-banner';
    const label = document.createElement('div');
    label.textContent = context.replayed
      ? (isEn ? 'Checking the saved result…' : '正在读取已保存结果…')
      : (isEn ? 'Connection ended. Checking the result…' : '连接已中断，正在确认本次结果…');
    pending.appendChild(label);
    response?.replaceChildren(pending);
    let savedRunId = context.runId || window._activeServerRunId;
    let commitConfirmed = !!context.restored;

    const checkResult = async () => {
      if (!isCurrent() || !isAwaitingRunResult) return '';
      const query = new URLSearchParams(savedRunId ? { runId: savedRunId } : { clientOpId });
      let result;
      try {
        const res = await fetch('/api/session/' + encodeURIComponent(sessionId) + '/run-result?' + query, { signal });
        if (res.status === 410) result = { status: 'failed' };
        else if (res.ok) result = await res.json();
      } catch (error) {
        if (!signal.aborted) console.warn('Run result lookup failed:', error);
      }
      if (!isCurrent()) return '';

      if (clientOpId && result?.run_id && !savedRunId) trackFirstRun(context, result.run_id);
      if (result?.status === 'failed') clearFirstRun(accountId, sessionId, savedRunId, clientOpId);
      if (result?.status === 'committed' || result?.status === 'failed' || result?.status === 'not_found') {
        const banner = document.querySelector('.dag-awaiting-commit-recovery-banner');
        if (banner?.dataset.runId === savedRunId) banner.remove();
        if (savedRunId && window._awaitingCommitMeta?.run_id === savedRunId) setAwaitingCommitResolutionState(false);
      }
      if (result?.status === 'committed') {
        window._activeServerRunId = result.run_id;
        window._isCurrentTurnRolledBack = false;
        const head = historyHead(result.state);
        const runIsLatest = head?.id === result.base_run_id && head?.revision === result.revision;
        if (runIsLatest) commitStagedCanvasDraft(activeDagNodes);
        else rollbackStagedCanvasDraft();
        const output = sanitizePromptLeakage(result.final_output);
        const media = result.generated_media || [];
        const useActiveNodes = !context.restored && runIsLatest;
        if (useActiveNodes) {
          confirmCommittedMediaForRun(activeDagNodes, {
            accountId,
            sessionId,
            runId: result.run_id,
            confirmedAssetIds: media.map(asset => asset.asset_id)
          });
        }
        const round = buildHistoryRound({
          runId: result.run_id, baseRunId: result.base_run_id, revision: result.revision,
          roundIndex: result.round_index, userPrompt: context.restored ? (result.user_prompt ?? userText) : userText, finalOutput: output,
          generatedImageIds: media.filter(asset => asset.modality === 'image').map(asset => asset.asset_id),
          generatedAudioIds: media.filter(asset => asset.modality === 'audio').map(asset => asset.asset_id),
          nodes: useActiveNodes ? activeDagNodes : []
        });
        if (context.restored) {
          const commit = result.state?.commits?.[result.base_run_id];
          round.assets = restoredRunAssets(result.state, commit);
          round.template = null;
          round.nodes = [];
          round.candidateTemplates = [];
          round.resolvedPlan = null;
        }
        if (!runIsLatest) {
          // This lookup can finish after another tab commits a newer round.
          round.template = null;
          round.nodes = [];
        }
        if (response) {
          response.innerHTML = safeRenderMarkdown(output);
          if (media.length) {
            const gallery = document.createElement('div');
            gallery.className = 'chat-multimodal-gallery';
            for (const asset of media) {
              if (asset.modality !== 'image' && asset.modality !== 'audio') continue;
              appendGeneratedMedia(gallery, {
                id: asset.asset_id, url: historyAssetUrl(asset), name: asset.filename, mimeType: asset.mime_type,
                runId: result.run_id, modality: asset.modality
              });
            }
            response.appendChild(gallery);
          }
        }
        actions?.classList.add('is-visible');
        window._currentStagedNewFiles = [];
        window.currentRoundAssets?.forEach(asset => { asset.isNew = false; });
        window._currentRoundFrozenInput?.frozenAssets?.forEach(asset => { asset.isNew = false; });
        saveTraceToHistory({ sessionId, title: round.userPrompt.slice(0, 30), round });
        activeRunLookup = null;
        isAwaitingRunResult = false;
        window._currentPreFlightSnapshot = null;
        window._activeRequestRoundIndex = null;
        hydrateGitStateFromServer(result.state, { preserveCanvasRevision: !useActiveNodes });
        setWorkflowExecutionLocked(false);
        document.getElementById('dag-sink-anchor')?.classList.add('completed');
        return output;
      }

      if (result?.status === 'failed' || result?.status === 'not_found') {
        activeRunLookup = null;
        isAwaitingRunResult = false;
        handleSSEMessage('dag_error', { incomplete: true, error: isEn
          ? 'The response was incomplete. No partial text was saved. You can try again.'
          : '响应未完整结束，半截内容未保存。可以重试。' }, assistantId, userText);
        if (result.state?.commit_order?.length) hydrateGitStateFromServer(result.state, { preserveCanvasRevision: true });
        if (!isSwitch) {
          const input = document.getElementById('chat-input');
          if (input && !input.value) input.value = userText;
        }
        return '';
      }

      if (!commitConfirmed && result?.state?.occupancy_phase === 'AWAITING_COMMIT' &&
          result.state.awaiting_commit?.run_id === result.run_id) {
        savedRunId = result.run_id;
        activeRunLookup.runId = savedRunId;
        hydrateGitStateFromServer(result.state);
      }
      label.textContent = isEn ? 'Result not confirmed yet.' : '本次结果仍待确认。';
      return '';
    };
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'top-action-btn';
    retry.textContent = isEn ? 'Check result' : '检查结果';
    retry.disabled = true;
    pending.appendChild(retry);
    let inFlight;
    const check = () => {
      if (!inFlight) {
        retry.disabled = true;
        inFlight = checkResult().finally(() => { inFlight = null; retry.disabled = false; });
      }
      return inFlight;
    };
    const checkAfterCommit = async () => {
      commitConfirmed = true;
      if (inFlight) await inFlight;
      if (isCurrent() && isAwaitingRunResult) return check();
      return '';
    };
    activeRunLookup = { sessionId, accountId, runId: savedRunId, check, checkAfterCommit };
    retry.onclick = check;
    return check();
  }

  function setRouteLabel(element, status, latency) {
    if (!element) return;
    delete element.dataset.i18n;
    element.dataset.arbStatus = status;
    if (Number.isFinite(latency) && latency >= 0) element.dataset.measuredMs = String(latency);
    else delete element.dataset.measuredMs;
    element.textContent = getCompactArbitrationText(status === 'blocked', status === 'unreachable', latency);
  }

  function markRoutingFailed(runId) {
    const pill = document.getElementById('arb-pill-' + runId);
    const text = document.getElementById('arb-text-' + runId);
    if (!text || pill?.classList.contains('locked')) return;
    pill?.classList.add('locked');
    text.dataset.i18n = 'ui.route_fail';
    text.textContent = t('ui.route_fail');
  }

  async function checkBusySession(scope, expectedRunId, target) {
    if (!scope.current()) return;
    const flow = document.getElementById('messages-flow');
    const existing = flow?.querySelector('.dag-awaiting-commit-recovery-banner');
    existing?.remove();
    setAwaitingCommitResolutionState(true, { run_id: expectedRunId, can_retry_commit: false });
    const state = await fetch('/api/session/' + encodeURIComponent(scope.sessionId) + '/state')
      .then(r => r.ok ? r.json() : null).catch(() => null);
    if (!scope.current() || window._awaitingCommitMeta?.run_id !== expectedRunId) return;
    const pending = state?.occupancy_phase === 'AWAITING_COMMIT' && state.awaiting_commit;
    const valid = pending && pending.run_id === expectedRunId && state.active_run_id === expectedRunId;
    const finished = state && state.occupancy_phase === null;
    if (finished || valid) hydrateGitStateFromServer(state, { preserveCanvasRevision: true });
    if (finished || (state?.active_run_id && state.active_run_id !== expectedRunId) ||
        state?.occupancy_phase === 'EXECUTING') {
      setAwaitingCommitResolutionState(false);
      showRunFailure(target, 'ui.busy');
      return;
    }
    const banner = valid ? flow?.querySelector('.dag-awaiting-commit-recovery-banner') : null;
    showRunFailure(target, banner ? 'ui.pending_other_tab' : 'ui.check_pending_failed');
    const check = document.createElement('button');
    check.type = 'button';
    check.className = 'chat-action-btn';
    check.dataset.i18n = 'ui.check_pending';
    check.textContent = t('ui.check_pending');
    check.onclick = () => {
      if (!scope.current() || window._awaitingCommitMeta?.run_id !== expectedRunId) return;
      if (banner?.querySelector('button:disabled')) return;
      check.disabled = true;
      return checkBusySession(scope, expectedRunId, target);
    };
    (banner || target || flow)?.appendChild(check);
  }

  function showRunFailure(container, key) {
    if (!container) return;
    const banner = document.createElement('div');
    banner.className = 'dag-execution-error-banner';
    banner.setAttribute('role', 'alert');
    const heading = document.createElement('strong');
    heading.dataset.i18n = 'ui.failed';
    heading.textContent = t('ui.failed');
    const reason = document.createElement('div');
    reason.dataset.i18n = key;
    reason.textContent = t(key);
    banner.appendChild(heading);
    banner.appendChild(reason);
    container.replaceChildren(banner);
    const tab = document.getElementById('tab-btn-stream');
    if (window.innerWidth <= 1024 && tab && !tab.classList.contains('active') && !tab.querySelector('.run-alert')) {
      const alert = document.createElement('span');
      alert.className = 'run-alert';
      alert.dataset.i18n = 'ui.unread';
      alert.textContent = t('ui.unread');
      tab.appendChild(alert);
    }
  }

  function requestError(status, code) {
    const key = code === 'browser_model_revision_required' ? 'ui.newer'
      : code === 'insufficient_quota' ? 'error.insufficientCredits'
      : code === 'payload_too_large' || code === 'too_many_assets' || status === 413 ? 'ui.too_large'
      : status === 401 ? 'chat.loginRequired'
      : status === 409 ? (isAwaitingCommitResolution ? 'ui.pending' : 'ui.busy')
      : status >= 500 ? 'ui.unavailable' : 'ui.submit_error';
    return Object.assign(new Error(key), { displayKey: key });
  }

  async function sendChatMessage(reRouteOptions = {}) {
    if (reRouteOptions.isSwitch && window._currentRoundFrozenInput?.readOnly) return;
    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    if (!user) {
      if (reRouteOptions.isSwitch) rollbackStagedCanvasDraft();
      if (typeof authInitState !== 'undefined' && authInitState === 'checking') {
        localToast(t('history.auth_checking'), 'info');
        return;
      }
      window.showModal(t('chat.loginRequired'), t('chat.loginToSend'), t('auth.goToLogin'), () => { window.location.href = '/login.html'; });
      return;
    }

    // Only the server can determine whether this request needs paid inference.

    if (isWorkflowExecuting || isAwaitingCommitResolution) {
      return;
    }
    if (typeof _historyRecoveryState !== 'undefined' &&
        _historyRecoveryState &&
        _historyRecoveryState.accountId === window.historyAccountId &&
        _historyRecoveryState.sessionId === window.chatSessionId) {
      if (_historyRecoveryState.status === 'deleted') {
        localToast(t('history.session_deleted'), 'warning');
        return;
      }
      if (_historyRecoveryState.status === 'unauthorized') {
        localToast(t('history.access_denied'), 'warning');
        return;
      }
      if (!_historyRecoveryState.stateOk) {
        localToast(t('history.retry_required_before_send'), 'warning');
        return;
      }
    }
    if (!reRouteOptions.isSwitch && window.pendingModifiedRoleIds && window.pendingModifiedRoleIds.size > 0) {
      localToast(isEn ? 'Please run canvas changes first before starting a new turn' : '请先点击运行画布修改，再进行新一轮对话', 'info');
      return;
    }

    const input = document.getElementById('chat-input');
    let rawInputText = reRouteOptions.isSwitch
      ? (window._currentRoundFrozenInput?.userText ?? reRouteOptions.customPrompt ?? window.lastUserPrompt ?? '')
      : input.value.trim();

    // Only a branch button confirms a destination. Send typed clarification through
    // the same safety and intent checks as the original request.
    const pending = !reRouteOptions.isSwitch && window._pendingClarificationContext;
    const resolvedClarificationTargetBranchId = pending ? reRouteOptions.resolvedClarificationTargetBranchId : undefined;
    let effectiveSelectedFiles = selectedFiles;
    if (pending) {
      if (!resolvedClarificationTargetBranchId && !input.value.trim()) return;
      rawInputText = [pending.originalPrompt, input.value.trim()].filter(Boolean).join('\n');
      const combined = [...new Set([...(pending.stagedFiles || []), ...selectedFiles])];
      if (combined.length > MAX_FILES) {
        localToast(t('error.maxFiles', { n: MAX_FILES }));
        return;
      }
      effectiveSelectedFiles = combined;
    }
    const userText = rawInputText;
    if (reRouteOptions.isSwitch) {
      const frozenAssetsCount = window._currentRoundFrozenInput?.frozenAssets?.length || window.currentRoundAssets?.length || 0;
      if (!userText && frozenAssetsCount === 0) {
        rollbackStagedCanvasDraft();
        return;
      }
    } else {
      if (!userText && effectiveSelectedFiles.length === 0) {
        return;
      }
      if (effectiveSelectedFiles.some(f => f.uploadStatus === 'uploading')) {
        localToast(isEn ? 'Attachments are uploading, please wait...' : '附件正在上传中，请稍候...', 'info');
        return;
      }
      if (effectiveSelectedFiles.some(f => f.uploadStatus === 'error')) {
        localToast(isEn ? 'Some attachments failed to upload. Please remove or retry before submitting.' : '部分附件上传失败，请移除或重新上传后再提交。', 'warning');
        return;
      }
      if (pending) selectedFiles = effectiveSelectedFiles;
    }

    const clientOpId = reRouteOptions.retryClientOpId || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : ('op-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)));
    document.querySelector('#tab-btn-stream .run-alert')?.remove();
    historyOpenRequest++;
    window._activeServerRunId = null;
    window._pendingClientTailCommit = null;

    const gsAtPreflight = window.gitState || createEmptyGitState();
    const activeBranchHeadAtPreflight = gsAtPreflight.branches?.[gsAtPreflight.activeBranchId || 'main']?.headCommitId || null;
    const currentRoundBaseId = window._currentRoundFrozenInput?.baseRunId || null;
    const resolvedSwitchBaseCommitId =
      currentRoundBaseId && gsAtPreflight.commits?.[currentRoundBaseId]
        ? currentRoundBaseId
        : (!currentRoundBaseId && activeBranchHeadAtPreflight && gsAtPreflight.commits?.[activeBranchHeadAtPreflight] && !window._isCurrentTurnRolledBack)
          ? activeBranchHeadAtPreflight
          : undefined;
    const effectiveSwitchIsReRun = !!(reRouteOptions.isSwitch && resolvedSwitchBaseCommitId);
    const previousFrozenInput = window._currentRoundFrozenInput
      ? JSON.parse(JSON.stringify(window._currentRoundFrozenInput))
      : null;
    const previousLastUserPrompt = window.lastUserPrompt || '';
    const confirmedRoundAtPreflight = Math.max(
      Number(window.chatRoundIndex) || 0,
      computeConfirmedSessionRoundIndex(gsAtPreflight)
    );
    const requestRoundIdx = effectiveSwitchIsReRun
      ? (
          Number(gsAtPreflight.commits?.[resolvedSwitchBaseCommitId]?.round_index) ||
          Number(window._currentRoundFrozenInput?.roundIndex) ||
          confirmedRoundAtPreflight ||
          1
        )
      : (confirmedRoundAtPreflight + 1);

    if (!reRouteOptions.isSwitch) {
      window._stagedCanvasDraft = null;
      window.originalNodeConfigs = {};
      window.activeChosenRoleModels = {};
      window.activeCustomRolePrompts = {};
      if (window.pendingModifiedRoleIds) window.pendingModifiedRoleIds.clear();
      updateRerouteButtonState();
      window.lastUserPrompt = userText;
      window.currentDagBaseSummary = window.lastRoundSummary || '';
      const currentTargetLang = readPreference('nanomesh_lang') || 'auto';
      const currentOutputStyle = readPreference('nanomesh_style') || 'concise';
      // Freeze input baseline for potential re-runs / micro-tuning revisions on this exact round
      window._currentRoundFrozenInput = {
        userText: userText,
        selectedFiles: JSON.parse(JSON.stringify(selectedFiles || [])),
        frozenAssets: [], // will be sealed once currentAssets is constructed below
        targetLanguage: currentTargetLang,
        outputStyle: currentOutputStyle,
        baseSummary: window.currentDagBaseSummary,
        roundIndex: requestRoundIdx,
        baseRunId: null, // populated authoritatively by server dag_plan.run_id
        committedRevision: 1,
        revision: 1
      };
    } else if (window._currentRoundFrozenInput) {
      if (effectiveSwitchIsReRun) {
        // In-flight candidate revision (NOT committed yet until execution completes successfully)
        const nextRev = (window._currentRoundFrozenInput.committedRevision || window._currentRoundFrozenInput.revision || 1) + 1;
        window._currentRoundFrozenInput.candidateRevision = nextRev;
        window._currentRoundFrozenInput.roundIndex = requestRoundIdx;
      } else {
        window._currentRoundFrozenInput.baseRunId = null;
        window._currentRoundFrozenInput.candidateRevision = null;
        window._currentRoundFrozenInput.committedRevision = 1;
        window._currentRoundFrozenInput.revision = 1;
        window._currentRoundFrozenInput.roundIndex = requestRoundIdx;
      }
    }

    // Trigger Stage 2: The "Panic" Split Transition
    closeAssetDetailDrawer(false);
    _locateMessageRequestSeq++;
    workspaceView.beginRun(window.historyAccountId ? gsAtPreflight : null, reRouteOptions.isSwitch, getWorkspaceSyncOptions());
    setWorkflowActive(true);
    setWorkflowExecutionLocked(true);

    // Local UI Run ID for scoping DOM rows before server mints authoritative run_id
    const candidateRev = (effectiveSwitchIsReRun && window._currentRoundFrozenInput)
      ? (window._currentRoundFrozenInput.candidateRevision || (window._currentRoundFrozenInput.revision || 1) + 1)
      : 1;
    const runId = (effectiveSwitchIsReRun && resolvedSwitchBaseCommitId)
      ? `${resolvedSwitchBaseCommitId}-rev${candidateRev}`
      : 'run-' + Date.now();
    currentActiveRunId = runId;

    // Show Unified Control Bar (bound to current active route)
    const controlBar = document.getElementById('unified-control-bar') || document.getElementById('macro-workflow-bar');
    if (controlBar) controlBar.style.display = 'inline-flex';
    macroRouteSnapshot = false;
    renderMacroRoute();

    const messagesFlow = document.getElementById('messages-flow');

    // Resolve User Avatar
    const u = window.currentUser;
    let userAvatarHtml = '<span class="msg-avatar-initial">U</span>';
    if (u && u.avatar_url) {
      userAvatarHtml = `<img src="${escapeHtml(u.avatar_url)}" class="msg-avatar-img" alt="User">`;
    } else if (u && u.username) {
      userAvatarHtml = `<span class="msg-avatar-initial">${escapeHtml(u.username.charAt(0).toUpperCase())}</span>`;
    }

    // 1. Render User Message Row (Strict Left Aligned with Avatar & Ghost Surface)
    if (!reRouteOptions.isSwitch) {
      const userRow = document.createElement('div');
      userRow.className = 'chat-msg-row user';
      userRow.id = 'user-row-' + runId;
      userRow.dataset.runId = runId;
      userRow.dataset.baseRunId = runId;
      _currentActiveUserRowId = userRow.id;
      
      let attachmentsHtml = '';
      if (selectedFiles.length > 0) {
        const liveDisambiguators = computeSessionAssetPrefixes([
          ...selectedFiles,
          ...(window.gitState?.assetVault ? Object.values(window.gitState.assetVault) : [])
        ], 6);
        attachmentsHtml = '<div class="user-attachments-grid">' + 
          selectedFiles.map(f => {
            const aid = String(f.assetId || f.id || '');
            const prefix = aid ? (liveDisambiguators.get(aid) || '') : '';
            const displayName = prefix && f.name !== aid ? `${f.name} #${prefix}` : f.name;
            const sizeStr = formatFileSize(f.size);
            const assetAttr = aid ? ` data-asset-id="${escapeHtml(aid)}"` : '';
            const runAttr = ` data-run-id="${escapeHtml(runId)}"`;
            const traceBtnHtml = aid
              ? `<button type="button" class="msg-asset-trace-btn" data-action="trace-asset" data-asset-id="${escapeHtml(aid)}" data-run-id="${escapeHtml(runId)}" title="${escapeHtml(t('workspace.asset.trace_title'))}">${escapeHtml(t('workspace.asset.trace_btn'))}</button>`
              : '';
            const isImg = f.previewUrl || (f.type && f.type.startsWith('image/')) || f.modality === 'image';
            if (isImg && f.previewUrl) {
              return `
                <div class="user-asset-card"${assetAttr}${runAttr} title="${escapeHtml(displayName)} (${sizeStr})">
                  <div class="user-asset-thumb-box">
                    <img src="${escapeHtml(f.previewUrl)}" class="user-asset-thumb-img" alt="${escapeHtml(displayName)}" />
                  </div>
                  <div class="user-asset-meta-col">
                    <span class="user-asset-filename">${escapeHtml(displayName)}</span>
                    <span class="user-asset-filesize">${sizeStr}</span>
                  </div>
                  ${traceBtnHtml}
                </div>
              `;
            } else {
              const isPdf = (f.name || '').toLowerCase().endsWith('.pdf') || f.modality === 'pdf';
              const docIcon = isPdf ? '📄' : f.modality === 'audio' ? '🎙️' : '📎';
              return `
                <div class="user-asset-card"${assetAttr}${runAttr} title="${escapeHtml(displayName)} (${sizeStr})">
                  <div class="user-asset-thumb-box is-doc">
                    <span class="user-asset-doc-icon">${docIcon}</span>
                  </div>
                  <div class="user-asset-meta-col">
                    <span class="user-asset-filename">${escapeHtml(displayName)}</span>
                    <span class="user-asset-filesize">${sizeStr}</span>
                  </div>
                  ${traceBtnHtml}
                </div>
              `;
            }
          }).join('') +
          '</div>';
      }

      userRow.innerHTML = `
        <div class="msg-avatar-col">
          <div class="msg-avatar-badge user-avatar-badge">${userAvatarHtml}</div>
        </div>
        <div class="msg-content-col">
          <!-- Inline Telemetry Metadata Bar: rendered directly above current user prompt bubble -->
          <div class="telemetry-meta-bar" id="telemetry-bar-${escapeHtml(runId)}">
            <div class="telemetry-pill arb-telemetry-pill" id="arb-pill-${escapeHtml(runId)}">
              <span class="arb-text" data-i18n="ui.routing" id="arb-text-${escapeHtml(runId)}">${t('ui.routing')}</span>
            </div>
            <div class="telemetry-pill intent-telemetry-pill" id="intent-pill-${escapeHtml(runId)}" style="display:none;"></div>
            <div class="telemetry-pill cache-telemetry-pill" id="cache-pill-${escapeHtml(runId)}" style="display:none;">
              <span data-i18n="arb.cache_hit">${t('arb.cache_hit')}</span>
            </div>
          </div>
          <!-- Ghost Surface User Bubble -->
          <div class="chat-bubble-user">
            ${attachmentsHtml}
            <div class="chat-user-text">${escapeHtml(userText)}</div>
            <div class="user-action-row">
              <button class="chat-action-btn copy-btn" data-i18n-title="chat.copy" data-i18n-aria-label="chat.copy" title="${t('chat.copy')}" aria-label="${t('chat.copy')}">
                <svg class="copy-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                <svg class="check-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#10b981" stroke-width="2.5" style="display:none;"><polyline points="20 6 9 17 4 12"></polyline></svg>
                <span class="btn-text" data-i18n="chat.copy">${t('chat.copy')}</span>
              </button>
            </div>
          </div>
        </div>
      `;
      messagesFlow.appendChild(userRow);
    }

    // 2. Render Assistant Message Row (Strict Left Aligned with NanoMesh Logo Avatar)
    const assistantRow = document.createElement('div');
    assistantRow.className = 'chat-msg-row assistant';
    const assistantId = 'assistant-msg-' + Date.now();
    assistantRow.id = assistantId;
    assistantRow.dataset.runId = runId;
    assistantRow.dataset.baseRunId = reRouteOptions.isSwitch
      ? (window._currentRoundFrozenInput?.baseRunId || runId)
      : runId;
    assistantRow.dataset.revision = String(candidateRev);
    currentActiveAssistantId = assistantId;

    assistantRow.innerHTML = `
      <div class="msg-avatar-col">
        <div class="msg-avatar-badge mesh-avatar-badge" title="NanoMesh Engine">
          <span class="mesh-logo-glyph">◎</span>
        </div>
      </div>
      <div class="msg-content-col">
        <div class="chat-bubble-assistant">
          <div class="assistant-steps-stream" id="assistant-steps-${assistantId}"></div>
          <div class="chat-response-wrapper">
            <div class="chat-response-text" id="response-text-${assistantId}">
              <span style="color:var(--text-secondary); font-size:0.85rem; animation: pulseGlow 1.5s infinite;">⚡ ${isEn ? 'NanoMesh Orchestrating...' : 'NanoMesh 调度执行中...'}</span>
            </div>
            <div class="chat-response-actions" id="actions-${assistantId}">
              <button class="chat-action-btn copy-btn" data-i18n-title="chat.copy" data-i18n-aria-label="chat.copy" title="${t('chat.copy')}" aria-label="${t('chat.copy')}">
                <svg class="copy-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                <svg class="check-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="#10b981" stroke-width="2.5" style="display:none;"><polyline points="20 6 9 17 4 12"></polyline></svg>
                <span class="btn-text" data-i18n="chat.copy">${t('chat.copy')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    messagesFlow.appendChild(assistantRow);
    const scrollContainer = document.getElementById('chat-messages');
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;

    // Persist attached assets into session vault and identify newly supplemented files
    // Canvas micro-tuning (isSwitch: true) must NEVER ingest unsubmitted attachments from the right-side chat input.
    window.sessionAssets = window.sessionAssets || [];
    const newlySelectedFiles = reRouteOptions.isSwitch
      ? []
      : ((selectedFiles && selectedFiles.length > 0) ? [...selectedFiles] : []);
    const hasNewUploads = newlySelectedFiles.length > 0;

    const resolveModality = (f) => {
      let modality = f.modality;
      if (!modality) {
        if (f.inMemoryText) modality = 'text_doc';
        else {
          const mime = (f.type || f.mime_type || '').toLowerCase();
          if (mime.startsWith('image/')) modality = 'image';
          else if (mime.startsWith('audio/')) modality = 'audio';
          else modality = 'text_doc';
        }
      }
      return modality === 'pdf' ? 'text_doc' : modality;
    };

    const newUploadModalities = newlySelectedFiles.map(resolveModality);

    // 1. Pre-flight Snapshot for Atomic Rollback on Fast-Failed / Error / Clarification
    window._currentPreFlightSnapshot = {
      runId,
      assistantId,
      sessionId: window.chatSessionId,
      accountId: window.historyAccountId,
      isSwitch: !!reRouteOptions.isSwitch,
      effectiveSwitchIsReRun,
      chatRoundIndex: confirmedRoundAtPreflight,
      requestRoundIndex: requestRoundIdx,
      gitStateSnapshot: JSON.parse(JSON.stringify(gsAtPreflight)),
      sessionAssets: JSON.parse(JSON.stringify(window.sessionAssets || [])),
      currentRoundAssets: JSON.parse(JSON.stringify(window.currentRoundAssets || [])),
      lastRoundSummary: window.lastRoundSummary,
      currentDagBaseSummary: window.currentDagBaseSummary,
      activeBranchId: window.activeBranchId || 'main',
      sessionBranches: JSON.parse(JSON.stringify(window.sessionBranches || { 'main': { branchId: 'main', isMediaBranch: false, lastValidSummary: '' } })),
      lastUserPrompt: previousLastUserPrompt,
      frozenInputSnapshot: previousFrozenInput
    };
    window._activeRequestRoundIndex = requestRoundIdx;

    // 2. Stage new files WITHOUT prematurely assigning branchId (wait for JEV & atomic commit)
    window._currentStagedNewFiles = newlySelectedFiles.map(f => ({
      ...f,
      isNew: true,
      modality: resolveModality(f),
      introducedRound: requestRoundIdx
    }));
    window._currentRoundGeneratedAssets = [];
    resetRunTrackingCaches();
    window._pendingRoundTrace = null;
    window._isCurrentTurnRolledBack = false;
    window._isCurrentTurnClarification = false;

    // In this round, build activeAssets list:
    // - On canvas micro-tuning re-runs (isSwitch: true), isolate strictly to the frozen round input baseline.
    // - On committed multi-round turns, send ONLY newly submitted attachments in assets_manifest (server ledger supplies historical lineage).
    const gsAtBuild = window.gitState || createEmptyGitState();
    const hasCommittedHistory = Array.isArray(gsAtBuild.commitOrder) && gsAtBuild.commitOrder.length > 0;
    let currentAssets;
    if (reRouteOptions.isSwitch && window._currentRoundFrozenInput && Array.isArray(window._currentRoundFrozenInput.frozenAssets)) {
      currentAssets = JSON.parse(JSON.stringify(window._currentRoundFrozenInput.frozenAssets)).map(f => ({
        ...f,
        isNew: effectiveSwitchIsReRun ? false : !!f.isNew
      }));
    } else if (reRouteOptions.isSwitch && Array.isArray(window.currentRoundAssets)) {
      currentAssets = window.currentRoundAssets.map(f => ({
        ...f,
        isNew: effectiveSwitchIsReRun ? false : !!f.isNew,
        modality: resolveModality(f)
      }));
    } else if (hasCommittedHistory) {
      currentAssets = [...window._currentStagedNewFiles];
    } else {
      const baseAssetSource = window.sessionAssets || [];
      const historicalAssets = baseAssetSource.map(f => ({
        ...f,
        isNew: false,
        modality: resolveModality(f)
      }));
      currentAssets = [...historicalAssets, ...window._currentStagedNewFiles];
    }

    // Snapshot assets for current dialogue round persistence
    window.currentRoundAssets = currentAssets.map(f => ({
      name: f.name || 'attachment',
      size: f.size ?? f.file_size ?? 0,
      type: f.type || f.mime_type || '',
      modality: f.modality || resolveModality(f),
      assetId: f.assetId || f.id,
      r2Key: f.r2Key || f.r2_key,
      previewUrl: f.previewUrl || f.url || '',
      inMemoryText: f.inMemoryText,
      isNew: effectiveSwitchIsReRun ? false : !!f.isNew
    }));

    // Seal frozen assets baseline for new round
    if (!reRouteOptions.isSwitch && window._currentRoundFrozenInput) {
      window._currentRoundFrozenInput.frozenAssets = JSON.parse(JSON.stringify(window.currentRoundAssets));
    }

    window.activeRoundPayload = {
      prompt: userText,
      files: [...window.currentRoundAssets]
    };

    if (!reRouteOptions.isSwitch) {
      if (pending) window._pendingClarificationContext = null;
      stopPromptTyping();
      input.value = '';
      input.style.height = 'auto';
      selectedFiles = [];
      renderFileChips();
    }

    // Build Cross-Branch Session Asset Ledger from immutable Asset Vault
    const gs = window.gitState || createEmptyGitState();
    const vaultAssets = Object.values(gs.assetVault || {});
    const ledgerSource = vaultAssets.length > 0 ? vaultAssets : (window.sessionAssets || []);
    const sessionAssetLedger = ledgerSource.map(a => ({
      asset_id: a.assetId || a.id || a.name,
      filename: a.name || a.filename || 'attachment',
      modality: a.modality || resolveModality(a),
      mime_type: a.mime_type || a.type,
      file_size: a.file_size ?? a.size ?? 0,
      introduced_round: a.introducedRound || a.introduced_round || 1,
      introduced_commit_id: a.introducedCommitId || a.introduced_commit_id,
      branch_id: a.branchId || a.branch_id || 'main',
      r2_key: a.r2_key || a.r2Key,
      source_digest: a.sourceDigest || a.source_digest || a.r2Key || a.r2_key || a.assetId || a.id,
      origin: a.origin || 'upload',
      summary_snippet: a.summarySnippet || a.summary_snippet,
      cached_perceptual_text: a.cachedPerceptualText || a.cached_perceptual_text
    }));

    // Build Branch Catalog from Git Branches (no hardcoded media overrides)
    const activeBranchId = gs.activeBranchId || window.activeBranchId || 'main';
    const activeBranch = gs.branches[activeBranchId] || window.sessionBranches?.[activeBranchId];
    const activeBranchSummary = effectiveSwitchIsReRun
      ? undefined
      : ((activeBranch && activeBranch.lastValidSummary)
          || window.currentDagBaseSummary
          || window.lastRoundSummary
          || undefined);

    const branchCatalog = Object.values(gs.branches || window.sessionBranches || {}).map(b => ({
      branch_id: b.branchId,
      topic: b.topic || (b.isMediaBranch ? '多模态媒体分析' : '常规任务对话'),
      is_media: !!b.isMediaBranch,
      last_summary: b.lastValidSummary || '',
      is_active: b.branchId === activeBranchId,
      lineage_asset_ids: Array.isArray(b.lineageAssetIds) ? b.lineageAssetIds : [],
      head_commit_id: b.headCommitId || null
    }));

    const rawEffectiveUserText = (reRouteOptions.isSwitch && window._currentRoundFrozenInput)
      ? window._currentRoundFrozenInput.userText
      : userText;
    const effectiveUserText = rawEffectiveUserText || (currentAssets.length > 0 ? (isEn ? 'Please analyze and process the attached materials.' : '请解析附带材料并输出核心结论') : '');
    const effectiveBaseSummary = (effectiveSwitchIsReRun && window._currentRoundFrozenInput)
      ? ''
      : (window.currentDagBaseSummary || '');
    const effectiveTargetLang = (reRouteOptions.isSwitch && window._currentRoundFrozenInput?.targetLanguage)
      ? window._currentRoundFrozenInput.targetLanguage
      : (readPreference('nanomesh_lang') || 'auto');
    const effectiveOutputStyle = (reRouteOptions.isSwitch && window._currentRoundFrozenInput?.outputStyle)
      ? window._currentRoundFrozenInput.outputStyle
      : (readPreference('nanomesh_style') || 'concise');
    const currentRoundIdx = requestRoundIdx;

    // Build Unified Protocol Envelope
    const envelope = {
      envelope_id: crypto.randomUUID(),
      session_id: window.chatSessionId,
      round_index: currentRoundIdx,
      instruction_payload: effectiveUserText,
      assets_manifest: currentAssets.map(f => ({
        asset_id: f.assetId || f.id || crypto.randomUUID(),
        modality: f.modality || resolveModality(f),
        mime_type: f.type || f.mime_type || 'text/plain',
        file_size: f.size ?? f.file_size ?? 0,
        r2_key: f.r2Key || f.r2_key || null,
        in_memory_text: f.inMemoryText || null,
        in_memory_data: null,
        consumed: false,
        source_digest: f.r2Key || f.r2_key || (f.name + '-' + (f.inMemoryText ? f.inMemoryText.length : (f.size ?? f.file_size ?? 0))),
        is_new: !!f.isNew,
        filename: f.name || 'attachment'
      })),
      constraint_context: {
        target_language: effectiveTargetLang,
        output_style: effectiveOutputStyle
      },
      metadata: {
        client_timestamp: Date.now(),
        char_count_total: effectiveUserText.length,
        estimated_input_tokens: Math.ceil(effectiveUserText.length / 2) + 200,
        has_new_upload: hasNewUploads,
        new_upload_count: newlySelectedFiles.length,
        new_upload_modalities: newUploadModalities
      }
    };

    const sendBtn = document.getElementById('send-btn');
    sendBtn.disabled = true;

    // Abort previous running stream if switching
    if (window.activeChatAbortController) {
      try { window.activeChatAbortController.abort(); } catch (e) {}
    }
    window.activeChatAbortController = new AbortController();
    const runRecoveryContext = {
      sessionId: window.chatSessionId,
      accountId: window.historyAccountId,
      signal: window.activeChatAbortController.signal,
      clientOpId,
      assistantId,
      userText,
      isSwitch: !!reRouteOptions.isSwitch
    };

    const requestScope = captureCommitScope();
    const isCurrentRequest = () => requestScope.current() && currentActiveRunId === runId;
    const firstRun = requestRoundIdx === 1 && !effectiveSwitchIsReRun;
    if (firstRun) trackFirstRun(runRecoveryContext);
    let responseReceived = false;
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: window.activeChatAbortController.signal,
        body: JSON.stringify({
          clientOpId,
          isReRun: effectiveSwitchIsReRun,
          baseCommitId: effectiveSwitchIsReRun ? resolvedSwitchBaseCommitId : undefined,
          envelope,
          disableBrowserInference: !!window.disableLocalInference,
          reRouteMode: reRouteOptions.reRouteMode || 'normal',
          chosenTemplateId: reRouteOptions.chosenTemplateId || (reRouteOptions.isSwitch ? window.currentRunningTemplateId : undefined),
          chosenRoleModels: reRouteOptions.reRouteMode === 'switch_template' 
            ? undefined 
            : (reRouteOptions.chosenRoleModels || (reRouteOptions.isSwitch ? window.activeChosenRoleModels : undefined)),
          customRolePrompts: reRouteOptions.reRouteMode === 'switch_template' 
            ? undefined 
            : (reRouteOptions.customRolePrompts || (reRouteOptions.isSwitch ? window.activeCustomRolePrompts : undefined)),
          customNodePrompt: reRouteOptions.customNodePrompt,
          hasPreviousRound: effectiveSwitchIsReRun
            ? false
            : ((gs.commitOrder || []).length > 0 || !!effectiveBaseSummary),
          previousRoundSummary: effectiveBaseSummary || undefined,
          hadMediaAssets: (window.sessionAssets || []).some(a => {
            const m = resolveModality(a);
            return m === 'image' || m === 'audio' || m === 'pdf';
          }),
          hasNewUploads,
          newUploadModalities,
          sessionAssetLedger,
          activeBranchId: activeBranchId,
          activeBranchSummary,
          branchCatalog,
          perceptualCache: gs.perceptualCacheIndex || {},
          resolvedClarificationTargetBranchId: resolvedClarificationTargetBranchId || undefined,
          frozenResolvedPlan: effectiveSwitchIsReRun ? (window._currentRoundFrozenInput?.frozenResolvedPlan || undefined) : undefined,
          capabilities: {
            webgpu_handover_v3: true, browser_model_revision: true
          }
        })
      });

      if (!isCurrentRequest()) return;
      // Cache snapshot for potential multi-step WebGPU continuation
      window._lastChatEnvelope = envelope;
      window._lastOrchestrationOptions = {
        reRouteMode: reRouteOptions.reRouteMode || 'normal',
        chosenTemplateId: reRouteOptions.chosenTemplateId || (reRouteOptions.isSwitch ? window.currentRunningTemplateId : undefined),
        chosenRoleModels: reRouteOptions.chosenRoleModels || (reRouteOptions.isSwitch ? window.activeChosenRoleModels : undefined),
        customRolePrompts: reRouteOptions.customRolePrompts || (reRouteOptions.isSwitch ? window.activeCustomRolePrompts : undefined),
        customNodePrompt: reRouteOptions.customNodePrompt,
        hasPreviousRound: !!(window.currentDagBaseSummary || window.lastRoundSummary),
        previousRoundSummary: (window.currentDagBaseSummary || window.lastRoundSummary) || undefined,
        hadMediaAssets: (window.sessionAssets || []).some(a => {
          const m = resolveModality(a);
          return m === 'image' || m === 'audio' || m === 'pdf';
        }),
        hasNewUploads,
        newUploadModalities,
        sessionAssetLedger,
        activeBranchId: activeBranchId,
        activeBranchSummary,
        branchCatalog,
        perceptualCache: gs.perceptualCacheIndex || {},
        disableBrowserInference: !!window.disableLocalInference
      };

      responseReceived = true;
      if (firstRun && res.status >= 400 && res.status < 500) {
        clearFirstRun(requestScope.accountId, requestScope.sessionId, null, clientOpId);
      }
      if (!res.ok && !reRouteOptions.isSwitch) markRoutingFailed(runId);
      if (res.status === 403) {
        rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: true });
        window.showZeroBalanceModal();
        assistantRow.remove();
        sendBtn.disabled = false;
        return;
      }

      if (res.status === 429) {
        rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: true });
        const rateLimitData = await res.json().catch(() => ({}));
        const retryAfter = rateLimitData.retry_after || 5;
        if (typeof window.showRateLimitModal === 'function') {
          window.showRateLimitModal(retryAfter, t('ui.rate', { seconds: retryAfter }));
        } else {
          localToast(t('ui.rate', { seconds: retryAfter }), 'warning');
        }
        // Restore user prompt in chat input so input text is not lost
        const inputEl = document.getElementById('chat-input');
        if (inputEl && !inputEl.value.trim() && userText) {
          inputEl.value = userText;
          inputEl.style.height = 'auto';
        }
        assistantRow.remove();
        sendBtn.disabled = false;
        return;
      }

      if (res.status === 410) {
        rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: true });
        assistantRow.remove();
        sendBtn.disabled = false;
        localToast(isEn ? 'This conversation has been deleted.' : '该会话已被删除，无法继续提交。', 'warning');
        if (typeof resetToRootInterface === 'function') resetToRootInterface();
        return;
      }

      if (res.status === 409 || res.status === 503) {
        rollbackStagedCanvasDraft();
        const errJson = await res.json().catch(() => ({}));
        if (!isCurrentRequest()) return;
        if (errJson.error === 'session_busy' && errJson.awaiting_commit && errJson.active_run_id) {
          rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: true });
          if (!reRouteOptions.isSwitch && chatInput && !chatInput.value) chatInput.value = userText;
          const target = document.getElementById('response-text-' + assistantId);
          await checkBusySession(requestScope, errJson.active_run_id, target);
          return;
        }
        throw requestError(res.status, errJson.error);
      }

      if (!res.ok) {
        rollbackStagedCanvasDraft();
        const errJson = await res.json().catch(() => ({}));
        throw requestError(res.status, errJson.error);
      }

      // Idempotent first-submit replay: server already completed this client_op_id
      const respContentType = (res.headers.get('content-type') || '').toLowerCase();
      if (respContentType.includes('application/json')) {
        const jsonRes = await res.json().catch(() => ({}));
        if (!isCurrentRequest()) return;
        if (jsonRes && jsonRes.already_completed) {
          window._activeServerRunId = jsonRes.run_id || null;
          if (firstRun && jsonRes.run_id) trackFirstRun(runRecoveryContext, jsonRes.run_id);
          runRecoveryContext.replayed = true;
        }
        await resolveInterruptedRun(runRecoveryContext);
        return;
      }

      async function pumpSSEStream(stream, targetAssistantId, targetUserText, streamOptions = {}) {
        if (!stream) return resolveInterruptedRun(runRecoveryContext);
        const segment = await readChatSSESegment(stream, (event, data) => {
          if (!isCurrentRequest()) return;
          if (firstRun && data?.run_id && event === 'dag_plan') trackFirstRun(runRecoveryContext, data.run_id);
          if (firstRun && (event === 'dag_error' || event === 'clarification_required' || (event === 'dag_complete' &&
              (data.is_security_violation || data.is_unreachable || data.is_clarification_required ||
               (data.state_committed === false && !data.can_retry_commit &&
               !data.has_client_exec && !data.tail_requires_client_commit))))) {
            clearFirstRun(requestScope.accountId, requestScope.sessionId, null, clientOpId);
          }
          return handleSSEMessage(
            event === 'error' ? 'dag_error' : event,
            event === 'error' ? { error: data.message } : data,
            targetAssistantId, targetUserText, pumpSSEStream, streamOptions
          );
        });
        if (!isCurrentRequest() || segment.hasEndEvent) return segment.output;
        if (runRecoveryContext.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return resolveInterruptedRun(runRecoveryContext);
      }

      await pumpSSEStream(res.body, assistantId, userText, { isSwitch: !!reRouteOptions.isSwitch, isReRun: effectiveSwitchIsReRun });

      // The first segment may end at a browser handover. The browser and every
      // continuation have their own completion path.
      while (isCurrentRequest() && window._activeLocalRunnerPromise) {
        const currentRunner = window._activeLocalRunnerPromise;
        try {
          await currentRunner;
        } catch (clientErr) {
          console.error('Local runner execution error:', clientErr);
          if (isCurrentRequest() && !isAwaitingRunResult) rollbackTurnToPreFlight();
        } finally {
          if (window._activeLocalRunnerPromise === currentRunner) {
            window._activeLocalRunnerPromise = null;
          }
        }
      }


      if (!isCurrentRequest()) return;
      if (window._stagedCanvasDraft && !isAwaitingRunResult) {
        rollbackStagedCanvasDraft();
      }
      window.lastHadMedia = (window.sessionAssets || []).some(a => {
        const m = a.modality || (a.type && a.type.startsWith('image/') ? 'image' : (a.type && a.type.startsWith('audio/') ? 'audio' : ''));
        return m === 'image' || m === 'audio';
      });

    } catch (err) {
      if (!isCurrentRequest()) return;
      if (!responseReceived && err.name !== 'AbortError') {
        await resolveInterruptedRun(runRecoveryContext);
        return;
      }
      rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: err.name === 'AbortError' });
      if (err.name !== 'AbortError' && window._currentRoundFrozenInput && assistantId === currentActiveAssistantId && window.currentRunningTemplateId) {
        window._currentRoundFrozenInput.failedAssistantId = assistantId;
      }
      setWorkflowExecutionLocked(false);
      if (streamingRafMap.has(assistantId)) {
        cancelAnimationFrame(streamingRafMap.get(assistantId));
        streamingRafMap.delete(assistantId);
      }
      streamingTextBuffers.delete(assistantId);
      if (err.name === 'AbortError') return;
      console.error('Chat stream error:', err);
      const respEl = document.getElementById('response-text-' + assistantId);
      if (currentActiveAssistantId === assistantId) {
        showRunFailure(respEl, err.displayKey || 'ui.submit_error');
        if (!reRouteOptions.isSwitch && !isAwaitingCommitResolution && !chatInput?.value && chatInput && err.displayKey) {
          chatInput.value = userText;
          updateEstimation();
        }
      }
    } finally {
      if (isCurrentRequest()) {
        if (!reRouteOptions.isSwitch) {
          workspaceView.finishFollowup(window.historyAccountId ? window.gitState : null, getWorkspaceSyncOptions());
        }
        if (!isAwaitingCommitResolution && !isAwaitingRunResult) {
          sendBtn.disabled = false;
        }
        setWorkflowExecutionLocked(false);
        if (typeof fetchUserData === 'function') fetchUserData();
      }
    }
  }

  // --- Virtual Closure Patch for Streaming Markdown & Smart Auto-Scroll ---
  function patchUnclosedMarkdown(raw) {
    if (!raw) return '';
    let patched = raw;

    // 1. Check code blocks with triple backticks ```
    const codeBlockMatches = patched.match(/```/g);
    const codeBlockCount = codeBlockMatches ? codeBlockMatches.length : 0;
    if (codeBlockCount % 2 === 1) {
      return patched + '\n```';
    }

    // 2. Check inline code backticks ` (outside code blocks)
    const inlineTicks = patched.match(/(?<!`)`(?!`)/g);
    if (inlineTicks && inlineTicks.length % 2 === 1) {
      patched += '`';
    }

    // 3. Check bold syntax **
    const boldMatches = patched.match(/\*\*/g);
    if (boldMatches && boldMatches.length % 2 === 1) {
      patched += '**';
    }

    // 4. Check strikethrough ~~
    const strikeMatches = patched.match(/~~/g);
    if (strikeMatches && strikeMatches.length % 2 === 1) {
      patched += '~~';
    }

    return patched;
  }

  function smartScrollToBottom(scrollContainer) {
    if (!scrollContainer) return;
    const distanceToBottom = scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
    // Smart auto-scroll: pin to bottom unless user has manually scrolled up > 90px
    if (distanceToBottom <= 90) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }
  }

  const streamingTextBuffers = new Map();
  const streamingRafMap = new Map();

  function scheduleStreamingMarkdownRender(assistantId) {
    if (streamingRafMap.has(assistantId)) return;

    const rafId = requestAnimationFrame(() => {
      streamingRafMap.delete(assistantId);
      const respEl = document.getElementById('response-text-' + assistantId);
      if (!respEl) return;

      const rawText = sanitizePromptLeakage(streamingTextBuffers.get(assistantId) || '');
      if (!rawText) return;

      const patched = patchUnclosedMarkdown(rawText);
      const parsed = safeRenderMarkdown(patched);

      if (parsed.includes('</p>')) {
        respEl.innerHTML = parsed.replace(/<\/p>(\s*)$/, '<span class="streaming-cursor"></span></p>$1');
      } else {
        respEl.innerHTML = parsed + '<span class="streaming-cursor"></span>';
      }

      smartScrollToBottom(document.getElementById('chat-messages'));
    });

    streamingRafMap.set(assistantId, rafId);
  }

  // Stage 3 & 4: SSE Message Dispatcher & DAG State Synchronization
  function handleSSEMessage(event, data, assistantId, userPrompt = '', pumpSSEStream = null, streamOptions = {}) {
    const respEl = document.getElementById('response-text-' + assistantId);
    const arbPill = document.getElementById('arbitration-pill');
    const arbText = document.getElementById('arb-text');

    if (event === 'dag_resume') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      if (data.run_id && !window._activeServerRunId) {
        window._activeServerRunId = data.run_id;
      }
      // Synchronize DAG card model names and activeDagNodes from server resumed state using exact node_id matching.
      if (Array.isArray(data.nodes)) {
        data.nodes.forEach(n => {
          const activeNode = findActiveDagNode(activeDagNodes, {
            nodeId: n.node_id,
            roleId: n.role_id
          });
          if (!activeNode) return;
          const resolvedKey = activeNode.node_id || activeNode.role_id;
          if (n.selected_model) {
            activeNode.selected_model = n.selected_model;
            const card = document.getElementById('dag-node-' + resolvedKey);
            if (card) {
              const modelNameEl =
                document.getElementById('node-model-label-' + resolvedKey) ||
                card.querySelector('.node-card-model, .dag-node-model, .node-model');
              if (modelNameEl) {
                modelNameEl.textContent = n.selected_model.display_name;
              }
            }
          }
          if (n.was_failover) {
            activeNode.was_failover = true;
          }
        });
      }
      // Only record browser intermediate completion when server explicitly confirms completed_browser_node.
      updateEstimation();
      if (data.completed_browser_node && typeof data.completed_browser_node === 'object') {
        const cb = data.completed_browser_node;
        const completedNode = findActiveDagNode(activeDagNodes, {
          nodeId: cb.node_id,
          roleId: cb.role_id
        });
        if (completedNode) {
          const resolvedNodeId = completedNode.node_id || completedNode.role_id;
          completedNode.exec_mode = 'browser';
          completedNode.cost = 0;
          if (cb.model_id) {
            completedNode.selected_model = {
              ...(completedNode.selected_model || {}),
              model_id: cb.model_id,
              display_name: cb.model_name || completedNode.selected_model?.display_name || cb.model_id,
              inference_target: 'browser'
            };
          }
          if (cb.was_failover) {
            completedNode.was_failover = true;
          }
          if (Array.isArray(cb.outputs)) {
            const sanitizedOut = sanitizeNodeOutputFacts(cb.outputs);
            completedNode.actual_outputs = sanitizedOut.items || [];
            setNodeOmittedOutputsCount(completedNode, sanitizedOut.omittedCount);
          }
          const localExec = lookupBrowserLocalNodeExec({
            accountId: window.historyAccountId,
            sessionId: window.chatSessionId,
            runId: data.run_id || window._activeServerRunId,
            nodeId: resolvedNodeId,
            handshakeId: cb.handshake_id || data.handshake_id
          });
          if (localExec) {
            if (Array.isArray(localExec.actual_inputs)) {
              const sanitizedIn = sanitizeNodeInputFacts(localExec.actual_inputs);
              completedNode.actual_inputs = sanitizedIn.items || [];
              setNodeOmittedInputsCount(
                completedNode,
                (Number(localExec.omitted_inputs_count) || 0) + sanitizedIn.omittedCount
              );
              completedNode.io_fact_source = 'actual';
            } else if (!Array.isArray(completedNode.actual_inputs)) {
              delete completedNode.actual_inputs;
              setNodeOmittedInputsCount(completedNode, 0);
              completedNode.io_fact_source = 'unknown';
            }
            if (typeof localExec.duration_ms === 'number' && Number.isFinite(localExec.duration_ms)) {
              completedNode.duration_ms = Math.round(localExec.duration_ms);
            }
          } else if (!Array.isArray(completedNode.actual_inputs)) {
            completedNode.io_fact_source = 'unknown';
          }
          const card = document.getElementById('dag-node-' + resolvedNodeId);
          if (card) {
            card.classList.remove('running', 'is-downloading');
            card.classList.add('completed');
            if (cb.model_name) {
              const modelNameEl =
                document.getElementById('node-model-label-' + resolvedNodeId) ||
                card.querySelector('.node-card-model, .dag-node-model, .node-model');
              if (modelNameEl) modelNameEl.textContent = cb.model_name;
            }
          }
          const meta = document.getElementById('node-meta-' + resolvedNodeId);
          if (meta && !meta.textContent.includes('✓')) {
            meta.textContent =
              typeof completedNode.duration_ms === 'number'
                ? `⚡ 本地 ${completedNode.duration_ms}ms`
                : '✓ 已完成';
          }
          updateNodeCardTruthfulReceipt(card, completedNode);
        }
      }
      scheduleDagConnectorsRefresh();
      return;
    }

    if (event === 'dag_plan') {
      if (
        (data?.account_id && window.historyAccountId && data.account_id !== window.historyAccountId) ||
        (data?.session_id && window.chatSessionId && data.session_id !== window.chatSessionId)
      ) {
        return;
      }
      clearBrowserLocalNodeExecCache();
      for (const node of data.nodes || []) {
        if (!node.unavailable_chosen_model_id) continue;
        const actual = node.selected_model?.display_name || node.selected_model?.model_id || '';
        const isEn = getLocale() === 'en';
        const role = (isEn ? node.name_en : node.name_zh) || node.role_id;
        localToast(isEn
          ? role + ': ' + node.unavailable_chosen_model_id + ' is unavailable for this role. Using ' + actual + '.'
          : role + '所选模型 ' + node.unavailable_chosen_model_id + ' 当前不在胜任池，改用 ' + actual + '。', 'warning');
      }

      if (window._stagedCanvasDraft) {
        window._stagedCanvasDraft.didRenderDagPlan = true;
      }
      if (data.run_id) {
        window._activeServerRunId = data.run_id;
        window._activeDagRunId = data.run_id;
        const activeAssistantRow = document.getElementById(assistantId);
        if (activeAssistantRow) {
          activeAssistantRow.dataset.runId = data.run_id;
          if (!streamOptions?.isReRun && !data.is_clarification_required) {
            activeAssistantRow.dataset.baseRunId = data.run_id;
          }
        }
        if (!streamOptions?.isReRun && !data.is_clarification_required && _currentActiveUserRowId) {
          const activeUserRow = document.getElementById(_currentActiveUserRowId);
          if (activeUserRow) {
            activeUserRow.dataset.runId = data.run_id;
            activeUserRow.dataset.baseRunId = data.run_id;
          }
        }
        if (!streamOptions?.isReRun && window._currentRoundFrozenInput && !data.is_clarification_required) {
          window._currentRoundFrozenInput.baseRunId = data.run_id;
        }
      } else {
        window._activeDagRunId = null;
      }
      activeDagNodes = (data.nodes || []).map(n => {
        const promptKey = n.node_id || n.role_id;
        if (window.activeCustomRolePrompts && window.activeCustomRolePrompts[promptKey] !== undefined) {
          n.custom_prompt = window.activeCustomRolePrompts[promptKey];
        } else if (
          window.activeCustomRolePrompts &&
          !n.node_id &&
          window.activeCustomRolePrompts[n.role_id] !== undefined
        ) {
          n.custom_prompt = window.activeCustomRolePrompts[n.role_id];
        }
        const seenModelIds = new Set();
        n._allCandidateModels = [n.selected_model, ...(n.standby_models || [])]
          .filter(Boolean)
          .filter(m => {
            if (!m.model_id || seenModelIds.has(m.model_id)) return false;
            seenModelIds.add(m.model_id);
            return true;
          });
        return n;
      });
      updateEstimation();
      currentCandidateTemplates = data.candidate_templates || [];
      window.currentRunningTemplateId = data.template?.template_id;
      window.currentRunningTemplateObj = data.template || null;
      window.currentRoundIntentState = data.reasoning_trace?.intent_state || null;

      const isFirewall = !!data.is_security_violation;
      const isUnreachable = !!data.is_unreachable;
      const isEn = getLocale() === 'en';

      // Record baseline executed configuration when there is no active staged micro-tuning draft
      if (!window._stagedCanvasDraft) {
        window.originalNodeConfigs = {};
        window.activeChosenRoleModels = {};
        window.activeCustomRolePrompts = {};
        (data.nodes || []).forEach(n => {
          const nKey = n.node_id || n.role_id;
          window.originalNodeConfigs[nKey] = {
            model_id: n.selected_model.model_id,
            custom_prompt: n.custom_prompt || ''
          };
          window.activeChosenRoleModels[nKey] = n.selected_model.model_id;
          window.activeCustomRolePrompts[nKey] = n.custom_prompt || '';
        });
      }
      updateRerouteButtonState();

      // 1. Lock arbitration feedback pill (Stage 2)
      const currentArbPill = (currentActiveRunId && document.getElementById('arb-pill-' + currentActiveRunId)) || arbPill;
      const currentArbText = (currentActiveRunId && document.getElementById('arb-text-' + currentActiveRunId)) || arbText;
      if (currentArbPill) currentArbPill.classList.add('locked');
      const latency = data.reasoning_trace?.duration_ms;
      setRouteLabel(currentArbText, isFirewall ? 'blocked' : isUnreachable ? 'unreachable' : 'selected', latency);

      // 2. Intent Tracking: stash pending trace (NEVER flip activeBranchId before commitTurnTransaction!)
      const currentIntentPill = (currentActiveRunId && document.getElementById('intent-pill-' + currentActiveRunId)) || document.getElementById('intent-pill');
      const isMultiRound = Boolean(data.reasoning_trace?.is_multi_round && data.reasoning_trace?.intent_state);
      const intentState = data.reasoning_trace?.intent_state;
      window._pendingRoundTrace = data.reasoning_trace || null;
      if (!streamOptions?.isReRun && window._currentRoundFrozenInput && !data.is_clarification_required) {
        window._currentRoundFrozenInput.frozenResolvedPlan = {
          intent_state: intentState || null,
          target_branch_id: data.reasoning_trace?.target_branch_id,
          source_branch_ids: data.reasoning_trace?.source_branch_ids || [],
          inherited_context_slices: data.reasoning_trace?.inherited_context_slices || [],
          mounted_asset_bindings: data.reasoning_trace?.mounted_asset_bindings || []
        };
      }

      if (currentIntentPill) {
        if (!isMultiRound || !intentState || isFirewall) {
          currentIntentPill.style.display = 'none';
        } else {
          currentIntentPill.style.display = 'inline-flex';
          const compactIntent = getCompactIntentName(intentState, isEn);
          const stateClass = intentState === 'ANCHOR_TAIL' ? 'state-a' :
            intentState === 'REBIND_ROOT' ? 'state-b' :
            intentState === 'CROSS_FUSION' ? 'state-d' :
            intentState === 'SWITCH_BRANCH' ? 'state-e' : 'state-c';
          currentIntentPill.dataset.intent = intentState;
          currentIntentPill.className = `telemetry-pill intent-telemetry-pill ${stateClass}`;
          currentIntentPill.textContent = compactIntent;
        }
      }

      macroRouteSnapshot = false;
      macroRouteStatus = isFirewall ? 'blocked'
        : isUnreachable ? 'unreachable'
        : data.is_clarification_required ? 'clarification' : null;
      renderMacroRoute();

      // 4. Render Left 65% Whitebox DAG Nodes with Intent-Resolved Mounted Assets
      const intentStateVal = data.reasoning_trace?.intent_state || null;
      window.currentRoundIntentState = intentStateVal;

      let activeAssets = (window.activeRoundPayload && window.activeRoundPayload.files) || [];
      const bindingsList = data.reasoning_trace?.mounted_asset_bindings;

      if (intentStateVal === 'ANCHOR_TAIL') {
        window.stateAConsecutiveCount = (window.stateAConsecutiveCount || 0) + 1;
      } else {
        window.stateAConsecutiveCount = 0;
        window.isStackExpanded = false;
      }

      if (Array.isArray(bindingsList) && bindingsList.length > 0 && !streamOptions?.isSwitch) {
        const keepIds = new Set(bindingsList.filter(b => b.bind_mode !== 'DROP').map(b => b.asset_id));
        activeAssets = activeAssets.filter(a => a.isNew || keepIds.has(a.assetId || a.id || a.name));
      } else if (intentStateVal === 'DETACH_RESET' && !streamOptions?.isSwitch) {
        activeAssets = activeAssets.filter(a => a.isNew);
      }

      if (window.activeRoundPayload) window.activeRoundPayload.files = activeAssets;
      window.currentRoundAssets = activeAssets;

      if (data.is_clarification_required) {
        return;
      }

      renderDagNodesWithAnchors(data.nodes || [], {
        isFirewall,
        isUnreachable,
        intentState: intentStateVal,
        prompt: userPrompt || window.lastUserPrompt || '',
        assets: activeAssets,
        doSweep: intentStateVal === 'DETACH_RESET'
      });

      // Clear response text placeholder
      if (respEl) {
        respEl.innerHTML = '';
      }
    } else if (event === 'clarification_required') {
      const isEn = getLocale() === 'en';
      window._isCurrentTurnClarification = true;
      const stagedRawFiles = Array.isArray(window._currentStagedNewFiles) ? [...window._currentStagedNewFiles] : [];
      if (window._currentPreFlightSnapshot) {
        // Clarification ends this request without committing a conversation round.
        rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: true });
      } else {
        window._activeRequestRoundIndex = null;
        window._currentStagedNewFiles = [];
        window._currentRoundGeneratedAssets = [];
      }
      window._isCurrentTurnRolledBack = false;
      window._pendingClarificationContext = {
        originalPrompt: userPrompt,
        stagedFiles: stagedRawFiles
      };

      const promptContext = window._pendingClarificationContext;
      const targetsHtml = (data.candidate_targets || []).map(ct => `
        <button type="button" class="clarification-choice-btn" data-branch-id="${escapeHtml(ct.branch_id)}">
          ${ct.relation === 'current' ? (isEn ? 'Stay on current:' : '留在当前分支:') : (isEn ? 'Return to:' : '回到历史分支:')} ${escapeHtml(ct.topic || ct.branch_id)}
        </button>
      `).join('');

      if (respEl) {
        respEl.innerHTML = `
          <div class="clarification-banner">
            <div style="font-weight:600; margin-bottom:6px;">🔀 ${escapeHtml(isEn ? data.reason_en : data.reason_zh)}</div>
            <div class="clarification-hint" style="font-size:0.84rem; color:var(--text-secondary);">
              ${isEn ? 'Describe the file in the input box or choose the destination branch. Your attachments are retained.' : '可在输入框补充文件信息，或选择结果写入的分支。已暂存本轮附件。'}
            </div>
            <div class="clarification-actions">
              ${targetsHtml}
              <button type="button" class="clarification-cancel-btn">${isEn ? 'Cancel' : '取消澄清'}</button>
            </div>
          </div>
        `;
        respEl.querySelectorAll('.clarification-choice-btn').forEach(btn => {
          btn.onclick = () => {
            const chosenBid = btn.getAttribute('data-branch-id');
            if (window._pendingClarificationContext !== promptContext) return;
            sendChatMessage({
              resolvedClarificationTargetBranchId: chosenBid
            });
          };
        });
        const cancelBtn = respEl.querySelector('.clarification-cancel-btn');
        if (cancelBtn) {
          cancelBtn.onclick = () => {
            if (window._pendingClarificationContext !== promptContext) return;
            window._pendingClarificationContext = null;
            respEl.querySelectorAll('.clarification-choice-btn, .clarification-cancel-btn').forEach(b => {
              b.disabled = true;
            });
            const hint = respEl.querySelector('.clarification-hint');
            if (hint) {
              hint.textContent = isEn
                ? 'Clarification cancelled. You can send a new message.'
                : '已取消本次澄清，可直接开始新对话。';
            }
          };
        }
      }
    } else if (event === 'billing_status') {
      const isEn = getLocale() === 'en';
      const pending = data.status === 'pending';
      localToast(pending
        ? (isEn ? 'Billing is pending. The server will retry it.' : '积分待结算，服务端会重试。')
        : (isEn ? 'Billing could not be confirmed for this run.' : '本次积分结算暂无法确认。'), 'warning');
    } else if (event === 'node_status') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const isEn = getLocale() === 'en';
      const matchedNode = findActiveDagNode(activeDagNodes, {
        nodeId: data.node_id,
        roleId: data.role_id
      });
      if (Array.isArray(activeDagNodes) && activeDagNodes.length > 0 && !matchedNode) return;
      const targetNodeId = matchedNode ? (matchedNode.node_id || matchedNode.role_id) : (data.node_id || data.role_id);
      const nodeCard = document.getElementById('dag-node-' + targetNodeId);
      const meta = document.getElementById('node-meta-' + targetNodeId);
      if (nodeCard && data.status === 'waiting_resource') {
        nodeCard.classList.remove('running', 'is-parallel-running', 'completed');
        nodeCard.classList.add('is-waiting-resource');
      }
      if (meta && data.status === 'waiting_resource') {
        meta.textContent = isEn ? '⏳ Queued (concurrency slot)...' : '⏳ 等待并发槽位...';
      }
      refreshEvidencePrepGroupSummary();
    } else if (event === 'node_start') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const isEn = getLocale() === 'en';
      const matchedNode = findActiveDagNode(activeDagNodes, {
        nodeId: data.node_id,
        roleId: data.role_id
      });
      if (Array.isArray(activeDagNodes) && activeDagNodes.length > 0 && !matchedNode) return;
      const targetNodeId = matchedNode ? (matchedNode.node_id || matchedNode.role_id) : (data.node_id || data.role_id);
      if (matchedNode) {
        if (Array.isArray(data.claimed_inputs)) {
          const sanitizedClaimed = sanitizeNodeInputFacts(data.claimed_inputs);
          matchedNode.claimed_inputs = sanitizedClaimed.items || [];
          matchedNode._claimed_omitted_inputs_count = sanitizedClaimed.omittedCount || 0;
          if (!Array.isArray(matchedNode.actual_inputs)) {
            setNodeOmittedInputsCount(matchedNode, sanitizedClaimed.omittedCount);
          }
        }
        if (!matchedNode.io_fact_source) {
          matchedNode.io_fact_source = 'planned';
        }
      }
      // Execution has officially started: clear visible pending stamps from cards
      if (window._stagedCanvasDraft && window._stagedCanvasDraft.pendingRoleIds) {
        window._stagedCanvasDraft.pendingRoleIds.forEach(roleId => {
          const card = document.getElementById('dag-node-' + roleId);
          if (card) {
            card.classList.remove('is-pending');
            const pendingStamp = card.querySelector('.dag-node-pending-stamp');
            if (pendingStamp) pendingStamp.remove();
          }
        });
      }
      const nodeCard = document.getElementById('dag-node-' + targetNodeId);
      const meta = document.getElementById('node-meta-' + targetNodeId);
      if (nodeCard) {
        nodeCard.classList.remove('cached', 'completed', 'is-waiting-resource');
        const oldStamp = nodeCard.querySelector('.dag-cache-hit-stamp');
        if (oldStamp) oldStamp.remove();
        if (data.inference_target === 'browser') {
          nodeCard.classList.add('is-downloading');
          let progressBar = nodeCard.querySelector('.dag-card-progress-bar');
          if (!progressBar) {
            progressBar = document.createElement('div');
            progressBar.className = 'dag-card-progress-bar';
            progressBar.style.width = '0%';
            nodeCard.appendChild(progressBar);
          }
        } else if (data.exec_mode === 'parallel') {
          nodeCard.classList.add('is-parallel-running', 'running');
        } else {
          nodeCard.classList.add('running');
        }
      }
      if (meta) {
        meta.textContent = data.inference_target === 'browser'
          ? (isEn ? '📥 Fetching weights...' : '📥 准备权重...')
          : data.exec_mode === 'parallel'
            ? (isEn ? '⚡ Parallel...' : '⚡ 并行执行...')
            : (isEn ? 'Running...' : '执行中...');
      }
      refreshEvidencePrepGroupSummary();
      scheduleDagConnectorsRefresh();

      // Render Step Indicator Badge (decoupling execution step progress from streaming text content)
      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        let stepBadge = document.getElementById('step-badge-' + currentActiveAssistantId + '-' + targetNodeId);
        const roleName = isEn 
          ? (data.role_name_en || getCompactRoleName(data.role_id, data.role_name)) 
          : (data.role_name || matchedNode?.name_zh || '处理');
        if (!stepBadge) {
          stepBadge = document.createElement('div');
          stepBadge.className = 'assistant-step-badge running';
          stepBadge.id = 'step-badge-' + currentActiveAssistantId + '-' + targetNodeId;
          stepsContainer.appendChild(stepBadge);
        }
        stepBadge.innerHTML = `<span class="step-spinner">⠋</span> <span>${escapeHtml(roleName)} ${data.exec_mode === 'parallel' ? (isEn ? 'Parallel...' : '并行执行中...') : (isEn ? 'Processing...' : '执行中...')}</span>`;
      }
    } else if (event === 'client_exec_request' || event === 'dag_handover') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const isEn = getLocale() === 'en';
      const isTailNode = event === 'client_exec_request' || !!data.is_tail_node;
      if (event === 'client_exec_request' || data.client_commit_token) {
        window._pendingClientTailCommit = {
          runId: data.run_id || window._activeServerRunId || currentActiveRunId,
          clientCommitToken: data.client_commit_token || ''
        };
      }
      const roleId = data.role_id;
      const matchedHandoverNode = findActiveDagNode(activeDagNodes, {
        nodeId: data.node_id,
        roleId
      });
      const targetNodeId = matchedHandoverNode
        ? (matchedHandoverNode.node_id || matchedHandoverNode.role_id)
        : (data.node_id || roleId);
      if (matchedHandoverNode && Array.isArray(data.claimed_inputs)) {
        const sanitizedClaimed = sanitizeNodeInputFacts(data.claimed_inputs);
        matchedHandoverNode.claimed_inputs = sanitizedClaimed.items || [];
        matchedHandoverNode._claimed_omitted_inputs_count = sanitizedClaimed.omittedCount || 0;
        if (!Array.isArray(matchedHandoverNode.actual_inputs)) {
          setNodeOmittedInputsCount(matchedHandoverNode, sanitizedClaimed.omittedCount);
        }
        if (!matchedHandoverNode.io_fact_source) {
          matchedHandoverNode.io_fact_source = 'planned';
        }
      }
      const modelName = data.model_name || 'SmolLM2-135M 本地极速';
      const nodeCard = document.getElementById('dag-node-' + targetNodeId);
      const meta = document.getElementById('node-meta-' + targetNodeId);

      let downloadPanel = null;
      // 1. Right 35% Chat Flow: Immediate System Preflight Diagnostics Log below user bubble
      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        let diagEl = document.getElementById('preflight-diag-' + currentActiveAssistantId);
        if (!diagEl) {
          diagEl = document.createElement('div');
          diagEl.id = 'preflight-diag-' + currentActiveAssistantId;
          diagEl.className = 'system-preflight-diagnostics';
          diagEl.innerHTML = `
            <div class="preflight-title">⚡ [NanoMesh Dispatcher]</div>
            <div class="preflight-line">✓ ${isEn ? 'Routing and safety checks passed' : '已通过编排与安全校验'}</div>
            <div class="preflight-line">${isEn ? 'Attempting in-browser inference' : '正在尝试端侧推理'}: ${escapeHtml(modelName)}</div>
            <div class="preflight-line" id="diag-actual-executor-${currentActiveAssistantId}" hidden></div>
            <div class="preflight-line" id="diag-worker-status-${currentActiveAssistantId}">⚙️ ${isEn ? 'Initializing WebGPU sandbox (Transformers.js)...' : '初始化 WebGPU 推理沙箱 (Transformers.js)...'}</div>
          `;
          stepsContainer.parentNode.insertBefore(diagEl, stepsContainer);
        }
        diagEl.dataset.browserNodeId = targetNodeId;
        downloadPanel = diagEl;
      }

      // 2. Step Badge in right chat flow
      if (stepsContainer) {
        let stepBadge = document.getElementById('step-badge-' + currentActiveAssistantId + '-' + targetNodeId);
        if (!stepBadge) {
          stepBadge = document.createElement('div');
          stepBadge.className = 'assistant-step-badge running';
          stepBadge.id = 'step-badge-' + currentActiveAssistantId + '-' + targetNodeId;
          stepsContainer.appendChild(stepBadge);
        }
        stepBadge.innerHTML = `<span class="step-spinner">⠋</span> <span>${escapeHtml(modelName)} ${isEn ? 'Local Inference...' : '本地推理中...'}</span>`;
      }

      // 3. Canvas Node Card: is-downloading state and 1.5px pulse progress bar
      if (nodeCard) {
        nodeCard.classList.remove('running', 'completed', 'cached');
        nodeCard.classList.add('is-downloading');

        let progressBar = nodeCard.querySelector('.dag-card-progress-bar');
        if (!progressBar) {
          progressBar = document.createElement('div');
          progressBar.className = 'dag-card-progress-bar';
          progressBar.style.width = '0%';
          nodeCard.appendChild(progressBar);
        }
      }
      if (meta) {
        meta.textContent = isEn ? '📥 Fetching weights...' : '📥 准备权重...';
      }
      requestAnimationFrame(() => renderDagSvgConnectors());

      // 4. Dedicated Web Worker Execution
      const leaseRunId = data.run_id || window._activeServerRunId;
      const leaseSessionId = window.chatSessionId;
      const leaseScope = captureCommitScope();
      const leaseSignal = window.activeChatAbortController?.signal;
      const attachmentAbort = new AbortController();
      const abortAttachment = () => attachmentAbort.abort();
      leaseSignal?.addEventListener('abort', abortAttachment, { once: true });
      if (leaseSignal?.aborted) abortAttachment();
      let leaseTimer = null;
      const stopLease = () => {
        if (leaseTimer !== null) clearInterval(leaseTimer);
        leaseTimer = null;
        leaseSignal?.removeEventListener('abort', stopLease);
      };
      if (leaseRunId && leaseSessionId && !leaseSignal?.aborted) {
        let renewing = false;
        leaseTimer = setInterval(async () => {
          if (renewing) return;
          renewing = true;
          try {
            const result = await fetch('/api/session/' + encodeURIComponent(leaseSessionId) + '/renew', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ run_id: leaseRunId }),
              signal: leaseSignal
            });
            if (result.status === 409 || result.status === 401 || result.status === 410) stopLease();
          } catch (err) {
            if (leaseSignal?.aborted) stopLease();
          } finally {
            renewing = false;
          }
        }, 25000);
        leaseSignal?.addEventListener('abort', stopLease, { once: true });
      }
      window._activeLocalRunnerPromise = new Promise((resolve, reject) => {
        try {
          const createLocalWorker = () => new Worker('/local-runner.js?v=20261223-ui1', { type: 'module' });
          if (!window._localWorker) window._localWorker = createLocalWorker();
          let worker = window._localWorker;
          let generationPayload;
          let retriedInWasm = false;

          // 4. Dedicated Web Worker Execution & Watchdog
          const watchdogMs = data.model_id === 'browser-janus-pro-1b' ? 120000 : 45000;
          let watchdogTimer = null;
          const resetWatchdog = () => {
            if (watchdogTimer) clearTimeout(watchdogTimer);
            watchdogTimer = setTimeout(() => {
              console.warn('[LocalRunner] Watchdog timeout: no progress from worker after', watchdogMs, 'ms');
              if (window._localWorker) {
                try { window._localWorker.terminate(); } catch (e) {}
                window._localWorker = null;
              }
              const timeoutErr = new Error('Local WebGPU worker timeout after ' + watchdogMs + 'ms');
              if (worker && typeof worker.onerror === 'function') {
                worker.onerror(timeoutErr);
              }
            }, watchdogMs);
          };
          resetWatchdog();

          let workerCrashed = false;
          const cancelCredential = isTailNode
            ? (data.client_commit_token ? { client_commit_token: data.client_commit_token } : null)
            : (data.continuation_token ? { continuation_token: data.continuation_token } : null);
          const cancelDownload = downloadPanel && leaseRunId && leaseSessionId && cancelCredential
            ? document.createElement('button') : null;
          const cancelText = isEn ? 'Cancel download' : '取消下载';
          let canCancelDownload = true;
          const hideCancelDownload = () => {
            canCancelDownload = false;
            cancelDownload?.remove();
          };
          if (cancelDownload) {
            cancelDownload.type = 'button';
            cancelDownload.className = 'chat-action-btn';
            cancelDownload.textContent = cancelText;
            downloadPanel.appendChild(cancelDownload);
            cancelDownload.onclick = async () => {
              if (!canCancelDownload || cancelDownload.disabled || window.chatSessionId !== leaseSessionId) return;
              cancelDownload.disabled = true;
              pendingDownloadCancellation = { sessionId: leaseSessionId, runId: leaseRunId };
              if (!workerCrashed) {
                workerCrashed = true;
                if (watchdogTimer) clearTimeout(watchdogTimer);
                watchdogTimer = null;
                stopLease();
                abortAttachment();
                worker.terminate();
                if (window._localWorker === worker) window._localWorker = null;
              }
              const status = document.getElementById('diag-worker-status-' + assistantId);
              const pendingText = isEn ? 'Download stopped. Confirming cancellation…' : '下载已停止，正在确认取消…';
              if (status) status.textContent = pendingText;
              if (meta) meta.textContent = pendingText;
              try {
                const sessionUrl = '/api/session/' + encodeURIComponent(leaseSessionId);
                const response = await fetch(sessionUrl + '/cancel-browser-download', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ run_id: leaseRunId, ...cancelCredential })
                });
                const result = await response.json().catch(() => null);
                let snapshot = result?.authoritative_git_state;
                const cancelled = response.ok && result?.cancelled === true;
                if (!cancelled && !snapshot && response.status !== 410) {
                  const state = await fetch(sessionUrl + '/state');
                  if (state.ok) snapshot = await state.json().catch(() => null);
                }
                if (window.chatSessionId !== leaseSessionId) {
                  resolve('');
                  return;
                }
                if (cancelled || response.status === 410 || (snapshot && snapshot.active_run_id !== leaseRunId)) {
                  if (pendingDownloadCancellation?.runId === leaseRunId) pendingDownloadCancellation = null;
                  rollbackTurnToPreFlight();
                  if (snapshot) hydrateGitStateFromServer(snapshot);
                  if (nodeCard) nodeCard.classList.remove('is-downloading', 'running');
                  nodeCard?.querySelector('.dag-card-progress-bar')?.remove();
                  hideCancelDownload();
                  const message = cancelled
                    ? (isEn ? 'Download cancelled' : '已取消下载')
                    : (isEn ? 'Download stopped. This run is no longer active.' : '下载已停止，本次运行已结束。');
                  if (status) status.textContent = message;
                  if (meta?.isConnected) meta.textContent = message;
                  if (respEl) respEl.textContent = message;
                  setWorkflowExecutionLocked(false);
                  resolve('');
                  return;
                }
              } catch (err) {
                console.warn('[LocalRunner] Could not confirm download cancellation:', err);
              }
              if (window.chatSessionId !== leaseSessionId) {
                resolve('');
                return;
              }
              const retryText = isEn ? 'Download stopped. Cancellation not confirmed.' : '下载已停止，取消待确认。';
              if (status) status.textContent = retryText;
              if (meta) meta.textContent = retryText;
              cancelDownload.textContent = isEn ? 'Retry cancellation' : '重试取消';
              cancelDownload.disabled = false;
            };
          }

          let lockReleasedOnFailure = false;
          const releaseServerLockOnBrowserFailure = async () => {
            if (lockReleasedOnFailure || !leaseSessionId || !leaseRunId || !cancelCredential) return;
            lockReleasedOnFailure = true;
            try {
              const sessionUrl = '/api/session/' + encodeURIComponent(leaseSessionId);
              // During active browser execution (both intermediate and tail nodes), occupancy_phase is EXECUTING;
              // release the lock via /cancel-browser-download using the signed continuation_token or client_commit_token.
              const res = await fetch(sessionUrl + '/cancel-browser-download', {
                method: 'POST',
                keepalive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  run_id: leaseRunId,
                  ...cancelCredential
                })
              });
              const body = await res.json().catch(() => null);
              if (body?.authoritative_git_state && window.chatSessionId === leaseSessionId) {
                hydrateGitStateFromServer(body.authoritative_git_state);
              }
            } catch (relErr) {
              console.warn('[LocalRunner] Failed to release server lock after browser failure:', relErr);
            }
          };

          worker.onerror = (err) => {
            if (workerCrashed || (err.currentTarget && err.currentTarget !== worker)) return;
            workerCrashed = true;
            clearBrowserLocalNodeExecCache({
              runId: data.run_id || window._activeServerRunId || '',
              nodeId: targetNodeId
            });
            if (matchedHandoverNode) {
              delete matchedHandoverNode.actual_inputs;
              delete matchedHandoverNode.actual_outputs;
              matchedHandoverNode.io_fact_source = matchedHandoverNode.claimed_inputs ? 'planned' : undefined;
            }
            window._currentRoundGeneratedAssets = (window._currentRoundGeneratedAssets || []).filter(
              a => a.nodeId !== targetNodeId || a.assetStatus === 'committed'
            );
            hideCancelDownload();
            if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
            if (window._localWorker === worker) {
              worker.terminate();
              window._localWorker = null;
            }
            console.error('[LocalRunner] Worker thread error:', err);
            const meta = document.getElementById('node-meta-' + targetNodeId);
            if (meta) meta.textContent = t('ui.local_error');
            const workerDiag = document.getElementById('diag-worker-status-' + currentActiveAssistantId);
            if (workerDiag) {
              workerDiag.dataset.i18n = 'ui.local_error';
              workerDiag.textContent = t('ui.local_error');
            }
            if (data.continuation_token) {
              (async () => {
                try {
                  const failoverRes = await fetch('/api/chat/continue', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: window.activeChatAbortController?.signal,
                    body: JSON.stringify({
                      continuation_token: data.continuation_token,
                      status: 'candidate_failed',
                      failed_model_id: data.model_id,
                      error_reason: err.message || 'Worker thread execution error',
                      upstream_context: data.raw_upstream_output || '',
                      capabilities: { webgpu_handover_v3: true, browser_model_revision: true },
                      envelope: window._lastChatEnvelope,
                      orchestration_options: window._lastOrchestrationOptions
                    })
                  });
                  if (failoverRes.ok && pumpSSEStream) {
                    stopLease();
                    const failoverOutput = await pumpSSEStream(failoverRes.body, assistantId, userPrompt, { isContinuation: true, isSwitch: !!streamOptions.isSwitch, isReRun: !!streamOptions.isReRun });
                    resolve(failoverOutput);
                    return;
                  }
                } catch (fErr) {}
                await releaseServerLockOnBrowserFailure();
                window._isCurrentTurnRolledBack = true;
                setWorkflowExecutionLocked(false);
                const sendBtn = document.getElementById('send-btn');
                if (sendBtn) sendBtn.disabled = false;
                reject(new Error(err.message || 'Local worker crashed'));
              })();
            } else {
              (async () => {
                await releaseServerLockOnBrowserFailure();
                window._isCurrentTurnRolledBack = true;
                setWorkflowExecutionLocked(false);
                const sendBtn = document.getElementById('send-btn');
                if (sendBtn) sendBtn.disabled = false;
                reject(new Error(err.message || 'Local worker crashed'));
              })();
            }
          };

          worker.onmessage = async (e) => {
            if (!leaseScope.current()) return resolve('');
            const msg = e.data || {};
            const workerDiag = document.getElementById('diag-worker-status-' + currentActiveAssistantId);

            if (workerCrashed || (e.currentTarget && e.currentTarget !== worker)) return;
            if (msg.type === 'RETRY_IN_WASM') {
              if (retriedInWasm || !generationPayload) {
                worker.onerror(new Error('Local WASM retry is unavailable'));
                return;
              }
              retriedInWasm = true;
              try {
                const replacement = createLocalWorker();
                replacement.onmessage = worker.onmessage;
                replacement.onerror = worker.onerror;
                worker.terminate();
                window._localWorker = worker = replacement;
                resetWatchdog();
                if (cancelDownload) {
                  canCancelDownload = true;
                  downloadPanel.appendChild(cancelDownload);
                }
                worker.postMessage({ type: 'GENERATE', payload: { ...generationPayload, forceDevice: 'wasm' } });
              } catch (err) {
                worker.onerror(err);
              }
              return;
            }
            if (msg.type === 'MODEL_READY') {
              resetWatchdog();
              hideCancelDownload();
              return;
            }
            if (msg.type === 'IMAGE_GENERATION_PROGRESS') {
              if (msg.total) hideCancelDownload();
              resetWatchdog();
              if (meta) meta.textContent = msg.total
                ? (isEn ? 'Generating image ' : '正在生成图像 ') + msg.completed + '/' + msg.total
                : (isEn ? 'Preparing image model' : '正在准备文生图模型');
              return;
            }
            if (msg.type === 'DOWNLOAD_PROGRESS') {
              resetWatchdog();
              const amount = formatFileSize(msg.loadedBytes);
              const count = Number(msg.readyFiles) || 0;
              const status = isEn
                ? `📥 Preparing model · ${amount} loaded · ${count} files ready`
                : `📥 准备模型 · 已加载 ${amount} · ${count} 个文件就绪`;
              if (meta) meta.textContent = status;
              if (workerDiag) workerDiag.textContent = status;
            } else if (msg.type === 'COMPILING_PIPELINE') {
              hideCancelDownload();
              resetWatchdog();
              const devName = msg.device === 'webgpu' ? 'WebGPU' : 'Wasm CPU';
              if (meta) {
                meta.textContent = `⚙️ ${isEn ? `Compiling ${devName}…` : `正在编译 ${devName}…`}${nodeDuration(msg) ? ` (${nodeDuration(msg)})` : ''}`;
              }
              const pBar = nodeCard?.querySelector('.dag-card-progress-bar');
              if (pBar) {
                pBar.classList.add('is-compiling');
                pBar.style.width = '100%';
              }
              if (workerDiag) {
                workerDiag.textContent = `⚙️ ${isEn ? `Compiling ${devName}…` : `正在编译 ${devName}…`}${nodeDuration(msg) ? ` (${nodeDuration(msg)})` : ''}`;
              }
            } else if (msg.type === 'TEXT_CHUNK') {
              hideCancelDownload();
              resetWatchdog();
              // Transition to Local running
              if (nodeCard) {
                nodeCard.classList.remove('is-downloading');
                nodeCard.classList.add('running');
              }
              if (meta && !meta.textContent.includes('💻')) {
                meta.textContent = isEn ? '💻 Local Ready' : '💻 Local 就绪';
              }
              const pBar = nodeCard?.querySelector('.dag-card-progress-bar');
              if (pBar) {
                pBar.style.opacity = '0';
                setTimeout(() => pBar.remove(), 300);
              }
              if (workerDiag && !workerDiag.textContent.includes('✓ 管线就绪')) {
                const devName = msg.device === 'webgpu' ? 'WebGPU' : 'Wasm CPU';
                workerDiag.textContent = `✓ ${isEn ? `${devName} pipeline ready, streaming...` : `${devName} 管线就绪，正在高速流式推理...`}`;
              }

              // Append streamed chunk ONLY if tail node!
              if (isTailNode) {
                const rawChunk = msg.chunk || '';
                const prev = streamingTextBuffers.get(assistantId) || '';
                streamingTextBuffers.set(assistantId, prev + rawChunk);
                scheduleStreamingMarkdownRender(assistantId);
              }

            } else if (msg.type === 'GENERATE_COMPLETE') {
              hideCancelDownload();
              if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
              let outputAssetId;
              let outputFilename;
              if (msg.outputBlob) {
                const defaultName = msg.outputModality === 'image' ? 'result.png' : 'result.wav';
                const form = new FormData();
                form.append('file', msg.outputBlob, defaultName);
                form.append('modality', msg.outputModality);
                if (data.continuation_token) {
                  form.append('continuation_token', data.continuation_token);
                }
                if (data.run_id) {
                  form.append('run_id', data.run_id);
                }
                if (data.client_commit_token) {
                  form.append('client_commit_token', data.client_commit_token);
                }
                try {
                  const res = await fetch('/api/upload/file', {method: 'POST', body: form, signal: window.activeChatAbortController?.signal});
                  if (!res.ok) throw new Error('端侧产物上传失败');
                  const uploaded = await res.json();
                  outputAssetId = uploaded.assetId;
                  outputFilename = truncateDisplayFilename(uploaded.filename || defaultName) || defaultName;
                  if (!outputAssetId) throw new Error('缺少产物编号');
                  handleSSEMessage('asset_chunk', {
                    run_id: data.run_id || window._activeServerRunId,
                    node_id: targetNodeId,
                    role_id: data.role_id, role_name: data.role_name, asset_id: outputAssetId,
                    filename: outputFilename,
                    modality: msg.outputModality, mime_type: uploaded.mime_type,
                    r2_key: uploaded.r2Key, file_size: uploaded.file_size,
                    asset_status: 'local_uploaded'
                  }, assistantId, userPrompt);
                } catch (err) { worker.onerror(err); return; }
              }
              const browserActualResult = buildBrowserActualInputsResult(data, msg.actual_input_channels);
              const browserActualInputs = browserActualResult ? browserActualResult.items : undefined;
              const browserOmittedInputs = browserActualResult ? browserActualResult.omittedCount : 0;
              recordBrowserLocalNodeExec({
                accountId: window.historyAccountId,
                sessionId: window.chatSessionId,
                runId: data.run_id || window._activeServerRunId || currentActiveRunId || '',
                nodeId: targetNodeId,
                handshakeId: data.handshake_id || '',
                actual_inputs: browserActualInputs,
                omitted_inputs_count: browserOmittedInputs,
                duration_ms: msg.duration_ms,
                model_id: data.model_id,
                model_name: data.model_name,
                was_failover: Boolean(data.was_failover)
              });
              if (isTailNode && matchedHandoverNode) {
                matchedHandoverNode.exec_mode = 'browser';
                matchedHandoverNode.cost = 0;
                matchedHandoverNode.duration_ms = typeof msg.duration_ms === 'number' ? Math.round(msg.duration_ms) : matchedHandoverNode.duration_ms;
                if (data.was_failover) matchedHandoverNode.was_failover = true;
                if (data.model_id) {
                  matchedHandoverNode.selected_model = {
                    ...(matchedHandoverNode.selected_model || {}),
                    model_id: data.model_id,
                    display_name: data.model_name || matchedHandoverNode.selected_model?.display_name || data.model_id,
                    inference_target: 'browser'
                  };
                }
                if (browserActualInputs !== undefined) {
                  matchedHandoverNode.actual_inputs = browserActualInputs;
                  setNodeOmittedInputsCount(matchedHandoverNode, browserOmittedInputs);
                  matchedHandoverNode.io_fact_source = 'actual';
                } else {
                  delete matchedHandoverNode.actual_inputs;
                  setNodeOmittedInputsCount(matchedHandoverNode, 0);
                  matchedHandoverNode.io_fact_source = 'unknown';
                }
                if (outputAssetId && msg.outputModality) {
                  const sanitizedOut = sanitizeNodeOutputFacts([{
                    producer_node_id: targetNodeId,
                    kind: msg.outputModality,
                    asset_id: outputAssetId,
                    filename: outputFilename,
                    modality: msg.outputModality,
                    status: 'local_uploaded'
                  }]);
                  matchedHandoverNode.actual_outputs = sanitizedOut.items || [];
                  setNodeOmittedOutputsCount(matchedHandoverNode, sanitizedOut.omittedCount);
                } else if (String(msg.output || '').trim()) {
                  const sanitizedOut = sanitizeNodeOutputFacts([{
                    producer_node_id: targetNodeId,
                    kind: 'text'
                  }]);
                  matchedHandoverNode.actual_outputs = sanitizedOut.items || [];
                  setNodeOmittedOutputsCount(matchedHandoverNode, sanitizedOut.omittedCount);
                } else {
                  matchedHandoverNode.actual_outputs = [];
                  setNodeOmittedOutputsCount(matchedHandoverNode, 0);
                }
              }
              // Complete execution
              if (nodeCard) {
                nodeCard.classList.remove('is-downloading', 'running');
                nodeCard.classList.add('completed');
              }
              const localDuration = nodeDuration(msg);
              if (meta) meta.textContent = `⚡ ${isEn ? 'Local' : '本地'} ${localDuration}`.trim();

              // Step badge completed
              if (stepsContainer) {
                let stepBadge = document.getElementById('step-badge-' + currentActiveAssistantId + '-' + targetNodeId);
                if (stepBadge) {
                  stepBadge.className = 'assistant-step-badge completed';
                  stepBadge.innerHTML = `<span class="step-check">✓</span> <span>${escapeHtml(modelName)} <span data-i18n="step.done">${t('step.done')}</span></span> <span class="step-time">⚡ 0${localDuration ? ' · ' + localDuration : ''}</span>`;
                }
              }

              if (workerDiag) {
                workerDiag.textContent = `✓ ${isEn ? 'Local inference complete' : '本地推理完成'}${localDuration ? ' · ' + localDuration : ''} · ⚡ 0`;
              }

              if (!isTailNode) {
                requestAnimationFrame(() => renderDagSvgConnectors());
                // Intermediate node: Call /api/chat/continue
                (async () => {
                  let received = false;
                  try {
                    const continueRes = await fetch('/api/chat/continue', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      signal: window.activeChatAbortController?.signal,
                      body: JSON.stringify({
                        continuation_token: data.continuation_token,
                        status: 'success',
                        client_step_output: msg.output || '',
                        output_asset_id: outputAssetId,
                        capabilities: { webgpu_handover_v3: true, browser_model_revision: true },
                        envelope: window._lastChatEnvelope,
                        orchestration_options: window._lastOrchestrationOptions
                      })
                    });
                    received = true;

                    if (continueRes.status === 409) {
                      stopLease();
                      resolve(pumpSSEStream ? await pumpSSEStream(null, assistantId, userPrompt) : '');
                      return;
                    }

                    if (!continueRes.ok) {
                      const errJson = await continueRes.json().catch(() => ({}));
                      throw new Error(errJson.message || '接力调度失败');
                    }

                    stopLease();
                    if (pumpSSEStream) {
                      const contOutput = await pumpSSEStream(continueRes.body, assistantId, userPrompt, { isContinuation: true, isSwitch: !!streamOptions.isSwitch, isReRun: !!streamOptions.isReRun });
                      resolve(contOutput);
                    } else {
                      resolve(msg.output || '');
                    }
                  } catch (contErr) {
                    if (!received && pumpSSEStream && !leaseSignal?.aborted) {
                      stopLease();
                      resolve(await pumpSSEStream(null, assistantId, userPrompt));
                      return;
                    }
                    console.error('[Handover] Continuation failed:', contErr);
                    window._isCurrentTurnRolledBack = true;
                    if (respEl) {
                      showRunFailure(respEl, 'ui.handover_error');
                    }
                    setWorkflowExecutionLocked(false);
                    const sendBtn = document.getElementById('send-btn');
                    if (sendBtn) sendBtn.disabled = false;
                    reject(contErr);
                  }
                })();
              } else {
                // Mark Sink Anchor completed
                const sink = document.getElementById('dag-sink-anchor');
                if (sink) {
                  sink.classList.remove('is-executing');
                  sink.classList.add('completed');
                }
                requestAnimationFrame(() => renderDagSvgConnectors());

                // Finalize markdown render
                const fullText = msg.output || streamingTextBuffers.get(assistantId) || '';
                if (respEl) {
                  respEl.innerHTML = safeRenderMarkdown(fullText);
                }
                if (streamingRafMap.has(assistantId)) {
                  cancelAnimationFrame(streamingRafMap.get(assistantId));
                  streamingRafMap.delete(assistantId);
                }
                streamingTextBuffers.delete(assistantId);

                const totalNodes = activeDagNodes?.length || 1;
                const promptText = window.lastUserPrompt || userPrompt || '';
                const tailCreds = window._pendingClientTailCommit || {};
                const serverRunId = tailCreds.runId || window._activeServerRunId || window._currentRoundFrozenInput?.baseRunId || currentActiveRunId || ('run-' + Date.now());
                const candidateRev = (window._currentRoundFrozenInput?.candidateRevision || window._currentRoundFrozenInput?.committedRevision || window._currentRoundFrozenInput?.revision || 1);
                const isReRun = Boolean(candidateRev > 1);
                const baseRunId = window._currentRoundFrozenInput?.baseRunId || serverRunId;
                if (!leaseScope.current()) {
                  resolve('');
                  return;
                }
                const commitHistory = captureCommitHistory(buildHistoryRound({
                  runId: serverRunId, baseRunId, revision: candidateRev, userPrompt: promptText,
                  finalOutput: sanitizePromptLeakage(fullText),
                  generatedImageIds: getRunScopedGeneratedAssetIds(serverRunId, 'image'),
                  generatedAudioIds: getRunScopedGeneratedAssetIds(serverRunId, 'audio'),
                  cost: runCost(0), duration: msg.duration_ms ? (msg.duration_ms / 1000).toFixed(1) + 's' : '1.2s'
                }), promptText.slice(0, 30) || '端侧 WebGPU 任务');

                const finalizeCommittedClientTail = (serverSnap) => {
                  if (commitHistory.saveIfDetached(serverSnap)) return;
                  const confirmedIds = Array.isArray(serverSnap?.committed_generated_asset_ids)
                    ? serverSnap.committed_generated_asset_ids
                    : Array.from(new Set([
                        ...(outputAssetId ? [outputAssetId] : []),
                        ...getRunScopedGeneratedAssetIds(serverRunId)
                      ]));
                  confirmCommittedMediaForRun(activeDagNodes, {
                    accountId: window.historyAccountId,
                    sessionId: window.chatSessionId,
                    runId: serverRunId,
                    confirmedAssetIds: confirmedIds
                  });
                  const generatedImageIds = getRunScopedGeneratedAssetIds(serverRunId, 'image');
                  const generatedAudioIds = getRunScopedGeneratedAssetIds(serverRunId, 'audio');
                  if (window._currentRoundFrozenInput) {
                    if (window._currentRoundFrozenInput.candidateRevision) {
                      window._currentRoundFrozenInput.committedRevision = window._currentRoundFrozenInput.candidateRevision;
                      window._currentRoundFrozenInput.revision = window._currentRoundFrozenInput.committedRevision;
                      window._currentRoundFrozenInput.candidateRevision = null;
                    }
                  }
                  const committedRev = window._currentRoundFrozenInput?.committedRevision || window._currentRoundFrozenInput?.revision || candidateRev;
                  if (Array.isArray(window.currentRoundAssets)) {
                    window.currentRoundAssets.forEach(a => { a.isNew = false; });
                  }
                  if (window._currentRoundFrozenInput && Array.isArray(window._currentRoundFrozenInput.frozenAssets)) {
                    window._currentRoundFrozenInput.frozenAssets.forEach(a => { a.isNew = false; });
                  }
                  commitStagedCanvasDraft(activeDagNodes);
                  window._currentPreFlightSnapshot = null;
                  const hydrated = serverSnap ? hydrateGitStateFromServer(serverSnap, { preserveCanvasRevision: true }) : false;
                  if (!hydrated) {
                    if (isReRun) {
                      recordCanvasRevisionUpdate({ baseRunId, revision: committedRev, finalOutput: fullText });
                    } else {
                      commitTurnTransaction({ runId: serverRunId, revision: committedRev, userPrompt: promptText, finalOutput: fullText, trace: window._pendingRoundTrace });
                    }
                  }
                  window._currentStagedNewFiles = [];
                  window._activeRequestRoundIndex = null;
                  const actionsEl = document.getElementById('actions-' + assistantId);
                  if (actionsEl) {
                    actionsEl.style.display = 'flex';
                    actionsEl.classList.add('is-visible');
                  }
                  setWorkflowExecutionLocked(false);
                  const sendBtn = document.getElementById('send-btn');
                  if (sendBtn) sendBtn.disabled = false;
                  const gitSnap = JSON.parse(JSON.stringify(window.gitState || createEmptyGitState()));
                  saveTraceToHistory({
                    sessionId: window.chatSessionId,
                    title: promptText.slice(0, 30) || '端侧 WebGPU 任务',
                    cost: runCost(0),
                    duration: (msg.duration_ms ? (msg.duration_ms / 1000).toFixed(1) + 's' : '1.2s'),
                    nodesCount: totalNodes,
                    cached: false,
                    gitStateSnapshot: gitSnap,
                    round: buildHistoryRound({
                      runId: serverRunId,
                      baseRunId,
                      revision: committedRev,
                      userPrompt: promptText,
                      finalOutput: sanitizePromptLeakage(fullText),
                      generatedImageIds,
                      generatedAudioIds,
                      cost: runCost(0),
                      duration: (msg.duration_ms ? (msg.duration_ms / 1000).toFixed(1) + 's' : '1.2s')
                    })
                  });
                };

                // Defer unlock & local Git commit UNTIL authoritative D1 /api/session/:id/commit succeeds!
                if (window.chatSessionId && typeof fetch === 'function') {
                  (async () => {
                    const attemptClientTailCommit = async () => {
                      return fetch('/api/session/' + encodeURIComponent(commitHistory.sessionId) + '/commit', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          run_id: serverRunId,
                          client_commit_token: tailCreds.clientCommitToken || '',
                          final_output: fullText,
                          output_asset_id: outputAssetId
                        })
                      });
                    };
                    const showTailRetryAbandonBanner = (allowAbandon) => {
                      if (!commitHistory.current()) return;
                      window._isCurrentTurnRolledBack = true;
                      setAwaitingCommitResolutionState(true, {
                        run_id: serverRunId,
                        exec_owner: 'BROWSER_TAIL',
                        can_retry_commit: true
                      });
                      if (respEl) {
                        const existingBanner = respEl.querySelector('.dag-execution-error-banner');
                        if (existingBanner) existingBanner.remove();

                        const banner = document.createElement('div');
                        banner.className = 'dag-execution-error-banner';
                        banner.style.cssText = 'color:#f59e0b; background:rgba(245,158,11,0.1); border:1px solid rgba(245,158,11,0.35); padding:10px 14px; border-radius:8px; margin-top:10px; font-size:0.86rem;';
                        banner.innerHTML = `<span data-i18n="ui.result_waiting">${t('ui.result_waiting')}</span>`;
                        const btnRow = document.createElement('div');
                        btnRow.style.cssText = 'display:flex; gap:8px; margin-top:8px; flex-wrap:wrap;';
                        const retryBtn = document.createElement('button');
                        retryBtn.type = 'button';
                        retryBtn.className = 'chat-action-btn';
                        retryBtn.style.cssText = 'padding:4px 10px;';
                        retryBtn.dataset.i18n = 'ui.retry_commit';
                        retryBtn.textContent = t('ui.retry_commit');

                        let abandonBtn = null;
                        if (allowAbandon) {
                          abandonBtn = document.createElement('button');
                          abandonBtn.type = 'button';
                          abandonBtn.className = 'chat-action-btn';
                          abandonBtn.style.cssText = 'padding:4px 10px; color:#ef4444;';
                          abandonBtn.dataset.i18n = 'ui.discard';
                          abandonBtn.textContent = t('ui.discard');
                          abandonBtn.onclick = async () => {
                            if (!commitHistory.current() || window._awaitingCommitMeta?.run_id !== serverRunId) return;
                            retryBtn.disabled = true;
                            if (abandonBtn) abandonBtn.disabled = true;
                            const abRes = await abandonPendingCommit(serverRunId);
                            if (abRes?.ok) {
                              banner.remove();
                              if (!abRes.alreadyCommitted && respEl) {
                                respEl.innerHTML = `<div class="dag-execution-error-banner"><span data-i18n="ui.result_abandoned">${t('ui.result_abandoned')}</span></div>`;
                              }
                            } else {
                              retryBtn.disabled = false;
                              if (abandonBtn) abandonBtn.disabled = false;
                            }
                          };
                        }

                        retryBtn.onclick = async () => {
                          if (!commitHistory.current() || window._awaitingCommitMeta?.run_id !== serverRunId) return;
                          retryBtn.disabled = true;
                          if (abandonBtn) abandonBtn.disabled = true;
                          try {
                            const r2 = await attemptClientTailCommit();
                            if (r2.ok) {
                              const s2 = await r2.json().catch(() => null);
                              if (commitHistory.saveIfDetached(s2)) return;
                              banner.remove();
                              window._isCurrentTurnRolledBack = false;
                              setAwaitingCommitResolutionState(false);
                              finalizeCommittedClientTail(s2);
                            } else {
                              const e2 = await r2.json().catch(() => ({}));
                              if (!commitHistory.current()) return;
                              if (e2.error === 'asset_unavailable') return rejectUnavailableMedia(banner, serverRunId);
                              if (r2.status >= 500 || r2.status === 408 || r2.status === 429 || e2.can_retry_commit || e2.awaiting_commit) {
                                showTailRetryAbandonBanner(e2.awaiting_commit === true);
                              } else {
                                banner.remove();
                                setAwaitingCommitResolutionState(false);
                                rollbackTurnToPreFlight();
                                if (respEl) {
                                  respEl.innerHTML = `<div class="dag-execution-error-banner"><span data-i18n="ui.result_rejected">${t('ui.result_rejected')}</span></div>`;
                                }
                                const sendBtn = document.getElementById('send-btn');
                                if (sendBtn) sendBtn.disabled = false;
                              }
                            }
                          } catch {
                            retryBtn.disabled = false;
                            if (abandonBtn) abandonBtn.disabled = false;
                          }
                        };

                        btnRow.appendChild(retryBtn);
                        if (abandonBtn) btnRow.appendChild(abandonBtn);
                        banner.appendChild(btnRow);
                        respEl.appendChild(banner);
                      }
                    };

                    try {
                      const commitRes = await attemptClientTailCommit();
                      if (commitRes.ok) {
                        const serverSnap = await commitRes.json().catch(() => null);
                        finalizeCommittedClientTail(serverSnap);
                        resolve(fullText);
                        return;
                      }
                      const errJson = await commitRes.json().catch(() => ({}));
                      if (!commitHistory.current()) return resolve('');
                      const isRetryableStatus = commitRes.status >= 500 || commitRes.status === 408 || commitRes.status === 429;
                      if ((errJson.can_retry_commit || isRetryableStatus) && tailCreds.clientCommitToken) {
                        showTailRetryAbandonBanner(errJson.awaiting_commit === true);
                        resolve('');
                        return;
                      }
                      setAwaitingCommitResolutionState(false);
                      rollbackTurnToPreFlight();
                      if (respEl) {
                        respEl.innerHTML = `<div class="dag-execution-error-banner"><span data-i18n="ui.result_rejected">${t('ui.result_rejected')}</span></div>`;
                      }
                      const sendBtn = document.getElementById('send-btn');
                      if (sendBtn) sendBtn.disabled = false;
                      resolve('');
                    } catch (commitErr) {
                      if (!commitHistory.current()) return resolve('');
                      if (tailCreds.clientCommitToken) {
                        showTailRetryAbandonBanner(false);
                        resolve('');
                        return;
                      }
                      setAwaitingCommitResolutionState(false);
                      rollbackTurnToPreFlight();
                      const sendBtn = document.getElementById('send-btn');
                      if (sendBtn) sendBtn.disabled = false;
                      resolve('');
                    }
                  })();
                } else {
                  finalizeCommittedClientTail(null);
                  resolve(fullText);
                }
              }
            } else if (msg.type === 'ERROR') {
              hideCancelDownload();
              workerCrashed = true;
              worker.terminate();
              if (window._localWorker === worker) window._localWorker = null;
              if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
              if (nodeCard) nodeCard.classList.remove('is-downloading', 'running');
              if (meta) meta.textContent = t('ui.local_error');
              if (workerDiag) {
                workerDiag.dataset.i18n = 'ui.local_error';
                workerDiag.textContent = t('ui.local_error');
              }

              if (data.continuation_token) {
                (async () => {
                  try {
                    const failoverRes = await fetch('/api/chat/continue', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      signal: window.activeChatAbortController?.signal,
                      body: JSON.stringify({
                        continuation_token: data.continuation_token,
                        status: 'candidate_failed',
                        failed_model_id: data.model_id,
                        error_reason: msg.error || 'Local execution failed',
                        upstream_context: data.raw_upstream_output || '',
                        capabilities: { webgpu_handover_v3: true, browser_model_revision: true },
                        envelope: window._lastChatEnvelope,
                        orchestration_options: window._lastOrchestrationOptions
                      })
                    });

                    if (failoverRes.ok && pumpSSEStream) {
                    stopLease();
                      const failoverOutput = await pumpSSEStream(failoverRes.body, assistantId, userPrompt, { isContinuation: true, isSwitch: !!streamOptions.isSwitch, isReRun: !!streamOptions.isReRun });
                      resolve(failoverOutput);
                      return;
                    }
                  } catch (fErr) {}
                  await releaseServerLockOnBrowserFailure();
                  window._isCurrentTurnRolledBack = true;
                  setWorkflowExecutionLocked(false);
                  const sendBtn = document.getElementById('send-btn');
                  if (sendBtn) sendBtn.disabled = false;
                  reject(new Error(msg.error || 'Local execution failed'));
                })();
              } else {
                await releaseServerLockOnBrowserFailure();
                window._isCurrentTurnRolledBack = true;
                // Clear partially streamed text buffer if error occurred during generation
                if (respEl) {
                  streamingTextBuffers.delete(assistantId);
                  showRunFailure(respEl, 'ui.local_help');
                }
                setWorkflowExecutionLocked(false);
                const sendBtn = document.getElementById('send-btn');
                if (sendBtn) sendBtn.disabled = false;
                reject(new Error(msg.error || 'Local execution failed'));
              }
            }
          };

          // Post generation command to worker
          (async () => {
            const inputs = data.input_modalities || ['text'];
            const outputs = data.output_modalities || ['text'];
            const media = (data.claimed_assets || []).filter(a => (a.modality === 'image' || a.modality === 'audio') && inputs.includes(a.modality));
            let attachment;
            if (media.length) {
              if (media.length !== 1) throw new Error('此本地模型每步需要一份媒体');
              const asset = media[0];
              if (!asset.r2_key) throw new Error('缺少本步骤的原始附件');
              const response = await fetch('/api/asset?key=' + encodeURIComponent(asset.r2_key), {signal: attachmentAbort.signal});
              if (!response.ok) throw new Error('读取本步骤的附件失败');
              const blob = await response.blob();
              if (asset.modality === 'audio') {
                const decoder = new AudioContext({sampleRate:16000});
                try {
                  const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
                  const samples = new Float32Array(decoded.length);
                  for (let c = 0; c < decoded.numberOfChannels; c++) {
                    const channel = decoded.getChannelData(c);
                    for (let i = 0; i < samples.length; i++) samples[i] += channel[i] / decoded.numberOfChannels;
                  }
                  attachment = {modality:'audio', samples};
                } finally { await decoder.close(); }
              } else attachment = {modality:'image', blob};
            }
            if (workerCrashed) return;
            generationPayload = {
              role_id: data.role_id, model_id: data.model_id, endpoint: data.endpoint, browser_revision: data.browser_revision,
              system_prompt: data.system_prompt, user_prompt: data.user_prompt, inputs, outputs, attachment
            };
            worker.postMessage({ type: 'GENERATE', payload: generationPayload });
          })().catch(err => worker.onerror(err));
        } catch (workerErr) {
          reject(workerErr);
        }
      }).finally(() => {
        stopLease();
        leaseSignal?.removeEventListener('abort', abortAttachment);
      });
    } else if (event === 'asset_chunk') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const isEn = getLocale() === 'en';
      const roleId = data.role_id;
      const assetId = data.asset_id;
      const modality = data.modality;
      const r2Key = data.r2_key;
      const mediaRunId = data.run_id || window._activeServerRunId || window._activeDagRunId || '';
      const previewUrl = data.preview_url || `/api/assets/${assetId}?key=${encodeURIComponent(r2Key || '')}`;
      const imageExtension = modality === 'audio' ? 'wav' : generatedImageExtension(data.mime_type);
      const matchedAssetNode = findActiveDagNode(activeDagNodes, {
        nodeId: data.node_id,
        roleId
      });
      const resolvedAssetNodeId = matchedAssetNode
        ? (matchedAssetNode.node_id || matchedAssetNode.role_id)
        : (data.node_id || '');
      const assetStatus =
        typeof data.asset_status === 'string' && ALLOWED_NODE_MEDIA_STATUSES.has(data.asset_status)
          ? data.asset_status
          : 'staging';
      const shortFilename =
        truncateDisplayFilename(data.filename) ||
        (data.role_name
          ? `${data.role_name}_产物.${imageExtension}`
          : (isEn ? `Generated_${assetId.slice(0, 8)}.${imageExtension}` : `生成资产_${assetId.slice(0, 8)}.${imageExtension}`));

      // Stage generated media artifact in current round buffer (committed atomically on turn completion)
      window._currentRoundGeneratedAssets = window._currentRoundGeneratedAssets || [];
      if (!window._currentRoundGeneratedAssets.some(a => (a.assetId || a.id) === assetId)) {
        window._currentRoundGeneratedAssets.push({
          id: assetId,
          assetId: assetId,
          runId: mediaRunId,
          nodeId: resolvedAssetNodeId,
          assetStatus: assetStatus,
          name: shortFilename,
          modality: modality || 'image',
          type: data.mime_type || (modality === 'image' ? 'image/png' : 'audio/wav'),
          mime_type: data.mime_type || (modality === 'image' ? 'image/png' : 'audio/wav'),
          size: data.file_size || 0,
          file_size: data.file_size || 0,
          url: previewUrl,
          previewUrl: previewUrl,
          r2Key: r2Key,
          r2_key: r2Key,
          sourceDigest: `${assetId}-${data.file_size || 0}`,
          origin: 'generated',
          introducedRound: window._activeRequestRoundIndex || window._lastChatEnvelope?.round_index || ((window.chatRoundIndex || 0) + 1),
          isNew: false
        });
      }

      // 1. Locate the text container and find its enclosing response wrapper / assistant bubble
      const textEl = document.getElementById('response-text-' + assistantId);
      const outerRow = document.getElementById(assistantId);
      const responseWrapper = textEl?.closest('.chat-response-wrapper') || 
                              outerRow?.querySelector('.chat-response-wrapper') || 
                              outerRow;

      if (responseWrapper) {
        let mediaGallery = responseWrapper.querySelector('.chat-multimodal-gallery');
        if (!mediaGallery) {
          mediaGallery = document.createElement('div');
          mediaGallery.className = 'chat-multimodal-gallery';
          mediaGallery.id = `gallery-${assistantId}`;
          mediaGallery.style.marginTop = '12px';
          mediaGallery.style.marginBottom = '12px';
          mediaGallery.style.display = 'flex';
          mediaGallery.style.flexWrap = 'wrap';
          mediaGallery.style.gap = '8px';

          // Insert gallery right after the text container (before the action buttons) to protect from markdown innerHTML rewrites
          const actionsEl = responseWrapper.querySelector('.chat-response-actions');
          if (actionsEl) {
            responseWrapper.insertBefore(mediaGallery, actionsEl);
          } else {
            responseWrapper.appendChild(mediaGallery);
          }
        }

        if (modality === 'image' || modality === 'audio') {
          appendGeneratedMedia(mediaGallery, {
            url: previewUrl, id: assetId, name: data.filename || data.role_name,
            mimeType: data.mime_type, modality, runId: mediaRunId
          });
        }
      }
      scheduleDagConnectorsRefresh();
      refreshAssetDetailDrawerIfOpen({ gentle: true });
    } else if (event === 'text_chunk') {
      const rawChunk = data.chunk || '';
      const cleanChunk = rawChunk.replace(/【执行输出】\s*/g, '');
      const prev = streamingTextBuffers.get(assistantId) || '';
      streamingTextBuffers.set(assistantId, prev + cleanChunk);

      scheduleStreamingMarkdownRender(assistantId);

      if (data.cache_hit) {
        const runCachePill = (currentActiveRunId && document.getElementById('cache-pill-' + currentActiveRunId)) || document.getElementById('cache-stream-pill');
        if (runCachePill) runCachePill.style.display = 'inline-flex';
      }
    } else if (event === 'node_complete') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const isEn = getLocale() === 'en';
      const completedNode = findActiveDagNode(activeDagNodes, {
        nodeId: data.node_id,
        roleId: data.role_id
      });
      if (Array.isArray(activeDagNodes) && activeDagNodes.length > 0 && !completedNode) return;
      const targetNodeId = completedNode ? (completedNode.node_id || completedNode.role_id) : (data.node_id || data.role_id);
      const diag = document.getElementById('preflight-diag-' + currentActiveAssistantId);
      const actualExecutor = document.getElementById('diag-actual-executor-' + currentActiveAssistantId);
      if (diag?.dataset.browserNodeId === targetNodeId && actualExecutor && !data.cache_hit && data.execution_backend) {
        const backend = data.execution_backend === 'workers_ai'
          ? 'Workers AI'
          : (isEn ? 'External inference endpoint' : '外部推理节点');
        actualExecutor.textContent = `✓ ${isEn ? 'Fallback completed on' : '备用算力已完成'} ${backend}: ${data.model_name || data.model_id}`;
        actualExecutor.hidden = false;
      }
      const nodeCard = document.getElementById('dag-node-' + targetNodeId);
      const meta = document.getElementById('node-meta-' + targetNodeId);
      if (nodeCard) {
        nodeCard.classList.remove('running', 'is-parallel-running', 'is-waiting-resource');
        const oldStamp = nodeCard.querySelector('.dag-cache-hit-stamp');
        if (oldStamp) oldStamp.remove();
        nodeCard.classList.remove('cached', 'completed');

        if (data.cache_hit) {
          nodeCard.classList.add('cached');
          const stamp = document.createElement('span');
          stamp.className = 'dag-cache-hit-stamp';
          stamp.textContent = '⚡ HIT';
          if (data.cache_source === 'historical_asset') {
            stamp.title = isEn ? 'Reused earlier image or audio text' : '使用已有识图或转录结果';
          }
          nodeCard.appendChild(stamp);
        } else {
          nodeCard.classList.add('completed');
        }
        if (data.model_name || data.model_id) {
          const modelLabelEl =
            document.getElementById('node-model-label-' + targetNodeId) ||
            nodeCard.querySelector('.node-card-model, .dag-node-model, .node-model');
          if (modelLabelEl && data.was_failover) {
            const compactName = isEn
              ? getCompactModelName(data.model_id || '', data.model_name || data.model_id)
              : (data.model_name || data.model_id);
            modelLabelEl.innerHTML = `${String(data.model_id || '').startsWith('browser-') ? '💻' : '⚙️'} ${escapeHtml(compactName)}`;
          }
        }
      }
      if (meta) {
        meta.textContent = nodeDuration(data);
      }
      refreshEvidencePrepGroupSummary();

      // Record runtime facts & metrics into activeDagNodes (idempotent against duplicate events)
      if (completedNode) {
        completedNode.duration_ms = data.duration_ms;
        if (Number.isFinite(data.cost)) completedNode.cost = data.cost;
        completedNode.cache_hit = !!data.cache_hit;
        if (data.output) completedNode.output = data.output;
        if (typeof data.exec_mode === 'string' && ALLOWED_NODE_EXEC_MODES.has(data.exec_mode)) {
          completedNode.exec_mode = data.exec_mode;
        }
        if (typeof data.cache_source === 'string' && ALLOWED_NODE_CACHE_SOURCES.has(data.cache_source)) {
          completedNode.cache_source = data.cache_source;
        }
        if (typeof data.was_failover === 'boolean') {
          completedNode.was_failover = data.was_failover;
        }
        if (data.model_id) {
          completedNode.selected_model = {
            ...(completedNode.selected_model || {}),
            ...completedNode._allCandidateModels?.find(m => m.model_id === data.model_id),
            model_id: data.model_id,
            display_name: data.model_name || completedNode.selected_model?.display_name || data.model_id
          };
        }
        if (Array.isArray(data.actual_inputs)) {
          const sanitizedIn = sanitizeNodeInputFacts(data.actual_inputs);
          completedNode.actual_inputs = sanitizedIn.items || [];
          const incomingOmittedIn = Number.isFinite(Number(data.omitted_inputs_count)) && Number(data.omitted_inputs_count) > 0
            ? Math.floor(Number(data.omitted_inputs_count))
            : 0;
          setNodeOmittedInputsCount(completedNode, incomingOmittedIn + sanitizedIn.omittedCount);
        }
        if (Array.isArray(data.actual_outputs)) {
          const sanitizedOut = sanitizeNodeOutputFacts(data.actual_outputs);
          completedNode.actual_outputs = sanitizedOut.items || [];
          const incomingOmittedOut = Number.isFinite(Number(data.omitted_outputs_count)) && Number(data.omitted_outputs_count) > 0
            ? Math.floor(Number(data.omitted_outputs_count))
            : 0;
          setNodeOmittedOutputsCount(completedNode, incomingOmittedOut + sanitizedOut.omittedCount);
        }
        completedNode.io_fact_source =
          Array.isArray(data.actual_inputs)
            ? 'actual'
            : 'unknown';
        updateNodeCardTruthfulReceipt(nodeCard, completedNode);
      }
      scheduleDagConnectorsRefresh();

      // Update Step Indicator Badge with completed status and latency
      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        let stepBadge = document.getElementById('step-badge-' + currentActiveAssistantId + '-' + targetNodeId);
        const roleName = isEn 
          ? (data.role_name_en || getCompactRoleName(data.role_id, data.role_name)) 
          : (data.role_name || completedNode?.name_zh || '节点');
        const timeStr = nodeDuration(data);
        if (!stepBadge) {
          stepBadge = document.createElement('div');
          stepBadge.id = 'step-badge-' + currentActiveAssistantId + '-' + targetNodeId;
          stepsContainer.appendChild(stepBadge);
        }
        stepBadge.className = 'assistant-step-badge completed';
        stepBadge.innerHTML = `<span class="step-check">✓</span> <span>${escapeHtml(roleName)} <span data-i18n="step.done">${t('step.done')}</span></span> <span class="step-time">${timeStr}</span>`;
      }
    } else if (event === 'node_failover') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const isEn = getLocale() === 'en';
      const targetNode = findActiveDagNode(activeDagNodes, {
        nodeId: data.node_id,
        roleId: data.role_id
      });
      if (Array.isArray(activeDagNodes) && activeDagNodes.length > 0 && !targetNode) return;
      const targetNodeId = targetNode ? (targetNode.node_id || targetNode.role_id) : (data.node_id || data.role_id);
      const nodeCard = document.getElementById('dag-node-' + targetNodeId);
      if (nodeCard) {
        const modelEl = document.getElementById('node-model-label-' + targetNodeId) || nodeCard.querySelector('.dag-node-model') || nodeCard.querySelector('.node-model');
        if (modelEl && data.fallback_model) {
          const compactName = isEn ? getCompactModelName(data.fallback_model_id || '', data.fallback_model) : data.fallback_model;
          const isLocal = data.fallback_model_id && data.fallback_model_id.startsWith('browser-');
          modelEl.innerHTML = `${isLocal ? '💻' : '⚙️'} ${escapeHtml(compactName)}`;
        }
      }
      if (targetNode) {
        targetNode.was_failover = true;
        // Clear tentative facts from the failed candidate without touching completed upstream nodes.
        delete targetNode.actual_inputs;
        delete targetNode.actual_outputs;
        setNodeOmittedOutputsCount(targetNode, 0);
        setNodeOmittedInputsCount(targetNode, targetNode._claimed_omitted_inputs_count || 0);
        targetNode.io_fact_source = targetNode.claimed_inputs ? 'planned' : undefined;
        if (data.fallback_model_id) {
          targetNode.selected_model = {
            ...(targetNode.selected_model || {}),
            ...targetNode._allCandidateModels?.find(m => m.model_id === data.fallback_model_id),
            model_id: data.fallback_model_id,
            display_name: data.fallback_model || data.fallback_model_id
          };
        }
      }
      clearBrowserLocalNodeExecCache({
        runId: data.run_id || window._activeServerRunId || '',
        nodeId: targetNodeId
      });
      window._currentRoundGeneratedAssets = (window._currentRoundGeneratedAssets || []).filter(
        a => a.nodeId !== targetNodeId || a.assetStatus === 'committed'
      );
      if (targetNode) {
        updateNodeCardTruthfulReceipt(nodeCard, targetNode);
        updateEstimation();
      }
      scheduleDagConnectorsRefresh();
      if (data.fallback_model_id && targetNodeId) {
        window.originalNodeConfigs = window.originalNodeConfigs || {};
        const prevPrompt = window.originalNodeConfigs[targetNodeId]?.custom_prompt ?? '';
        window.originalNodeConfigs[targetNodeId] = {
          model_id: data.fallback_model_id,
          custom_prompt: prevPrompt
        };
        if (!window.pendingModifiedRoleIds || !window.pendingModifiedRoleIds.has(targetNodeId)) {
          window.activeChosenRoleModels = window.activeChosenRoleModels || {};
          window.activeChosenRoleModels[targetNodeId] = data.fallback_model_id;
        }
        updateNodeDirtyState(targetNodeId);
      }
      const failoverStepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (failoverStepsContainer && data.fallback_model) {
        const failoverBadge = document.createElement('div');
        failoverBadge.className = 'assistant-step-badge warning';
        const fromLabel = data.failed_model || data.failed_model_id || '';
        const toLabel = data.fallback_model;
        failoverBadge.setAttribute('role', 'status');
        failoverBadge.innerHTML = `<span data-i18n="ui.switching">${t('ui.switching')}</span> <span>${escapeHtml(fromLabel ? `${fromLabel} → ${toLabel}` : toLabel)}</span>`;
        failoverStepsContainer.appendChild(failoverBadge);
      }

    } else if (event === 'security_blocked') {
      if (streamingRafMap.has(assistantId)) {
        cancelAnimationFrame(streamingRafMap.get(assistantId));
        streamingRafMap.delete(assistantId);
      }
      streamingTextBuffers.delete(assistantId);

      const isEn = getLocale() === 'en';
      const measuredDuration = formatMeasuredDuration(data.duration_ms);

      const currentArbPill = (currentActiveRunId && document.getElementById('arb-pill-' + currentActiveRunId)) || arbPill;
      const currentArbText = (currentActiveRunId && document.getElementById('arb-text-' + currentActiveRunId)) || arbText;
      if (currentArbPill) {
        currentArbPill.className = 'telemetry-pill arb-telemetry-pill locked';
        currentArbPill.style.borderColor = '#f59e0b';
        currentArbPill.style.color = '#f59e0b';
      }
      setRouteLabel(currentArbText, 'blocked', data.duration_ms);

      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        let stepBadge = document.getElementById('step-badge-' + currentActiveAssistantId + '-firewall');
        if (!stepBadge) {
          stepBadge = document.createElement('div');
          stepBadge.id = 'step-badge-' + currentActiveAssistantId + '-firewall';
          stepsContainer.appendChild(stepBadge);
        }
        stepBadge.className = 'assistant-step-badge completed';
        stepBadge.style.borderColor = 'rgba(245, 158, 11, 0.4)';
        stepBadge.style.color = '#f59e0b';
        stepBadge.innerHTML = `<span style="color:#ef4444;">🛑</span> <span data-i18n="arb.denied">${t('arb.denied')}</span> ${measuredDuration ? `<span class="step-time">${measuredDuration}</span>` : ''}`;
      }

      if (respEl) respEl.innerHTML = stoppedWorkflowBanner(true);

      const actionsEl = document.getElementById('actions-' + assistantId);
      if (actionsEl) actionsEl.style.display = 'none';

      smartScrollToBottom(document.getElementById('chat-messages'));
    } else if (event === 'capability_unreachable') {
      if (streamingRafMap.has(assistantId)) {
        cancelAnimationFrame(streamingRafMap.get(assistantId));
        streamingRafMap.delete(assistantId);
      }
      streamingTextBuffers.delete(assistantId);

      const isEn = getLocale() === 'en';
      const measuredDuration = formatMeasuredDuration(data.duration_ms);

      const currentArbPill = (currentActiveRunId && document.getElementById('arb-pill-' + currentActiveRunId)) || arbPill;
      const currentArbText = (currentActiveRunId && document.getElementById('arb-text-' + currentActiveRunId)) || arbText;
      if (currentArbPill) {
        currentArbPill.className = 'telemetry-pill arb-telemetry-pill locked';
        currentArbPill.style.borderColor = 'rgba(161, 161, 170, 0.4)';
        currentArbPill.style.color = '#a1a1aa';
      }
      setRouteLabel(currentArbText, 'unreachable', data.duration_ms);

      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        let stepBadge = document.getElementById('step-badge-' + currentActiveAssistantId + '-unreachable');
        if (!stepBadge) {
          stepBadge = document.createElement('div');
          stepBadge.id = 'step-badge-' + currentActiveAssistantId + '-unreachable';
          stepsContainer.appendChild(stepBadge);
        }
        stepBadge.className = 'assistant-step-badge completed';
        stepBadge.style.borderColor = 'rgba(161, 161, 170, 0.3)';
        stepBadge.style.color = '#a1a1aa';
        stepBadge.innerHTML = `<span style="color:#71717a;">∅</span> <span data-i18n="arb.unreachable">${t('arb.unreachable')}</span> ${measuredDuration ? `<span class="step-time">${measuredDuration}</span>` : ''}`;
      }

      if (respEl) respEl.innerHTML = stoppedWorkflowBanner(false);

      const actionsEl = document.getElementById('actions-' + assistantId);
      if (actionsEl) actionsEl.style.display = 'none';

    } else if (event === 'dag_complete') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const awaitsClientTailCommit =
        data.tail_requires_client_commit !== undefined
          ? !!data.tail_requires_client_commit
          : (!!data.has_client_exec && !!window._activeLocalRunnerPromise);
      if (awaitsClientTailCommit && window._activeLocalRunnerPromise) {
        // Handed off to browser local worker; keep workflow locked until local worker + /commit finishes!
        return;
      }
      const isFastFailed = !!(data.is_security_violation || data.is_unreachable);
      const commitFailed = !isFastFailed && data.state_committed === false;
      const awaitsRetryResolution = commitFailed && !!data.can_retry_commit;
      const retryInput = awaitsRetryResolution ? { ...window._currentRoundFrozenInput } : null;
      const retryRevision = retryInput?.candidateRevision || retryInput?.committedRevision || 1;
      const resolvedRunId = data.run_id || window._activeServerRunId || currentActiveRunId;
      const generatedImageIds = getRunScopedGeneratedAssetIds(resolvedRunId, 'image');
      const generatedAudioIds = getRunScopedGeneratedAssetIds(resolvedRunId, 'audio');
      const retryCanvas = awaitsRetryResolution && window._stagedCanvasDraft ? {
        template: window.currentRunningTemplateObj,
        candidates: currentCandidateTemplates,
        nodes: activeDagNodes,
        intentState: window.currentRoundIntentState
      } : null;
      if (awaitsRetryResolution) {
        setAwaitingCommitResolutionState(true, {
          run_id: data.run_id || window._activeServerRunId || currentActiveRunId,
          exec_owner: 'CLOUD',
          can_retry_commit: true
        });
      } else {
        setAwaitingCommitResolutionState(false);
      }
      const sink = document.getElementById('dag-sink-anchor');
      if (sink) {
        sink.classList.remove('is-executing');
        if (!awaitsRetryResolution) {
          sink.classList.add('completed');
        }
      }
      requestAnimationFrame(() => renderDagSvgConnectors());

      if (streamingRafMap.has(assistantId)) {
        cancelAnimationFrame(streamingRafMap.get(assistantId));
        streamingRafMap.delete(assistantId);
      }

      if (data.is_clarification_required) {
        return;
      }

      window._isCurrentTurnRolledBack = isFastFailed || commitFailed;

      const rawFinal = isFastFailed
        ? ''
        : (data.final_output || streamingTextBuffers.get(assistantId) || (respEl ? respEl.textContent.trim() : ''));
      const finalAssistantOutput = sanitizePromptLeakage(rawFinal);
      streamingTextBuffers.delete(assistantId);

      if (isFastFailed) {
        const failedAssistantEl = document.getElementById(assistantId);
        if (failedAssistantEl) failedAssistantEl.dataset.failed = '1';
        rollbackTurnToPreFlight();
        window.lastHadMedia = (window.sessionAssets || []).some(a => {
          const m = a.modality || (a.type && a.type.startsWith('image/') ? 'image' : (a.type && a.type.startsWith('audio/') ? 'audio' : ''));
          return m === 'image' || m === 'audio';
        });
      } else if (commitFailed) {
        if (!data.can_retry_commit) {
          rollbackTurnToPreFlight();
        } else {
          rollbackStagedCanvasDraft();
        }
      } else {
        if (window._currentRoundFrozenInput) {
          window._currentRoundFrozenInput.failedAssistantId = null;
        }
        commitStagedCanvasDraft(data.nodes || activeDagNodes);
      }

      // Render clean Markdown if marked is available (skip if fast-failed to protect banner)
      if (!isFastFailed && respEl && finalAssistantOutput) {
        respEl.innerHTML = safeRenderMarkdown(finalAssistantOutput);

        const actionsEl = document.getElementById('actions-' + assistantId);
        if (actionsEl) actionsEl.classList.add('is-visible');
      }

      const totalNodes = activeDagNodes.length || 1;
      const anyCached = activeDagNodes.some(n => n.cache_hit);
      const costStr = isFastFailed ? '0' : runCost(data.total_cost);
      const durStr = Number.isFinite(data.total_duration_ms) ? (data.total_duration_ms / 1000).toFixed(1) + 's' : '—';
      const promptText = window.lastUserPrompt || userPrompt || '';

      const stepsList = [];
      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        stepsContainer.querySelectorAll('.assistant-step-badge').forEach(b => {
          stepsList.push({
            html: b.innerHTML,
            className: b.className
          });
        });
      }

      const buildRoundRecord = (revision, runId, baseRunId) => buildHistoryRound({
        revision, runId, baseRunId, userPrompt: promptText, finalOutput: finalAssistantOutput,
        generatedImageIds, generatedAudioIds, cost: costStr, duration: durStr, cached: anyCached,
        steps: stepsList, isFastFailed
      });


      if (commitFailed && respEl) {
        const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
        const banner = document.createElement('div');
        banner.className = 'dag-execution-error-banner';
        banner.style.cssText = 'color:#f59e0b; background:rgba(245,158,11,0.1); border:1px solid rgba(245,158,11,0.35); padding:10px 14px; border-radius:8px; margin-top:10px; font-size:0.86rem;';
        const resultKey = data.can_retry_commit && data.run_id && window.chatSessionId ? 'ui.result_waiting' : 'ui.result_rejected';
        banner.innerHTML = `<div data-i18n="${resultKey}">${t(resultKey)}</div>`;
        if (data.can_retry_commit && data.run_id && window.chatSessionId) {
          const retryRound = buildRoundRecord(retryRevision, data.run_id, retryInput?.baseRunId || data.run_id);
          if (retryCanvas) {
            retryRound.nodes = retryCanvas.nodes;
            retryRound.template = retryCanvas.template;
            retryRound.candidateTemplates = retryCanvas.candidates;
            retryRound.intentState = retryCanvas.intentState;
          }
          const commitHistory = captureCommitHistory(retryRound, promptText.slice(0, 30) || '多模态任务编排');
          const btnRow = document.createElement('div');
          btnRow.style.cssText = 'display:flex; gap:8px; margin-top:8px; flex-wrap:wrap;';
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'chat-action-btn';
          retryBtn.style.cssText = 'padding:4px 10px;';
          retryBtn.dataset.i18n = 'ui.retry_commit';
          retryBtn.textContent = t('ui.retry_commit');
          const abandonBtn = document.createElement('button');
          abandonBtn.type = 'button';
          abandonBtn.className = 'chat-action-btn';
          abandonBtn.style.cssText = 'padding:4px 10px; color:#ef4444;';
          abandonBtn.dataset.i18n = 'ui.discard';
          abandonBtn.textContent = t('ui.discard');
          retryBtn.onclick = async () => {
            if (!commitHistory.current() || window._awaitingCommitMeta?.run_id !== data.run_id) return;
            retryBtn.disabled = true;
            abandonBtn.disabled = true;
            try {
              const r = await fetch('/api/session/' + encodeURIComponent(commitHistory.sessionId) + '/commit-retry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ run_id: data.run_id })
              });
              if (r.ok) {
                const snap = await r.json().catch(() => null);
                if (commitHistory.saveIfDetached(snap)) return;
                banner.remove();
                window._isCurrentTurnRolledBack = false;
                setAwaitingCommitResolutionState(false);
                if (window._currentRoundFrozenInput) {
                  Object.assign(window._currentRoundFrozenInput, {
                    baseRunId: retryRound.baseRunId, frozenResolvedPlan: retryInput?.frozenResolvedPlan,
                    committedRevision: retryRevision, revision: retryRevision, candidateRevision: null
                  });
                }
                if (snap) hydrateGitStateFromServer(snap, { preserveCanvasRevision: true });
                window._currentPreFlightSnapshot = null;
                window._activeRequestRoundIndex = null;
                if (retryCanvas) {
                  window.currentRunningTemplateObj = retryCanvas.template;
                  window.currentRunningTemplateId = retryCanvas.template?.template_id || null;
                  currentCandidateTemplates = retryCanvas.candidates;
                  activeDagNodes = retryCanvas.nodes;
                  window.currentRoundIntentState = retryCanvas.intentState;
                  macroRouteSnapshot = false;
                  macroRouteStatus = null;
                  renderMacroRoute();
                  renderDagNodesWithAnchors(activeDagNodes, {
                    prompt: promptText,
                    assets: window.activeRoundPayload?.files || [],
                    intentState: retryCanvas.intentState,
                    isHistory: false
                  });
                  commitStagedCanvasDraft(activeDagNodes);
                }
                if (Array.isArray(window.currentRoundAssets)) {
                  window.currentRoundAssets.forEach(a => { a.isNew = false; });
                }
                if (window._currentRoundFrozenInput && Array.isArray(window._currentRoundFrozenInput.frozenAssets)) {
                  window._currentRoundFrozenInput.frozenAssets.forEach(a => { a.isNew = false; });
                }
                window._currentStagedNewFiles = [];
                const revAfter = window._currentRoundFrozenInput?.committedRevision || 1;
                const bRun = window._currentRoundFrozenInput?.baseRunId || data.run_id;
                const retryConfirmedIds = Array.isArray(snap?.committed_generated_asset_ids)
                  ? snap.committed_generated_asset_ids
                  : getRunScopedGeneratedAssetIds(data.run_id);
                confirmCommittedMediaForRun(activeDagNodes, {
                  accountId: window.historyAccountId,
                  sessionId: window.chatSessionId,
                  runId: data.run_id,
                  confirmedAssetIds: retryConfirmedIds
                });
                saveTraceToHistory({
                  sessionId: window.chatSessionId,
                  title: promptText.slice(0, 30) || '多模态任务编排',
                  cost: costStr,
                  duration: durStr,
                  nodesCount: totalNodes,
                  cached: anyCached,
                  gitStateSnapshot: JSON.parse(JSON.stringify(window.gitState || createEmptyGitState())),
                  round: buildRoundRecord(revAfter, data.run_id, bRun)
                });
              } else {
                const retryError = await r.json().catch(() => ({}));
                if (!commitHistory.current()) return;
                if (retryError.error === 'asset_unavailable') return rejectUnavailableMedia(banner, data.run_id);
                retryBtn.disabled = false;
                abandonBtn.disabled = false;
                if (retryError.awaiting_commit === true) banner.appendChild(abandonBtn);
                else abandonBtn.remove();
              }
            } catch {
              retryBtn.disabled = false;
              abandonBtn.disabled = false;
            }
          };
          abandonBtn.onclick = async () => {
            if (!commitHistory.current() || window._awaitingCommitMeta?.run_id !== data.run_id) return;
            retryBtn.disabled = true;
            abandonBtn.disabled = true;
            const abRes = await abandonPendingCommit(data.run_id);
            if (abRes?.ok) {
              banner.remove();
              if (!abRes.alreadyCommitted && respEl) {
                respEl.innerHTML = `<div class="dag-execution-error-banner"><span data-i18n="ui.result_abandoned">${t('ui.result_abandoned')}</span></div>`;
              }
            } else {
              retryBtn.disabled = false;
              abandonBtn.disabled = false;
            }
          };
          btnRow.appendChild(retryBtn);
          btnRow.appendChild(abandonBtn);
          banner.appendChild(btnRow);
        }
        respEl.appendChild(banner);
        return;
      }

      const scrollContainer = document.getElementById('chat-messages');
      if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;

      let committedRev = 1;
      if (window._currentRoundFrozenInput) {
        if (!isFastFailed && window._currentRoundFrozenInput.candidateRevision) {
          window._currentRoundFrozenInput.committedRevision = window._currentRoundFrozenInput.candidateRevision;
          window._currentRoundFrozenInput.revision = window._currentRoundFrozenInput.committedRevision;
          window._currentRoundFrozenInput.candidateRevision = null;
        }
        committedRev = window._currentRoundFrozenInput.committedRevision || window._currentRoundFrozenInput.revision || 1;
      }
      const isReRun = Boolean(committedRev > 1);
      const committedRunId = data.run_id || window._activeServerRunId || currentActiveRunId || ('run-' + Date.now());
      const baseRunId = window._currentRoundFrozenInput?.baseRunId || committedRunId;

      if (!isFastFailed && !awaitsClientTailCommit) {
        const confirmedMediaIds = Array.isArray(data.committed_generated_asset_ids)
          ? data.committed_generated_asset_ids
          : getRunScopedGeneratedAssetIds(committedRunId);
        confirmCommittedMediaForRun(activeDagNodes, {
          accountId: window.historyAccountId,
          sessionId: window.chatSessionId,
          runId: committedRunId,
          confirmedAssetIds: confirmedMediaIds
        });
        if (Array.isArray(window.currentRoundAssets)) {
          window.currentRoundAssets.forEach(a => { a.isNew = false; });
        }
        if (window._currentRoundFrozenInput && Array.isArray(window._currentRoundFrozenInput.frozenAssets)) {
          window._currentRoundFrozenInput.frozenAssets.forEach(a => { a.isNew = false; });
        }
        if (data.authoritative_git_state) {
          hydrateGitStateFromServer(data.authoritative_git_state, { preserveCanvasRevision: true });
          window._currentPreFlightSnapshot = null;
          window._activeRequestRoundIndex = null;
        } else if (isReRun) {
          recordCanvasRevisionUpdate({
            baseRunId,
            revision: committedRev,
            finalOutput: finalAssistantOutput,
            perceptualEntries: data.perceptual_entries || []
          });
        } else {
          commitTurnTransaction({
            runId: committedRunId,
            revision: committedRev,
            userPrompt: promptText,
            finalOutput: finalAssistantOutput,
            perceptualEntries: data.perceptual_entries || [],
            trace: window._pendingRoundTrace
          });
        }
        window._currentStagedNewFiles = [];
      }
      const gitSnap = !isFastFailed
        ? JSON.parse(JSON.stringify(window.gitState || createEmptyGitState()))
        : null;

      const currentRoundData = buildRoundRecord(committedRev, committedRunId, baseRunId);

      saveTraceToHistory({
        sessionId: window.chatSessionId,
        title: promptText.slice(0, 30) || '多模态任务编排',
        cost: costStr,
        duration: durStr,
        nodesCount: totalNodes,
        cached: anyCached,
        gitStateSnapshot: gitSnap,
        round: currentRoundData
      });
    } else if (event === 'dag_error') {
      if (!isMatchingActiveRunEvent(data, assistantId)) return;
      const failedAssistantEl = document.getElementById(assistantId);
      const isQuotaError = data?.error_code === 'insufficient_quota' || data?.code === 'insufficient_quota';
      clearBrowserLocalNodeExecCache();
      if (isQuotaError) {
        rollbackTurnToPreFlight({ assistantId, restoreFrozenInput: true });
        setWorkflowExecutionLocked(false);
        scheduleDagConnectorsRefresh();
        if (streamingRafMap.has(assistantId)) {
          cancelAnimationFrame(streamingRafMap.get(assistantId));
          streamingRafMap.delete(assistantId);
        }
        streamingTextBuffers.delete(assistantId);
        markRoutingFailed(currentActiveRunId);
        document.querySelectorAll('.dag-node-card.running, .dag-node-card.is-parallel-running').forEach(card => {
          card.classList.remove('running', 'is-parallel-running');
        });
        if (failedAssistantEl) failedAssistantEl.remove();
        const sendBtnEl = document.getElementById('send-btn');
        if (sendBtnEl) sendBtnEl.disabled = false;
        if (typeof window.showZeroBalanceModal === 'function') {
          window.showZeroBalanceModal();
        }
        return;
      }
      if (failedAssistantEl) failedAssistantEl.dataset.failed = '1';
      rollbackTurnToPreFlight({ assistantId });
      if (window._currentRoundFrozenInput && assistantId === currentActiveAssistantId) {
        window._currentRoundFrozenInput.failedAssistantId = assistantId;
      }
      setWorkflowExecutionLocked(false);
      scheduleDagConnectorsRefresh();
      if (streamingRafMap.has(assistantId)) {
        cancelAnimationFrame(streamingRafMap.get(assistantId));
        streamingRafMap.delete(assistantId);
      }
      streamingTextBuffers.delete(assistantId);

      const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
      markRoutingFailed(currentActiveRunId);
      const publicError = String(data.error || '');
      const detailKey = data.incomplete === true ? 'ui.incomplete'
        : publicError === '会话执行占用已失效，请重试。' ? 'ui.expired'
        : publicError.includes('在流式输出中途连接中断') ? 'ui.stream'
        : publicError.includes('未能取得有效结果。候选模型') ? 'ui.pool'
        : canRetryFailedCanvas() ? 'ui.resume' : 'ui.unavailable';
      showRunFailure(respEl, detailKey);
      // Remove running spinner from any active node card and mark as error
      document.querySelectorAll('.dag-node-card.running, .dag-node-card.is-parallel-running').forEach(card => {
        card.classList.remove('running', 'is-parallel-running');
        card.classList.add('error');
        const targetNodeId = card.getAttribute('data-node-id') || card.getAttribute('data-role-id');
        const meta = document.getElementById('node-meta-' + targetNodeId);
        if (meta) meta.textContent = isEn ? 'Aborted' : '异常中断';
      });
      // Update step badge to error
      const stepsContainer = document.getElementById('assistant-steps-' + currentActiveAssistantId);
      if (stepsContainer) {
        const runningBadge = stepsContainer.querySelector('.assistant-step-badge.running');
        if (runningBadge) {
          runningBadge.className = 'assistant-step-badge error';
          runningBadge.innerHTML = `<span style="color:#ef4444">⚠️</span> <span style="color:#ef4444" data-i18n="ui.aborted">${t('ui.aborted')}</span>`;
        }
      }
    }
  }

  // Close dropdowns & popovers on outside click
  document.addEventListener('click', (e) => {
    if (
      e.target.closest('#workspace-view-switcher') ||
      e.target.closest('#asset-detail-drawer') ||
      e.target.closest('.msg-asset-trace-btn')
    ) {
      return;
    }
    const macroDropdown = document.getElementById('macro-dropdown');
    if (macroDropdown && !e.target.closest('#macro-capsule-btn') && !e.target.closest('#macro-dropdown')) {
      macroDropdown.style.display = 'none';
      document.getElementById('macro-capsule-btn')?.setAttribute('aria-expanded', 'false');
    }
    const inspector = document.getElementById('node-inspector-popover');
    if (inspector && !e.target.closest('#node-inspector-popover') && !e.target.closest('.dag-node-card')) {
      if (inspector.style.display !== 'none') {
        if (currentInspectedNodeRoleId) {
          const selectEl = document.getElementById('inspector-model-select');
          const promptEl = document.getElementById('inspector-prompt-input');
          if (selectEl && promptEl) {
            window.activeCustomRolePrompts = window.activeCustomRolePrompts || {};
            window.activeCustomRolePrompts[currentInspectedNodeRoleId] = promptEl.value.trim();
            window.activeChosenRoleModels = window.activeChosenRoleModels || {};
            window.activeChosenRoleModels[currentInspectedNodeRoleId] = selectEl.value;
            updateNodeDirtyState(currentInspectedNodeRoleId);
          }
          currentInspectedNodeRoleId = null;
        }
        inspector.style.display = 'none';
      }
    }
    const edgePopover = document.getElementById('dag-edge-popover');
    if (edgePopover && !edgePopover.hidden && !e.target.closest('#dag-edge-popover') && !e.target.closest('.dag-edge-pill')) {
      closeDagEdgePopover(false);
    }
    const histEdgePopover = document.getElementById(historyDagSurface.popoverId);
    if (histEdgePopover && !histEdgePopover.hidden && !e.target.closest(`#${historyDagSurface.popoverId}`) && !e.target.closest('.dag-edge-pill')) {
      closeDagEdgePopoverForSurface(historyDagSurface, false);
    }
  });

  // Unified top-most Escape key coordinator: each Escape closes strictly ONE top-most layer.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;

    // 1. Shared confirmation / alert modal (#modal-overlay)
    if (window.isSharedModalOpen?.()) {
      e.preventDefault();
      window.hideModal({ reason: 'escape' });
      return;
    }

    // 2. Zero balance modal
    const zeroBalanceModal = document.getElementById('zero-balance-modal');
    if (zeroBalanceModal) {
      e.preventDefault();
      zeroBalanceModal.remove();
      return;
    }

    // 3. Recharge & redeem modal
    const rechargeOverlay = document.getElementById('recharge-modal-overlay');
    if (rechargeOverlay && (rechargeOverlay.style.display === 'flex' || rechargeOverlay.classList.contains('active'))) {
      e.preventDefault();
      window.closeRechargeModal?.();
      return;
    }

    // 4. History trace 3-dots menu popover (keep history drawer open and restore focus to its trigger)
    const traceMenu = document.getElementById('trace-menu-popover-fixed');
    if (traceMenu && traceMenu.style.display && traceMenu.style.display !== 'none') {
      e.preventDefault();
      closeFixedTraceMenu(true);
      return;
    }

    // 5. Settings modal
    const settingsModal = document.getElementById('settings-modal-overlay');
    if (settingsModal && settingsModal.style.display && settingsModal.style.display !== 'none') {
      e.preventDefault();
      settingsModal.style.display = 'none';
      return;
    }

    // 6. Asset detail drawer
    const assetDrawer = document.getElementById('asset-detail-drawer');
    if (assetDrawer && !assetDrawer.hidden) {
      e.preventDefault();
      closeAssetDetailDrawer(true);
      return;
    }

    // 7. Node inspector & DAG edge / macro / preference popovers
    const inspector = document.getElementById('node-inspector-popover');
    if (inspector && inspector.style.display && inspector.style.display !== 'none') {
      e.preventDefault();
      inspector.style.display = 'none';
      currentInspectedNodeRoleId = null;
      return;
    }
    if (historyDagSurface.openEdgeKey) {
      e.preventDefault();
      closeDagEdgePopoverForSurface(historyDagSurface, true);
      return;
    }
    if (liveDagSurface.openEdgeKey) {
      e.preventDefault();
      closeDagEdgePopover(true);
      return;
    }
    const macroDropdown = document.getElementById('macro-dropdown');
    if (macroDropdown && macroDropdown.style.display && macroDropdown.style.display !== 'none') {
      e.preventDefault();
      macroDropdown.style.display = 'none';
      document.getElementById('macro-capsule-btn')?.setAttribute('aria-expanded', 'false');
      return;
    }
    const prefsMenu = document.getElementById('settings-menu');
    if (prefsMenu && prefsMenu.style.display && prefsMenu.style.display !== 'none') {
      e.preventDefault();
      prefsMenu.style.display = 'none';
      document.getElementById('settings-btn')?.classList.remove('active');
      document.getElementById('settings-btn')?.focus();
      return;
    }

    // 8. History drawer (only when no modal, popover, or overlay sits above it)
    const drawer = document.getElementById('history-drawer');
    if (drawer && drawer.classList.contains('open')) {
      e.preventDefault();
      closeHistoryDrawer(true);
    }
  });

  // Typewriter effect for card prompt injection
  let typewriterTimer = null;

  function stopPromptTyping() {
    if (typewriterTimer === null) return;
    clearInterval(typewriterTimer);
    typewriterTimer = null;
  }

  function typewriteIntoInput(text) {
    const input = document.getElementById('chat-input');
    if (!input || !text) return;

    stopPromptTyping();
    input.value = '';
    input.style.height = 'auto';
    input.focus();
    let idx = 0;
    // Smooth, snappy typing speed (~12ms per char)
    const speed = 12;

    typewriterTimer = setInterval(() => {
      if (idx < text.length) {
        input.value += text[idx];
        idx++;
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 180) + 'px';
        if (typeof updateEstimation === 'function') updateEstimation();
      } else {
        stopPromptTyping();
        input.focus();
        input.selectionStart = input.selectionEnd = input.value.length;
      }
    }, speed);
  }

  // Clear typewriter if user starts manual typing
  document.getElementById('chat-input')?.addEventListener('input', stopPromptTyping);

  // Stage 1: Bind Suggested Prompt Cards Click Handler (Typewriter fill only, submit enters console)
  document.querySelectorAll('.suggested-prompts-grid .prompt-card').forEach(card => {
    card.addEventListener('click', (e) => {
      e.stopPropagation();
      const promptKey = card.getAttribute('data-i18n-prompt');
      let prompt = '';
      if (promptKey && typeof t === 'function') {
        const translated = t(promptKey);
        if (translated && translated !== promptKey) {
          prompt = translated;
        }
      }
      if (!prompt) {
        prompt = card.getAttribute('data-prompt') || '';
      }
      if (prompt) {
        typewriteIntoInput(prompt);
      }
    });
  });

  // Responsive Mobile Tab Switcher (< 1024px)
  const tabBtnCanvas = document.getElementById('tab-btn-canvas');
  const tabBtnStream = document.getElementById('tab-btn-stream');
  const canvasPane = document.getElementById('workbench-canvas-pane');
  const streamPane = document.getElementById('stream-terminal-pane');

  if (tabBtnCanvas && tabBtnStream) {
    tabBtnCanvas.onclick = () => {
      tabBtnCanvas.classList.add('active');
      tabBtnStream.classList.remove('active');
      canvasPane?.classList.add('tab-active');
      streamPane?.classList.remove('tab-active');
      requestAnimationFrame(() => {
        renderDagSvgConnectors();
        if (workspaceView.getViewMode() === 'history_dag') {
          scheduleDagConnectorsRefreshForSurface(historyDagSurface);
        }
      });
      setTimeout(() => {
        renderDagSvgConnectors();
        if (workspaceView.getViewMode() === 'history_dag') {
          scheduleDagConnectorsRefreshForSurface(historyDagSurface);
        }
      }, 50);
      setTimeout(() => {
        renderDagSvgConnectors();
        if (workspaceView.getViewMode() === 'history_dag') {
          scheduleDagConnectorsRefreshForSurface(historyDagSurface);
        }
      }, 200);
    };
    tabBtnStream.onclick = () => {
      tabBtnStream.querySelector('.run-alert')?.remove();
      tabBtnStream.classList.add('active');
      tabBtnCanvas.classList.remove('active');
      streamPane?.classList.add('tab-active');
      canvasPane?.classList.remove('tab-active');
    };
  }

  // Initialize Stage 5 History Drawer & Console Back Button & Macro Reroute Button & Observers
  initHistoryDrawer();
  initConsoleBackButton();
  initMacroRerouteButton();
  initDagResizeObserver();
  initContextConstraintsPopover();
  initLocalInferenceToggle();
  initMessageCopyHandler();

  // Stage 4: Context Constraints Settings Popover Logic (Language & Style)
  function initContextConstraintsPopover() {
    const settingsBtn = document.getElementById('settings-btn');
    const settingsMenu = document.getElementById('settings-menu');
    const popoverWrapper = document.getElementById('settings-popover-wrapper');
    const langTrigger = document.getElementById('lang-trigger');
    const langOptions = document.getElementById('lang-options');
    const langDisplay = document.getElementById('lang-display');
    const styleTrigger = document.getElementById('style-trigger');
    const styleOptions = document.getElementById('style-options');
    const styleDisplay = document.getElementById('style-display');

    if (!settingsBtn || !settingsMenu) return;

    // Load initial preferences
    const savedLang = readPreference('nanomesh_lang') || 'auto';
    const savedStyle = readPreference('nanomesh_style') || 'concise';

    function updateLangDisplay(val) {
      if (!langDisplay) return;
      const opt = langOptions?.querySelector(`.select-option[data-value="${val}"]`);
      if (opt) {
        langDisplay.textContent = opt.textContent;
        const i18nKey = opt.getAttribute('data-i18n');
        if (i18nKey) langDisplay.setAttribute('data-i18n', i18nKey);
      }
    }

    function updateStyleDisplay(val) {
      if (!styleDisplay) return;
      const opt = styleOptions?.querySelector(`.select-option[data-value="${val}"]`);
      if (opt) {
        styleDisplay.textContent = opt.textContent;
        const i18nKey = opt.getAttribute('data-i18n');
        if (i18nKey) styleDisplay.setAttribute('data-i18n', i18nKey);
      }
    }

    updateLangDisplay(savedLang);
    updateStyleDisplay(savedStyle);

    const positionMenu = () => {
      if (settingsMenu.style.display !== 'flex') return;
      const right = popoverWrapper.getBoundingClientRect().right;
      const paneLeft = popoverWrapper.closest('.stream-terminal-pane')?.getBoundingClientRect().left ?? 0;
      const offset = Math.max(0, paneLeft + 10 + settingsMenu.offsetWidth - right);
      settingsMenu.style.setProperty('--prefs-right', -offset + 'px');
    };
    window.addEventListener('resize', positionMenu);
    settingsMenu.querySelectorAll('.select-trigger,.select-option').forEach(control => {
      control.setAttribute('role', 'button');
      control.tabIndex = 0;
      control.onkeydown = activateControl;
    });
    popoverWrapper.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      if (settingsMenu.style.display === 'none' || !settingsMenu.style.display) return;
      event.preventDefault();
      event.stopPropagation();
      settingsMenu.style.display = 'none';
      settingsBtn.classList.remove('active');
      settingsBtn.focus();
    });
    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isVisible = settingsMenu.style.display !== 'none';
      if (isVisible) {
        settingsMenu.style.display = 'none';
        settingsBtn.classList.remove('active');
      } else {
        settingsMenu.style.display = 'flex';
        positionMenu();
        settingsBtn.classList.add('active');
      }
      if (langOptions) langOptions.style.display = 'none';
      if (styleOptions) styleOptions.style.display = 'none';
    });

    // Language dropdown toggle
    if (langTrigger && langOptions) {
      langTrigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = langOptions.style.display === 'block';
        langOptions.style.display = isOpen ? 'none' : 'block';
        if (styleOptions) styleOptions.style.display = 'none';
      });

      langOptions.querySelectorAll('.select-option').forEach(opt => {
        opt.addEventListener('click', (e) => {
          e.stopPropagation();
          const val = opt.getAttribute('data-value') || 'auto';
          savePreference('nanomesh_lang', val);
          updateLangDisplay(val);
          langOptions.style.display = 'none';
        });
      });
    }

    // Style dropdown toggle
    if (styleTrigger && styleOptions) {
      styleTrigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = styleOptions.style.display === 'block';
        styleOptions.style.display = isOpen ? 'none' : 'block';
        if (langOptions) langOptions.style.display = 'none';
      });

      styleOptions.querySelectorAll('.select-option').forEach(opt => {
        opt.addEventListener('click', (e) => {
          e.stopPropagation();
          const val = opt.getAttribute('data-value') || 'auto';
          savePreference('nanomesh_style', val);
          updateStyleDisplay(val);
          styleOptions.style.display = 'none';
        });
      });
    }

    // Close on click outside
    document.addEventListener('click', (e) => {
      if (popoverWrapper && !popoverWrapper.contains(e.target)) {
        settingsMenu.style.display = 'none';
        settingsBtn.classList.remove('active');
        if (langOptions) langOptions.style.display = 'none';
        if (styleOptions) styleOptions.style.display = 'none';
      } else {
        // Clicked inside wrapper but outside specific select
        if (langOptions && !document.getElementById('lang-custom-select')?.contains(e.target)) {
          langOptions.style.display = 'none';
        }
        if (styleOptions && !document.getElementById('style-custom-select')?.contains(e.target)) {
          styleOptions.style.display = 'none';
        }
      }
    });
  }

  // Stage 4.5: Local Model Inference Toggle Button Logic (Disable Local Inference)
  window.disableLocalInference = readPreference('nanomesh_disable_local_inference') === 'true';

  function updateLocalInferenceToggleUI() {
    window.updateLocalInferenceToggleUI = updateLocalInferenceToggleUI;
    const btn = document.getElementById('local-inference-toggle-btn');
    if (!btn) return;
    const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
    btn.setAttribute('aria-pressed', String(!window.disableLocalInference));
    const enabledSvg = btn.querySelector('.icon-local-enabled');
    const disabledSvg = btn.querySelector('.icon-local-disabled');

    if (window.disableLocalInference) {
      btn.classList.add('is-disabled-local', 'active');
      btn.setAttribute('title', isEn 
        ? (typeof t === 'function' ? t('chat.local_inference.disabled_tip') : 'Local inference disabled (Cloud only, click to enable)')
        : (typeof t === 'function' ? t('chat.local_inference.disabled_tip') : '已开启：不使用本地模型推理（强制仅使用云端模型，点击恢复）'));
      if (enabledSvg) enabledSvg.style.display = 'none';
      if (disabledSvg) disabledSvg.style.display = 'block';
    } else {
      btn.classList.remove('is-disabled-local', 'active');
      btn.setAttribute('title', isEn 
        ? (typeof t === 'function' ? t('chat.local_inference.enabled_tip') : 'Local inference enabled (Click to disable)')
        : (typeof t === 'function' ? t('chat.local_inference.enabled_tip') : '端侧本地推理已启用（点击开启：不使用本地模型推理）'));
      if (enabledSvg) enabledSvg.style.display = 'block';
      if (disabledSvg) disabledSvg.style.display = 'none';
    }
  }

  function initLocalInferenceToggle() {
    const btn = document.getElementById('local-inference-toggle-btn');
    if (!btn) return;
    updateLocalInferenceToggleUI();

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.disableLocalInference = !window.disableLocalInference;
      savePreference('nanomesh_disable_local_inference', window.disableLocalInference ? 'true' : 'false');
      updateLocalInferenceToggleUI();

      const isEn = (typeof getLocale === 'function' ? getLocale() : 'zh') === 'en';
      const msg = window.disableLocalInference
        ? (typeof t === 'function' ? t('chat.local_inference.toast_disabled') : (isEn ? 'Local inference disabled (Cloud only)' : '已开启：不使用本地模型推理（仅云端调度）'))
        : (typeof t === 'function' ? t('chat.local_inference.toast_enabled') : (isEn ? 'Local inference enabled' : '已恢复：允许本地模型推理'));
      localToast(msg, 'info');
    });
  }

  // Stage 6: Chat Message Bubble Copy Handler (User & Assistant)
  function initMessageCopyHandler() {
    const messagesFlow = document.getElementById('messages-flow');
    if (!messagesFlow) return;

    messagesFlow.addEventListener('click', (e) => {
      const copyBtn = e.target.closest('.copy-btn, .chat-bubble-copy-btn, .chat-action-btn[data-copy-action="true"]');
      if (!copyBtn) return;
      e.stopPropagation();

      let targetText = '';
      const userBubble = copyBtn.closest('.chat-bubble-user');
      if (userBubble) {
        const textEl = userBubble.querySelector('.chat-user-text');
        targetText = textEl ? textEl.innerText.trim() : '';
      } else {
        const responseWrapper = copyBtn.closest('.chat-response-wrapper') || copyBtn.closest('.chat-bubble-assistant');
        if (responseWrapper) {
          const textEl = responseWrapper.querySelector('.chat-response-text');
          targetText = textEl ? textEl.innerText.trim() : '';
        }
      }

      if (!targetText || targetText.startsWith('⚡ NanoMesh 调度执行中') || targetText.startsWith('⚡ NanoMesh Orchestrating')) return;

      const setCopyLabel = key => {
        const label = copyBtn.querySelector('.btn-text');
        if (label) {
          label.dataset.i18n = key;
          label.textContent = t(key);
        }
      };
      const onCopied = () => {
        const copyIcon = copyBtn.querySelector('.copy-icon');
        const checkIcon = copyBtn.querySelector('.check-icon');
        if (copyIcon && checkIcon) {
          copyIcon.style.display = 'none';
          checkIcon.style.display = 'block';
          setCopyLabel('chat.copied');
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyIcon.style.display = 'block';
            checkIcon.style.display = 'none';
            setCopyLabel('chat.copy');
            copyBtn.classList.remove('copied');
          }, 1500);
        }
      };

      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(targetText).then(onCopied).catch(() => {
          fallbackCopyText(targetText, onCopied);
        });
      } else {
        fallbackCopyText(targetText, onCopied);
      }
    });
  }

  function fallbackCopyText(text, cb) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      if (document.execCommand('copy')) cb();
      else localToast(t('chat.copy_failed'));
    } catch {
      localToast(t('chat.copy_failed'));
    } finally {
      ta.remove();
    }
  }

  // Bind Send button & Enter key (with Button Morphing operational closure)
  document.getElementById('send-btn').addEventListener('click', () => {
    if (isWorkflowExecuting || isAwaitingCommitResolution) return;
    if (window.pendingModifiedRoleIds && window.pendingModifiedRoleIds.size > 0) {
      applyPendingCanvasChanges();
      return;
    }
    sendChatMessage();
  });
  document.getElementById('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (isWorkflowExecuting || isAwaitingCommitResolution) return;
      if (window.pendingModifiedRoleIds && window.pendingModifiedRoleIds.size > 0) {
        applyPendingCanvasChanges();
        return;
      }
      sendChatMessage();
    }
  });


  // Credits Dropdown
  const creditsMenuBtn = document.getElementById('credits-menu-btn');
  const creditsMenu = document.getElementById('credits-menu');
  if (creditsMenuBtn && creditsMenu) {
    creditsMenuBtn.addEventListener('click', (e) => {
      // Prevent triggering if clicked inside menu
      if (!creditsMenu.contains(e.target)) {
        creditsMenu.style.display = creditsMenu.style.display === 'none' ? 'block' : 'none';
      }
    });
    document.addEventListener('click', (e) => {
      if (!creditsMenuBtn.contains(e.target)) creditsMenu.style.display = 'none';
    });
  }

  // Upload Popover
  const attachBtn = document.getElementById('attach-btn');
  const attachMenu = document.getElementById('attach-menu');
  if (attachBtn && attachMenu) {
    attachBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      attachBtn.classList.toggle('active');
      attachMenu.style.display = attachMenu.style.display === 'none' ? 'flex' : 'none';
    });
    document.addEventListener('click', (e) => {
      if (!attachBtn.contains(e.target) && !attachMenu.contains(e.target)) {
        attachBtn.classList.remove('active');
        attachMenu.style.display = 'none';
      }
    });
  }

  // Auto-resize textarea & Cost Estimation
  function runCost(lastPhase) {
    if (activeDagNodes.length && activeDagNodes.every(n => Number.isFinite(n.cost))) {
      return String(activeDagNodes.reduce((sum, n) => sum + n.cost, 0));
    }
    return lastPhase != null ? String(lastPhase) : '—';
  }

  function updateEstimation() {
    if (!chatInput) return;
    const el = document.getElementById('est-cost');
    if (!el) return;
    const models = ((window.isWorkflowExecuting && window._activeServerRunId) || window.pendingModifiedRoleIds?.size)
      ? activeDagNodes.filter(n => !n.is_reducer && !n.perceptual_cache_hit).map(n => n.selected_model) : [];
    el.textContent = models.length && models.every(m => Number.isFinite(m?.estimated_cost))
      ? t('chat.estCost', { n: models.reduce((sum, m) => sum + m.estimated_cost, 0) })
      : t('chat.est_cost');
  }

  if (chatInput) {
    chatInput.addEventListener('input', function() {
      this.style.height = 'auto';
      this.style.height = (this.scrollHeight) + 'px';
      updateEstimation();
    });
  }

  // The language button is usable while the login check is still pending.
  refreshWorkflowLocale = () => {
    document.querySelectorAll('.history-unsynced-413-banner [data-unsynced-round]').forEach(label => {
      label.textContent = t('history.unsynced_size', { round: label.dataset.unsyncedRound });
    });
    document.querySelectorAll('.history-unsynced-413-collapsed[data-unsynced-round]').forEach(pill => {
      pill.textContent = `📌 ${t('history.show_unsynced_notice', { round: pill.dataset.unsyncedRound })}`;
    });
    document.querySelectorAll('.arb-text[data-arb-status]').forEach(el => {
      setRouteLabel(el, el.dataset.arbStatus, Number(el.dataset.measuredMs));
    });
    document.querySelectorAll('.intent-telemetry-pill[data-intent]').forEach(el => {
      el.textContent = getCompactIntentName(el.dataset.intent, getLocale() === 'en');
    });
    workspaceView.sync(window.historyAccountId ? window.gitState : null, getWorkspaceSyncOptions());
    updateRerouteButtonState();
    renderMacroRoute();
    renderHistoryList();
    if (selectedFiles.length) renderFileChips();
    if (window.lastDagNodesToRender) {
      renderDagNodesWithAnchors(window.lastDagNodesToRender, window.lastDagOptions || {});
    } else {
      scheduleDagConnectorsRefresh();
    }
    if (workspaceView.getViewMode() === 'history_dag' && historyDagPreviewState.commitId) {
      const row = workspaceView.getCommitRow(historyDagPreviewState.commitId);
      if (row) {
        const res = resolveCommitHistoryRuns(row, _sessionHistoryCache);
        historyDagPreviewState.lastResolution = res;
        renderHistoryDagView(row, res);
      }
    }
    refreshAssetDetailDrawerIfOpen({ gentle: false });
  };
  if (getLocale() !== initialLocale) refreshWorkflowLocale();

  // --- Settings Modal Logic ---
  const personalSettingsBtn = document.getElementById('settings-menu-btn');
  const settingsModalOverlay = document.getElementById('settings-modal-overlay');
  const settingsCloseBtn = document.getElementById('settings-close-btn');

  if (personalSettingsBtn && settingsModalOverlay && settingsCloseBtn) {
    personalSettingsBtn.addEventListener('click', () => {
      window.openSettingsModal('account');
    });

    settingsCloseBtn.addEventListener('click', () => {
      settingsModalOverlay.style.display = 'none';
    });

    // Close on overlay click
    settingsModalOverlay.addEventListener('click', (e) => {
      if (e.target === settingsModalOverlay) {
        settingsModalOverlay.style.display = 'none';
      }
    });

    // Tab Switching
    document.querySelectorAll('.settings-nav-item').forEach(item => {
      item.addEventListener('click', () => {
        // Remove active class from all nav items
        document.querySelectorAll('.settings-nav-item').forEach(nav => nav.classList.remove('active'));
        // Add active class to clicked item
        item.classList.add('active');

        // Hide all panes
        document.querySelectorAll('.settings-tab-pane').forEach(pane => pane.classList.remove('active'));
        
        // Show target pane
        const tabId = item.getAttribute('data-tab');
        document.getElementById('settings-tab-' + tabId).classList.add('active');
        if (tabId === 'account') { 
          if (window.refreshOAuthBindings) window.refreshOAuthBindings(); 
          if (window.refreshPasskeys) window.refreshPasskeys();
        }
        if (tabId === 'billing') { if (window.loadBillingLedger) window.loadBillingLedger(window.currentBillingFilter || 'all'); }
        if (tabId === 'messages') { if (window.loadMessagesTab) window.loadMessagesTab('all'); }
      });
    });

    // Sub-tab switching for Billing
    document.querySelectorAll('.settings-tab-sub').forEach(subItem => {
      subItem.addEventListener('click', () => {
        document.querySelectorAll('.settings-tab-sub').forEach(el => el.classList.remove('active'));
        subItem.classList.add('active');
      });
    });

    // Profile UI Interactions
    const usernameInput = document.getElementById('settings-username-input');
    const saveUsernameBtn = document.getElementById('save-username-btn');
    if (usernameInput && saveUsernameBtn) {
      usernameInput.addEventListener('input', () => {
        const activeUser = user || window.currentUser;
        if (activeUser && usernameInput.value.trim() !== activeUser.username && usernameInput.value.trim() !== '') {
          saveUsernameBtn.disabled = false;
          saveUsernameBtn.classList.add('btn-primary');
          saveUsernameBtn.classList.remove('btn-outline');
        } else {
          saveUsernameBtn.disabled = true;
          saveUsernameBtn.classList.remove('btn-primary');
          saveUsernameBtn.classList.add('btn-outline');
        }
      });
    }
    
    // Avatar Upload Logic
    const avatarInput = document.getElementById('avatar-upload-input');
    const avatarBtn = document.getElementById('avatar-upload-btn');
    if (avatarInput) {
      avatarInput.addEventListener('change', async (e) => {
        if (!(user || window.currentUser)) return;
        const file = e.target.files?.[0];
        if (!file) return;
        
        avatarBtn.style.opacity = '0.5';
        avatarBtn.style.pointerEvents = 'none';
        
        const formData = new FormData();
        formData.append('file', file);
        
        try {
          const res = await fetch('/api/user/avatar', {
            method: 'POST',
            body: formData
          });
          const data = await res.json();
          if (!res.ok) {
            localToast(t(data.error || 'error.uploadFailed'));
          } else {
            localToast(t('success.avatarUpdated'), 'success');
            // Update preview
            document.getElementById('settings-avatar-preview').src = data.avatar_url;
            const dropdownImg = document.getElementById('dropdown-avatar-img');
            if(dropdownImg) {
              dropdownImg.src = data.avatar_url;
              dropdownImg.style.display = 'block';
              document.getElementById('dropdown-avatar-text').style.display = 'none';
            }
            const headerAvatar = document.getElementById('user-avatar');
            if (headerAvatar) {
              headerAvatar.innerHTML = `<img src="${escapeHtml(data.avatar_url)}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
            }
            avatarInput.value = ''; // Reset
            
            // Also disable it until next reload (or simulate 24h)
            avatarBtn.style.opacity = '0.5';
            avatarBtn.style.pointerEvents = 'none';
            avatarBtn.title = t('error.avatarCooldown');
            return; // Skip the 'finally' block re-enabling it
          }
        } catch (err) {
          localToast(t('error.networkError'));
        }
        
        avatarBtn.style.opacity = '1';
        avatarBtn.style.pointerEvents = 'auto';
      });
    }

    // Security Accordion
    const togglePasswordBtn = document.getElementById('toggle-password-btn');
    const passwordAccordion = document.getElementById('password-accordion');
    const cancelPasswordBtn = document.getElementById('cancel-password-btn');
    
    if (togglePasswordBtn && passwordAccordion && cancelPasswordBtn) {
      togglePasswordBtn.addEventListener('click', () => {
        passwordAccordion.classList.add('active');
        togglePasswordBtn.style.display = 'none';
      });
      cancelPasswordBtn.addEventListener('click', () => {
        passwordAccordion.classList.remove('active');
        togglePasswordBtn.style.display = 'block';
        // Clear inputs
        document.getElementById('settings-old-password').value = '';
        const np = document.getElementById('settings-new-password');
        const cp = document.getElementById('settings-confirm-password');
        if (np) { np.value = ''; np.type = 'password'; }
        if (cp) { cp.value = ''; cp.type = 'password'; }
        const tnp = document.getElementById('toggle-new-pwd-btn');
        const tcp = document.getElementById('toggle-confirm-pwd-btn');
        const eyeOpenSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
        if (tnp) tnp.innerHTML = eyeOpenSvg;
        if (tcp) tcp.innerHTML = eyeOpenSvg;
      });

      const generatePwdBtn = document.getElementById('generate-pwd-btn');
      const toggleNewPwdBtn = document.getElementById('toggle-new-pwd-btn');
      const toggleConfirmPwdBtn = document.getElementById('toggle-confirm-pwd-btn');
      const newPwdInput = document.getElementById('settings-new-password');
      const confirmPwdInput = document.getElementById('settings-confirm-password');
      const eyeOpenSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
      const eyeClosedSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24M1 1l22 22"></path></svg>';

      if (generatePwdBtn) {
        generatePwdBtn.addEventListener('click', () => {
          const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
          const numbers = '0123456789';
          const all = letters + numbers;
          const randomIndex = (max) => {
            const limit = Math.floor(0x100000000 / max) * max;
            const buf = new Uint32Array(1);
            let v;
            do {
              crypto.getRandomValues(buf);
              v = buf[0];
            } while (v >= limit);
            return v % max;
          };
          const chars = [
            letters[randomIndex(letters.length)],
            numbers[randomIndex(numbers.length)]
          ];
          for (let i = 0; i < 10; i++) {
            chars.push(all[randomIndex(all.length)]);
          }
          for (let i = chars.length - 1; i > 0; i--) {
            const j = randomIndex(i + 1);
            const tmp = chars[i];
            chars[i] = chars[j];
            chars[j] = tmp;
          }
          const randStr = chars.join('');
          if (newPwdInput) {
            newPwdInput.value = randStr;
            newPwdInput.type = 'text'; // Show it to user!
            if (toggleNewPwdBtn) toggleNewPwdBtn.innerHTML = eyeClosedSvg;
            newPwdInput.dispatchEvent(new Event('input'));
          }
          if (confirmPwdInput) {
            confirmPwdInput.value = randStr;
            confirmPwdInput.type = 'text';
            if (toggleConfirmPwdBtn) toggleConfirmPwdBtn.innerHTML = eyeClosedSvg;
            confirmPwdInput.dispatchEvent(new Event('input'));
          }
        });
      }

      if (toggleNewPwdBtn) {
        toggleNewPwdBtn.addEventListener('click', () => {
          if (newPwdInput.type === 'password') {
            newPwdInput.type = 'text';
            toggleNewPwdBtn.innerHTML = eyeClosedSvg;
          } else {
            newPwdInput.type = 'password';
            toggleNewPwdBtn.innerHTML = eyeOpenSvg;
          }
        });
      }

      if (toggleConfirmPwdBtn) {
        toggleConfirmPwdBtn.addEventListener('click', () => {
          if (confirmPwdInput.type === 'password') {
            confirmPwdInput.type = 'text';
            toggleConfirmPwdBtn.innerHTML = eyeClosedSvg;
          } else {
            confirmPwdInput.type = 'password';
            toggleConfirmPwdBtn.innerHTML = eyeOpenSvg;
          }
        });
      }

      document.getElementById('save-password-btn')?.addEventListener('click', async () => {
        const oldPassword = document.getElementById('settings-old-password').value;
        const newPassword = document.getElementById('settings-new-password').value;
        const confirmPassword = document.getElementById('settings-confirm-password').value;
        if (!newPassword) return;
        if (newPassword !== confirmPassword) {
          localToast(t('auth.passwordMismatch'));
          return;
        }
        const res = await fetch('/api/user/password', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword, newPassword })
        });
        const data = await res.json();
        if (!res.ok) {
          localToast(t(data.error));
        } else {
          localToast(t('success.passwordUpdated'), 'success');
          cancelPasswordBtn.click();
        }
      });
    }

    if (saveUsernameBtn) {
      saveUsernameBtn.addEventListener('click', async () => {
        const username = usernameInput.value.trim();
        if (!username) return;
        saveUsernameBtn.disabled = true;
        const res = await fetch('/api/user/profile', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username })
        });
        const data = await res.json();
        if (!res.ok) {
          localToast(t(data.error));
          saveUsernameBtn.disabled = false;
        } else {
          user.username = username;
          const sDisp = document.getElementById('settings-username-display');
          if (sDisp) sDisp.textContent = username;
          const dropUser = document.getElementById('dropdown-username');
          if (dropUser) dropUser.textContent = username;
          localToast(t('success.usernameUpdated'), 'success');
          saveUsernameBtn.classList.remove('btn-primary');
          saveUsernameBtn.classList.add('btn-outline');
        }
      });
    }

    // Passkey Add Button
    document.getElementById('btn-add-passkey')?.addEventListener('click', () => {
      if (typeof window.handleAddPasskey === 'function') {
        window.handleAddPasskey();
      }
    });

  }

  // Kick off async auth resolution AFTER all synchronous DOM bindings & state declarations complete.
  return bootstrapAuthSession(initialAuthFetchPromise);
});




// --- Recharge & Redeem Modal Logic ---
(function() {
  const rechargeOverlay = document.getElementById('recharge-modal-overlay');
  const giftInput = document.getElementById('recharge-gift-code-input');
  const promoInput = document.getElementById('recharge-promo-code-input');
  const submitBtn = document.getElementById('recharge-submit-btn');
  const btnText = document.getElementById('recharge-btn-text');
  const errorMsg = document.getElementById('recharge-error-msg');
  const errorText = document.getElementById('recharge-error-text');
  const closeBtn = document.getElementById('close-recharge-modal-btn');

  let rechargeState = {
    method: 'gift',
    submitting: false
  };

  window.openRechargeModal = function() {
    if (!rechargeOverlay) return;
    rechargeOverlay.style.display = 'flex';
    void rechargeOverlay.offsetWidth;
    rechargeOverlay.classList.add('active');
    if (errorMsg) errorMsg.style.display = 'none';
    if (giftInput) {
      giftInput.value = '';
      giftInput.classList.remove('recharge-shake');
      setTimeout(() => giftInput.focus(), 100);
    }
  };

  window.closeRechargeModal = function() {
    if (!rechargeOverlay) return;
    rechargeOverlay.classList.remove('active');
    setTimeout(() => {
      if (!rechargeOverlay.classList.contains('active')) {
        rechargeOverlay.style.display = 'none';
      }
    }, 200);
  };

  // Explicitly bind all recharge triggers in the DOM
  function bindRechargeTriggers() {
    const billingBtn = document.getElementById('billing-topup-btn');
    if (billingBtn) {
      billingBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        window.openRechargeModal();
      };
    }
    const menuBtn = document.getElementById('menu-topup-btn');
    if (menuBtn) {
      menuBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const menu = document.getElementById('user-menu');
        if (menu) menu.style.display = 'none';
        window.openRechargeModal();
      };
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindRechargeTriggers);
  } else {
    bindRechargeTriggers();
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', window.closeRechargeModal);
  }

  if (rechargeOverlay) {
    rechargeOverlay.addEventListener('click', (e) => {
      if (e.target === rechargeOverlay) window.closeRechargeModal();
    });
  }

  // Recharge modal Escape is coordinated by the unified top-most Escape handler above.

  // Gift Code Auto-Hyphenation Formatter (XXXX-XXXX-XXXX-XXXX)
  if (giftInput) {
    giftInput.addEventListener('input', () => {
      let val = giftInput.value.toUpperCase().replace(/[^0-9A-Z]/g, '');
      val = val.replace(/O/g, '0').replace(/[IL]/g, '1');
      if (val.length > 16) val = val.slice(0, 16);
      
      const parts = [];
      for (let i = 0; i < val.length; i += 4) {
        parts.push(val.slice(i, i + 4));
      }
      giftInput.value = parts.join('-');
      if (errorMsg) errorMsg.style.display = 'none';
      giftInput.classList.remove('recharge-shake');
    });

    giftInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleRedeemSubmit();
      }
    });
  }

  function showRechargeError(keyOrMsg) {
    if (!errorMsg || !errorText) return;
    const msg = (typeof t === 'function' ? t(keyOrMsg) : null) || keyOrMsg;
    errorText.textContent = msg;
    errorMsg.style.display = 'flex';
    if (giftInput) {
      giftInput.classList.remove('recharge-shake');
      void giftInput.offsetWidth;
      giftInput.classList.add('recharge-shake');
      giftInput.focus();
    }
  }

  async function handleRedeemSubmit() {
    if (rechargeState.submitting) return;
    const rawVal = giftInput ? giftInput.value.trim() : '';
    if (!rawVal) {
      showRechargeError('error.redeem.empty');
      return;
    }

    rechargeState.submitting = true;
    if (submitBtn) submitBtn.disabled = true;
    if (btnText) btnText.textContent = typeof t === 'function' ? t('recharge.btn.redeeming') : 'Redeeming...';

    try {
      const res = await fetch('/api/billing/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: rawVal })
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showRechargeError(data.error || 'error.redeem.invalid');
        return;
      }

      // Success
      const successMsg = typeof t === 'function' 
        ? t('recharge.success', { amount: data.amount }) 
        : ('🎉 Redeemed +' + data.amount + ' ⚡!');

      localToast(successMsg, 'success');

      // Update credit numbers across UI
      const newBal = data.newBalance;
      const el1 = document.getElementById('credits-display');
      if (el1) el1.textContent = newBal;
      const el2 = document.getElementById('dropdown-points');
      if (el2) el2.textContent = newBal;
      const el3 = document.getElementById('settings-points-display');
      if (el3) el3.textContent = newBal;

      // Refresh ledger list in an isolated try/catch so ledger refresh failure NEVER masks redeem success
      try {
        if (typeof window.resetLedgerCache === 'function') {
          window.resetLedgerCache();
        } else {
          window.ledgerCache = {};
        }
        if (typeof window.loadBillingLedger === 'function') {
          const refreshed = await window.loadBillingLedger('all', 1);
          if (refreshed === false) {
            const isEn = typeof getLocale === 'function' && getLocale() === 'en';
            localToast(
              isEn
                ? 'Redeemed successfully, but the ledger failed to refresh. Please refresh manually later.'
                : '兑换成功，但账单列表刷新失败，请稍后手动刷新。',
              'warning'
            );
          }
        } else if (typeof window.loadLedger === 'function') {
          await window.loadLedger('all', 1);
        }
      } catch (refreshErr) {
        console.warn('Post-redeem ledger refresh error:', refreshErr);
        const isEn = typeof getLocale === 'function' && getLocale() === 'en';
        localToast(
          isEn
            ? 'Redeemed successfully, but the ledger failed to refresh. Please refresh manually later.'
            : '兑换成功，但账单列表刷新失败，请稍后手动刷新。',
          'warning'
        );
      }

      setTimeout(() => {
        window.closeRechargeModal();
        if (window.fetchNotifications) window.fetchNotifications();
      }, 350);

    } catch (err) {
      showRechargeError(err.message || 'Network error');
    } finally {
      rechargeState.submitting = false;
      if (submitBtn) submitBtn.disabled = false;
      if (btnText) btnText.textContent = typeof t === 'function' ? t('recharge.btn.redeem') : 'Redeem Now';
    }
  }

  if (submitBtn) {
    submitBtn.addEventListener('click', handleRedeemSubmit);
  }
})();

/* ============================================================
   NOTIFICATION CENTER CLIENT MODULE
   ============================================================ */

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function timeAgo(dateString) {
  if (!dateString) return '';
  const now = new Date();
  const date = new Date(dateString.endsWith('Z') ? dateString : dateString.replace(' ', 'T') + 'Z');
  const seconds = Math.floor((now - date) / 1000);
  const isEn = typeof getLocale === 'function' ? getLocale() === 'en' : false;

  if (seconds < 60) {
    return isEn ? 'Just now' : '刚刚';
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return isEn ? `${minutes}m ago` : `${minutes} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return isEn ? `${hours}h ago` : `${hours} 小时前`;
  }
  const days = Math.floor(hours / 24);
  if (days === 1) {
    return isEn ? 'Yesterday' : '昨天';
  }
  if (days < 7) {
    return isEn ? `${days}d ago` : `${days} 天前`;
  }
  return date.toISOString().split('T')[0];
}

function getNotificationIcon(n) {
  if (n.category === 'model' && (n.event_type === 'model_published' || n.event_type === 'model_approved')) {
    return {
      className: 'icon-success',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>'
    };
  }
  if (n.category === 'model' && (n.event_type === 'model_rejected' || n.event_type === 'model_delisted')) {
    return {
      className: 'icon-error',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>'
    };
  }
  if (n.event_type === 'low_balance' || n.category === 'quota') {
    return {
      className: 'icon-warn',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>'
    };
  }
  if (n.category === 'task' && n.priority === 'urgent') {
    return {
      className: 'icon-error',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>'
    };
  }
  if (n.category === 'billing') {
    return {
      className: 'icon-info',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"></path></svg>'
    };
  }
  return {
    className: 'icon-info',
    svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>'
  };
}

let notifState = {
  items: [],
  unreadCount: 0,
  hasUrgentUnread: false,
  isOpen: false,
  currentFilter: 'all'
};

window.fetchNotifications = async function() {
  const activeUser = user || window.currentUser;
  if (!activeUser) return;
  const reqUserId = activeUser.user_id;
  try {
    const res = await fetch('/api/notifications?limit=15');
    if (!res.ok) return;
    if ((user?.user_id || window.currentUser?.user_id) !== reqUserId) return;
    const data = await res.json();
    if ((user?.user_id || window.currentUser?.user_id) !== reqUserId) return;
    notifState.items = data.items || [];
    notifState.unreadCount = data.unreadCount || 0;
    notifState.hasUrgentUnread = data.hasUrgentUnread || false;

    updateNotificationBadge();
    renderNotificationPopover();
  } catch (err) {
    console.error('fetchNotifications error:', err);
  }
};

function updateNotificationBadge() {
  const dot = document.getElementById('notif-dot');
  const btn = document.getElementById('notif-btn');
  if (!dot || !btn) return;

  if (notifState.unreadCount > 0) {
    dot.style.display = 'block';
    if (notifState.hasUrgentUnread) {
      dot.className = 'notif-dot urgent';
      btn.classList.add('shake');
      setTimeout(() => btn.classList.remove('shake'), 1300);
    } else {
      dot.className = 'notif-dot normal';
      btn.classList.remove('shake');
    }
  } else {
    dot.style.display = 'none';
    btn.classList.remove('shake');
  }
}

function renderNotificationPopover() {
  const listEl = document.getElementById('notif-popover-list');
  if (!listEl) return;
  const isEn = typeof getLocale === 'function' ? getLocale() === 'en' : false;

  if (notifState.items.length === 0) {
    listEl.innerHTML = `<div class="notif-empty">${isEn ? 'No notifications' : '暂无新消息'}</div>`;
    return;
  }

  let html = '';
  notifState.items.slice(0, 10).forEach(n => {
    const icon = getNotificationIcon(n);
    const title = (isEn ? (n.title_en || n.title_zh) : (n.title_zh || n.title_en)) || '';
    const body = (isEn ? (n.content_en || n.content_zh) : (n.content_zh || n.content_en)) || '';
    const timeStr = timeAgo(n.created_at);
    const unreadClass = n.is_read ? 'read' : `unread ${n.priority === 'urgent' ? 'urgent' : ''}`;

    html += `
      <div class="notif-item ${unreadClass}" data-notif-id="${escapeHtml(n.notification_id)}">
        <div class="notif-icon-wrap ${icon.className}">
          ${icon.svg}
        </div>
        <div class="notif-content-wrap">
          <div class="notif-head-row">
            <span class="notif-item-title">${escapeHtml(title)}</span>
            <span class="notif-item-time">${timeStr}</span>
          </div>
          <div class="notif-item-body">${escapeHtml(body)}</div>
        </div>
      </div>
    `;
  });

  listEl.innerHTML = html;
}

window.handleNotificationClick = async function(id) {
  const notif = notifState.items.find(x => x.notification_id === id);
  if (!notif) return;

  // 1. Mark as read immediately
  if (!notif.is_read) {
    notif.is_read = 1;
    notifState.unreadCount = Math.max(0, notifState.unreadCount - 1);
    updateNotificationBadge();
    renderNotificationPopover();
    fetch(`/api/notifications/${id}/read`, { method: 'POST' }).catch(() => {});
  }

  // 2. Close popover
  const popover = document.getElementById('notif-popover');
  if (popover) {
    popover.style.display = 'none';
    notifState.isOpen = false;
  }

  // 3. Deep link execution
  if (notif.action_type === 'route' && notif.action_payload) {
    try {
      const payload = JSON.parse(notif.action_payload);
      if (payload.modal === 'settings') {
        if (typeof window.openSettingsModal === 'function') {
          window.openSettingsModal(payload.tab || 'account');
        }
      } else if (payload.modal === 'recharge') {
        if (typeof window.openRechargeModal === 'function') {
          window.openRechargeModal();
        }
      }
    } catch (e) {
      console.error('Error executing notification route payload:', e);
    }
  }
};

window.markAllNotificationsRead = async function() {
  try {
    await fetch('/api/notifications/read-all', { method: 'POST' });
    notifState.items.forEach(n => n.is_read = 1);
    notifState.unreadCount = 0;
    notifState.hasUrgentUnread = false;
    updateNotificationBadge();
    renderNotificationPopover();
    if (window.loadMessagesTab) window.loadMessagesTab(notifState.currentFilter);
  } catch (err) {
    console.error('markAllNotificationsRead error:', err);
  }
};

// --- Settings Modal: Notifications Tab Controller ---
window.loadMessagesTab = async function(filter = notifState.currentFilter || 'all') {
  notifState.currentFilter = filter;
  const listEl = document.getElementById('settings-messages-list');
  if (!listEl) return;
  const isEn = typeof getLocale === 'function' ? getLocale() === 'en' : false;

  listEl.innerHTML = `<div style="text-align:center; padding:3rem; color:var(--text-secondary);">${isEn ? 'Loading notifications...' : '正在加载消息...'}</div>`;

  try {
    const res = await fetch(`/api/notifications?filter=${encodeURIComponent(filter)}&limit=50`);
    if (!res.ok) throw new Error('Failed to load messages');
    const data = await res.json();
    const items = data.items || [];

    if (items.length === 0) {
      listEl.innerHTML = `
        <div class="settings-empty-state" style="padding:3rem 1rem;">
          <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>
          <div class="settings-empty-title" style="margin-top:12px;">${isEn ? 'No notifications found' : '暂无相关消息'}</div>
        </div>`;
      return;
    }

    let html = '';
    items.forEach(n => {
      const icon = getNotificationIcon(n);
      const title = (isEn ? (n.title_en || n.title_zh) : (n.title_zh || n.title_en)) || '';
      const body = (isEn ? (n.content_en || n.content_zh) : (n.content_zh || n.content_en)) || '';
      const timeStr = timeAgo(n.created_at);
      const unreadClass = n.is_read ? 'read' : `unread ${n.priority === 'urgent' ? 'urgent' : ''}`;
      
      let badgeHtml = '';
      if (n.category === 'model') {
        badgeHtml = `<span class="settings-msg-badge" style="background:rgba(99,102,241,0.15); color:#818cf8;">${isEn ? 'Model' : '模型'}</span>`;
      } else if (n.category === 'billing' || n.category === 'quota') {
        badgeHtml = `<span class="settings-msg-badge" style="background:rgba(245,158,11,0.15); color:#fbbf24;">${isEn ? 'Billing' : '财务'}</span>`;
      } else if (n.category === 'system') {
        badgeHtml = `<span class="settings-msg-badge" style="background:rgba(16,185,129,0.15); color:#34d399;">${isEn ? 'System' : '系统'}</span>`;
      }

      let actionBtnHtml = '';
      if (n.action_type === 'route' && n.action_payload) {
        actionBtnHtml = `<button class="settings-message-action-btn" data-notif-id="${escapeHtml(n.notification_id)}">${isEn ? 'View Details ➔' : '前往查看 ➔'}</button>`;
      }

      html += `
        <div class="settings-message-row ${unreadClass}" data-notif-id="${escapeHtml(n.notification_id)}">
          <div class="notif-icon-wrap ${icon.className}">${icon.svg}</div>
          <div class="settings-msg-main">
            <div class="settings-msg-header-line">
              <span class="settings-msg-title">${escapeHtml(title)}</span>
              ${badgeHtml}
            </div>
            <div class="settings-msg-body">${escapeHtml(body)}</div>
          </div>
          <div class="settings-msg-side">
            <span class="settings-msg-time">${timeStr}</span>
            ${actionBtnHtml}
          </div>
        </div>
      `;
    });

    listEl.innerHTML = html;
  } catch (err) {
    listEl.innerHTML = `<div style="text-align:center; padding:2rem; color:var(--error-color);">${escapeHtml(err.message || '加载消息失败')}</div>`;
  }
};

// Initialize Notification Event Listeners
document.addEventListener('DOMContentLoaded', () => {
  const notifBtn = document.getElementById('notif-btn');
  const notifPopover = document.getElementById('notif-popover');
  const notifPopoverList = document.getElementById('notif-popover-list');
  const settingsMessagesList = document.getElementById('settings-messages-list');
  const markAllBtn = document.getElementById('notif-mark-all-btn');
  const messagesMarkAllBtn = document.getElementById('messages-mark-all-btn');
  const viewAllLink = document.getElementById('notif-view-all-link');

  if (notifPopoverList) {
    notifPopoverList.addEventListener('click', (e) => {
      const target = e.target.closest('[data-notif-id]');
      if (target && target.dataset.notifId) {
        handleNotificationClick(target.dataset.notifId);
      }
    });
  }

  if (settingsMessagesList) {
    settingsMessagesList.addEventListener('click', (e) => {
      const actionBtn = e.target.closest('.settings-message-action-btn[data-notif-id]');
      if (actionBtn && actionBtn.dataset.notifId) {
        e.stopPropagation();
        handleNotificationClick(actionBtn.dataset.notifId);
        return;
      }
      const row = e.target.closest('.settings-message-row[data-notif-id]');
      if (row && row.dataset.notifId) {
        handleNotificationClick(row.dataset.notifId);
      }
    });
  }

  if (notifBtn && notifPopover) {
    notifBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!user) {
        if (notifPopover) notifPopover.style.display = 'none';
        notifState.isOpen = false;
        window.showModal(
          t('chat.loginRequired'),
          `<p style="color:var(--text-secondary); line-height:1.6;">${t('chat.loginToUse')}</p>`,
          t('auth.goToLogin'),
          () => { window.location.href = '/login.html'; }
        );
        return;
      }
      notifState.isOpen = !notifState.isOpen;
      notifPopover.style.display = notifState.isOpen ? 'flex' : 'none';
      if (notifState.isOpen) {
        window.fetchNotifications();
      }
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#notif-dropdown-wrapper')) {
        notifPopover.style.display = 'none';
        notifState.isOpen = false;
      }
    });
  }

  if (markAllBtn) {
    markAllBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.markAllNotificationsRead();
    });
  }

  if (messagesMarkAllBtn) {
    messagesMarkAllBtn.addEventListener('click', () => {
      window.markAllNotificationsRead();
    });
  }

  if (viewAllLink) {
    viewAllLink.addEventListener('click', (e) => {
      e.stopPropagation();
      if (notifPopover) notifPopover.style.display = 'none';
      notifState.isOpen = false;
      if (typeof window.openSettingsModal === 'function') {
        window.openSettingsModal('messages');
      }
    });
  }

  // Filter pills inside notifications panel
  document.querySelectorAll('#messages-filter-pills .messages-filter-pill, #messages-filter-pills .filter-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('#messages-filter-pills .messages-filter-pill, #messages-filter-pills .filter-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      window.loadMessagesTab(pill.dataset.filter);
    });
  });

  // Initial fetch and 60-second periodic poll
  window.fetchNotifications();
  setInterval(window.fetchNotifications, 60000);

  // Handle URL error parameters (e.g. OAuth conflict redirects)
  const appUrlParams = new URLSearchParams(window.location.search);
  const appErrorParam = appUrlParams.get('error');
  if (appErrorParam) {
    const errorMsgMap = {
      oauth_already_bound: '此第三方账号已被其他用户绑定，无法重复绑定',
      oauth_conflict: '该第三方账号绑定的邮箱与当前账户不一致',
      oauth_state_invalid: '第三方授权状态失效，请重试',
      invalid_state: '第三方授权状态无效或已过期，请重试',
      state_replayed: '授权请求已失效或被重复使用，请重新发起',
      user_not_found: '找不到用户',
      oauth_failed: '第三方授权登录失败，请重试'
    };
    const isSafeKey = /^[a-z0-9_]{1,64}$/i.test(appErrorParam);
    const errorKey = isSafeKey ? `error.${appErrorParam}` : null;
    const translated = errorKey && typeof t === 'function' ? t(errorKey) : null;
    const hasTranslated = !!(translated && errorKey && translated !== errorKey);
    const hasMapped = Object.hasOwn(errorMsgMap, appErrorParam);
    const toastMsg =
      (hasTranslated ? translated : null) ||
      (hasMapped ? errorMsgMap[appErrorParam] : null) ||
      errorMsgMap.oauth_failed;
    if (typeof localToast === 'function') {
      localToast(toastMsg, 'error');
    }
    if (window.location.hash === '#settings' && typeof window.openSettingsModal === 'function') {
      window.openSettingsModal('account');
    }
  }
});

