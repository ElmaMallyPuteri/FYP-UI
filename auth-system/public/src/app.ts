import { ApiError, api } from './api.js';
import { mountAccountViews } from './account-views.js';

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------
interface User {
  id: string;
  username: string;
  email: string | null;
  displayName: string | null;
  isGuest: boolean;
  guestId: string | null;
  hasPassword: boolean;
  createdAt: string;
}
interface AppConfig { googleClientId: string; otpLength: number }
interface OtpResponse { status: 'otp_required'; email: string; expiresInSec: number; resendAfterSec: number }
type ViewName = 'loading' | 'auth' | 'code' | 'otp' | 'forgot' | 'reset' | 'account';
type OtpPurpose = 'signup' | 'login';

interface GoogleId {
  initialize(config: Record<string, unknown>): void;
  renderButton(el: HTMLElement, options: Record<string, unknown>): void;
  disableAutoSelect(): void;
}
const googleId = (): GoogleId | undefined =>
  (window as unknown as { google?: { accounts?: { id?: GoogleId } } }).google?.accounts?.id;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const pwRules = {
  len: (v: string) => v.length >= 8,
  letter: (v: string) => /[A-Za-z]/.test(v),
  number: (v: string) => /\d/.test(v),
};
const passwordProblem = (v: string): string | null =>
  !v ? 'Enter a password.'
  : !pwRules.len(v) ? 'Use at least 8 characters.'
  : !pwRules.letter(v) ? 'Include at least one letter.'
  : !pwRules.number(v) ? 'Include at least one number.'
  : null;

function setFieldError(inputId: string, message: string | null): void {
  const input = el<HTMLInputElement>(inputId);
  const error = el(`${inputId}-error`);
  error.hidden = !message;
  error.textContent = message ?? '';
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}
function clearFieldErrors(form: HTMLElement): void {
  form.querySelectorAll<HTMLInputElement>('input[aria-invalid]').forEach((i) => setFieldError(i.id, null));
}

/** Shows the first invalid field and returns false if any are invalid. */
function validate(checks: Array<[inputId: string, problem: string | null]>): boolean {
  let firstBad: string | null = null;
  for (const [id, problem] of checks) {
    setFieldError(id, problem);
    if (problem && !firstBad) firstBad = id;
  }
  if (firstBad) el(firstBad).focus();
  return firstBad === null;
}

async function withLoading(button: HTMLButtonElement, task: () => Promise<void>): Promise<void> {
  if (button.classList.contains('is-loading')) return;
  button.classList.add('is-loading');
  button.setAttribute('aria-busy', 'true');
  try {
    await task();
  } finally {
    button.classList.remove('is-loading');
    button.removeAttribute('aria-busy');
  }
}

type NoticeKind = 'error' | 'success' | 'info';
function notice(kind: NoticeKind, message: string): void {
  const n = el('notice');
  n.className = `notice notice--${kind}`;
  n.textContent = message;
  n.hidden = false;
}
function clearNotice(): void {
  const n = el('notice');
  n.hidden = true;
  n.textContent = '';
}

// ---------------------------------------------------------------------------------------------
// State + view switching
// ---------------------------------------------------------------------------------------------
const state = {
  user: null as User | null,
  config: { googleClientId: '', otpLength: 6 } as AppConfig,
  upgrading: false,
  otp: null as { purpose: OtpPurpose; email: string } | null,
  resetEmail: '',
  expiresAt: 0,
  resendAt: 0,
  googleReady: false,
};

let ticker = 0;
function stopTicker(): void {
  window.clearInterval(ticker);
  ticker = 0;
}
function startTicker(tick: () => void): void {
  stopTicker();
  tick();
  ticker = window.setInterval(tick, 1000);
}

