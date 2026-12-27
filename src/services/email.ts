import { getFrontendUrl } from '../config/env.ts';
import { db } from '../models/db.ts';
import type { EmailNotificationDoc, NotificationType } from '../models/types.ts';
import { generateId } from './utils.ts';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isEmailConfigured(): boolean {
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  return Boolean(key && from);
}

function buildEmailHtml(subject: string, body: string, actionUrl?: string): string {
  const safeSubject = escapeHtml(subject);
  const safeBody = escapeHtml(body).replace(/\n/g, '<br/>');
  const buttonHtml = actionUrl
    ? `<p style="margin-top:20px;"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:10px 18px;background:#5B21F6;color:#ffffff;text-decoration:none;border-radius:9999px;font-weight:600;font-size:14px;">Open in PixelMart</a></p>`
    : '';
  return (
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #E3E6F2;border-radius:12px;color:#0A0D14;">` +
    `<p style="font-weight:700;font-size:16px;margin:0 0 12px;color:#5B21F6;">PixelMart</p>` +
    `<h2 style="font-size:18px;margin:0 0 12px;">${safeSubject}</h2>` +
    `<p style="font-size:14px;line-height:1.6;color:#434B61;margin:0;">${safeBody}</p>` +
    buttonHtml +
    `<p style="margin-top:24px;font-size:12px;color:#646D85;border-top:1px solid #E3E6F2;padding-top:12px;">You received this transactional email from PixelMart Marketplace.</p>` +
    `</div>`
  );
}

export async function sendEmailNotification(options: {
  toEmail: string;
  toUserId?: string;
  subject: string;
  body: string;
  category: NotificationType;
  link?: string;
}): Promise<EmailNotificationDoc> {
  const now = new Date().toISOString();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();

  const appUrl = getFrontendUrl();
  const actionUrl =
    options.link && options.link.startsWith('/') && appUrl ? `${appUrl}${options.link}` : undefined;

  if (!apiKey || !from) {
    const entry: EmailNotificationDoc = {
      id: generateId('eml'),
      toEmail: options.toEmail,
      toUserId: options.toUserId,
      subject: options.subject.slice(0, 160),
      category: options.category,
      status: 'skipped_unconfigured',
      provider: 'none',
      error: 'RESEND_API_KEY or EMAIL_FROM is not configured on the server.',
      createdAt: now,
    };
    await db.appendEmailLog(entry);
    return entry;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [options.toEmail],
        subject: options.subject.slice(0, 160),
        text: actionUrl ? `${options.body}\n\nOpen: ${actionUrl}` : options.body,
        html: buildEmailHtml(options.subject, options.body, actionUrl),
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 300);
      const entry: EmailNotificationDoc = {
        id: generateId('eml'),
        toEmail: options.toEmail,
        toUserId: options.toUserId,
        subject: options.subject.slice(0, 160),
        category: options.category,
        status: 'failed',
        provider: 'resend',
        error: `Resend HTTP ${res.status}: ${errText}`,
        createdAt: now,
      };
      await db.appendEmailLog(entry);
      return entry;
    }

    const payload = (await res.json()) as { id?: string };
    const entry: EmailNotificationDoc = {
      id: generateId('eml'),
      toEmail: options.toEmail,
      toUserId: options.toUserId,
      subject: options.subject.slice(0, 160),
      category: options.category,
      status: 'sent',
      provider: 'resend',
      providerMessageId: payload.id,
      createdAt: now,
    };
    await db.appendEmailLog(entry);
    return entry;
  } catch (err) {
    const entry: EmailNotificationDoc = {
      id: generateId('eml'),
      toEmail: options.toEmail,
      toUserId: options.toUserId,
      subject: options.subject.slice(0, 160),
      category: options.category,
      status: 'failed',
      provider: 'resend',
      error: err instanceof Error ? err.message.slice(0, 240) : 'Email delivery error.',
      createdAt: now,
    };
    await db.appendEmailLog(entry);
    return entry;
  }
}
