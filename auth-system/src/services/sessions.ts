import type { Request, Response } from 'express';
import { config } from '../config';
import { pool } from '../db';
import { hashToken, newSessionToken } from '../security';
import type { UserRow } from './users';

export interface ResolvedSession {
  sessionId: string;
  user: UserRow;
}

async function createSession(userId: string, ttlMs: number, userAgent: string | undefined): Promise<string> {
  const token = newSessionToken();
  await pool.query(
    `insert into sessions (user_id, token_hash, user_agent, expires_at)
     values ($1, $2, $3, now() + ($4 || ' milliseconds')::interval)`,
    [userId, hashToken(token), userAgent?.slice(0, 255) ?? null, String(ttlMs)],
  );
  return token;
}

export async function resolveSession(token: string): Promise<ResolvedSession | null> {
  const { rows } = await pool.query(
    `select s.id as session_id, s.last_used_at, u.*
       from sessions s join users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  const { session_id, last_used_at, ...user } = row;

  // Touch at most every 5 minutes to keep writes cheap.
  if (Date.now() - new Date(last_used_at).getTime() > 5 * 60 * 1000) {
    await pool.query('update sessions set last_used_at = now() where id = $1', [session_id]);
    await pool.query('update users set last_seen_at = now() where id = $1', [user.id]);
  }
  return { sessionId: session_id, user: user as UserRow };
}

export async function revokeSession(token: string): Promise<void> {
  await pool.query('delete from sessions where token_hash = $1', [hashToken(token)]);
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await pool.query('delete from sessions where user_id = $1', [userId]);
}

const cookieBase = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: config.isProd,
  path: '/',
};

/** Replaces any existing session (prevents fixation) and sets a fresh cookie. */
export async function startSession(req: Request, res: Response, user: UserRow): Promise<void> {
  if (req.sessionToken) await revokeSession(req.sessionToken);
  const ttl = user.is_guest ? config.session.guestTtlMs : config.session.registeredTtlMs;
  const token = await createSession(user.id, ttl, req.get('user-agent'));
  res.cookie(config.session.cookieName, token, { ...cookieBase, maxAge: ttl });
  req.sessionToken = token;
  req.user = user;
}

export async function endSession(req: Request, res: Response): Promise<void> {
  if (req.sessionToken) await revokeSession(req.sessionToken);
  res.clearCookie(config.session.cookieName, cookieBase);
}
