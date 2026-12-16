import 'dotenv/config';

const env = process.env.NODE_ENV ?? 'development';
const isProd = env === 'production';
const isTest = env === 'test';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}. See .env.example.`);
  return value;
}

const port = Number(process.env.PORT ?? 3000);

const otpSecret = required('OTP_SECRET');
if (otpSecret.length < 32) {
  throw new Error('OTP_SECRET must be at least 32 characters. Generate one with: openssl rand -hex 32');
}

const smtpHost = process.env.SMTP_HOST ?? '';
if (isProd && !smtpHost) {
  throw new Error('SMTP_HOST is required in production so verification emails can be delivered.');
}

const appUrl = (process.env.APP_URL ?? `http://localhost:${port}`).replace(/\/$/, '');

export const config = {
  env,
  isProd,
  isTest,
  port,
  appUrl,
  appOrigin: new URL(appUrl).origin,
  databaseUrl: required('DATABASE_URL'),
  otpSecret,
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? '',
  trustProxy: Number(process.env.TRUST_PROXY ?? 0),
  smtp: {
    host: smtpHost,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.MAIL_FROM ?? 'Your App <no-reply@example.com>',
  },
  otp: {
    length: 6,
    ttlMs: 10 * 60 * 1000,
    maxAttempts: 5,
    resendCooldownMs: 60 * 1000,
    maxPerHour: 5,
  },
  login: {
    maxFailures: 5,
    lockMs: 15 * 60 * 1000,
  },
  session: {
    cookieName: isProd ? '__Host-sid' : 'sid',
    registeredTtlMs: 30 * 24 * 60 * 60 * 1000,
    guestTtlMs: 7 * 24 * 60 * 60 * 1000,
  },
} as const;
