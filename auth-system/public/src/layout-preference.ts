export type LayoutPreference = 'horizontal' | 'vertical';

const storageKey = 'fatigue.layout';
const landscape = window.matchMedia('(orientation: landscape)');
let saved: LayoutPreference | null = null;

function parse(value: string | null): LayoutPreference | null {
  return value === 'horizontal' || value === 'vertical' ? value : null;
}

function apply() {
  document.documentElement.dataset.layout = saved || (landscape.matches ? 'horizontal' : 'vertical');
}

try { saved = parse(localStorage.getItem(storageKey)); } catch { /* Use the viewport default. */ }
apply();
landscape.addEventListener('change', () => { if (!saved) apply(); });
window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === null) {
    saved = parse(event.newValue);
    apply();
  }
});

export function getLayoutPreference(): LayoutPreference {
  return saved || (landscape.matches ? 'horizontal' : 'vertical');
}

export function setLayoutPreference(value: LayoutPreference) {
  saved = value;
  try { localStorage.setItem(storageKey, value); } catch { /* Keep the choice for this page. */ }
  apply();
}
