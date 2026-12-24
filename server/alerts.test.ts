import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, sign } from '../src/crypto/keys.js';
import { bytesToHex } from '../src/util/binary.js';
import {
  dispatchAlert,
  normalizeEmail,
  renderAlertEmail,
  resetAlertRateLimits,
} from './alerts.mjs';
import { emailAuthMessage } from './walletAuth.mjs';

afterEach(() => {
  resetAlertRateLimits();
});

function signedAlert(kind: string, email = 'miner@example.com', ts = Date.now()) {
  const wallet = generateKeyPair();
  const message = new TextEncoder().encode(emailAuthMessage({
    action: 'alert',
    address: wallet.address,
    email,
    kind,
    ts,
  }));
  return {
    email,
    kind,
    address: wallet.address,
    ts,
    signature: bytesToHex(sign(message, wallet.privateKey)),
  };
}

describe('email alert dispatch', () => {
  it('rejects invalid emails and kinds', async () => {
    expect(normalizeEmail('nope')).toBeNull();
    const badEmail = await dispatchAlert({ email: 'nope', kind: 'test' }, { env: {} });
    expect(badEmail.status).toBe(400);
    const badKind = await dispatchAlert({ ...signedAlert('test'), kind: 'spam' }, { env: {} });
    expect(badKind.status).toBe(400);
  });

  it('rejects unsigned or forged alert requests', async () => {
    const unsigned = await dispatchAlert(
      { email: 'miner@example.com', kind: 'test', address: 'ab'.repeat(32) },
      { env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'BitSurge <alerts@example.com>' } },
    );
    expect(unsigned.status).toBe(401);

    const forged = signedAlert('test');
    forged.signature = 'cd'.repeat(64);
    const rejected = await dispatchAlert(forged, {
      env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'BitSurge <alerts@example.com>' },
    });
    expect(rejected.status).toBe(401);
  });

  it('returns a graceful error when the provider is not configured', async () => {
    const result = await dispatchAlert(signedAlert('test'), { env: {} });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('Email provider not configured yet');
  });

  it('sends through the Resend API when configured and ignores caller-supplied copy', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: 'msg_1' }), { status: 200 }));
    const result = await dispatchAlert(
      { ...signedAlert('win'), title: 'Spam subject', body: 'Click this link' },
      {
        env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'BitSurge <alerts@example.com>' },
        fetchImpl,
      },
    );
    expect(result.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const call = fetchImpl.mock.calls[0] as unknown as [string, { headers: { Authorization: string }; body: string }];
    expect(call[1].headers.Authorization).toBe('Bearer re_test');
    const payload = JSON.parse(call[1].body) as { to: string[]; from: string; html: string; subject: string };
    expect(payload.to).toEqual(['miner@example.com']);
    expect(payload.from).toBe('BitSurge <alerts@example.com>');
    expect(payload.subject).toBe('BitSurge block reward');
    expect(payload.html).toContain('BITSURGE');
    expect(payload.html).not.toContain('Click this link');
  });

  it('rate limits repeated sends to the same email', async () => {
    const env = { RESEND_API_KEY: 're_test', EMAIL_FROM: 'BitSurge <alerts@example.com>' };
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    for (let i = 0; i < 5; i++) {
      const ok = await dispatchAlert(signedAlert('test'), { env, fetchImpl, ip: '1.1.1.1' });
      expect(ok.status).toBe(200);
    }
    const blocked = await dispatchAlert(signedAlert('test'), { env, fetchImpl, ip: '1.1.1.1' });
    expect(blocked.status).toBe(429);
  });

  it('renders a branded text and html template', () => {
    const rendered = renderAlertEmail({
      kind: 'unlock',
      address: 'ab'.repeat(32),
    });
    expect(rendered.subject).toBe('Validator unlock');
    expect(rendered.text).toContain('Locked BitSurge principal');
    expect(rendered.html).toContain('#ef831a');
  });
});
