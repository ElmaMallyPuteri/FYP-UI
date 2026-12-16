# Auth system: email + OTP, Google, guest

Sign in / sign up with **email OTP verification**, **Continue with Google**, and **Continue as guest**
(with in-place upgrade to a permanent account).

- **Backend:** Node 20+, Express, TypeScript, **PostgreSQL** (`pg`)
- **Frontend:** plain HTML + CSS + TypeScript (no framework, no bundler; compiled with `tsc`)
- **Email:** any SMTP provider (nodemailer)
- **Google:** Google Identity Services; the ID token is verified **on the server**

## 1. Quick start

The database is a shared **Supabase** PostgreSQL project: `DATABASE_URL=postgresql://postgres.wzuphgmhmbwcvlmekrmv:fypproject12345!@aws-1-eu-west-1.pooler.supabase.com:5432/postgres`

In your `.env`, set `DATABASE_URL` to the **Session pooler** connection string (ask a team member; never commit it).

```bash
npm install

cp .env.example .env        # then fill it in (see below)
npm run dev                 # builds the client, runs migrations, starts http://localhost:3000
```

The schema is created automatically on start (`db/schema.sql`, idempotent). You can also run `npm run migrate`.

### Required configuration (`.env`)

| Variable | What it is |
|---|---|
| `DATABASE_URL` | Supabase PostgreSQL connection string (Session pooler) |
| `OTP_SECRET` | 32+ char secret used to HMAC OTP codes. `openssl rand -hex 32` |
| `APP_URL` | The exact URL you open in the browser (used for the CSRF origin check) |
| `SMTP_HOST` `SMTP_PORT` `SMTP_SECURE` `SMTP_USER` `SMTP_PASS` `MAIL_FROM` | Email delivery. **Required in production**; the server refuses to start without `SMTP_HOST`. |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID. Without it the Google button is shown disabled. |
| `TRUST_PROXY` | Number of reverse-proxy hops (e.g. `1` on Render/Fly/Heroku) |

**Development without SMTP:** if `SMTP_HOST` is empty and `NODE_ENV` isn't `production`, the email body is
printed to the **server console** (never sent to the browser) so you can still test locally.

### Email delivery (pick any SMTP provider)

