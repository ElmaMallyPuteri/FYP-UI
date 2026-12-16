// Integration tests: real Express app + real PostgreSQL. Only email delivery and Google's
// token verification are replaced (there is no SMTP server or Google in CI).
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://authapp:authapp_pw@localhost:5432/authdb_test';
process.env.OTP_SECRET = 'test-secret-'.padEnd(48, 'x');
process.env.APP_URL = 'http://localhost:3000';
process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';

type Db = typeof import('../src/db');
type Mailer = typeof import('../src/mailer');
let db: Db;
let mailer: Mailer;
let users: typeof import('../src/services/users');
let server: import('node:http').Server;
let base = '';

interface GoogleProfile { sub: string; email: string; emailVerified: boolean; name: string | null }
const googleToken = (p: GoogleProfile) => `fake-google-token:${JSON.stringify(p)}`;

class Client {
  cookie = '';
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const [name, ...rest] = pair!.split('=');
      if (name === 'sid') this.cookie = rest.join('') ? pair! : '';
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }
  get = (p: string) => this.req('GET', p);
  post = (p: string, b: unknown = {}) => this.req('POST', p, b);
}

const lastCode = (email: string): string => {
  const mail = [...mailer.outbox].reverse().find((m) => m.to === email);
  assert.ok(mail, `no email sent to ${email}`);
  const m = mail.text.match(/\b(\d{6})\b/);
  assert.ok(m, 'no 6-digit code in email');
  return m[1]!;
};
const wrongCode = (real: string) => (real === '000000' ? '111111' : '000000');
/** Skip the 60s resend cooldown without sleeping. */
const skipCooldown = (email: string) =>
  db.pool.query("update otp_codes set created_at = created_at - interval '2 minutes' where email = $1", [email]);

const PASSWORD = 'Sup3rSecret';
async function registerUser(c: Client, email: string, username: string, password = PASSWORD) {
  const s = await c.post('/api/auth/signup', { email, username, password });
  assert.equal(s.status, 202, JSON.stringify(s.body));
  const v = await c.post('/api/auth/signup/verify', { email, code: lastCode(email) });
  assert.equal(v.status, 201, JSON.stringify(v.body));
  return v.body.user;
}

before(async () => {
  db = await import('../src/db');
  mailer = await import('../src/mailer');
  users = await import('../src/services/users');
  const { migrate } = await import('../src/migrate');
  const { createApp } = await import('../src/app');
  await migrate();
  const app = createApp({
    googleVerifier: async (credential) => {
      if (!credential.startsWith('fake-google-token:')) throw new Error('bad signature');
      return JSON.parse(credential.slice('fake-google-token:'.length));
    },
  });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await db.pool.query('truncate users, sessions, otp_codes cascade');
  mailer.outbox.length = 0;
  mailer.setMailOverride(null);
});

after(async () => {
  server.close();
  await db.pool.end();
});

