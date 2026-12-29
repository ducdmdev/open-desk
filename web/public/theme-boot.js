(() => {
  let choice = null;
  try {
    choice = window.localStorage.getItem('desk.theme');
  } catch {
    return;
  }
  if (choice !== 'light' && choice !== 'dark') return;
  const root = document.documentElement;
  root.dataset.theme = choice;
  root.style.colorScheme = choice;
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  const chosen = [...metas].find((meta) => meta.dataset.mode === choice);
  if (chosen === undefined) return;
  for (const meta of metas) meta.content = chosen.dataset.color;
})();
