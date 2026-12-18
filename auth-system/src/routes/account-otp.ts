import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../errors';
import { asyncHandler, emailSendLimiter, otpVerifyLimiter, parse } from '../middleware';
import { hashPassword } from '../security';
import { type IssueResult, consumeOtp, issueOtp } from '../services/otp';
import { endSession } from '../services/sessions';
import { type UserRow, conflictFrom, findByEmail, toPublic } from '../services/users';

const email = z
  .string('Enter your email address.')
  .trim()
  .toLowerCase()
  .max(254, 'That email address is too long.')
  .email('Enter a valid email address.');

const newPassword = z
  .string('Enter a password.')
  .min(8, 'Use at least 8 characters.')
  .max(128, 'Use 128 characters or fewer.')
  .regex(/[A-Za-z]/, 'Include at least one letter.')
  .regex(/\d/, 'Include at least one number.');

const otpCode = z.string('Enter the 6-digit code.').trim().regex(/^\d{6}$/, 'Enter the 6-digit code.');

const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('email'), newEmail: email }),
  z.object({ kind: z.literal('password'), newPassword }),
  z.object({ kind: z.literal('delete') }),
]);

const confirmSchema = z.object({
  kind: z.enum(['email', 'password', 'delete']),
  otp: otpCode,
});

function maskEmail(addr: string): string {
  const [local = '', domain = ''] = addr.split('@');
  if (local.length <= 2) return `${local[0] ?? '*'}***@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(local.length - 2, 5))}@${domain}`;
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

export const accountOtpRouter = Router();

/**
 * POST /api/account/otp/request
 * Body: { kind: 'email', newEmail } | { kind: 'password', newPassword } | { kind: 'delete' }
 */
accountOtpRouter.post(
  '/otp/request',
  emailSendLimiter,
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (!user || user.is_guest || !user.email) {
      throw new HttpError(401, 'unauthenticated', 'Sign in with a registered account to change these settings.');
    }

    const input = parse(requestSchema, req.body);

    if (input.kind === 'email') {
      if (input.newEmail === user.email.toLowerCase()) {
        throw new HttpError(400, 'same_email', 'New email must be different from your current email.', {
          field: 'newEmail',
        });
      }
      if (await findByEmail(input.newEmail)) {
        throw new HttpError(409, 'email_taken', 'An account with this email already exists.', {
          field: 'newEmail',
        });
      }

      const result = await issueOtp(user.email, 'email_change', {
        userId: user.id,
        newEmail: input.newEmail,
      });
      assertSent(result);

      res.status(202).json({
        maskedDestination: maskEmail(user.email),
        expiresInSec: result.expiresInSec,
        resendAfterSec: result.resendAfterSec,
      });
      return;
    }

    if (input.kind === 'password') {
      const passwordHash = await hashPassword(input.newPassword);
      const result = await issueOtp(user.email, 'password_change', {
        userId: user.id,
        passwordHash,
      });
      assertSent(result);

      res.status(202).json({
        maskedDestination: maskEmail(user.email),
        expiresInSec: result.expiresInSec,
        resendAfterSec: result.resendAfterSec,
      });
      return;
    }

    // Delete account: send OTP to the CURRENT verified email.
    const result = await issueOtp(user.email, 'account_delete', {
      userId: user.id,
    });
    assertSent(result);

    res.status(202).json({
      maskedDestination: maskEmail(user.email),
      expiresInSec: result.expiresInSec,
      resendAfterSec: result.resendAfterSec,
    });
  }),
);

/**
 * POST /api/account/otp/confirm
 * Body: { kind: 'email' | 'password' | 'delete', otp: '123456' }
 */
accountOtpRouter.post(
  '/otp/confirm',
  otpVerifyLimiter,
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (!user || user.is_guest || !user.email) {
      throw new HttpError(401, 'unauthenticated', 'Sign in with a registered account to confirm this change.');
    }

    const { kind, otp } = parse(confirmSchema, req.body);

    if (kind === 'email') {
      const updated = await consumeOtp(user.email, 'email_change', otp, async (client, payload) => {
        if (!payload?.userId || payload.userId !== user.id || !payload.newEmail) {
          throw new HttpError(400, 'otp_not_found', 'No active email change request found. Request a new code.');
        }
        try {
          const { rows } = await client.query<UserRow>(
            `update users set email = $2, email_verified_at = now() where id = $1 returning *`,
            [user.id, payload.newEmail as string],
          );
          if (!rows[0]) throw new HttpError(404, 'not_found', 'Account not found.');
          return rows[0];
        } catch (err) {
          throw conflictFrom(err) ?? err;
        }
      });

      res.json({ email: updated.email, user: toPublic(updated) });
      return;
    }

    if (kind === 'password') {
      await consumeOtp(user.email, 'password_change', otp, async (client, payload) => {
        if (!payload?.userId || payload.userId !== user.id || !payload.passwordHash) {
          throw new HttpError(400, 'otp_not_found', 'No active password change request found. Request a new code.');
        }
        const { rows } = await client.query<{ id: string }>(
          `update users set password_hash = $2, failed_login_count = 0, locked_until = null where id = $1 returning id`,
          [user.id, payload.passwordHash as string],
        );
        if (!rows[0]) throw new HttpError(404, 'not_found', 'Account not found.');
      });

      res.json({ ok: true });
      return;
    }

    await consumeOtp(user.email, 'account_delete', otp, async (client, payload) => {
      if (!payload?.userId || payload.userId !== user.id) {
        throw new HttpError(400, 'otp_not_found', 'No active account deletion request found. Request a new code.');
      }
      await client.query('delete from sessions where user_id = $1', [user.id]);
      const { rowCount } = await client.query('delete from users where id = $1', [user.id]);
      if (!rowCount) throw new HttpError(404, 'not_found', 'Account not found.');
    });

    await endSession(req, res);
    res.json({ ok: true, deleted: true });
  }),
);