let currentView: ViewName = 'loading';
function show(view: ViewName, focus = true): void {
  stopTicker();
  clearNotice();
  currentView = view;
  document.querySelectorAll<HTMLElement>('[data-view]').forEach((s) => {
    const active = s.dataset.view === view;
    s.hidden = !active;
    s.classList.toggle('view--enter', active);
  });
  document.title = { loading: 'Loading', auth: 'Sign in', code: 'Sign in with a code', otp: 'Check your email', forgot: 'Reset password', reset: 'New password', account: 'Your account' }[view];
  if (view === 'auth') renderGoogleButton();
  if (focus) {
    const section = document.querySelector<HTMLElement>(`[data-view="${view}"]`)!;
    const target = section.querySelector<HTMLElement>('input:not([type=hidden]), .view__title');
    target?.focus({ preventScroll: true });
  }
}

function setCardBusy(busy: boolean): void {
  el('card').classList.toggle('is-busy', busy);
  el('card').setAttribute('aria-busy', String(busy));
}

function handleError(err: unknown, fieldMap: Record<string, string> = {}): void {
  if (!(err instanceof ApiError)) {
    console.error(err);
    notice('error', 'Something went wrong. Please try again.');
    return;
  }
  const field = typeof err.extra.field === 'string' ? fieldMap[err.extra.field] : undefined;
  if (field && err.status < 500) {
    setFieldError(field, err.message);
    el(field).focus();
    return;
  }
  notice('error', err.message);
}

// ---------------------------------------------------------------------------------------------
// Signed-in state
// ---------------------------------------------------------------------------------------------
function renderAccount(user: User): void {
  const name = user.displayName || user.username;
  el('acct-avatar').textContent = (name[0] ?? '?').toUpperCase();
  el('acct-name').textContent = name;
  el('acct-username').textContent = user.username;
  el('acct-email').textContent = user.email ?? 'Not set';
  const badge = el('acct-badge');
  badge.textContent = user.isGuest ? 'Guest' : 'Registered';
  badge.className = `badge ${user.isGuest ? 'badge--guest' : 'badge--member'}`;
  el('acct-guest-note').hidden = !user.isGuest;
  el('acct-guest-warning').hidden = !user.isGuest;
  el('logout-btn').textContent = user.isGuest ? 'End guest session' : 'Sign out';
  mountAccountViews(user, el('fatigue-panel'));
}

function onAuthenticated(user: User, message: string): void {
  state.user = user;
  state.upgrading = false;
  state.otp = null;
  document.querySelectorAll<HTMLInputElement>('input').forEach((i) => {
    if (i.type === 'password' || i.id === 'rs-code') i.value = '';
  });
  renderAccount(user);
  show('account');
  notice('success', message);
}

// ---------------------------------------------------------------------------------------------
// Auth view: tabs, password toggles, live rules
// ---------------------------------------------------------------------------------------------
type Tab = 'signin' | 'signup';
function selectTab(tab: Tab, focus = false): void {
  for (const t of ['signin', 'signup'] as const) {
    const selected = t === tab;
    const button = el(`tab-${t}`);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    el(`${t}-form`).hidden = !selected;
  }
  clearNotice();
  if (focus) el(tab === 'signin' ? 'tab-signin' : 'tab-signup').focus();
}

function showAuth(tab: Tab): void {
  show('auth', false);
  selectTab(tab);
  el('upgrade-banner').hidden = !state.upgrading;
  el('upgrade-signin-hint').hidden = !state.upgrading;
  el('guest-btn').hidden = state.upgrading;
  el('guest-hint').hidden = state.upgrading;
}

function initAuthView(): void {
  for (const tab of ['signin', 'signup'] as const) {
    el(`tab-${tab}`).addEventListener('click', () => selectTab(tab));
  }
  el('tab-signin').parentElement!.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    selectTab(el('tab-signin').getAttribute('aria-selected') === 'true' ? 'signup' : 'signin', true);
  });

  document.addEventListener('click', (e) => {
    const toggle = (e.target as HTMLElement).closest<HTMLButtonElement>('.toggle');
    if (!toggle) return;
    const input = el<HTMLInputElement>(toggle.dataset.toggle!);
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(reveal));
    toggle.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
  });

  el<HTMLInputElement>('su-password').addEventListener('input', (e) => {
    const value = (e.target as HTMLInputElement).value;
    document.querySelectorAll<HTMLElement>('#pw-rules li').forEach((li) => {
      li.classList.toggle('is-met', pwRules[li.dataset.rule as keyof typeof pwRules](value));
    });
  });

  document.querySelectorAll<HTMLElement>('[data-go]').forEach((b) =>
    b.addEventListener('click', () => {
      const target = b.dataset.go as ViewName;
      if (target === 'auth') showAuth('signin');
      else show(target);
    }),
  );

  el('forgot-link').addEventListener('click', () => {
    show('forgot');
    el<HTMLInputElement>('fg-email').value = el<HTMLInputElement>('si-email').value;
  });
  el('code-link').addEventListener('click', () => {
    show('code');
    el<HTMLInputElement>('cd-email').value = el<HTMLInputElement>('si-email').value;
  });
  el('upgrade-cancel').addEventListener('click', () => {
    state.upgrading = false;
    show('account');
  });
}

