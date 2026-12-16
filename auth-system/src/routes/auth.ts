import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { isUniqueViolation, pool } from '../db';
import { HttpError } from '../errors';
import type { GoogleProfile, GoogleVerifier } from '../google';
import {
  asyncHandler,
  authLimiter,
  emailSendLimiter,
  otpVerifyLimiter,
  parse,
} from '../middleware';
import { IssueResult, consumeOtp, issueOtp } from '../services/otp';
import { endSession, revokeAllSessions, startSession } from '../services/sessions';
import {
  UserRow,
  conflictFrom,
  createGuestUser,
  createRegisteredUser,
  findByEmail,
  findByGoogleSub,
  findByUsername,
  linkGoogle,
  suggestUsername,
  toPublic,
  upgradeGuest,
} from '../services/users';
import { getDummyHash, hashPassword, verifyPassword } from '../security';

const email = z
  .string('Enter your email address.')
  .trim()
  .toLowerCase()
  .max(254, 'That email address is too long.')
  .email('Enter a valid email address.');

const username = z
  .string('Choose a username.')
  .trim()
  .regex(/^[A-Za-z0-9_]{3,20}$/, 'Use 3–20 letters, numbers or underscores.')
  .refine((v) => !/^guest_/i.test(v), 'Usernames starting with "Guest_" are reserved.');

const newPassword = z
  .string('Enter a password.')
  .min(8, 'Use at least 8 characters.')
  .max(128, 'Use 128 characters or fewer.')
  .regex(/[A-Za-z]/, 'Include at least one letter.')
  .regex(/\d/, 'Include at least one number.');

const code = z.string('Enter the 6-digit code.').trim().regex(/^\d{6}$/, 'Enter the 6-digit code.');

const signupSchema = z.object({ email, username, password: newPassword });
const loginSchema = z.object({
  email,
  password: z.string('Enter your password.').min(1, 'Enter your password.').max(128),
});
const emailOnly = z.object({ email });
const verifySchema = z.object({ email, code });
const resetSchema = z.object({ email, code, password: newPassword });
const googleSchema = z.object({ credential: z.string().min(20).max(4096) });

function otpBody(email: string, r: IssueResult) {
  return { status: 'otp_required', email, expiresInSec: r.expiresInSec, resendAfterSec: r.resendAfterSec };
}

function assertSent(r: IssueResult): void {
  if (r.status === 'sent') return;
  const message =
    r.status === 'cooldown'
      ? `Please wait ${r.resendAfterSec}s before requesting another code.`
      : 'Too many codes requested. Try again later.';
  throw new HttpError(429, r.status === 'cooldown' ? 'otp_cooldown' : 'otp_hourly_limit', message, {
    retryAfterSec: r.resendAfterSec,
  });
}

/** For flows that must not reveal whether an email has an account (sign-in code, password reset). */
async function issueQuietly(emailAddr: string, purpose: 'login' | 'reset'): Promise<IssueResult> {
  const fallback: IssueResult = {
    status: 'sent',
    resendAfterSec: Math.ceil(config.otp.resendCooldownMs / 1000),
    expiresInSec: Math.ceil(config.otp.ttlMs / 1000),
  };
  if (!(await findByEmail(emailAddr))) return fallback;
  try {
    const r = await issueOtp(emailAddr, purpose);
    return r.status === 'sent' ? r : { ...fallback, resendAfterSec: r.resendAfterSec };
  } catch (err) {
    console.error(`[auth] ${purpose} code not sent:`, (err as Error).message);
    return fallback;
  }
}

