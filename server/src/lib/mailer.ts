import nodemailer from 'nodemailer';
import type { AppConfig } from '../config.js';

export interface Mailer {
  enabled: boolean;
  send(to: string, subject: string, text: string): Promise<void>;
}

/** Test hook: captured outgoing mail when no SMTP server is configured in tests. */
export const outbox: { to: string; subject: string; text: string }[] = [];

export function createMailer(config: AppConfig): Mailer {
  if (config.NODE_ENV === 'test') {
    return {
      enabled: true,
      async send(to, subject, text) {
        outbox.push({ to, subject, text });
      },
    };
  }
  if (!config.mailEnabled) {
    return {
      enabled: false,
      async send() {
        throw new Error('Email is not configured');
      },
    };
  }
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT ?? 587,
    secure: config.SMTP_SECURE ?? false,
    auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } : undefined,
  });
  return {
    enabled: true,
    async send(to, subject, text) {
      await transport.sendMail({ from: config.SMTP_FROM, to, subject, text });
    },
  };
}