// ---------------------------------------------------------------------------------------------
// Sign in / sign up / email code / forgot / reset forms
// ---------------------------------------------------------------------------------------------
function initForms(): void {
  // Sign in with password
  el<HTMLFormElement>('signin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearNotice();
    const email = el<HTMLInputElement>('si-email').value.trim();
    const password = el<HTMLInputElement>('si-password').value;
    if (!validate([
      ['si-email', !email ? 'Enter your email address.' : EMAIL_RE.test(email) ? null : 'Enter a valid email address.'],
      ['si-password', password ? null : 'Enter your password.'],
    ])) return;

    await withLoading(el<HTMLButtonElement>('signin-submit'), async () => {
      try {
        const r = await api.post<{ user: User }>('/auth/login', { email, password });
        onAuthenticated(r.user, 'Signed in.');
      } catch (err) {
        handleError(err, { email: 'si-email' });
      }
    });
  });

  // Sign up
  const signup = el<HTMLFormElement>('signup-form');
  signup.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearNotice();
    const email = el<HTMLInputElement>('su-email').value.trim();
    const username = el<HTMLInputElement>('su-username').value.trim();
    const password = el<HTMLInputElement>('su-password').value;
    if (!validate([
      ['su-email', !email ? 'Enter your email address.' : EMAIL_RE.test(email) ? null : 'Enter a valid email address.'],
      ['su-username',
        !username ? 'Choose a username.'
        : !USERNAME_RE.test(username) ? 'Use 3–20 letters, numbers or underscores.'
        : /^guest_/i.test(username) ? 'Usernames starting with "Guest_" are reserved.'
        : null],
      ['su-password', passwordProblem(password)],
    ])) return;

    await withLoading(el<HTMLButtonElement>('signup-submit'), async () => {
      try {
        const r = await api.post<OtpResponse>('/auth/signup', { email, username, password });
        startOtp('signup', r);
      } catch (err) {
        handleError(err, { email: 'su-email', username: 'su-username', password: 'su-password' });
      }
    });
  });

  // Ask for a sign-in code
  el<HTMLFormElement>('code-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearNotice();
    const email = el<HTMLInputElement>('cd-email').value.trim();
    if (!validate([['cd-email', !email ? 'Enter your email address.' : EMAIL_RE.test(email) ? null : 'Enter a valid email address.']])) return;
    await withLoading(el<HTMLButtonElement>('code-submit'), async () => {
      try {
        startOtp('login', await api.post<OtpResponse>('/auth/login/code', { email }));
      } catch (err) {
        handleError(err, { email: 'cd-email' });
      }
    });
  });

  // Forgot password
  el<HTMLFormElement>('forgot-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearNotice();
    const email = el<HTMLInputElement>('fg-email').value.trim();
    if (!validate([['fg-email', !email ? 'Enter your email address.' : EMAIL_RE.test(email) ? null : 'Enter a valid email address.']])) return;
    await withLoading(el<HTMLButtonElement>('forgot-submit'), async () => {
      try {
        startReset(await api.post<OtpResponse>('/auth/password/forgot', { email }));
      } catch (err) {
        handleError(err, { email: 'fg-email' });
      }
    });
  });

  // Reset password
  el<HTMLFormElement>('reset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearNotice();
    const code = el<HTMLInputElement>('rs-code').value.trim();
    const password = el<HTMLInputElement>('rs-password').value;
    if (!validate([
      ['rs-code', /^\d{6}$/.test(code) ? null : 'Enter the 6-digit code.'],
      ['rs-password', passwordProblem(password)],
    ])) return;
    await withLoading(el<HTMLButtonElement>('reset-submit'), async () => {
      try {
        await api.post('/auth/password/reset', { email: state.resetEmail, code, password });
        el<HTMLInputElement>('rs-code').value = '';
        el<HTMLInputElement>('rs-password').value = '';
        showAuth('signin');
        el<HTMLInputElement>('si-email').value = state.resetEmail;
        notice('success', 'Password updated. Sign in with your new password.');
        el<HTMLInputElement>('si-password').focus();
      } catch (err) {
        if (err instanceof ApiError && err.code.startsWith('otp_')) setFieldError('rs-code', err.message);
        else handleError(err, { password: 'rs-password' });
      }
    });
  });
  el<HTMLInputElement>('rs-code').addEventListener('input', (e) => {
    const input = e.target as HTMLInputElement;
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
  });
}

