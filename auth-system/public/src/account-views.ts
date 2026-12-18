import { mountFatigueViews, type FatigueSession, type Profile } from './fatigue-views.js';

interface AccountDisplay {
  id: string;
  username: string;
}

const profileKey = (id: string) => `fatigue.profile.${id}`;
const sessionsKey = (id: string) => `fatigue.sessions.${id}`;

/** The session page can call this when it finishes a recording. */
export function saveRecordedSession(accountId: string, session: FatigueSession): void {
  const sessions = readSessions(accountId).filter(item => item.id !== session.id);
  sessions.push(session);
  localStorage.setItem(sessionsKey(accountId), JSON.stringify(sessions));
}

function readSessions(id: string): FatigueSession[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(sessionsKey(id)) || '[]');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

export function mountAccountViews(account: AccountDisplay, root: HTMLElement): void {
  const summary = document.getElementById('home-summary')!;
  const logout = document.getElementById('logout-btn')!;
  const defaults: Profile = { username: account.username, dateOfBirth: '', emergencyContact: '', theme: 'light' };
  let profile = defaults;
  try {
    const stored = localStorage.getItem(profileKey(account.id));
    if (stored) profile = { ...defaults, ...JSON.parse(stored) };
  } catch { /* Start with the account display defaults. */ }

  function updateDisplay() {
    const name = document.getElementById('acct-name');
    const avatar = document.getElementById('acct-avatar');
    const username = document.getElementById('acct-username');
    if (name) name.textContent = profile.username;
    if (avatar) avatar.textContent = (profile.username[0] || '?').toUpperCase();
    if (username) username.textContent = profile.username;
  }
  updateDisplay();

  mountFatigueViews(root, {
    getSessions: () => readSessions(account.id),
    getProfile: () => profile,
    async saveProfile(updated) {
      localStorage.setItem(profileKey(account.id), JSON.stringify(updated));
      profile = updated;
      updateDisplay();
    },
    goHome() {},
    async signOut() { logout.click(); },
    onViewChange(view) { summary.hidden = view !== 'home'; },
  });
}
