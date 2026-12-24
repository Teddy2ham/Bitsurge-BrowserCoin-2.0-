import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '../crypto/keys.js';
import {
  alertKindForTitle,
  clientEmailRateLimitOk,
  emailEnabledForKind,
  resetClientEmailRateLimit,
  sendAlertEmail,
} from './emailDispatch.js';

afterEach(() => {
  resetClientEmailRateLimit();
  vi.unstubAllGlobals();
});

describe('client email dispatch', () => {
  it('maps notification titles onto email alert kinds', () => {
    expect(alertKindForTitle('BitSurge block reward')).toBe('win');
    expect(alertKindForTitle('Pending mining rewards')).toBe('claim');
    expect(alertKindForTitle('Validator unlock')).toBe('unlock');
    expect(alertKindForTitle('Preferred pool rotation')).toBeNull();
  });

  it('honors the email event toggles', () => {
    const events = { wins: true, pending: false, unlocks: true, rotations: true };
    expect(emailEnabledForKind('win', events)).toBe(true);
    expect(emailEnabledForKind('claim', events)).toBe(false);
    expect(emailEnabledForKind('unlock', events)).toBe(true);
  });

  it('rate limits bursty client sends', () => {
    expect(clientEmailRateLimitOk(1_000)).toBe(true);
    expect(clientEmailRateLimitOk(1_100)).toBe(true);
    expect(clientEmailRateLimitOk(1_200)).toBe(true);
    expect(clientEmailRateLimitOk(1_300)).toBe(true);
    expect(clientEmailRateLimitOk(1_400)).toBe(false);
  });

  it('posts to the alert endpoint and surfaces provider errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Email provider not configured yet' }), { status: 503 })));
    const err = await sendAlertEmail({
      wallet: generateKeyPair(),
      email: 'miner@example.com',
      kind: 'test',
    });
    expect(err).toBe('Email provider not configured yet');
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(body.title).toBeUndefined();
    expect(body.body).toBeUndefined();
  });
});