describe('sign up + email OTP', () => {
  it('validates input before sending anything', async () => {
    const c = new Client();
    const cases: Array<[Record<string, string>, string]> = [
      [{ email: 'nope', username: 'alice_1', password: PASSWORD }, 'email'],
      [{ email: 'a@b.co', username: 'a!', password: PASSWORD }, 'username'],
      [{ email: 'a@b.co', username: 'Guest_123', password: PASSWORD }, 'username'],
      [{ email: 'a@b.co', username: 'alice_1', password: 'short1' }, 'password'],
      [{ email: 'a@b.co', username: 'alice_1', password: 'onlyletters' }, 'password'],
      [{ email: 'a@b.co', username: 'alice_1', password: '12345678' }, 'password'],
    ];
    for (const [body, field] of cases) {
      const r = await c.post('/api/auth/signup', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.field, field);
    }
    assert.equal(mailer.outbox.length, 0);
  });

  it('creates the account only after the correct code; session cookie is httpOnly + SameSite', async () => {
    const c = new Client();
    const s = await c.post('/api/auth/signup', { email: 'Alice@Example.com', username: 'alice_1', password: PASSWORD });
    assert.equal(s.status, 202);
    assert.equal(s.body.email, 'alice@example.com');
    assert.ok(!JSON.stringify(s.body).match(/\b\d{6}\b/), 'response must not contain the code');
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 0, 'no account before verification');

    const code = lastCode('alice@example.com');
    const stored = await db.pool.query('select code_hash from otp_codes');
    assert.notEqual(stored.rows[0].code_hash, code, 'code must not be stored in plaintext');

    const v = await c.req('POST', '/api/auth/signup/verify', { email: 'alice@example.com', code });
    assert.equal(v.status, 201);
    assert.equal(v.body.user.username, 'alice_1');
    assert.equal(v.body.user.isGuest, false);
    assert.equal(v.body.user.password_hash, undefined);
    const setCookie = v.headers.getSetCookie().join(';');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);

    const me = await c.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, 'alice@example.com');

    const row = (await db.pool.query('select password_hash from users')).rows[0];
    assert.match(row.password_hash, /^scrypt\$/);
    assert.ok(!row.password_hash.includes(PASSWORD));

    // Code is single-use.
    const again = await new Client().post('/api/auth/signup/verify', { email: 'alice@example.com', code });
    assert.equal(again.status, 400);
  });

  it('rejects an incorrect OTP with a clear message and attempts left', async () => {
    const c = new Client();
    await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    const r = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: wrongCode(lastCode('a@example.com')) });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'otp_incorrect');
    assert.equal(r.body.error.attemptsLeft, 4);
    assert.match(r.body.error.message, /isn't right/);
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 0);
  });

  it('rejects an expired OTP, then a resend produces a working code', async () => {
    const c = new Client();
    await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    const oldCode = lastCode('a@example.com');
    await db.pool.query("update otp_codes set expires_at = now() - interval '1 second'");

    const expired = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: oldCode });
    assert.equal(expired.status, 400);
    assert.equal(expired.body.error.code, 'otp_expired');

    await skipCooldown('a@example.com');
    const resend = await c.post('/api/auth/signup/resend', { email: 'a@example.com' });
    assert.equal(resend.status, 200);
    assert.equal(mailer.outbox.length, 2);

    const stale = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: oldCode });
    // Old code is invalid now (replaced), unless it happens to equal the new one.
    if (oldCode !== lastCode('a@example.com')) assert.equal(stale.status, 400);

    const ok = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: lastCode('a@example.com') });
    assert.equal(ok.status, 201);
  });

  it('enforces the resend cooldown on the server', async () => {
    const c = new Client();
    await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    const r = await c.post('/api/auth/signup/resend', { email: 'a@example.com' });
    assert.equal(r.status, 429);
    assert.equal(r.body.error.code, 'otp_cooldown');
    assert.ok(r.body.error.retryAfterSec > 0 && r.body.error.retryAfterSec <= 60);
    assert.equal(mailer.outbox.length, 1, 'no second email during cooldown');
  });

  it('caps codes per hour', async () => {
    const c = new Client();
    for (let i = 0; i < 5; i++) {
      const r = i === 0
        ? await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD })
        : await c.post('/api/auth/signup/resend', { email: 'a@example.com' });
      assert.equal(r.status === 202 || r.status === 200, true, `send #${i + 1}: ${JSON.stringify(r.body)}`);
      await skipCooldown('a@example.com');
    }
    const blocked = await c.post('/api/auth/signup/resend', { email: 'a@example.com' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'otp_hourly_limit');
  });

  it('locks a code after 5 wrong guesses, even if the right code is then submitted', async () => {
    const c = new Client();
    await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    const real = lastCode('a@example.com');
    const bad = wrongCode(real);
    for (let i = 0; i < 4; i++) {
      assert.equal((await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: bad })).body.error.code, 'otp_incorrect');
    }
    const fifth = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: bad });
    assert.equal(fifth.body.error.code, 'otp_locked');
    const right = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: real });
    assert.equal(right.status, 429);
    assert.equal(right.body.error.code, 'otp_locked');
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 0);

    await skipCooldown('a@example.com');
    assert.equal((await c.post('/api/auth/signup/resend', { email: 'a@example.com' })).status, 200);
    assert.equal((await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: lastCode('a@example.com') })).status, 201);
  });

  it('survives parallel brute-force attempts (attempts are counted atomically)', async () => {
    const c = new Client();
    await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    const real = lastCode('a@example.com');
    const guesses = Array.from({ length: 20 }, (_, i) => String(i).padStart(6, '0')).filter((g) => g !== real).slice(0, 15);
    await Promise.all(guesses.map((g) => new Client().post('/api/auth/signup/verify', { email: 'a@example.com', code: g })));
    const { attempts } = (await db.pool.query('select attempts from otp_codes')).rows[0];
    assert.equal(attempts, 5, 'only 5 guesses may ever be counted/accepted');
    assert.equal((await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: real })).status, 429);
  });

  it('prevents duplicate registration by email or username (case-insensitive)', async () => {
    await registerUser(new Client(), 'a@example.com', 'alice_1');
    const dupEmail = await new Client().post('/api/auth/signup', { email: 'A@EXAMPLE.com', username: 'other_name', password: PASSWORD });
    assert.equal(dupEmail.status, 409);
    assert.equal(dupEmail.body.error.code, 'email_taken');
    const dupName = await new Client().post('/api/auth/signup', { email: 'b@example.com', username: 'ALICE_1', password: PASSWORD });
    assert.equal(dupName.status, 409);
    assert.equal(dupName.body.error.code, 'username_taken');
  });

  it('does not burn the cooldown when the email provider fails', async () => {
    mailer.setMailOverride(async () => { throw new Error('smtp down'); });
    const c = new Client();
    const fail = await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    assert.equal(fail.status, 502);
    assert.equal(fail.body.error.code, 'email_failed');
    mailer.setMailOverride(null);
    const retry = await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    assert.equal(retry.status, 202);
  });
});

