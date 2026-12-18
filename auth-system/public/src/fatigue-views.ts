/** Views for the home and session owners to connect to their app state. */
export type Signal = 'yawn' | 'eyeClosure' | 'headNod' | 'headTilt';
export interface Observation { signal: Signal; startMs: number; endMs: number }
export interface FatigueSession {
  id: string;
  startedAt: string;
  durationMs: number;
  observations: Observation[];
}
export interface Profile {
  username: string;
  dateOfBirth: string;
  emergencyContact: string;
  photo?: string;
  theme: 'light' | 'dark';
}
export interface ViewAdapter {
  getSessions(): FatigueSession[] | Promise<FatigueSession[]>;
  getProfile(): Profile;
  saveProfile(profile: Profile): Promise<void>;
  goHome(): void;
  changePassword?(): void;
  signOut(): Promise<void>;
  onViewChange?(view: 'home' | 'report' | 'settings'): void;
}

const names: Record<Signal, string> = {
  yawn: 'Yawns', eyeClosure: 'Eye closures', headNod: 'Head nods', headTilt: 'Head tilts',
};
const signals = Object.keys(names) as Signal[];

/** Observations are completed events, with times relative to the session start. */
export function summarizeSession(session: FatigueSession) {
  const duration = Math.max(0, session.durationMs);
  const events = session.observations.filter(e => signals.includes(e.signal) &&
    Number.isFinite(e.startMs) && Number.isFinite(e.endMs) && e.endMs > e.startMs &&
    e.endMs > 0 && e.startMs < duration).map(e => ({ ...e,
      startMs: Math.max(0, e.startMs), endMs: Math.min(duration, e.endMs),
    }));
  const metrics = signals.map(signal => {
    const matching = events.filter(e => e.signal === signal).sort((a, b) => a.startMs - b.startMs);
    let occupiedMs = 0;
    let end = 0;
    for (const event of matching) {
      occupiedMs += Math.max(0, event.endMs - Math.max(end, event.startMs));
      end = Math.max(end, event.endMs);
    }
    return { signal, count: matching.length, perMinute: duration ? matching.length * 60000 / duration : 0, occupiedMs };
  });
  // Count time when at least two distinct signals overlap.
  const boundaries = events.flatMap(e => [
    { time: e.startMs, signal: e.signal, delta: 1 },
    { time: e.endMs, signal: e.signal, delta: -1 },
  ]).sort((a, b) => a.time - b.time);
  const active = new Map<Signal, number>();
  let previous = 0;
  let combinedMs = 0;
  for (const boundary of boundaries) {
    if ([...active.values()].filter(n => n > 0).length >= 2) combinedMs += boundary.time - previous;
    active.set(boundary.signal, (active.get(boundary.signal) || 0) + boundary.delta);
    previous = boundary.time;
  }
  return { metrics, combinedMs, duration };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(label: string, action: () => void) {
  const el = element('button', label, 'fv-button');
  el.type = 'button';
  el.addEventListener('click', action);
  return el;
}
function dateLabel(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown date' : date.toLocaleString();
}
function seconds(ms: number) { return `${(ms / 1000).toFixed(1)} s`; }

/** Mount on the home page. Sidebar controls are removed when leaving home. */
export function mountFatigueViews(root: HTMLElement, adapter: ViewAdapter) {
  root.classList.add('fatigue-views');
  let viewVersion = 0;
  function theme(profile: Profile) { root.dataset.theme = profile.theme; }
  function clear(view: 'home' | 'report' | 'settings') {
    viewVersion++;
    root.replaceChildren();
    theme(adapter.getProfile());
    adapter.onViewChange?.(view);
  }
  function homeMenu() {
    clear('home');
    const menu = element('nav', undefined, 'fv-menu');
    menu.setAttribute('aria-label', 'Account menu');
    const profile = adapter.getProfile();
    if (profile.photo) {
      const image = element('img');
      image.src = profile.photo;
      image.alt = '';
      menu.append(image);
    }
    menu.append(element('strong', profile.username || 'Guest'), button('Report', report),
      button('Settings', settings), button('Log out', () => {
        void adapter.signOut().catch(() => { status.textContent = 'Could not log out. Please try again.'; });
      }));
    const status = element('p');
    status.setAttribute('role', 'status');
    menu.append(status);
    root.append(menu);
  }
  function back() {
    homeMenu();
    adapter.goHome();
  }
  function heading(title: string) {
    const header = element('header', undefined, 'fv-header');
    header.append(button('Back to home', back), element('h2', title));
    root.append(header);
  }
  async function report() {
    clear('report');
    heading('Session report');
    const version = viewVersion;
    const loading = element('p', 'Loading session reports…');
    loading.setAttribute('role', 'status');
    root.append(loading);
    let sessions: FatigueSession[];
    try {
      sessions = [...await adapter.getSessions()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    } catch {
      if (version === viewVersion) {
        loading.textContent = 'Could not load session reports.';
        root.append(button('Try again', () => { void report(); }));
      }
      return;
    }
    if (version !== viewVersion) return;
    loading.remove();
    if (!sessions.length) {
      root.append(element('p', 'No recorded sessions yet. Complete a session to see your report here.'));
      return;
    }
    const label = element('label', 'Recorded session', 'fv-field');
    const select = element('select');
    sessions.forEach((s, i) => {
      const option = element('option', dateLabel(s.startedAt));
      option.value = String(i);
      select.append(option);
    });
    label.append(select);
    const content = element('div', undefined, 'fv-report');
    function render(index: number) {
      const summary = summarizeSession(sessions[index]);
      content.replaceChildren(element('p', `Session duration: ${seconds(summary.duration)}`));
      const grid = element('div', undefined, 'fv-grid');
      for (const metric of summary.metrics) {
        const card = element('article', undefined, 'fv-card');
        card.append(element('h3', names[metric.signal]), element('strong', String(metric.count)),
          element('p', `${metric.perMinute.toFixed(1)} per minute`),
          element('p', `Total time: ${seconds(metric.occupiedMs)}`));
        grid.append(card);
      }
      content.append(grid, element('p', `Overlapping signals: ${seconds(summary.combinedMs)}`),
        element('p', `Eye closure time: ${summary.duration ? (summary.metrics[1].occupiedMs / summary.duration * 100).toFixed(1) : '0'}% of session`));
    }
    select.addEventListener('change', () => render(Number(select.value)));
    root.append(label, content);
    render(0);
  }
  function settings() {
    clear('settings');
    heading('Profile settings');
    const profile = { ...adapter.getProfile() };
    const form = element('form', undefined, 'fv-form');
    const field = (label: string, type: string, value: string) => {
      const wrap = element('label', label, 'fv-field');
      const input = element('input');
      input.type = type;
      input.value = value;
      wrap.append(input);
      form.append(wrap);
      return input;
    };
    const username = field('Username', 'text', profile.username);
    username.required = true;
    username.maxLength = 40;
    const dob = field('Date of birth', 'date', profile.dateOfBirth);
    const today = new Date();
    dob.max = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const contact = field('Emergency contact number', 'tel', profile.emergencyContact);
    const photo = field('Profile picture', 'file', '');
    photo.accept = 'image/png,image/jpeg,image/webp';
    const preview = element('img', undefined, 'fv-preview');
    preview.alt = 'Profile picture preview';
    if (profile.photo) preview.src = profile.photo; else preview.hidden = true;
    form.append(preview);
    const themeLabel = element('label', 'Appearance', 'fv-field');
    const mode = element('select');
    for (const value of ['light', 'dark'] as const) {
      const option = element('option', value === 'light' ? 'Light' : 'Dark');
      option.value = value;
      mode.append(option);
    }
    mode.value = profile.theme;
    themeLabel.append(mode);
    form.append(themeLabel);
    if (adapter.changePassword) form.append(button('Change password', adapter.changePassword));
    const status = element('p');
    status.setAttribute('role', 'status');
    let photoRead: Promise<string> | undefined;
    photo.addEventListener('change', () => {
      const file = photo.files?.[0];
      photoRead = undefined;
      if (!file) return;
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) {
        photo.value = '';
        status.textContent = 'Choose a PNG, JPEG or WebP image under 2 MB.';
        return;
      }
      photoRead = new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Image could not be read'));
        reader.readAsDataURL(file);
      });
      void photoRead.then(src => { preview.src = src; preview.hidden = false; }, () => {
        status.textContent = 'Could not read the image.';
      });
    });
    const save = element('button', 'Save settings', 'fv-button');
    save.type = 'submit';
    form.append(save, status);
    form.addEventListener('submit', event => {
      event.preventDefault();
      save.disabled = true;
      void (async () => {
        try {
          const updated: Profile = { ...profile, username: username.value.trim(), dateOfBirth: dob.value,
            emergencyContact: contact.value.trim(), theme: mode.value as Profile['theme'],
            photo: photoRead ? await photoRead : profile.photo };
          await adapter.saveProfile(updated);
          Object.assign(profile, updated);
          photoRead = undefined;
          photo.value = '';
          theme(updated);
          status.textContent = 'Settings saved.';
        } catch { status.textContent = 'Could not save settings. Please try again.'; }
        finally { save.disabled = false; }
      })();
    });
    root.append(form);
  }
  homeMenu();
  return { showHome: homeMenu, showReport: report, showSettings: settings,
    destroy() { root.replaceChildren(); root.classList.remove('fatigue-views'); delete root.dataset.theme; } };
}
