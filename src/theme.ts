// Light or dark: follows the computer until the button is used, then remembers that choice.
// A small script in index.html sets the theme before the first paint, so the page never flashes.
const root = document.documentElement;
const button = document.getElementById('theme')!;
const system = matchMedia('(prefers-color-scheme: dark)');

function show(theme: string) {
  // Change everything at once: otherwise buttons and fields fade in behind the page.
  root.classList.add('switching');
  root.dataset.theme = theme;
  void root.offsetHeight;
  root.classList.remove('switching');
  const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  button.title = label;
  button.setAttribute('aria-label', label);
}
button.addEventListener('click', () => {
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('theme', next);
  show(next);
});
system.addEventListener('change', () => {
  if (!localStorage.getItem('theme')) show(system.matches ? 'dark' : 'light');
});
show(root.dataset.theme ?? 'light');
