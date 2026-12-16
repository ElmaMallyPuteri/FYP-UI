// UI tests: the real index.html + the real compiled frontend code, run in jsdom against the
// real Express server and PostgreSQL. (jsdom has no layout engine, so visual design isn't covered here.)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://authapp:authapp_pw@localhost:5432/authdb_test';
process.env.OTP_SECRET = 'test-secret-'.padEnd(48, 'x');
process.env.APP_URL = 'http://localhost:3000';
process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';

let db: typeof import('../src/db');
let mailer: typeof import('../src/mailer');
let server: import('node:http').Server;
let base = '';
let bundle = '';
let html = '';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PASSWORD = 'Sup3rSecret';

interface Page {
  win: any;
  doc: Document;
  jar: { cookie: string };
  googleCallback: ((r: { credential: string }) => void) | null;
  advanceClock(ms: number): void;
}

async function openPage(jar: { cookie: string } = { cookie: '' }): Promise<Page> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(html, { url: `${base}/`, runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window as any;
  const page: Page = { win, doc: win.document, jar, googleCallback: null, advanceClock: () => undefined };

  // fetch with a cookie jar (jsdom has no fetch)
  win.fetch = async (url: string, init: RequestInit = {}) => {
    const res = await fetch(new URL(url, base), {
      ...init,
      headers: { ...(init.headers as Record<string, string>), origin: base, ...(jar.cookie ? { cookie: jar.cookie } : {}) },
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const [name, ...rest] = pair!.split('=');
      if (name === 'sid') jar.cookie = rest.join('') ? pair! : '';
    }
    return res;
  };

  // Fake clock so the 60s resend timer can be fast-forwarded.
  let offset = 0;
  const realNow = win.Date.now.bind(win.Date);
  win.Date.now = () => realNow() + offset;
  page.advanceClock = (ms) => { offset += ms; };

  // Stand-in for Google Identity Services: capture the callback, draw a button.
  win.google = {
    accounts: {
      id: {
        initialize: (cfg: any) => { page.googleCallback = cfg.callback; },
        renderButton: (slot: HTMLElement, opts: any) => {
          const b = win.document.createElement('div');
          b.className = 'fake-google';
          b.textContent = `Continue with Google (${opts.text}, ${opts.width}px)`;
          slot.appendChild(b);
        },
        disableAutoSelect: () => undefined,
      },
    },
  };
  const origAppend = win.document.head.appendChild.bind(win.document.head);
  win.document.head.appendChild = (node: any) => {
    if (node.tagName === 'SCRIPT' && String(node.src).includes('accounts.google.com')) {
      setTimeout(() => node.onload?.(), 0);
      return node;
    }
    return origAppend(node);
  };

  win.eval(bundle);
  return page;
}

// ---- DOM helpers ---------------------------------------------------------------------------
const view = (p: Page) => ([...p.doc.querySelectorAll<HTMLElement>('[data-view]')].find((s) => !s.hidden)?.dataset.view ?? 'none');
const text = (p: Page, id: string) => p.doc.getElementById(id)!.textContent!.trim();
const visible = (p: Page, id: string) => !p.doc.getElementById(id)!.hidden;
const input = (p: Page, id: string) => p.doc.getElementById(id) as HTMLInputElement;

function type(p: Page, id: string, value: string) {
  const i = input(p, id);
  i.value = value;
  i.dispatchEvent(new p.win.Event('input', { bubbles: true }));
}
const click = (p: Page, id: string) => p.doc.getElementById(id)!.dispatchEvent(new p.win.MouseEvent('click', { bubbles: true, cancelable: true }));
const submit = (p: Page, formId: string) => (p.doc.getElementById(formId) as HTMLFormElement).requestSubmit();

async function waitFor<T>(p: Page, fn: () => T, what: string, timeout = 4000): Promise<NonNullable<T>> {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < timeout) {
    try { const v = fn(); if (v) return v as NonNullable<T>; } catch (e) { last = e; }
    await sleep(15);
  }
  const n = p.doc.getElementById('notice')!;
  throw new Error(`Timed out waiting for ${what}. view=${view(p)} notice="${n.hidden ? '' : n.textContent}" ${last ?? ''}`);
}
const waitView = (p: Page, name: string) => waitFor(p, () => view(p) === name, `view "${name}"`);

function typeCode(p: Page, code: string) {
  [...code].forEach((digit, i) => {
    const box = p.doc.querySelectorAll<HTMLInputElement>('#otp-boxes input')[i]!;
    box.value = digit;
    box.dispatchEvent(new p.win.Event('input', { bubbles: true }));
  });
}
function pasteCode(p: Page, code: string) {
  const first = p.doc.querySelector<HTMLInputElement>('#otp-boxes input')!;
  const ev = new p.win.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { getData: () => code } });
  first.dispatchEvent(ev);
}
const boxValues = (p: Page) => [...p.doc.querySelectorAll<HTMLInputElement>('#otp-boxes input')].map((b) => b.value).join('');
const lastCode = (email: string) => {
  const mail = [...mailer.outbox].reverse().find((m) => m.to === email);
  assert.ok(mail, `no mail for ${email}`);
  return mail.text.match(/\b(\d{6})\b/)![1]!;
};
const wrong = (c: string) => (c === '000000' ? '111111' : '000000');