// ---------------------------------------------------------------------------------------------
// One-time code screen (sign up + sign-in code)
// ---------------------------------------------------------------------------------------------
const boxes = (): HTMLInputElement[] => Array.from(document.querySelectorAll<HTMLInputElement>('#otp-boxes input'));
const otpValue = (): string => boxes().map((b) => b.value).join('');

function setOtpError(message: string | null): void {
  const error = el('otp-error');
  error.hidden = !message;
  error.textContent = message ?? '';
  el('otp-boxes').classList.toggle('is-invalid', !!message);
}
function clearBoxes(focus = true): void {
  boxes().forEach((b) => (b.value = ''));
  if (focus) boxes()[0]!.focus();
}

function formatClock(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function runOtpClock(): void {
  startTicker(() => {
    const expiresIn = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 1000));
    const resendIn = Math.max(0, Math.ceil((state.resendAt - Date.now()) / 1000));
    el('otp-expiry').textContent = expiresIn > 0
      ? `This code expires in ${formatClock(expiresIn)}.`
      : 'This code has expired. Request a new one.';
    el<HTMLButtonElement>('otp-resend').disabled = resendIn > 0;
    el('otp-timer').textContent = resendIn > 0 ? `You can request another in ${resendIn}s` : '';
  });
}

function startOtp(purpose: OtpPurpose, r: OtpResponse): void {
  state.otp = { purpose, email: r.email };
  state.expiresAt = Date.now() + r.expiresInSec * 1000;
  state.resendAt = Date.now() + r.resendAfterSec * 1000;
  show('otp', false);
  el('otp-email').textContent = r.email;
  setOtpError(null);
  clearBoxes();
  runOtpClock();
}

async function submitOtp(): Promise<void> {
  const otp = state.otp;
  if (!otp) return;
  const code = otpValue();
  if (code.length !== state.config.otpLength) {
    setOtpError(`Enter all ${state.config.otpLength} digits.`);
    return;
  }
  setOtpError(null);
  await withLoading(el<HTMLButtonElement>('otp-submit'), async () => {
    try {
      if (otp.purpose === 'signup') {
        const r = await api.post<{ user: User }>('/auth/signup/verify', { email: otp.email, code });
        onAuthenticated(r.user, 'Account created. Welcome!');
      } else {
        const r = await api.post<{ user: User }>('/auth/login/code/verify', { email: otp.email, code });
        onAuthenticated(r.user, 'Signed in.');
      }
    } catch (err) {
      if (!(err instanceof ApiError)) return handleError(err);
      if (err.code === 'email_taken' || err.code === 'username_taken' || err.code === 'signup_expired') {
        showAuth('signup');
        if (err.code === 'username_taken') setFieldError('su-username', err.message);
        else if (err.code === 'email_taken') setFieldError('su-email', err.message);
        else notice('error', err.message);
        return;
      }
      if (err.code.startsWith('otp_')) {
        setOtpError(err.message);
        if (err.code === 'otp_expired' || err.code === 'otp_locked' || err.code === 'otp_not_found') {
          state.expiresAt = Math.min(state.expiresAt, Date.now());
          clearBoxes(false);
          runOtpClock();
          el('otp-resend').focus();
        } else {
          clearBoxes();
        }
        return;
      }
      notice('error', err.message);
    }
  });
}