describe('sign in, logout, sessions', () => {
  it('logs in with the right password and rejects the wrong one without revealing which part was wrong', async () => {
    await registerUser(new Client(), 'a@example.com', 'alice_1');
    const c = new Client();
    const bad = await c.post('/api/auth/login', { email: 'a@example.com', password: 'WrongPass1' });
    const ghost = await c.post('/api/auth/login', { email: 'nobody@example.com', password: 'WrongPass1' });
    assert.equal(bad.status, 401);
    assert.deepEqual(bad.body, ghost.body);
    assert.equal((await c.get('/api/auth/me')).status, 401);

    const ok = await c.post('/api/auth/login', { email: 'A@example.com', password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.username, 'alice_1');
    assert.equal((await c.get('/api/auth/me')).status, 200);
  });

  it('logout invalidates the session on the server (a copied cookie stops working)', async () => {
    const c = new Client();
    await registerUser(c, 'a@example.com', 'alice_1');
    const stolen = new Client();
    stolen.cookie = c.cookie;
    assert.equal((await stolen.get('/api/auth/me')).status, 200);
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    assert.equal((await c.get('/api/auth/me')).status, 401);
    assert.equal((await stolen.get('/api/auth/me')).status, 401);
  });

  it('rejects forged or expired session cookies', async () => {
    const c = new Client();
    c.cookie = 'sid=' + 'A'.repeat(43);
    assert.equal((await c.get('/api/auth/me')).status, 401);
    const real = new Client();
    await registerUser(real, 'a@example.com', 'alice_1');
    await db.pool.query("update sessions set expires_at = now() - interval '1 second'");
    assert.equal((await real.get('/api/auth/me')).status, 401);
  });

  it('locks the account for password sign-in after 5 failures; an email code still works', async () => {
    await registerUser(new Client(), 'a@example.com', 'alice_1');
    const c = new Client();
    for (let i = 0; i < 5; i++) {
      assert.equal((await c.post('/api/auth/login', { email: 'a@example.com', password: 'WrongPass1' })).status, 401);
    }
    const locked = await c.post('/api/auth/login', { email: 'a@example.com', password: PASSWORD });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error.code, 'account_locked');

    mailer.outbox.length = 0;
    await c.post('/api/auth/login/code', { email: 'a@example.com' });
    const v = await c.post('/api/auth/login/code/verify', { email: 'a@example.com', code: lastCode('a@example.com') });
    assert.equal(v.status, 200);
  });
});

describe('sign in with emailed code', () => {
  it('works end to end, with clear errors for wrong and expired codes', async () => {
    await registerUser(new Client(), 'a@example.com', 'alice_1');
    mailer.outbox.length = 0;
    const c = new Client();

    const req = await c.post('/api/auth/login/code', { email: 'a@example.com' });
    assert.equal(req.status, 202);
    const code = lastCode('a@example.com');

    const wrong = await c.post('/api/auth/login/code/verify', { email: 'a@example.com', code: wrongCode(code) });
    assert.equal(wrong.body.error.code, 'otp_incorrect');

    await db.pool.query("update otp_codes set expires_at = now() - interval '1 second' where purpose = 'login'");
    const expired = await c.post('/api/auth/login/code/verify', { email: 'a@example.com', code });
    assert.equal(expired.body.error.code, 'otp_expired');

    await skipCooldown('a@example.com');
    await c.post('/api/auth/login/code', { email: 'a@example.com' });
    const ok = await c.post('/api/auth/login/code/verify', { email: 'a@example.com', code: lastCode('a@example.com') });
    assert.equal(ok.status, 200);
    assert.equal((await c.get('/api/auth/me')).body.user.email, 'a@example.com');
  });

  it("answers identically for unknown emails and sends nothing (no account enumeration)", async () => {
    await registerUser(new Client(), 'a@example.com', 'alice_1');
    mailer.outbox.length = 0;
    const known = await new Client().post('/api/auth/login/code', { email: 'a@example.com' });
    const unknown = await new Client().post('/api/auth/login/code', { email: 'ghost@example.com' });
    assert.equal(known.status, unknown.status);
    assert.deepEqual(Object.keys(known.body).sort(), Object.keys(unknown.body).sort());
    assert.equal(mailer.outbox.filter((m) => m.to === 'ghost@example.com').length, 0);
  });
});

