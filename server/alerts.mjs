import { verifyWalletAuth } from './walletAuth.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ADDRESS_RE = /^[0-9a-f]{64}$/i;
const KINDS = new Set(['test', 'win', 'claim', 'unlock']);

const ALERT_COPY = {
  test: { title: 'BitSurge test email', body: 'Your BitSurge email alerts are connected.' },
  win: { title: 'BitSurge block reward', body: 'You won a block reward. Claim it from Profile.' },
  claim: { title: 'BitSurge rewards ready', body: 'New BitSurge, BitShards, or validator fees are waiting to be claimed.' },
  unlock: { title: 'Validator unlock', body: 'Locked BitSurge principal has returned to your wallet.' },
};

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_EMAIL = 5;
const MAX_PER_IP = 20;

const hits = new Map();

export function normalizeEmail(email) {
  const trimmed = String(email ?? '').trim().toLowerCase();
  if (trimmed.length < 5 || trimmed.length > 254) return null;
  return EMAIL_RE.test(trimmed) ? trimmed : null;
}

export function normalizeAddress(address) {
  const trimmed = String(address ?? '').trim().toLowerCase();
  return ADDRESS_RE.test(trimmed) ? trimmed : null;
}

export function emailProviderConfigured(env = process.env) {
  return Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);
}

function prune(now) {
  for (const [key, times] of hits) {
    const next = times.filter((t) => now - t < WINDOW_MS);
    if (next.length === 0) hits.delete(key);
    else hits.set(key, next);
  }
}

export function rateLimitOk(key, max, now = Date.now()) {
  prune(now);
  const times = hits.get(key) ?? [];
  if (times.length >= max) return false;
  times.push(now);
  hits.set(key, times);
  return true;
}

export function resetAlertRateLimits() {
  hits.clear();
}

export function renderAlertEmail({ kind, address }) {
  const copy = ALERT_COPY[kind] ?? ALERT_COPY.test;
  const heading = copy.title;
  const body = copy.body;
  const text = [
    heading,
    '',
    body,
    '',
    address ? `Wallet: ${address}` : '',
    'Open BitSurge to review your wallet, mining, and claims.',
  ].filter(Boolean).join('\n');
  const html = `<!doctype html>
<html>
  <body style="margin:0;background:#121212;color:#ffffff;font-family:Lato,Arial,sans-serif;">
    <div style="max-width:560px;margin:0 auto;padding:28px 22px;">
      <div style="font-family:'Bebas Neue',Arial,sans-serif;letter-spacing:0.08em;color:#ef831a;font-size:28px;">BITSURGE</div>
      <h1 style="font-family:'Bebas Neue',Arial,sans-serif;font-weight:400;color:#ffcc80;">${escapeHtml(heading)}</h1>
      <p style="line-height:1.5;color:#f2f2f2;">${escapeHtml(body)}</p>
      ${address ? `<p style="color:#f2a55d;word-break:break-all;">Wallet: ${escapeHtml(address)}</p>` : ''}
      <p style="color:#cfcfcf;">Open BitSurge to review your wallet, mining, and claims.</p>
    </div>
  </body>
</html>`;
  return { subject: heading, text, html };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export async function dispatchAlert(input, opts = {}) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now();
  const ip = opts.ip ?? 'unknown';

  const email = normalizeEmail(input?.email);
  const address = normalizeAddress(input?.address);
  const kind = String(input?.kind ?? '');
  if (!email) return { status: 400, body: { error: 'invalid email' } };
  if (!address) return { status: 400, body: { error: 'invalid wallet address' } };
  if (!KINDS.has(kind)) return { status: 400, body: { error: 'invalid alert kind' } };

  const auth = verifyWalletAuth(input, { action: 'alert', email, kind }, now);
  if (!auth.ok) return { status: 401, body: { error: auth.error } };

  if (!emailProviderConfigured(env)) {
    return { status: 503, body: { error: 'Email provider not configured yet' } };
  }

  if (!rateLimitOk(`ip:${ip}`, MAX_PER_IP, now) || !rateLimitOk(`email:${email}`, MAX_PER_EMAIL, now)) {
    return { status: 429, body: { error: 'rate limit exceeded' } };
  }

  const rendered = renderAlertEmail({ kind, address });

  const res = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [email],
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    }),
  });

  if (!res.ok) {
    return { status: 502, body: { error: 'email provider rejected the message' } };
  }
  return { status: 200, body: { ok: true } };
}
