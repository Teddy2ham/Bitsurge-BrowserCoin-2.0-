import type { KeyPair } from '../crypto/keys.js';
import { signEmailAuth } from './emailAuth.js';
import type { NotifyEventPrefs } from './notifications.js';

const CLIENT_WINDOW_MS = 60_000;
const CLIENT_MAX = 4;
const recent: number[] = [];

export function clientEmailRateLimitOk(now = Date.now()): boolean {
  while (recent.length > 0 && now - recent[0]! > CLIENT_WINDOW_MS) recent.shift();
  if (recent.length >= CLIENT_MAX) return false;
  recent.push(now);
  return true;
}

export function resetClientEmailRateLimit(): void {
  recent.length = 0;
}

export function alertKindForTitle(title: string): 'win' | 'claim' | 'unlock' | null {
  if (title === 'BitSurge block reward') return 'win';
  if (title === 'Pending mining rewards' || title === 'Pending validator fees') return 'claim';
  if (title === 'Validator unlock') return 'unlock';
  return null;
}

export function emailEnabledForKind(kind: 'win' | 'claim' | 'unlock', events: NotifyEventPrefs): boolean {
  if (kind === 'win') return events.wins;
  if (kind === 'claim') return events.pending;
  return events.unlocks;
}

export async function sendAlertEmail(input: {
  wallet: KeyPair;
  email: string;
  kind: 'test' | 'win' | 'claim' | 'unlock';
}): Promise<string | null> {
  if (input.kind !== 'test' && !clientEmailRateLimitOk()) return 'email alerts are rate limited, try again shortly';
  try {
    const auth = signEmailAuth(input.wallet, { action: 'alert', email: input.email, kind: input.kind });
    const res = await fetch('/api/alerts/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: input.email,
        kind: input.kind,
        ...auth,
      }),
    });
    const data = await res.json() as { error?: string };
    if (!res.ok) return data.error ?? 'could not send email alert';
    return null;
  } catch {
    return 'email alert server is unreachable';
  }
}