describe('forgot / reset password', () => {
  it('resets the password with a code, revokes old sessions, and the new password works', async () => {
    const c = new Client();
    await registerUser(c, 'a@example.com', 'alice_1');
    mailer.outbox.length = 0;

    assert.equal((await new Client().post('/api/auth/password/forgot', { email: 'a@example.com' })).status, 202);
    const code = lastCode('a@example.com');

    const weak = await new Client().post('/api/auth/password/reset', { email: 'a@example.com', code, password: 'weak' });
    assert.equal(weak.status, 400);
    const wrong = await new Client().post('/api/auth/password/reset', { email: 'a@example.com', code: wrongCode(code), password: 'NewPassw0rd' });
    assert.equal(wrong.body.error.code, 'otp_incorrect');

    const done = await new Client().post('/api/auth/password/reset', { email: 'a@example.com', code, password: 'NewPassw0rd' });
    assert.equal(done.status, 200);

    assert.equal((await c.get('/api/auth/me')).status, 401, 'old sessions revoked');
    assert.equal((await new Client().post('/api/auth/login', { email: 'a@example.com', password: PASSWORD })).status, 401);
    assert.equal((await new Client().post('/api/auth/login', { email: 'a@example.com', password: 'NewPassw0rd' })).status, 200);
  });

  it('does not reveal whether an email exists', async () => {
    const r = await new Client().post('/api/auth/password/forgot', { email: 'ghost@example.com' });
    assert.equal(r.status, 202);
    assert.equal(mailer.outbox.length, 0);
  });
});

describe('Google', () => {
  const alice: GoogleProfile = { sub: 'g-111', email: 'alice@gmail.com', emailVerified: true, name: 'Alice Wonder' };

  it('creates an account for a new Google user, then logs the same user in (no duplicate)', async () => {
    const c = new Client();
    const first = await c.post('/api/auth/google', { credential: googleToken(alice) });
    assert.equal(first.status, 201);
    assert.equal(first.body.isNewUser, true);
    assert.equal(first.body.user.email, 'alice@gmail.com');
    assert.equal(first.body.user.displayName, 'Alice Wonder');
    assert.equal(first.body.user.hasPassword, false);
    assert.equal((await c.get('/api/auth/me')).status, 200);

    const again = await new Client().post('/api/auth/google', { credential: googleToken(alice) });
    assert.equal(again.status, 200);
    assert.equal(again.body.isNewUser, false);
    assert.equal(again.body.user.id, first.body.user.id);
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 1);
  });

  it('links Google to an existing email/password account instead of duplicating it', async () => {
    const existing = await registerUser(new Client(), 'alice@gmail.com', 'alice_1');
    const r = await new Client().post('/api/auth/google', { credential: googleToken(alice) });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.id, existing.id);
    assert.equal(r.body.user.username, 'alice_1');
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 1);
    assert.equal((await new Client().post('/api/auth/login', { email: 'alice@gmail.com', password: PASSWORD })).status, 200);
  });

  it('gives Google users unique usernames even when names collide', async () => {
    const a = await new Client().post('/api/auth/google', { credential: googleToken({ ...alice, sub: 'g-1', email: 'a1@gmail.com' }) });
    const b = await new Client().post('/api/auth/google', { credential: googleToken({ ...alice, sub: 'g-2', email: 'a2@gmail.com' }) });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.user.username.toLowerCase(), b.body.user.username.toLowerCase());
  });

  it('handles failures: bad token, unverified email', async () => {
    const bad = await new Client().post('/api/auth/google', { credential: 'x'.repeat(40) });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error.code, 'google_failed');
    const unverified = await new Client().post('/api/auth/google', { credential: googleToken({ ...alice, emailVerified: false }) });
    assert.equal(unverified.status, 401);
    assert.equal(unverified.body.error.code, 'google_unverified');
    assert.equal((await new Client().post('/api/auth/google', {})).status, 400);
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 0);
  });
});

