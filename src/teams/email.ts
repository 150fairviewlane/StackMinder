// Team invite email (through Resend, like the weekly digest). Without an
// email provider the dashboard shows the invite link to send by hand.

import { config } from '../config.js';
import { resendSender } from '../alerts/digest.js';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function inviteEmail(teamName: string, inviter: string | null, url: string) {
  const who = inviter ? `${inviter} invited you` : 'You have been invited';
  const subject = inviter ? `${inviter} invited you to ${teamName} on StackMinder` : `You're invited to ${teamName} on StackMinder`;
  const text = [
    `${who} to join the team "${teamName}" on StackMinder, a shared memory of errors and fixes for AI builders.`,
    '',
    `Accept the invite (sign in with this email address): ${url}`,
    '',
    'The link works for 14 days. If you did not expect this, you can ignore it.',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#F8FAFC;font-family:Inter,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;border:1px solid #E2E8F0">
<tr><td style="padding:24px"><div style="font-size:20px;font-weight:700;margin-bottom:12px">Join ${esc(teamName)} on StackMinder</div>
<p style="margin:0 0 16px;line-height:1.5">${esc(who)} to share a memory of errors and fixes, so every AI tool on the team learns from each fix.</p>
<a href="${esc(url)}" style="display:inline-block;background:#4338CA;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600">Accept the invite</a>
<p style="font-size:12px;color:#64748B;margin:16px 0 0">Sign in with this email address. The link works for 14 days. If you did not expect this, ignore it.</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
}

/** Returns true if an email was sent. NEEDS LIVE CHECK with Resend. */
export async function sendTeamInvite(to: string, teamName: string, inviter: string | null, url: string, fetchImpl?: typeof fetch): Promise<boolean> {
  if (!config.resendApiKey) return false;
  const send = resendSender(config.resendApiKey, fetchImpl);
  await send({ to, ...inviteEmail(teamName, inviter, url) });
  return true;
}
