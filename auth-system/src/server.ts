import { createApp } from './app';
import { config } from './config';
import { pool } from './db';
import { migrate } from './migrate';

async function cleanup(): Promise<void> {
  try {
    await pool.query('delete from sessions where expires_at < now()');
    await pool.query("delete from otp_codes where created_at < now() - interval '1 day'");
    // Guests nobody has touched for 30 days (and who never upgraded) are removed.
    await pool.query("delete from users where is_guest and last_seen_at < now() - interval '30 days'");
  } catch (err) {
    console.error('[cleanup] failed:', (err as Error).message);
  }
}

async function main(): Promise<void> {
  await migrate();
  const server = createApp().listen(config.port, () => {
    console.log(`Auth server running at ${config.appUrl}  (${config.env})`);
    if (!config.googleClientId) console.log('  Google sign-in: disabled (set GOOGLE_CLIENT_ID to enable)');
    if (!config.smtp.host) console.log('  Email: SMTP_HOST not set; codes are printed to this console in development');
  });

  void cleanup();
  const timer = setInterval(cleanup, 10 * 60 * 1000);
  timer.unref();

  const shutdown = () => {
    clearInterval(timer);
    server.close(() => void pool.end().then(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
