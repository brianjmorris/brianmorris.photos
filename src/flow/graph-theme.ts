export function initializeGraphTheme(toggle?: HTMLButtonElement) {
  const page = document.documentElement;
  const key = 'collection-graph-theme';
  function apply(dark: boolean) {
    page.dataset.graphTheme = dark ? 'dark' : 'light';
    toggle?.setAttribute('aria-pressed', String(dark));
  }
  try {
    apply(localStorage.getItem(key) === 'dark');
  } catch {
    apply(false);
  }
  toggle?.addEventListener('click', () => {
    const dark = page.dataset.graphTheme !== 'dark';
    apply(dark);
    try {
      localStorage.setItem(key, dark ? 'dark' : 'light');
    } catch {
      // The toggle still works when storage is unavailable.
    }
  });
}
