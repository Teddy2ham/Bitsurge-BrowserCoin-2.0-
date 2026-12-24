import { describe, expect, it } from 'vitest';
import { SURGE } from './tokenomics.js';
import {
  MAX_WALLET_MINING_THREADS,
  STAKE_CAP_REF,
  clampWalletThreads,
  describeBoost,
  effectiveHashrate,
  nextMiningStreak,
  stakeBoostMicro,
  totalMultiplierMicro,
  uptimeBoostMicro,
} from './hashrate.js';
import { distributeBitShards } from './shards.js';
import { SHARD } from './tokenomics.js';

describe('hybrid 3x SPoW hashrate formula', () => {
  it('gives a zero-balance newcomer a 1.0x multiplier', () => {
    const boost = describeBoost(0n, 0);
    expect(boost.stakeBoost).toBe(0n);
    expect(boost.uptimeBoost).toBe(0n);
    expect(boost.multiplier).toBe(1_000_000n);
    expect(effectiveHashrate(100n, 0n, 0)).toBe(100n);
  });

  it('scales stake boost with square root and caps at +1.5x', () => {
    expect(stakeBoostMicro(10n * SURGE)).toBe(474_340n); // 1.5 * sqrt(0.1), integer truncated
    expect(stakeBoostMicro(25n * SURGE)).toBe(750_000n);
    expect(stakeBoostMicro(STAKE_CAP_REF)).toBe(1_500_000n);
    expect(stakeBoostMicro(400n * SURGE)).toBe(1_500_000n);
  });

  it('ramps the uptime boost to +0.5x over 30 days and then caps', () => {
    expect(uptimeBoostMicro(0)).toBe(0n);
    expect(uptimeBoostMicro(15)).toBe(250_000n);
    expect(uptimeBoostMicro(30)).toBe(500_000n);
    expect(uptimeBoostMicro(90)).toBe(500_000n);
  });

  it('hard-caps the total multiplier at 3.0x', () => {
    expect(totalMultiplierMicro(STAKE_CAP_REF, 30)).toBe(3_000_000n);
    expect(totalMultiplierMicro(1_000n * SURGE, 90)).toBe(3_000_000n);
    expect(effectiveHashrate(50n, STAKE_CAP_REF, 30)).toBe(150n);
  });

  it('caps mining threads at 2 per wallet', () => {
    expect(MAX_WALLET_MINING_THREADS).toBe(2);
    expect(clampWalletThreads(8, 16)).toBe(2);
    expect(clampWalletThreads(2, 16)).toBe(2);
    expect(clampWalletThreads(1, 16)).toBe(1);
    expect(clampWalletThreads(4, 1)).toBe(1);
  });

  it('weights BitShards by effective hashrate, not raw Sandglass rate', () => {
    const boosted = effectiveHashrate(100n, STAKE_CAP_REF, 30); // 3.0x → 300
    const plain = effectiveHashrate(100n, 0n, 0); // 1.0x → 100
    const payouts = distributeBitShards(1, [
      { address: 'boosted', hashrate: boosted },
      { address: 'plain', hashrate: plain },
    ]);
    expect(payouts.get('boosted')!).toBeGreaterThan(payouts.get('plain')!);
    expect((payouts.get('boosted') ?? 0n) + (payouts.get('plain') ?? 0n)).toBe(500n * SHARD);
  });

  it('advances a consecutive-day mining streak and resets after a gap', () => {
    const day = 20_000 * 86_400;
    const first = nextMiningStreak(undefined, day);
    expect(first).toEqual({ lastDay: 20_000, streak: 1 });
    const same = nextMiningStreak(first, day + 100);
    expect(same.streak).toBe(1);
    const next = nextMiningStreak(first, day + 86_400);
    expect(next.streak).toBe(2);
    const gap = nextMiningStreak(next, day + 3 * 86_400);
    expect(gap.streak).toBe(1);
  });
});
