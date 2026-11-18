// Sends email through any SMTP service (Brevo for now). Set SMTP_HOST, SMTP_PORT,
// SMTP_USER, SMTP_PASS and MAIL_FROM to send for real. Without them, emails are
// printed to the console instead, so local testing never mails real people. Set
// MAIL_REDIRECT_TO to send every email to one test inbox instead of to buyers.

import nodemailer, { type Transporter } from 'nodemailer';

export type MailAttachment = {
  filename: string;
  content: Buffer;
  contentType: string;
  /** Lets the HTML show this image inline with src="cid:...". */
  cid?: string;
};

export type Mail = {
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: MailAttachment[];
};

let transporter: Transporter | null | undefined;

function getTransporter(): Transporter | null {
  if (transporter !== undefined) return transporter;
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    transporter = null;
    if (process.env.NODE_ENV === 'production') {
      console.warn('[mail] SMTP is not configured, so confirmation emails are not being sent');
    }
    return transporter;
  }
  const port = Number(SMTP_PORT || 587);
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    secure: port === 465, // 587 upgrades to TLS with STARTTLS
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  return transporter;
}

/**
 * A setting without the quote marks people copy from a .env file. Docker's env file keeps
 * them, and Brevo rejects a sender written as "Rhoddo <tickets@rhoddo.com>" with quotes.
 */
function setting(name: string): string | undefined {
  const value = process.env[name]?.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  return value || undefined;
}

export function mailFrom(): string {
  return setting('MAIL_FROM') || 'Rhoddo <tickets@rhoddo.com>';
}

/** Sends one email. Never throws: a mail problem must never affect a booking. */
export async function sendMail(mail: Mail): Promise<boolean> {
  const t = getTransporter();
  if (!t) {
    console.log(
      `[mail] (not sent, SMTP not configured) to ${mail.to}: ${mail.subject}\n` +
        `${mail.text}\n[mail] ${mail.attachments?.length ?? 0} attachment(s)`,
    );
    return false;
  }
  // For testing: every email goes to this one address instead of the real buyer.
  const redirect = process.env.MAIL_REDIRECT_TO?.trim();
  try {
    await t.sendMail({
      from: mailFrom(),
      replyTo: setting('MAIL_REPLY_TO'),
      to: redirect || mail.to,
      subject: redirect ? `[test, for ${mail.to}] ${mail.subject}` : mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: mail.attachments,
    });
    return true;
  } catch (err) {
    console.error('[mail] send failed', mail.to, err instanceof Error ? err.message : err);
    return false;
  }
}