export function createAuthRouter(googleVerifier: GoogleVerifier | null): Router {
  const router = Router();

  // ---- Session ---------------------------------------------------------------------------------
  router.get('/me', (req, res) => {
    if (!req.user) throw new HttpError(401, 'unauthenticated', 'You are not signed in.');
    res.json({ user: toPublic(req.user) });
  });

  router.post('/logout', asyncHandler(async (req, res) => {
    await endSession(req, res);
    res.json({ ok: true });
  }));

  // ---- Sign up with email OTP --------------------------------------------------------------------
  router.post('/signup', emailSendLimiter, asyncHandler(async (req, res) => {
    const input = parse(signupSchema, req.body);

    if (await findByEmail(input.email)) {
      throw new HttpError(409, 'email_taken', 'An account with this email already exists. Try signing in instead.', { field: 'email' });
    }
    if (await findByUsername(input.username)) {
      throw new HttpError(409, 'username_taken', 'That username is taken. Choose another one.', { field: 'username' });
    }

    const passwordHash = await hashPassword(input.password);
    const upgradeUserId = req.user?.is_guest ? req.user.id : undefined;
    const result = await issueOtp(input.email, 'signup', { username: input.username, passwordHash, upgradeUserId });
    assertSent(result);
    res.status(202).json(otpBody(input.email, result));
  }));

  router.post('/signup/resend', emailSendLimiter, asyncHandler(async (req, res) => {
    const { email: addr } = parse(emailOnly, req.body);
    if (await findByEmail(addr)) {
      throw new HttpError(409, 'email_taken', 'An account with this email already exists. Try signing in instead.', { field: 'email' });
    }
    const result = await issueOtp(addr, 'signup', 'reuse');
    assertSent(result);
    res.json(otpBody(addr, result));
  }));

  router.post('/signup/verify', otpVerifyLimiter, asyncHandler(async (req, res) => {
    const { email: addr, code: submitted } = parse(verifySchema, req.body);

    const user = await consumeOtp(addr, 'signup', submitted, async (client, payload) => {
      if (!payload?.username || !payload?.passwordHash) {
        throw new HttpError(400, 'signup_expired', 'Your sign-up session expired. Please start again.');
      }
      const details = { email: addr, username: payload.username as string, passwordHash: payload.passwordHash as string };
      try {
        // Guest upgrade: same user row, so existing data and progress carry over.
        if (payload.upgradeUserId && req.user?.id === payload.upgradeUserId) {
          const upgraded = await upgradeGuest(client, payload.upgradeUserId, details);
          if (upgraded) return upgraded;
        }
        return await createRegisteredUser(client, details);
      } catch (err) {
        throw conflictFrom(err) ?? err;
      }
    });

    await startSession(req, res, user);
    res.status(201).json({ user: toPublic(user) });
  }));

  // ---- Sign in ---------------------------------------------------------------------------------
  router.post('/login', authLimiter, asyncHandler(async (req, res) => {
    const { email: addr, password } = parse(loginSchema, req.body);
    const invalid = new HttpError(401, 'invalid_credentials', 'Incorrect email or password.');

    const user = await findByEmail(addr);
    if (!user || !user.password_hash) {
      await verifyPassword(password, await getDummyHash()); // keep timing similar
      throw invalid;
    }

    if (user.locked_until && user.locked_until.getTime() > Date.now()) {
      const minutes = Math.max(1, Math.ceil((user.locked_until.getTime() - Date.now()) / 60000));
      throw new HttpError(
        429,
        'account_locked',
        `Too many failed attempts. Try again in ${minutes} min, or sign in with an email code instead.`,
        { retryAfterSec: minutes * 60 },
      );
    }

    if (!(await verifyPassword(password, user.password_hash))) {
      const { rows } = await pool.query<{ failed_login_count: number }>(
        `update users
            set failed_login_count = failed_login_count + 1,
                locked_until = case when failed_login_count + 1 >= $2
                                    then now() + ($3 || ' milliseconds')::interval else locked_until end
          where id = $1 returning failed_login_count`,
        [user.id, config.login.maxFailures, String(config.login.lockMs)],
      );
      if ((rows[0]?.failed_login_count ?? 0) >= config.login.maxFailures) {
        await pool.query('update users set failed_login_count = 0 where id = $1', [user.id]);
      }
      throw invalid;
    }

    await pool.query('update users set failed_login_count = 0, locked_until = null where id = $1', [user.id]);
    await startSession(req, res, user);
    res.json({ user: toPublic(user) });
  }));

  // ---- Sign in with an emailed code (passwordless) ---------------------------------------------
  router.post('/login/code', emailSendLimiter, asyncHandler(async (req, res) => {
    const { email: addr } = parse(emailOnly, req.body);
    const result = await issueQuietly(addr, 'login');
    res.status(202).json(otpBody(addr, result));
  }));

  router.post('/login/code/verify', otpVerifyLimiter, asyncHandler(async (req, res) => {
    const { email: addr, code: submitted } = parse(verifySchema, req.body);
    const user = await consumeOtp(addr, 'login', submitted, async (client) => {
      const { rows } = await client.query<UserRow>(
        `update users set email_verified_at = coalesce(email_verified_at, now()),
                failed_login_count = 0, locked_until = null
          where lower(email) = lower($1) returning *`,
        [addr],
      );
      if (!rows[0]) throw new HttpError(400, 'otp_not_found', 'No active code for this email. Request a new one.');
      return rows[0];
    });
    await startSession(req, res, user);
    res.json({ user: toPublic(user) });
  }));

  // ---- Forgot / reset password -----------------------------------------------------------------
  router.post('/password/forgot', emailSendLimiter, asyncHandler(async (req, res) => {
    const { email: addr } = parse(emailOnly, req.body);
    const result = await issueQuietly(addr, 'reset');
    res.status(202).json(otpBody(addr, result));
  }));

  router.post('/password/reset', otpVerifyLimiter, asyncHandler(async (req, res) => {
    const { email: addr, code: submitted, password } = parse(resetSchema, req.body);
    const passwordHash = await hashPassword(password);
    await consumeOtp(addr, 'reset', submitted, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `update users set password_hash = $2, failed_login_count = 0, locked_until = null,
                email_verified_at = coalesce(email_verified_at, now())
          where lower(email) = lower($1) returning id`,
        [addr, passwordHash],
      );
      if (!rows[0]) throw new HttpError(400, 'otp_not_found', 'No active code for this email. Request a new one.');
      await client.query('delete from sessions where user_id = $1', [rows[0].id]);
    });
    await endSession(req, res); // the old cookie (if any) is no longer valid anyway
    res.json({ status: 'password_reset' });
  }));

  // ---- Google ----------------------------------------------------------------------------------
  router.post('/google', authLimiter, asyncHandler(async (req, res) => {
    if (!googleVerifier) {
      throw new HttpError(503, 'google_not_configured', "Google sign-in isn't available right now.");
    }
    const { credential } = parse(googleSchema, req.body);

    let profile: GoogleProfile;
    try {
      profile = await googleVerifier(credential);
    } catch (err) {
      console.warn('[auth] Google token rejected:', (err as Error).message);
      throw new HttpError(401, 'google_failed', "We couldn't verify your Google sign-in. Please try again.");
    }
    if (!profile.emailVerified) {
      throw new HttpError(401, 'google_unverified', "That Google account's email isn't verified.");
    }

    const { user, created } = await resolveGoogleUser(profile, req.user);
    await startSession(req, res, user);
    res.status(created ? 201 : 200).json({ user: toPublic(user), isNewUser: created });
  }));

  // ---- Guest -----------------------------------------------------------------------------------
  router.post('/guest', authLimiter, asyncHandler(async (req, res) => {
    if (req.user) {
      res.json({ user: toPublic(req.user) }); // already has a session; keep it
      return;
    }
    const guest = await createGuestUser();
    await startSession(req, res, guest);
    res.status(201).json({ user: toPublic(guest) });
  }));

  return router;
}

async function resolveGoogleUser(
  profile: GoogleProfile,
  current: UserRow | undefined,
): Promise<{ user: UserRow; created: boolean }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const bySub = await findByGoogleSub(profile.sub);
    if (bySub) return { user: bySub, created: false };

    // Same email as an existing account: link instead of creating a duplicate.
    const byEmail = await findByEmail(profile.email);
    if (byEmail) return { user: await linkGoogle(byEmail.id, profile.sub, profile.name), created: false };

    const details = {
      email: profile.email,
      username: await suggestUsername(profile.name ?? profile.email.split('@')[0]!, attempt),
      googleSub: profile.sub,
      displayName: profile.name,
    };
    try {
      if (current?.is_guest) {
        const upgraded = await upgradeGuest(pool, current.id, details);
        if (upgraded) return { user: upgraded, created: true };
      }
      return { user: await createRegisteredUser(pool, details), created: true };
    } catch (err) {
      // Lost a race on username, email or google_sub: loop and re-resolve.
      if (isUniqueViolation(err)) continue;
      throw err;
    }
  }
  throw new HttpError(503, 'google_failed', "We couldn't finish Google sign-in. Please try again.");
}
