import type { PoolClient } from 'pg';
import { config } from '../config';
import { pool, tx } from '../db';
import { HttpError } from '../errors';
import { Mail, otpEmail, sendMail } from '../mailer';
import { generateOtp, hashOtp, safeEqualHex } from '../security';

export type OtpPurpose = 'signup' | 'login' | 'reset' | 'email_change' | 'password_change' | 'account_delete';

export interface IssueResult {
  status: 'sent' | 'cooldown' | 'hourly_limit';
  /** Seconds until another code may be requested. */
  resendAfterSec: number;
  expiresInSec: number;
}

const COOLDOWN_SEC = Math.ceil(config.otp.resendCooldownMs / 1000);
const TTL_SEC = Math.ceil(config.otp.ttlMs / 1000);

/**
 * Creates and emails a fresh code, invalidating older ones.
 * Enforces the resend cooldown and an hourly cap in the database, so it can't be bypassed from the client.
 * Pass payload = 'reuse' to carry the pending registration over from the previous code (resend).
 */
export async function issueOtp(
  email: string,
  purpose: OtpPurpose,
  payload: Record<string, unknown> | 'reuse' | null = null,
): Promise<IssueResult> {
  const code = generateOtp();
  const codeHash = hashOtp(email, purpose, code);

  const outcome = await tx(async (c) => {
    // Serialise concurrent requests for the same email + purpose.
    await c.query('select pg_advisory_xact_lock(hashtext($1))', [`otp:${email}:${purpose}`]);

    const { rows: recent } = await c.query<{ created_at: Date; age_ms: number }>(
      `select created_at, extract(epoch from (now() - created_at)) * 1000 as age_ms
         from otp_codes where email = $1 and purpose = $2
          and created_at > now() - interval '1 hour'
        order by created_at desc`,
      [email, purpose],
    );

    if (recent[0] && recent[0].age_ms < config.otp.resendCooldownMs) {
      return {
        status: 'cooldown' as const,
        resendAfterSec: Math.ceil((config.otp.resendCooldownMs - recent[0].age_ms) / 1000),
      };
    }
    if (recent.length >= config.otp.maxPerHour) {
      const oldest = recent[recent.length - 1]!;
      return {
        status: 'hourly_limit' as const,
        resendAfterSec: Math.max(1, Math.ceil((3600 * 1000 - oldest.age_ms) / 1000)),
      };
    }

    let storedPayload: Record<string, unknown> | null = null;
    if (payload === 'reuse') {
      const prev = await c.query<{ payload: Record<string, unknown> | null }>(
        `select payload from otp_codes
          where email = $1 and purpose = $2 and payload is not null and created_at > now() - interval '1 day'
          order by created_at desc limit 1`,
        [email, purpose],
      );
      storedPayload = prev.rows[0]?.payload ?? null;
      if (!storedPayload) {
        throw new HttpError(400, 'signup_expired', 'Your sign-up session expired. Please start again.');
      }
    } else {
      storedPayload = payload;
    }

    await c.query(
      `update otp_codes set consumed_at = now()
        where email = $1 and purpose = $2 and consumed_at is null`,
      [email, purpose],
    );
    const { rows } = await c.query<{ id: string }>(
      `insert into otp_codes (email, purpose, code_hash, payload, expires_at)
       values ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval) returning id`,
      [email, purpose, codeHash, storedPayload, String(config.otp.ttlMs)],
    );
    return { status: 'sent' as const, resendAfterSec: COOLDOWN_SEC, id: rows[0]!.id };
  });

  if (outcome.status !== 'sent') {
    return { status: outcome.status, resendAfterSec: outcome.resendAfterSec, expiresInSec: TTL_SEC };
  }

  const mail: Mail = { to: email, ...otpEmail(purpose, code) };
  try {
    await sendMail(mail);
  } catch (err) {
    console.error('[otp] email delivery failed:', (err as Error).message);
    // Don't make the user wait out a cooldown for an email that never left.
    await pool.query('delete from otp_codes where id = $1', [outcome.id]);
    throw new HttpError(502, 'email_failed', "We couldn't send the email. Please try again in a moment.");
  }
  return { status: 'sent', resendAfterSec: COOLDOWN_SEC, expiresInSec: TTL_SEC };
}

type Failure =
  | { ok: false; code: 'otp_not_found' }
  | { ok: false; code: 'otp_expired' }
  | { ok: false; code: 'otp_locked' }
  | { ok: false; code: 'otp_incorrect'; attemptsLeft: number };

/**
 * Checks a code and, if correct, consumes it and runs `work` in the SAME transaction
 * (so e.g. "create the account" and "use up the code" succeed or fail together).
 * Wrong guesses are counted atomically; after maxAttempts the code is dead.
 */
export async function consumeOtp<T>(
  email: string,
  purpose: OtpPurpose,
  code: string,
  work: (client: PoolClient, payload: Record<string, any> | null) => Promise<T>,
): Promise<T> {
  const result = await tx<{ ok: true; value: T } | Failure>(async (c) => {
    const { rows } = await c.query(
      `select id, code_hash, payload, attempts, expires_at <= now() as expired
         from otp_codes
        where email = $1 and purpose = $2 and consumed_at is null
        order by created_at desc limit 1
        for update`,
      [email, purpose],
    );
    const row = rows[0];
    if (!row) return { ok: false, code: 'otp_not_found' };
    if (row.expired) return { ok: false, code: 'otp_expired' };
    if (row.attempts >= config.otp.maxAttempts) return { ok: false, code: 'otp_locked' };

    if (!safeEqualHex(row.code_hash, hashOtp(email, purpose, code))) {
      const attempts = row.attempts + 1;
      await c.query('update otp_codes set attempts = $2 where id = $1', [row.id, attempts]);
      return attempts >= config.otp.maxAttempts
        ? { ok: false, code: 'otp_locked' }
        : { ok: false, code: 'otp_incorrect', attemptsLeft: config.otp.maxAttempts - attempts };
    }

    await c.query('update otp_codes set consumed_at = now(), payload = null where id = $1', [row.id]);
    return { ok: true, value: await work(c, row.payload) };
  });

  if (result.ok) return result.value;
  switch (result.code) {
    case 'otp_incorrect':
      throw new HttpError(
        400,
        'otp_incorrect',
        `That code isn't right. ${result.attemptsLeft} ${result.attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`,
        { attemptsLeft: result.attemptsLeft },
      );
    case 'otp_expired':
      throw new HttpError(400, 'otp_expired', 'That code has expired. Request a new one.');
    case 'otp_locked':
      throw new HttpError(429, 'otp_locked', 'Too many incorrect attempts. Request a new code.');
    default:
      throw new HttpError(400, 'otp_not_found', 'No active code for this email. Request a new one.');
  }
}