async function resendOtp(): Promise<void> {
  const otp = state.otp;
  if (!otp) return;
  const button = el<HTMLButtonElement>('otp-resend');
  button.disabled = true;
  try {
    const path = otp.purpose === 'signup' ? '/auth/signup/resend' : '/auth/login/code';
    const r = await api.post<OtpResponse>(path, { email: otp.email });
    state.expiresAt = Date.now() + r.expiresInSec * 1000;
    state.resendAt = Date.now() + r.resendAfterSec * 1000;
    setOtpError(null);
    clearBoxes();
    notice('success', 'We sent you a new code.');
  } catch (err) {
    if (err instanceof ApiError && typeof err.extra.retryAfterSec === 'number') {
      state.resendAt = Date.now() + err.extra.retryAfterSec * 1000;
      setOtpError(err.message);
    } else if (err instanceof ApiError && (err.code === 'signup_expired' || err.code === 'email_taken')) {
      showAuth('signup');
      notice('error', err.message);
      return;
    } else {
      handleError(err);
    }
  }
  runOtpClock();
}

function initOtpView(): void {
  const all = boxes();
  const fillFrom = (start: number, digits: string): void => {
    const slots = all.slice(start);
    [...digits].slice(0, slots.length).forEach((d, i) => (slots[i]!.value = d));
    all[Math.min(start + digits.length, all.length - 1)]!.focus();
    if (otpValue().length === all.length) el<HTMLFormElement>('otp-form').requestSubmit();
  };

  all.forEach((box, i) => {
    box.addEventListener('focus', () => box.select());
    box.addEventListener('input', () => {
      setOtpError(null);
      const digits = box.value.replace(/\D/g, '');
      box.value = '';
      if (digits) fillFrom(i, digits); // handles typing one digit AND autofill of the whole code
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !box.value && i > 0) {
        all[i - 1]!.value = '';
        all[i - 1]!.focus();
        e.preventDefault();
      } else if (e.key === 'ArrowLeft' && i > 0) all[i - 1]!.focus();
      else if (e.key === 'ArrowRight' && i < all.length - 1) all[i + 1]!.focus();
    });
    box.addEventListener('paste', (e) => {
      e.preventDefault();
      const digits = (e.clipboardData?.getData('text') ?? '').replace(/\D/g, '');
      if (digits) fillFrom(0, digits);
    });
  });

  el<HTMLFormElement>('otp-form').addEventListener('submit', (e) => {
    e.preventDefault();
    void submitOtp();
  });
  el('otp-resend').addEventListener('click', () => void resendOtp());
  el('otp-back').addEventListener('click', () => {
    const purpose = state.otp?.purpose;
    const email = state.otp?.email ?? '';
    if (purpose === 'login') {
      show('code');
      el<HTMLInputElement>('cd-email').value = email;
    } else {
      showAuth('signup');
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Password reset code screen
// ---------------------------------------------------------------------------------------------
function runResetClock(): void {
  startTicker(() => {
    const resendIn = Math.max(0, Math.ceil((state.resendAt - Date.now()) / 1000));
    el<HTMLButtonElement>('reset-resend').disabled = resendIn > 0;
    el('reset-timer').textContent = resendIn > 0 ? `You can request another in ${resendIn}s` : '';
  });
}

function startReset(r: OtpResponse): void {
  state.resetEmail = r.email;
  state.resendAt = Date.now() + r.resendAfterSec * 1000;
  show('reset');
  el('reset-email').textContent = r.email;
  runResetClock();
}

function initResetResend(): void {
  el('reset-resend').addEventListener('click', async () => {
    el<HTMLButtonElement>('reset-resend').disabled = true;
    try {
      const r = await api.post<OtpResponse>('/auth/password/forgot', { email: state.resetEmail });
      state.resendAt = Date.now() + r.resendAfterSec * 1000;
      notice('success', 'We sent you a new code.');
    } catch (err) {
      handleError(err);
    }
    runResetClock();
  });
}

// ---------------------------------------------------------------------------------------------
// Google
// ---------------------------------------------------------------------------------------------
function loadGoogleScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Google script failed to load'));
    document.head.appendChild(s);
  });
}

