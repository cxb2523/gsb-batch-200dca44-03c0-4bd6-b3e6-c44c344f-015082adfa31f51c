// Apply the saved theme before the page paints.
(() => {
  const root = document.documentElement;
  let theme;
  try {
    theme = localStorage.getItem('ftshare-theme')
      || localStorage.getItem('ftshare-vix-theme')
      || localStorage.getItem('ftshare-workbench-theme');
  } catch {}
  root.dataset.themeMode = theme === 'light' || theme === 'dark' ? theme : 'system';
  root.dataset.theme = root.dataset.themeMode === 'system'
    ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : root.dataset.themeMode;
})();
