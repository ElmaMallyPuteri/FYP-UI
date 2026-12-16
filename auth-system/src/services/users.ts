import { randomBytes, randomInt } from 'node:crypto';
import { Queryable, isUniqueViolation, pool } from '../db';
import { HttpError } from '../errors';

export interface UserRow {
  id: string;
  email: string | null;
  username: string;
  display_name: string | null;
  password_hash: string | null;
  google_sub: string | null;
  is_guest: boolean;
  guest_id: string | null;
  email_verified_at: Date | null;
  failed_login_count: number;
  locked_until: Date | null;
  created_at: Date;
  upgraded_at: Date | null;
  last_seen_at: Date;
}

export interface PublicUser {
  id: string;
  username: string;
  email: string | null;
  displayName: string | null;
  isGuest: boolean;
  guestId: string | null;
  hasPassword: boolean;
  createdAt: string;
}

export function toPublic(u: UserRow): PublicUser {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    displayName: u.display_name,
    isGuest: u.is_guest,
    guestId: u.guest_id,
    hasPassword: u.password_hash !== null,
    createdAt: u.created_at.toISOString(),
  };
}

export async function findById(id: string, db: Queryable = pool): Promise<UserRow | null> {
  return (await db.query<UserRow>('select * from users where id = $1', [id])).rows[0] ?? null;
}
export async function findByEmail(email: string, db: Queryable = pool): Promise<UserRow | null> {
  return (await db.query<UserRow>('select * from users where lower(email) = lower($1)', [email])).rows[0] ?? null;
}
export async function findByUsername(username: string, db: Queryable = pool): Promise<UserRow | null> {
  return (await db.query<UserRow>('select * from users where lower(username) = lower($1)', [username])).rows[0] ?? null;
}
export async function findByGoogleSub(sub: string, db: Queryable = pool): Promise<UserRow | null> {
  return (await db.query<UserRow>('select * from users where google_sub = $1', [sub])).rows[0] ?? null;
}

interface NewUser {
  email: string;
  username: string;
  passwordHash?: string | null;
  googleSub?: string | null;
  displayName?: string | null;
}

export async function createRegisteredUser(db: Queryable, u: NewUser): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    `insert into users (email, username, display_name, password_hash, google_sub, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning *`,
    [u.email, u.username, u.displayName ?? null, u.passwordHash ?? null, u.googleSub ?? null],
  );
  return rows[0]!;
}

/**
 * Turns a guest row into a permanent account IN PLACE, so the user id (and everything
 * keyed to it) is preserved. Returns null if the row is no longer a guest.
 */
export async function upgradeGuest(db: Queryable, guestUserId: string, u: NewUser): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(
    `update users
        set email = $2, username = $3, display_name = coalesce($4, display_name),
            password_hash = $5, google_sub = $6,
            is_guest = false, email_verified_at = now(), upgraded_at = now()
      where id = $1 and is_guest = true
      returning *`,
    [guestUserId, u.email, u.username, u.displayName ?? null, u.passwordHash ?? null, u.googleSub ?? null],
  );
  return rows[0] ?? null;
}

export async function linkGoogle(userId: string, sub: string, name: string | null): Promise<UserRow> {
  const { rows } = await pool.query<UserRow>(
    `update users
        set google_sub = $2,
            email_verified_at = coalesce(email_verified_at, now()),
            display_name = coalesce(display_name, $3)
      where id = $1 returning *`,
    [userId, sub, name],
  );
  return rows[0]!;
}

/** Guest usernames are Guest_ plus digits; widen the range if we keep colliding. */
function defaultGuestNumber(attempt: number): number {
  const digits = attempt < 10 ? 5 : attempt < 20 ? 6 : 8;
  return randomInt(10 ** (digits - 1), 10 ** digits);
}

export async function createGuestUser(nextNumber: (attempt: number) => number = defaultGuestNumber): Promise<UserRow> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const username = `Guest_${nextNumber(attempt)}`;
    const guestId = `gst_${randomBytes(9).toString('base64url')}`;
    try {
      const { rows } = await pool.query<UserRow>(
        `insert into users (username, is_guest, guest_id) values ($1, true, $2) returning *`,
        [username, guestId],
      );
      return rows[0]!;
    } catch (err) {
      if (isUniqueViolation(err, 'users_username_key')) continue; // name taken, try another
      throw err;
    }
  }
  throw new HttpError(503, 'guest_unavailable', "We couldn't start a guest session. Please try again.");
}

/** Builds a free username from a display name or email prefix (used for Google sign-up). */
export async function suggestUsername(base: string, attempt: number): Promise<string> {
  let clean = base.normalize('NFKD').replace(/[^A-Za-z0-9_]/g, '').slice(0, 14);
  if (clean.length < 3) clean = 'user';
  if (/^guest_/i.test(clean)) clean = `member_${clean.slice(6)}`.slice(0, 14);
  const candidate = attempt === 0 ? clean : `${clean}${randomInt(10, 10 ** Math.min(3 + attempt, 6))}`;
  return (await findByUsername(candidate)) ? suggestUsername(base, attempt + 1) : candidate;
}

export function conflictFrom(err: unknown): HttpError | null {
  if (isUniqueViolation(err, 'users_email_key')) {
    return new HttpError(409, 'email_taken', 'An account with this email already exists. Try signing in instead.', {
      field: 'email',
    });
  }
  if (isUniqueViolation(err, 'users_username_key')) {
    return new HttpError(409, 'username_taken', 'That username is taken. Choose another one.', { field: 'username' });
  }
  return null;
}
