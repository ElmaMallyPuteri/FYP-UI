import { mountFatigueViews, type AiReport, type FatigueSession, type Profile } from './fatigue-views.js';
import { api } from './api.js';

interface AccountDisplay {
  id: string;
  username: string;
  email?: string | null;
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

/** Temporary report source until recording data is connected. */
async function readMockSessions(): Promise<FatigueSession[]> {
  const response = await fetch('/mock-sessions.json');
  if (!response.ok) throw new Error('Could not load mock sessions');
  const data: unknown = await response.json();
  if (!Array.isArray(data) || !data.every(session => session &&
    typeof session.id === 'string' && typeof session.startedAt === 'string' &&
    Number.isFinite(session.durationMs) && Array.isArray(session.observations))) {
    throw new Error('Invalid mock session data');
  }
  return data as FatigueSession[];
}

export function mountAccountViews(account: AccountDisplay, root: HTMLElement): void {
  const summary = document.getElementById('home-summary')!;
  const logout = document.getElementById('logout-btn')!;
  const defaults: Profile = {
    username: account.username,
    email: account.email ?? undefined,
    dateOfBirth: '',
    emergencyContact: '',
    theme: 'light',
  };
  let profile = defaults;
  try {
    const stored = localStorage.getItem(profileKey(account.id));
    if (stored) profile = { ...defaults, ...JSON.parse(stored) };
  } catch { /* Start with the account display defaults. */ }

  function updateDisplay() {
    const name = document.getElementById('acct-name');
    const avatar = document.getElementById('acct-avatar');
    const username = document.getElementById('acct-username');
    const emailEl = document.getElementById('acct-email');
    if (name) name.textContent = profile.username;
    if (avatar) avatar.textContent = (profile.username[0] || '?').toUpperCase();
    if (username) username.textContent = profile.username;
    if (emailEl && profile.email) emailEl.textContent = profile.email;
  }
  updateDisplay();

  mountFatigueViews(root, {
    async getSessions() {
      const recorded = readSessions(account.id);
      try { return [...recorded, ...await readMockSessions()]; }
      catch (error) {
        if (recorded.length) return recorded;
        throw error;
      }
    },
    getProfile: () => profile,
    async saveProfile(updated) {
      localStorage.setItem(profileKey(account.id), JSON.stringify(updated));
      profile = updated;
      updateDisplay();
    },
    goHome() {},
    async requestAccountOtp(kind, payload) {
      const data = await api.post<{ maskedDestination?: string }>('/account/otp/request', {
        kind,
        ...payload,
      });
      return { maskedDestination: data.maskedDestination || 'your email' };
    },
    async confirmAccountChange(kind, payload) {
      const data = await api.post<{ email?: string; deleted?: boolean }>('/account/otp/confirm', {
        kind,
        ...payload,
      });
      if (kind === 'email' && data.email) {
        profile = { ...profile, email: data.email };
        localStorage.setItem(profileKey(account.id), JSON.stringify(profile));
        updateDisplay();
      } else if (kind === 'delete' && data.deleted) {
        localStorage.removeItem(profileKey(account.id));
        localStorage.removeItem(sessionsKey(account.id));
        logout.click();
      }
    },
    async signOut() { logout.click(); },
    async generateSummary(session): Promise<AiReport> {
      const response = await fetch('/api/reports/summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationMs: session.durationMs, observations: session.observations }),
      });
      const data = await response.json() as AiReport & { error?: { message?: string } };
      if (!response.ok) throw new Error(data.error?.message || 'Could not generate the AI summary.');
      return data;
    },
    onViewChange(view) { summary.hidden = view !== 'home'; },
  });
}