import type { ResolvedConfig } from '../config.js';
import { MetaError } from '../errors.js';

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface SendEmailResult {
  queued: boolean;
  logged?: boolean;
  id?: string | null;
}

async function sendViaResend(params: {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
}): Promise<SendEmailResult> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: params.from,
      to: [params.to],
      subject: params.subject,
      html: params.html,
      text: params.text,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string; error?: { message?: string } };
  if (!res.ok) {
    const msg = json?.message || json?.error?.message || `Resend HTTP ${res.status}`;
    throw new MetaError(502, 'EMAIL_SEND_FAILED', msg);
  }
  return { queued: true, id: json?.id ?? null };
}

export async function sendMagicLinkEmail(
  config: ResolvedConfig,
  params: { to: string; code: string; token?: string; verifyUrl: string },
): Promise<SendEmailResult> {
  const safeApp = escapeHtml(config.appName);
  const safeCode = escapeHtml(params.code);
  const safeUrl = escapeHtml(params.verifyUrl);
  const subject = `Your ${config.appName} sign-in code: ${params.code}`;

  if (!config.resendApiKey) {
    if (config.devAuthLog) {
      if (!config.quiet) {
        console.log(
          `[meta-game:${config.appId}][DEV_AUTH_LOG] magic-link to=${params.to} code=${params.code} url=${params.verifyUrl}`,
        );
      }
      config.onDevAuthEmail?.({
        kind: 'magic_link',
        to: params.to,
        subject,
        code: params.code,
        token: params.token,
        url: params.verifyUrl,
      });
      return { queued: false, logged: true };
    }
    if (!config.quiet) {
      console.error(
        `[meta-game:${config.appId}] RESEND_API_KEY is not set and DEV_AUTH_LOG is disabled — sign-in email not sent.`,
      );
    }
    return { queued: false, logged: false };
  }

  return sendViaResend({
    apiKey: config.resendApiKey,
    from: config.resendFromEmail,
    to: params.to,
    subject,
    html:
      `<p>Your ${safeApp} sign-in code is:</p>` +
      `<p style="font-size:28px;letter-spacing:0.25em;font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${safeCode}</p>` +
      `<p>Enter this code in the app, or <a href="${safeUrl}">open this link</a> to fill it automatically.</p>` +
      `<p>This code expires in 15 minutes. If you did not request it, you can ignore this email.</p>`,
    text:
      `Your ${config.appName} sign-in code is: ${params.code}\n\n` +
      `Enter it in the app, or open this link:\n${params.verifyUrl}\n\n` +
      `This code expires in 15 minutes.`,
  });
}

export async function sendLobbyInviteEmail(
  config: ResolvedConfig,
  params: { to: string; fromUsername: string; lobbyCode: string; joinUrl: string },
): Promise<SendEmailResult> {
  const safeApp = escapeHtml(config.appName);
  const safeFrom = escapeHtml(params.fromUsername);
  const safeCode = escapeHtml(params.lobbyCode);
  const safeUrl = escapeHtml(params.joinUrl);
  const subject = `${params.fromUsername} invited you to play ${config.appName}`;

  if (!config.resendApiKey) {
    if (config.devAuthLog) {
      if (!config.quiet) {
        console.log(
          `[meta-game:${config.appId}][DEV_AUTH_LOG] lobby-invite to=${params.to} from=${params.fromUsername} code=${params.lobbyCode} url=${params.joinUrl}`,
        );
      }
      config.onDevAuthEmail?.({
        kind: 'lobby_invite',
        to: params.to,
        subject,
        code: params.lobbyCode,
        url: params.joinUrl,
      });
      return { queued: false, logged: true };
    }
    return { queued: false, logged: false };
  }

  return sendViaResend({
    apiKey: config.resendApiKey,
    from: config.resendFromEmail,
    to: params.to,
    subject,
    html:
      `<p><strong>${safeFrom}</strong> invited you to join a ${safeApp} lobby.</p>` +
      `<p><a href="${safeUrl}">Join Lobby</a> (code: <code>${safeCode}</code>)</p>`,
    text:
      `${params.fromUsername} invited you to join a ${config.appName} lobby.\n\n` +
      `Join here: ${params.joinUrl}\nLobby code: ${params.lobbyCode}`,
  });
}
