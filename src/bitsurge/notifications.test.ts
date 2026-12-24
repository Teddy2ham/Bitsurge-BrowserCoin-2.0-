import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTIFY_PREFS, detectNotifyEvents, type NotifySnapshot } from './notifications.js';

function snap(partial: Partial<NotifySnapshot> = {}): NotifySnapshot {
  return {
    height: 1,
    pendingSurge: 0n,
    pendingShards: 0n,
    pendingFees: 0n,
    validatorIds: [],
    preferredPool: 1,
    lastWinHeight: 0,
    ...partial,
  };
}

describe('notification event detection', () => {
  it('fires for wins, pending rewards/fees, unlocks, and preferred-pool rotation', () => {
    const prefs = { ...DEFAULT_NOTIFY_PREFS, push: true };
    const prev = snap({ height: 4, validatorIds: ['lock-1'], preferredPool: 1 });
    const next = snap({
      height: 5,
      pendingSurge: 10n,
      pendingFees: 3n,
      validatorIds: [],
      preferredPool: 2,
      lastWinHeight: 5,
    });
    const events = detectNotifyEvents(prev, next, prefs);
    expect(events.map((e) => e.title)).toEqual([
      'BitSurge block reward',
      'Pending mining rewards',
      'Pending validator fees',
      'Validator unlock',
      'Preferred pool rotation',
    ]);
  });

  it('stays quiet when the user opted out of an event type', () => {
    const prefs = {
      ...DEFAULT_NOTIFY_PREFS,
      events: { wins: false, pending: false, unlocks: false, rotations: true },
    };
    const events = detectNotifyEvents(
      snap({ height: 1, preferredPool: 1 }),
      snap({ height: 2, lastWinHeight: 2, pendingSurge: 5n, preferredPool: 2 }),
      prefs,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.title).toBe('Preferred pool rotation');
  });
});
