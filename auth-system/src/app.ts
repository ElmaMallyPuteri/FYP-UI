import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import { config } from './config';
import { GoogleVerifier, createGoogleVerifier } from './google';
import { attachUser, csrfGuard, errorHandler } from './middleware';
import { accountOtpRouter } from './routes/account-otp';
import { createAuthRouter } from './routes/auth';
import { generateReportSummary } from './report-summary';

export interface AppDeps {
  /** Override for tests. Defaults to real Google ID-token verification when GOOGLE_CLIENT_ID is set. */
  googleVerifier?: GoogleVerifier | null;
}

export function createApp(deps: AppDeps = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'", 'https://accounts.google.com/gsi/client'],
          // 'unsafe-inline' is needed so Google's sign-in button can style itself.
          'style-src': [
            "'self'",
            "'unsafe-inline'",
            'https://fonts.googleapis.com',
            'https://accounts.google.com/gsi/style',
          ],
          'font-src': ['https://fonts.gstatic.com'],
          'img-src': ["'self'", 'data:'],
          'connect-src': ["'self'", 'https://accounts.google.com/gsi/'],
          'frame-src': ['https://accounts.google.com/gsi/'],
          'frame-ancestors': ["'none'"],
          'upgrade-insecure-requests': config.isProd ? [] : null,
        },
      },
      // Google's sign-in popup needs to talk back to this window.
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      // Google needs a referrer; it recommends no-referrer-when-downgrade for http://localhost.
      referrerPolicy: {
        policy: config.isProd ? 'strict-origin-when-cross-origin' : 'no-referrer-when-downgrade',
      },
    }),
  );
  app.use(express.json({ limit: '10kb' }));
  app.use(cookieParser());

  const googleVerifier =
    deps.googleVerifier !== undefined
      ? deps.googleVerifier
      : config.googleClientId
        ? createGoogleVerifier(config.googleClientId)
        : null;

  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/config', (_req, res) => {
    res.json({
      googleClientId: googleVerifier ? config.googleClientId : '',
      otpLength: config.otp.length,
    });
  });
  app.use('/api', csrfGuard, attachUser);
  app.use('/api/auth', createAuthRouter(googleVerifier));
  app.use('/api/account', accountOtpRouter);
  app.post('/api/reports/summary', generateReportSummary);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
  });

  app.use(express.static(path.resolve(__dirname, '../public'), { index: 'index.html', maxAge: config.isProd ? '1h' : 0 }));
  app.use(errorHandler);
  return app;
}