| Provider | `SMTP_HOST` | Port | `SMTP_USER` / `SMTP_PASS` |
|---|---|---|---|
| Resend | `smtp.resend.com` | 465 (`SMTP_SECURE=true`) | `resend` / your API key |
| Brevo | `smtp-relay.brevo.com` | 587 | login / SMTP key |
| Mailgun | `smtp.mailgun.org` | 587 | postmaster user / password |
| Amazon SES | `email-smtp.<region>.amazonaws.com` | 587 | SES SMTP credentials |
| Gmail (testing only) | `smtp.gmail.com` | 587 | address / [app password](https://myaccount.google.com/apppasswords) |
| Mailtrap (dev inbox) | `sandbox.smtp.mailtrap.io` | 587 | from Mailtrap |

For production deliverability, use a verified sending domain (SPF/DKIM) and set `MAIL_FROM` to an address on it.

### Google sign-in setup

1. [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services → OAuth consent screen**: configure it (External is fine; add test users while in "Testing").
2. **Credentials → Create credentials → OAuth client ID → Web application.**
3. Under **Authorized JavaScript origins** add `http://localhost:3000` and your production origin (e.g. `https://app.example.com`).
   No redirect URI is needed for this flow.
4. Copy the **Client ID** into `GOOGLE_CLIENT_ID`. The client ID is public, so no client secret is used.

## 2. Production

```bash
npm ci
npm run build
npm run migrate:prod
NODE_ENV=production npm start      # serve behind HTTPS; set TRUST_PROXY if behind a proxy
```

In production the session cookie is `Secure` and named `__Host-sid`, so it requires HTTPS.

## 3. Tests

```bash
createdb -O authapp authdb_test        # once
npm test                               # or TEST_DATABASE_URL=postgres://... npm test
```

43 tests run against a real PostgreSQL database. Only email delivery and Google's token check are replaced.

- **API** (`tests/auth.test.ts`): validation, sign up + OTP, incorrect OTP, expired OTP, resend + cooldown, hourly cap,
  5-attempt lockout (including parallel brute force), duplicate prevention, password login + lockout, email-code login,
  password reset, Google (new user / link existing email / failures), guest creation + unique names under concurrency,
  guest upgrade (email and Google), CSRF/origin checks, security headers.
- **UI** (`tests/ui.test.ts`): the real `index.html` and frontend code in jsdom against the live server: client validation,
  OTP entry (typing and pasting), resend timer, error messages, session persistence across reload, Google callback,
  guest badge and upgrade flow.

jsdom has no layout engine and there's no real Google popup in CI, so check the visual design and the live Google
button yourself once `GOOGLE_CLIENT_ID` is set.

## 4. How it works

### Flows

| Flow | Steps |
|---|---|
| **Sign up** | `POST /signup` validates, rejects duplicates, hashes the password, stores a pending registration with the OTP, emails the code → `POST /signup/verify` checks the code and **only then** creates the user and a session. |
| **Sign in** | `POST /login` (email + password), or **email code**: `POST /login/code` → `POST /login/code/verify`. |
| **Forgot password** | `POST /password/forgot` → `POST /password/reset` (code + new password). All existing sessions are revoked. |
| **Google** | Browser gets an ID token from Google → `POST /google` verifies signature, audience and expiry. Existing Google user → log in. Same verified email as an existing account → **link** (no duplicate). Otherwise create. |
| **Guest** | `POST /guest` creates a `Guest_#####` user (retries on collision, widens to 6 then 8 digits if needed) with a `gst_…` guest id and a 7-day session. |
| **Guest → account** | While signed in as a guest, sign up (OTP) or use Google. The **same `users` row is updated in place**, so its `id` and any data keyed to it carry over. |

All routes are under `/api/auth`. Errors look like `{ "error": { "code", "message", ... } }`.

### Security decisions

- **Passwords:** scrypt (N=2¹⁵, r=8, p=3) with a per-password salt; verified in constant time. Unknown emails still do a dummy hash so timing doesn't reveal accounts.
- **OTP:** 6 digits from `crypto.randomInt`, stored only as an HMAC (keyed with `OTP_SECRET`, bound to email + purpose). 10-minute expiry, single use, **5 wrong guesses kill the code** (counted atomically under a row lock), **60 s resend cooldown** and **5 codes/hour** per email, enforced in the database. Codes never appear in any HTTP response.
- **Sessions:** random 256-bit token in an `HttpOnly`, `SameSite=Lax` (and `Secure` in production) cookie. Only its SHA-256 is stored, so a database leak can't be replayed. Logout deletes the row, so a copied cookie stops working. The token is rotated on every login (no fixation).
- **CSRF:** SameSite cookies, JSON-only bodies, and an `Origin` / `Sec-Fetch-Site` check on every state-changing request.
- **Brute force:** per-IP rate limits (`express-rate-limit`), per-account lockout (5 failures → 15 min; email-code sign-in still works), per-code attempt limits.
- **Enumeration:** password login, email-code login and password reset give identical responses for unknown emails. Sign-up necessarily says an email is taken.
- **Headers:** Helmet with a strict CSP (only Google's sign-in script, Google Fonts and your own origin). The frontend uses no inline scripts or styles.
- **Secrets:** all via environment variables. The only value sent to the browser is the public Google client ID.

### Project layout

```
db/schema.sql            users, sessions, otp_codes
src/config.ts            environment + limits (OTP length/TTL/cooldown, lockout, session lifetimes)
src/routes/auth.ts       all auth endpoints
src/services/            users, sessions, otp
src/middleware.ts        session loading, CSRF guard, validation, rate limits, error handler
public/index.html        all screens (sign in/up, OTP, forgot/reset, account)
public/styles.css        design tokens at the top: change them to match your theme
public/src/*.ts          frontend logic (compiled to public/js/)
tests/                   API + UI tests
```

## 5. Integrating with your app

- **Protect your routes** with the session the middleware already loads: `req.user` is set when the cookie is valid, and
  `req.user.is_guest` tells you what kind of account it is. Always check on the server.
- **Key your own data on `users.id`.** Guest upgrades keep the same id, so nothing needs migrating.
- **Theme:** edit the `:root` tokens in `public/styles.css` (colors, radii, fonts) and replace the "Your app" mark and
  headline in `public/index.html`. If you have a design system, map its tokens onto those variables.
- **After sign-in:** the account screen is a placeholder. Redirect to your app from `onAuthenticated()` in `public/src/app.ts`.

## 6. Known limits

- Rate-limit counters are in memory. Behind several instances, give `express-rate-limit` a shared store (e.g. Redis).
  The OTP and lockout limits live in PostgreSQL and already work across instances.
- Signing in to an *existing* account while a guest does not merge guest data into it (the sign-in screen says so).
- Guests inactive for 30 days (and never upgraded) are deleted by the cleanup job in `src/server.ts` (runs every 10 minutes).
