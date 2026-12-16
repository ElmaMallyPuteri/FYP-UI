-- Idempotent schema. Run with: npm run migrate

create table if not exists users (
  id                 uuid primary key default gen_random_uuid(),
  email              text,
  username           text not null,
  display_name       text,
  password_hash      text,
  google_sub         text,
  is_guest           boolean not null default false,
  guest_id           text,            -- stable identifier for guest accounts (kept after upgrade)
  email_verified_at  timestamptz,
  failed_login_count integer not null default 0,
  locked_until       timestamptz,
  created_at         timestamptz not null default now(),
  upgraded_at        timestamptz,
  last_seen_at       timestamptz not null default now(),
  constraint users_guest_or_email check (is_guest or email is not null)
);

create unique index if not exists users_email_key      on users (lower(email)) where email is not null;
create unique index if not exists users_username_key   on users (lower(username));
create unique index if not exists users_google_sub_key on users (google_sub) where google_sub is not null;
create unique index if not exists users_guest_id_key   on users (guest_id) where guest_id is not null;
create index if not exists users_guest_cleanup_idx     on users (last_seen_at) where is_guest;

-- Only a SHA-256 hash of the session token is stored; the raw token lives in an httpOnly cookie.
create table if not exists sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users(id) on delete cascade,
  token_hash   text not null unique,
  user_agent   text,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at   timestamptz not null
);
create index if not exists sessions_user_idx    on sessions (user_id);
create index if not exists sessions_expires_idx on sessions (expires_at);

-- One-time codes. Only an HMAC of the code is stored, never the code itself.
-- `payload` holds the pending registration (username + password hash) for purpose = 'signup'.
create table if not exists otp_codes (
  id          uuid primary key default gen_random_uuid(),
  email       text not null,
  purpose     text not null check (purpose in ('signup', 'login', 'reset')),
  code_hash   text not null,
  payload     jsonb,
  attempts    integer not null default 0,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists otp_codes_lookup_idx on otp_codes (email, purpose, created_at desc);