describe('guest access', () => {
  it('creates a guest with a Guest_##### name, a guest id, and a session', async () => {
    const c = new Client();
    const r = await c.post('/api/auth/guest');
    assert.equal(r.status, 201);
    assert.match(r.body.user.username, /^Guest_\d{5}$/);
    assert.match(r.body.user.guestId, /^gst_/);
    assert.equal(r.body.user.isGuest, true);
    assert.equal(r.body.user.email, null);
    const me = await c.get('/api/auth/me');
    assert.equal(me.body.user.id, r.body.user.id);
    const again = await c.post('/api/auth/guest');
    assert.equal(again.body.user.id, r.body.user.id, 'existing session is reused');
  });

  it('never reuses a username: collisions are retried', async () => {
    await db.pool.query("insert into users (username, is_guest, guest_id) values ('Guest_11111', true, 'gst_seed')");
    const seq = [11111, 11111, 22222];
    const g = await users.createGuestUser((attempt) => seq[attempt] ?? 33333);
    assert.equal(g.username, 'Guest_22222');
  });

  it('gives 150 simultaneous guests 150 distinct usernames', async () => {
    const results = await Promise.all(Array.from({ length: 150 }, () => new Client().post('/api/auth/guest')));
    assert.ok(results.every((r) => r.status === 201));
    const names = new Set(results.map((r) => r.body.user.username.toLowerCase()));
    assert.equal(names.size, 150);
  });

  it('upgrades a guest to a permanent account in place (same user id and created_at)', async () => {
    const c = new Client();
    const guest = (await c.post('/api/auth/guest')).body.user;
    const guestToken = c.cookie;

    const s = await c.post('/api/auth/signup', { email: 'a@example.com', username: 'alice_1', password: PASSWORD });
    assert.equal(s.status, 202);
    const v = await c.post('/api/auth/signup/verify', { email: 'a@example.com', code: lastCode('a@example.com') });
    assert.equal(v.status, 201);
    assert.equal(v.body.user.id, guest.id);
    assert.equal(v.body.user.isGuest, false);
    assert.equal(v.body.user.username, 'alice_1');
    assert.equal(v.body.user.guestId, guest.guestId);
    assert.equal(v.body.user.createdAt, guest.createdAt);
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 1);
    assert.notEqual(c.cookie, guestToken, 'session token rotated');
    assert.equal((await c.get('/api/auth/me')).body.user.isGuest, false);
  });

  it('upgrades a guest via Google, keeping the same user id', async () => {
    const c = new Client();
    const guest = (await c.post('/api/auth/guest')).body.user;
    const g = await c.post('/api/auth/google', {
      credential: googleToken({ sub: 'g-9', email: 'new@gmail.com', emailVerified: true, name: 'New Person' }),
    });
    assert.equal(g.status, 201);
    assert.equal(g.body.user.id, guest.id);
    assert.equal(g.body.user.isGuest, false);
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 1);
  });

  it('a guest cannot use someone else’s signup payload to take over an account', async () => {
    const victim = new Client();
    const victimGuest = (await victim.post('/api/auth/guest')).body.user;
    await victim.post('/api/auth/signup', { email: 'v@example.com', username: 'victim_1', password: PASSWORD });
    const code = lastCode('v@example.com');
    // A different browser (no guest session) completes verification: a NEW user is created, the guest row is untouched.
    const other = new Client();
    const r = await other.post('/api/auth/signup/verify', { email: 'v@example.com', code });
    assert.equal(r.status, 201);
    assert.notEqual(r.body.user.id, victimGuest.id);
  });

  it('guest cannot register with the reserved Guest_ prefix', async () => {
    const r = await new Client().post('/api/auth/signup', { email: 'a@example.com', username: 'Guest_48291', password: PASSWORD });
    assert.equal(r.status, 400);
  });
});

describe('request hardening', () => {
  it('blocks cross-origin and non-JSON state-changing requests', async () => {
    const evil = await new Client().req('POST', '/api/auth/guest', {}, { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    const text = await fetch(`${base}/api/auth/guest`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(text.status, 415);
    assert.equal((await db.pool.query('select 1 from users')).rowCount, 0);
  });

  it('allows the app’s own origin', async () => {
    const ok = await new Client().req('POST', '/api/auth/guest', {}, { origin: 'http://localhost:3000' });
    assert.equal(ok.status, 201);
  });

  it('exposes only the public Google client id and no secrets', async () => {
    const cfg = await new Client().get('/api/config');
    assert.equal(cfg.status, 200);
    assert.deepEqual(Object.keys(cfg.body).sort(), ['googleClientId', 'otpLength']);
  });

  it('sets security headers', async () => {
    const res = await fetch(`${base}/api/config`);
    assert.ok(res.headers.get('content-security-policy')?.includes("default-src 'self'"));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});
