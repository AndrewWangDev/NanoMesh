import { init, t, setLocale, getLocale } from './i18n.js?v=1791660000000';

document.addEventListener('DOMContentLoaded', () => {
  init();
  document.getElementById('btn-return-home')?.addEventListener('click', () => { window.location.href = '/'; });

  // Setup lang toggle
  const langToggle = document.getElementById('lang-toggle');
  if (langToggle) {
    langToggle.addEventListener('click', () => {
      setLocale(getLocale() === 'zh' ? 'en' : 'zh');
      updateCountdownText();
    });
  }

  // Setup theme toggle
  const themeToggle = document.getElementById('theme-toggle');
  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('nanomesh-theme', next);
    });
  }

  // Restore theme
  const savedTheme = localStorage.getItem('nanomesh-theme');
  if (savedTheme) {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

  // Countdown logic
  let countdown = 5;
  const redirectTextEl = document.querySelector('[data-i18n="error.404.redirecting"]');
  
  function updateCountdownText() {
    if (redirectTextEl) {
      redirectTextEl.textContent = t('error.404.redirecting', { s: countdown });
    }
  }
  
  updateCountdownText();

  const interval = setInterval(() => {
    countdown--;
    updateCountdownText();
    
    if (countdown <= 0) {
      clearInterval(interval);
      window.location.href = '/';
    }
  }, 1000);
});
