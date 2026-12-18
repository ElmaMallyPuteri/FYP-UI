import nodemailer, { Transporter } from 'nodemailer';
import { config } from './config';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Test-only capture of outgoing mail (NODE_ENV=test). */
export const outbox: Mail[] = [];

let override: ((mail: Mail) => Promise<void>) | null = null;
export function setMailOverride(fn: ((mail: Mail) => Promise<void>) | null): void {
  override = fn;
}

let transporter: Transporter | null = null;
function getTransporter(): Transporter {
  transporter ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
  return transporter;
}

export async function sendMail(mail: Mail): Promise<void> {
  if (override) return override(mail);

  if (config.isTest) {
    outbox.push(mail);
    return;
  }

const info = await getTransporter().sendMail({ from: config.smtp.from, ...mail });
  console.log('[mailer] sent:', { to: mail.to, subject: mail.subject, messageId: info.messageId, response: info.response });

  await getTransporter().sendMail({ from: config.smtp.from, ...mail });
}

type Purpose = 'signup' | 'login' | 'reset' | 'email_change' | 'password_change' | 'account_delete';

const COPY: Record<Purpose, { subject: string; heading: string; intro: string }> = {
  signup: {
    subject: 'Verify your email',
    heading: 'Verify your email',
    intro: 'Enter this code to finish creating your account.',
  },
  login: {
    subject: 'Your sign-in code',
    heading: 'Your sign-in code',
    intro: 'Enter this code to sign in.',
  },
  reset: {
    subject: 'Reset your password',
    heading: 'Reset your password',
    intro: 'Enter this code to choose a new password.',
  },
  email_change: {
    subject: 'Confirm your email change',
    heading: 'Confirm your email change',
    intro: 'Enter this code to update the email address on your account.',
  },
  password_change: {
    subject: 'Confirm your password change',
    heading: 'Confirm your password change',
    intro: 'Enter this code to update your password.',
  },
  account_delete: {
    subject: 'Confirm account deletion',
    heading: 'Confirm account deletion',
    intro: 'Enter this code to permanently delete your account.',
  },
};

export function otpEmail(purpose: Purpose, code: string): Omit<Mail, 'to'> {
  const minutes = Math.round(config.otp.ttlMs / 60000);
  const c = COPY[purpose];
  const text = [
    c.intro,
    '',
    `    ${code}`,
    '',
    `This code expires in ${minutes} minutes. If you didn't request it, you can ignore this email.`,
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#eef1f6;font-family:Arial,Helvetica,sans-serif;color:#141b34">
<div style="max-width:420px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px">
<h1 style="margin:0 0 8px;font-size:20px">${c.heading}</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.5;color:#4a5170">${c.intro}</p>
<p style="margin:0 0 24px;font-size:34px;letter-spacing:8px;font-weight:700;font-family:'Courier New',monospace">${code}</p>
<p style="margin:0;font-size:13px;line-height:1.5;color:#6b7391">This code expires in ${minutes} minutes. If you didn't request it, you can ignore this email.</p>
</div></body></html>`;
  return { subject: c.subject, text, html };
}