async function uiSignup(p: Page, email: string, username: string, password = PASSWORD) {
  click(p, 'tab-signup');
  type(p, 'su-email', email);
  type(p, 'su-username', username);
  type(p, 'su-password', password);
  submit(p, 'signup-form');
  await waitView(p, 'otp');
}

before(async () => {
  db = await import('../src/db');
  mailer = await import('../src/mailer');
  const { migrate } = await import('../src/migrate');
  const { createApp } = await import('../src/app');
  const esbuild = await import('esbuild');
  bundle = (await esbuild.build({
    entryPoints: [path.resolve(__dirname, '../public/src/app.ts')],
    bundle: true, format: 'iife', target: 'es2020', write: false,
  })).outputFiles[0]!.text;
  html = readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8');
  await migrate();
  server = createApp({
    googleVerifier: async (credential) => JSON.parse(credential.slice('fake-google-token:'.length)),
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await db.pool.query('truncate users, sessions, otp_codes cascade');
  mailer.outbox.length = 0;
});
after(async () => { server.close(); await db.pool.end(); });

describe('auth screen', () => {
  it('shows tabs, Google button, guest button; the server serves the page and script', async () => {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Sign in, or look around first/);
    const p = await openPage();
    await waitView(p, 'auth');
    assert.equal(p.doc.getElementById('tab-signin')!.getAttribute('aria-selected'), 'true');
    assert.ok(visible(p, 'signin-form') && !visible(p, 'signup-form'));
    await waitFor(p, () => p.doc.querySelector('.fake-google'), 'Google button');
    assert.match(p.doc.querySelector('.fake-google')!.textContent!, /continue_with/);
    assert.ok(visible(p, 'guest-btn'));
    assert.equal(text(p, 'guest-btn'), 'Continue as guest');
    assert.ok(!visible(p, 'google-fallback'));
  });

  it('validates on the client with clear messages, and toggles password visibility', async () => {
    const p = await openPage();
    await waitView(p, 'auth');
    submit(p, 'signin-form');
    await waitFor(p, () => visible(p, 'si-email-error'), 'email error');
    assert.equal(text(p, 'si-email-error'), 'Enter your email address.');
    assert.equal(text(p, 'si-password-error'), 'Enter your password.');
    assert.equal(input(p, 'si-email').getAttribute('aria-invalid'), 'true');

    click(p, 'tab-signup');
    type(p, 'su-email', 'not-an-email');
    type(p, 'su-username', 'a!');
    type(p, 'su-password', 'abc');
    submit(p, 'signup-form');
    await waitFor(p, () => visible(p, 'su-password-error'), 'signup errors');
    assert.equal(text(p, 'su-email-error'), 'Enter a valid email address.');
    assert.equal(text(p, 'su-username-error'), 'Use 3–20 letters, numbers or underscores.');
    assert.equal(text(p, 'su-password-error'), 'Use at least 8 characters.');

    type(p, 'su-password', 'abcdefg1');
    assert.equal(p.doc.querySelectorAll('#pw-rules li.is-met').length, 3);
    type(p, 'su-password', 'abcdefgh');
    assert.equal(p.doc.querySelectorAll('#pw-rules li.is-met').length, 2);

    const toggle = p.doc.querySelector<HTMLElement>('[data-toggle="su-password"]')!;
    assert.equal(input(p, 'su-password').type, 'password');
    toggle.click();
    assert.equal(input(p, 'su-password').type, 'text');
    assert.equal(toggle.getAttribute('aria-label'), 'Hide password');
    toggle.click();
    assert.equal(input(p, 'su-password').type, 'password');
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 0);
  });
});

