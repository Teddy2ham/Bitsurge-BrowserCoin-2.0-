import { loadServerLists } from '../net/servers.js';
import type { State } from '../chain/state.js';
import { getPendingFees, getPendingShards, getPendingSurge } from '../chain/state.js';
import type { KeyPair } from '../crypto/keys.js';
import { signEmailAuth } from './emailAuth.js';
import { preferredPoolId, poolDisplayName } from './pools.js';

const PREFS_KEY = 'bitsurge:notify-prefs';

export interface NotifyEventPrefs {
  wins: boolean;
  pending: boolean;
  unlocks: boolean;
  rotations: boolean;
}

export interface NotifyPrefs {
  push: boolean;
  email: string;
  events: NotifyEventPrefs;
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = {
  push: false,
  email: '',
  events: { wins: true, pending: true, unlocks: true, rotations: true },
};

export function loadNotifyPrefs(): NotifyPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_NOTIFY_PREFS, events: { ...DEFAULT_NOTIFY_PREFS.events } };
    const parsed = JSON.parse(raw) as Partial<NotifyPrefs>;
    return {
      push: parsed.push === true,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      events: {
        wins: parsed.events?.wins !== false,
        pending: parsed.events?.pending !== false,
        unlocks: parsed.events?.unlocks !== false,
        rotations: parsed.events?.rotations !== false,
      },
    };
  } catch {
    return { ...DEFAULT_NOTIFY_PREFS, events: { ...DEFAULT_NOTIFY_PREFS.events } };
  }
}

export function saveNotifyPrefs(prefs: NotifyPrefs): void {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

export async function requestPushPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.requestPermission();
}

export function showPush(title: string, body: string): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body, icon: '/bitsurge/app-icon.png' });
  } catch {
    // Some browsers require a service worker for Notification; ignore if blocked.
  }
}

function apiBase(): string {
  return loadServerLists().api[0] ?? 'http://localhost:9000';
}

export async function fetchEmailSubscription(wallet: KeyPair): Promise<{ subscribed: boolean } | null> {
  try {
    const auth = signEmailAuth(wallet, { action: 'lookup' });
    const res = await fetch(`${apiBase()}/notifications/email/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(auth),
    });
    if (!res.ok) return null;
    const data = await res.json() as { subscription?: { subscribed?: boolean } | null };
    return data.subscription?.subscribed ? { subscribed: true } : null;
  } catch {
    return null;
  }
}

export async function saveEmailSubscription(
  wallet: KeyPair,
  email: string,
  events: NotifyEventPrefs,
): Promise<string | null> {
  try {
    const auth = signEmailAuth(wallet, { action: 'subscribe', email });
    const res = await fetch(`${apiBase()}/notifications/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, events, ...auth }),
    });
    const data = await res.json() as { error?: string };
    if (!res.ok) return data.error ?? 'could not save email preferences';
    return null;
  } catch {
    return 'notification server is unreachable';
  }
}

export async function removeEmailSubscription(wallet: KeyPair): Promise<string | null> {
  try {
    const auth = signEmailAuth(wallet, { action: 'unsubscribe' });
    const res = await fetch(`${apiBase()}/notifications/email`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(auth),
    });
    const data = await res.json() as { error?: string };
    if (!res.ok) return data.error ?? 'could not remove email preferences';
    return null;
  } catch {
    return 'notification server is unreachable';
  }
}

export interface NotifySnapshot {
  height: number;
  pendingSurge: bigint;
  pendingShards: bigint;
  pendingFees: bigint;
  validatorIds: string[];
  preferredPool: 1 | 2;
  lastWinHeight: number;
}

export function snapshotForNotify(state: State, address: string, timestamp: number, height: number): NotifySnapshot {
  const wins = state.chat.filter((m) => m.kind === 'notification' && m.from === address);
  return {
    height,
    pendingSurge: getPendingSurge(state, address),
    pendingShards: getPendingShards(state, address),
    pendingFees: getPendingFees(state, address),
    validatorIds: state.validators.filter((v) => v.owner === address).map((v) => v.id),
    preferredPool: preferredPoolId(timestamp),
    lastWinHeight: wins.reduce((m, w) => Math.max(m, w.height), 0),
  };
}

export function detectNotifyEvents(
  prev: NotifySnapshot | null,
  next: NotifySnapshot,
  prefs: NotifyPrefs,
): Array<{ title: string; body: string }> {
  if (!prev || next.height <= prev.height) return [];
  const out: Array<{ title: string; body: string }> = [];
  if (prefs.events.wins && next.lastWinHeight > prev.lastWinHeight) {
    out.push({
      title: 'BitSurge block reward',
      body: `You won a block reward at height ${next.lastWinHeight}. Claim it from the dashboard.`,
    });
  }
  if (prefs.events.pending) {
    if (next.pendingSurge > prev.pendingSurge || next.pendingShards > prev.pendingShards) {
      out.push({
        title: 'Pending mining rewards',
        body: 'New BitSurge or BitShards rewards are waiting to be claimed.',
      });
    }
    if (next.pendingFees > prev.pendingFees) {
      out.push({
        title: 'Pending validator fees',
        body: 'New validator fees are waiting on the Validator page.',
      });
    }
  }
  if (prefs.events.unlocks) {
    const unlocked = prev.validatorIds.filter((id) => !next.validatorIds.includes(id));
    if (unlocked.length > 0) {
      out.push({
        title: 'Validator unlock',
        body: 'Locked BitSurge principal has returned to your wallet.',
      });
    }
  }
  if (prefs.events.rotations && next.preferredPool !== prev.preferredPool) {
    out.push({
      title: 'Preferred pool rotation',
      body: `${poolDisplayName(next.preferredPool)} is now the Preferred Pool with a 0.25% fee.`,
    });
  }
  return out;
}
