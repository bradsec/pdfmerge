// Classic render-blocking script: applies the saved or system theme before the
// first paint, so dark-mode visitors do not see a light flash while the ES
// modules load. The theme toggle itself lives in the app modules.
(() => {
  let stored = null;
  try { stored = localStorage.getItem('theme'); } catch { /* storage blocked: follow the system */ }
  const dark = stored === 'dark' ||
    (stored !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  if (dark) document.documentElement.setAttribute('data-theme', 'dark');
})();