function showGoogleFallback(reason: string): void {
  el('google-fallback').hidden = false;
  el('google-fallback-hint').hidden = false;
  el('google-fallback-hint').textContent = reason;
}

function renderGoogleButton(): void {
  const id = googleId();
  if (!state.googleReady || !id) return;
  const slot = el('google-btn');
  slot.replaceChildren();
  const width = Math.round(Math.min(400, Math.max(200, slot.parentElement?.clientWidth || 360)));
  id.renderButton(slot, { type: 'standard', theme: 'outline', size: 'large', text: 'continue_with', shape: 'rectangular', logo_alignment: 'left', width });
}

async function onGoogleCredential(response: { credential?: string }): Promise<void> {
  if (!response.credential) {
    notice('error', 'Google sign-in was cancelled. Try again.');
    return;
  }
  setCardBusy(true);
  try {
    const r = await api.post<{ user: User; isNewUser: boolean }>('/auth/google', { credential: response.credential });
    onAuthenticated(r.user, r.isNewUser ? 'Account created with Google.' : 'Signed in with Google.');
  } catch (err) {
    handleError(err);
  } finally {
    setCardBusy(false);
  }
}

async function initGoogle(): Promise<void> {
  if (!state.config.googleClientId) {
    showGoogleFallback("Google sign-in isn't set up on this server yet.");
    return;
  }
  try {
    await loadGoogleScript();
    const id = googleId();
    if (!id) throw new Error('Google client unavailable');
    id.initialize({
      client_id: state.config.googleClientId,
      callback: (r: { credential?: string }) => void onGoogleCredential(r),
      ux_mode: 'popup',
      auto_select: false,
      cancel_on_tap_outside: true,
    });
    state.googleReady = true;
    if (currentView === 'auth') renderGoogleButton();
  } catch {
    showGoogleFallback("Couldn't load Google sign-in. Check your connection and refresh.");
  }

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => currentView === 'auth' && renderGoogleButton(), 200);
  });
}

// ---------------------------------------------------------------------------------------------
// Guest, account, sign out
// ---------------------------------------------------------------------------------------------
function initAccountActions(): void {
  el<HTMLButtonElement>('guest-btn').addEventListener('click', () =>
    withLoading(el<HTMLButtonElement>('guest-btn'), async () => {
      try {
        const r = await api.post<{ user: User }>('/auth/guest');
        onAuthenticated(r.user, `Welcome, ${r.user.username}. You're signed in as a guest.`);
      } catch (err) {
        handleError(err);
      }
    }),
  );

  el('upgrade-btn').addEventListener('click', () => {
    state.upgrading = true;
    showAuth('signup');
  });

  el<HTMLButtonElement>('logout-btn').addEventListener('click', () =>
    withLoading(el<HTMLButtonElement>('logout-btn'), async () => {
      try {
        await api.post('/auth/logout');
        googleId()?.disableAutoSelect();
        state.user = null;
        state.upgrading = false;
        showAuth('signin');
        notice('info', 'You\'re signed out.');
      } catch (err) {
        handleError(err);
      }
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------------------------
async function boot(): Promise<void> {
  initAuthView();
  initForms();
  initOtpView();
  initResetResend();
  initAccountActions();

  const [config, me] = await Promise.allSettled([
    api.get<AppConfig>('/config'),
    api.get<{ user: User }>('/auth/me'),
  ]);
  if (config.status === 'fulfilled') state.config = config.value;

  if (me.status === 'fulfilled') {
    state.user = me.value.user;
    renderAccount(me.value.user);
    show('account');
  } else {
    showAuth('signin');
    if (me.reason instanceof ApiError && me.reason.code === 'network') notice('error', me.reason.message);
  }
  void initGoogle();
}

void boot();