describe('sign up with OTP (UI)', () => {
  it('wrong code → error; correct code (pasted) → account; session survives a reload; sign out/in works', async () => {
    const jar = { cookie: '' };
    const p = await openPage(jar);
    await waitView(p, 'auth');
    await uiSignup(p, 'chelsea@example.com', 'chelsea_1');

    assert.equal(text(p, 'otp-email'), 'chelsea@example.com');
    assert.doesNotMatch(p.doc.body.textContent!, new RegExp(lastCode('chelsea@example.com')), 'code must never be in the DOM');
    assert.ok(input(p, 'otp-resend').disabled, 'resend starts on cooldown');
    assert.match(text(p, 'otp-timer'), /another in \d+s/);
    assert.match(text(p, 'otp-expiry'), /expires in 10:0\d|expires in 9:5\d/);

    const real = lastCode('chelsea@example.com');
    typeCode(p, wrong(real));
    await waitFor(p, () => visible(p, 'otp-error'), 'otp error');
    assert.match(text(p, 'otp-error'), /isn't right\. 4 attempts left\./);
    assert.equal(boxValues(p), '', 'boxes cleared after a wrong code');
    assert.equal(view(p), 'otp');

    pasteCode(p, real);
    await waitView(p, 'account');
    assert.equal(text(p, 'acct-username'), 'chelsea_1');
    assert.equal(text(p, 'acct-email'), 'chelsea@example.com');
    assert.equal(text(p, 'acct-badge'), 'Registered');
    assert.ok(!visible(p, 'acct-guest-note'));
    assert.match(text(p, 'notice'), /Account created/);

    // reload: cookie jar is the "browser"
    const p2 = await openPage(jar);
    await waitView(p2, 'account');
    assert.equal(text(p2, 'acct-username'), 'chelsea_1');

    click(p2, 'logout-btn');
    await waitView(p2, 'auth');
    assert.match(text(p2, 'notice'), /signed out/);
    const p3 = await openPage(jar);
    await waitView(p3, 'auth');

    type(p3, 'si-email', 'chelsea@example.com');
    type(p3, 'si-password', 'WrongPass1');
    submit(p3, 'signin-form');
    await waitFor(p3, () => !p3.doc.getElementById('notice')!.hidden, 'login error');
    assert.equal(text(p3, 'notice'), 'Incorrect email or password.');
    type(p3, 'si-password', PASSWORD);
    submit(p3, 'signin-form');
    await waitView(p3, 'account');
    assert.equal(text(p3, 'acct-name'), 'chelsea_1');
  });

  it('expired code shows a clear message; after the cooldown the resend works and the new code signs you up', async () => {
    const p = await openPage();
    await waitView(p, 'auth');
    await uiSignup(p, 'a@example.com', 'alice_1');
    const oldCode = lastCode('a@example.com');
    await db.pool.query("update otp_codes set expires_at = now() - interval '1 second'");

    typeCode(p, oldCode);
    await waitFor(p, () => visible(p, 'otp-error'), 'expired error');
    assert.equal(text(p, 'otp-error'), 'That code has expired. Request a new one.');
    assert.match(text(p, 'otp-expiry'), /has expired/);

    assert.ok(input(p, 'otp-resend').disabled, 'cooldown still running');
    await db.pool.query("update otp_codes set created_at = created_at - interval '2 minutes'");
    p.advanceClock(61_000);
    await waitFor(p, () => !input(p, 'otp-resend').disabled, 'resend enabled after cooldown');
    click(p, 'otp-resend');
    await waitFor(p, () => mailer.outbox.length === 2 && /new code/.test(text(p, 'notice')), 'new code sent');
    assert.ok(input(p, 'otp-resend').disabled, 'cooldown restarts');
    assert.ok(!visible(p, 'otp-error'));

    typeCode(p, lastCode('a@example.com'));
    await waitView(p, 'account');
  });

  it('shows server-side duplicate errors on the right field', async () => {
    const first = await openPage();
    await waitView(first, 'auth');
    await uiSignup(first, 'a@example.com', 'alice_1');
    typeCode(first, lastCode('a@example.com'));
    await waitView(first, 'account');

    const p = await openPage();
    await waitView(p, 'auth');
    click(p, 'tab-signup');
    type(p, 'su-email', 'A@example.com');
    type(p, 'su-username', 'someone_else');
    type(p, 'su-password', PASSWORD);
    submit(p, 'signup-form');
    await waitFor(p, () => visible(p, 'su-email-error'), 'duplicate email');
    assert.match(text(p, 'su-email-error'), /already exists/);
    assert.equal(view(p), 'auth');

    type(p, 'su-email', 'b@example.com');
    type(p, 'su-username', 'ALICE_1');
    submit(p, 'signup-form');
    await waitFor(p, () => visible(p, 'su-username-error'), 'duplicate username');
    assert.match(text(p, 'su-username-error'), /taken/);
  });
});

describe('email-code sign in and password reset (UI)', () => {
  it('signs in with an emailed code', async () => {
    const setup = await openPage();
    await waitView(setup, 'auth');
    await uiSignup(setup, 'a@example.com', 'alice_1');
    typeCode(setup, lastCode('a@example.com'));
    await waitView(setup, 'account');

    const p = await openPage();
    await waitView(p, 'auth');
    type(p, 'si-email', 'a@example.com');
    click(p, 'code-link');
    assert.equal(view(p), 'code');
    assert.equal(input(p, 'cd-email').value, 'a@example.com', 'email carried over');
    submit(p, 'code-form');
    await waitView(p, 'otp');
    typeCode(p, lastCode('a@example.com'));
    await waitView(p, 'account');
    assert.equal(text(p, 'acct-username'), 'alice_1');
  });

  it('forgot password → code + new password → sign in with it', async () => {
    const setup = await openPage();
    await waitView(setup, 'auth');
    await uiSignup(setup, 'a@example.com', 'alice_1');
    typeCode(setup, lastCode('a@example.com'));
    await waitView(setup, 'account');
    mailer.outbox.length = 0;

    const p = await openPage();
    await waitView(p, 'auth');
    click(p, 'forgot-link');
    assert.equal(view(p), 'forgot');
    type(p, 'fg-email', 'a@example.com');
    submit(p, 'forgot-form');
    await waitView(p, 'reset');
    assert.equal(text(p, 'reset-email'), 'a@example.com');

    type(p, 'rs-code', wrong(lastCode('a@example.com')));
    type(p, 'rs-password', 'NewPassw0rd');
    submit(p, 'reset-form');
    await waitFor(p, () => visible(p, 'rs-code-error'), 'bad reset code error');
    assert.match(text(p, 'rs-code-error'), /isn't right/);

    type(p, 'rs-code', lastCode('a@example.com'));
    submit(p, 'reset-form');
    await waitView(p, 'auth');
    assert.match(text(p, 'notice'), /Password updated/);
    assert.equal(input(p, 'si-email').value, 'a@example.com');

    type(p, 'si-password', 'NewPassw0rd');
    submit(p, 'signin-form');
    await waitView(p, 'account');
  });
});

describe('Google (UI)', () => {
  it('signs in with the credential Google returns and creates the account', async () => {
    const p = await openPage();
    await waitView(p, 'auth');
    await waitFor(p, () => p.googleCallback, 'Google initialised');
    p.googleCallback!({ credential: `fake-google-token:${JSON.stringify({ sub: 'g1', email: 'gina@gmail.com', emailVerified: true, name: 'Gina Lee' })}` });
    await waitView(p, 'account');
    assert.equal(text(p, 'acct-name'), 'Gina Lee');
    assert.equal(text(p, 'acct-email'), 'gina@gmail.com');
    assert.match(text(p, 'notice'), /Account created with Google/);
  });

  it('shows an error when Google verification fails, and stays on the sign-in screen', async () => {
    const p = await openPage();
    await waitView(p, 'auth');
    await waitFor(p, () => p.googleCallback, 'Google initialised');
    p.googleCallback!({ credential: `fake-google-token:${JSON.stringify({ sub: 'g1', email: 'x@gmail.com', emailVerified: false, name: 'X' })}` });
    await waitFor(p, () => !p.doc.getElementById('notice')!.hidden, 'error notice');
    assert.match(text(p, 'notice'), /isn't verified/);
    assert.equal(view(p), 'auth');
    assert.ok(!p.doc.getElementById('card')!.classList.contains('is-busy'), 'busy state cleared');
  });
});

describe('guest (UI)', () => {
  it('guest sign-in shows a Guest badge and username; upgrading keeps the same account', async () => {
    const jar = { cookie: '' };
    const p = await openPage(jar);
    await waitView(p, 'auth');
    click(p, 'guest-btn');
    await waitView(p, 'account');
    const guestName = text(p, 'acct-username');
    assert.match(guestName, /^Guest_\d{5}$/);
    assert.equal(text(p, 'acct-badge'), 'Guest');
    assert.equal(text(p, 'acct-email'), 'Not set');
    assert.ok(visible(p, 'acct-guest-note'));
    assert.equal(text(p, 'logout-btn'), 'End guest session');
    const guestRow = (await db.pool.query('select id from users')).rows[0];

    // guest persists across reload
    const reloaded = await openPage(jar);
    await waitView(reloaded, 'account');
    assert.equal(text(reloaded, 'acct-username'), guestName);

    click(reloaded, 'upgrade-btn');
    assert.equal(view(reloaded), 'auth');
    assert.ok(visible(reloaded, 'signup-form'));
    assert.ok(visible(reloaded, 'upgrade-banner'));
    assert.ok(!visible(reloaded, 'guest-btn'), 'no guest option while upgrading');

    await uiSignup(reloaded, 'gus@example.com', 'gus_real');
    typeCode(reloaded, lastCode('gus@example.com'));
    await waitView(reloaded, 'account');
    assert.equal(text(reloaded, 'acct-badge'), 'Registered');
    assert.equal(text(reloaded, 'acct-username'), 'gus_real');
    assert.ok(!visible(reloaded, 'acct-guest-note'));
    const rows = (await db.pool.query('select id, is_guest from users')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, guestRow.id, 'same user row: progress is preserved');
    assert.equal(rows[0].is_guest, false);
  });
});
