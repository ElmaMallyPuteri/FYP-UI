import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { ZodTypeAny, z } from 'zod';
import { config } from './config';
import { HttpError } from './errors';
import { resolveSession } from './services/sessions';
import type { UserRow } from './services/users';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserRow;
      sessionToken?: string;
    }
  }
}

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

/** Loads the session from the httpOnly cookie. Authentication is always decided here, on the server. */
export const attachUser = asyncHandler(async (req, _res, next) => {
  const token = req.cookies?.[config.session.cookieName];
  if (typeof token === 'string' && token.length > 20 && token.length < 200) {
    const session = await resolveSession(token);
    if (session) {
      req.user = session.user;
      req.sessionToken = token;
    }
  }
  next();
});

/** CSRF defence on top of SameSite=Lax cookies: JSON only, and the Origin must be ours. */
export const csrfGuard: RequestHandler = (req, _res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();

  const origin = req.get('origin');
  const sameHost = `${req.protocol}://${req.get('host')}`;
  if (origin && origin !== config.appOrigin && origin !== sameHost) {
    throw new HttpError(403, 'bad_origin', 'Request blocked: unexpected origin.');
  }
  if (req.get('sec-fetch-site') === 'cross-site') {
    throw new HttpError(403, 'bad_origin', 'Request blocked: cross-site request.');
  }
  if (!req.is('application/json')) {
    throw new HttpError(415, 'bad_content_type', 'Requests must be sent as JSON.');
  }
  next();
};

export function parse<S extends ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = String(issue.path[0] ?? 'form');
    fields[key] ??= issue.message;
  }
  const first = result.error.issues[0]!;
  throw new HttpError(400, 'validation_error', first.message, { field: String(first.path[0] ?? ''), fields });
}

function limiter(windowMs: number, limit: number): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => config.isTest,
    handler: (_req, res) => {
      res.status(429).json({
        error: { code: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' },
      });
    },
  });
}

/** Per-IP limits. Per-email/per-code limits live in the database (see services/otp.ts). */
export const authLimiter = limiter(15 * 60 * 1000, 60);
export const otpVerifyLimiter = limiter(15 * 60 * 1000, 30);
export const emailSendLimiter = limiter(60 * 60 * 1000, 20);

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'bad_json', message: 'Malformed request.' } });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'too_large', message: 'Request too large.' } });
    return;
  }
  console.error(err);
  res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong on our side. Please try again.' } });
};
