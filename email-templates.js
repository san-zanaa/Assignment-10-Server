const BRAND = '#145B36';
const ACCENT = '#B9D96B';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function renderNotificationEmail({ recipientName, title, message, role, frontendUrl }) {
  const name = typeof recipientName === 'string' && recipientName.trim() ? recipientName.trim() : 'there';
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const rolePath = role === 'admin' ? '/admin/notifications' : role === 'operator' ? '/operator/notifications' : '/dashboard/notifications';
  const url = new URL(rolePath, frontendUrl).toString();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title></head><body style="margin:0;background:#f7f3e9;color:#173b2a;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f3e9;padding:24px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fffcf5;border:1px solid #dce7de;border-radius:12px;overflow:hidden"><tr><td style="background:${BRAND};padding:20px 24px;color:#fff"><p style="margin:0;font-size:18px;font-weight:700">EcoCycle</p><p style="margin:5px 0 0;color:${ACCENT};font-size:12px">Smart waste collection &amp; recycling</p></td></tr><tr><td style="padding:28px 24px"><p style="margin:0 0 12px;font-size:15px">Hello ${escapeHtml(name)},</p><h1 style="margin:0 0 14px;font-size:23px;line-height:1.3;color:${BRAND}">${safeTitle}</h1><p style="margin:0;color:#405b48;font-size:16px;line-height:1.65">${safeMessage}</p><p style="margin:24px 0 0"><a href="${escapeHtml(url)}" style="display:inline-block;background:${BRAND};color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px;font-weight:700">View in EcoCycle</a></p></td></tr><tr><td style="border-top:1px solid #dce7de;padding:16px 24px;color:#647567;font-size:12px;line-height:1.5">This is an operational update about your EcoCycle account. Sign in to view the latest details.</td></tr></table></td></tr></table></body></html>`;
  const text = `Hello ${name},\n\n${title}\n\n${message}\n\nView in EcoCycle: ${url}\n\nThis is an operational update about your EcoCycle account.`;
  return { html, text };
}
