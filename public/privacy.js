import { init, setLocale, getLocale } from './i18n.js?v=20261204-policy';
init();
document.documentElement.lang = getLocale() === 'zh' ? 'zh-CN' : 'en';

// Back navigation
const backBtn = document.getElementById('legal-back-btn');
if (backBtn) {
  backBtn.addEventListener('click', (e) => {
    e.preventDefault();
    if (window.history.length > 1) {
      window.history.back();
      return;
    }
    if (document.referrer) {
      try {
        const refUrl = new URL(document.referrer);
        if (refUrl.origin === window.location.origin) {
          window.location.href = refUrl.href;
          return;
        }
      } catch {}
    }
    window.location.href = '/';
  });
}

// Theme Toggle
const themeBtn = document.getElementById('theme-toggle');
const savedTheme = localStorage.getItem('nanomesh-theme') || 'dark';
document.documentElement.setAttribute('data-theme', savedTheme);
if (themeBtn) {
  themeBtn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('nanomesh-theme', next);
  });
}

// Lang Toggle
const langBtn = document.getElementById('lang-toggle');
if (langBtn) {
  langBtn.addEventListener('click', () => {
    const nextLang = getLocale() === 'zh' ? 'en' : 'zh';
    setLocale(nextLang);
    document.documentElement.lang = nextLang === 'zh' ? 'zh-CN' : 'en';
  });
}
