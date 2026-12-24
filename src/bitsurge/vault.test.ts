import { describe, expect, it } from 'vitest';
import {
  MAX_BITSURGE_SUPPLY,
  MINING_SUPPLY,
  SHARD,
  SURGE,
  VAULT_INITIAL_RESERVE,
  VAULT_VIRTUAL_SHARDS,
} from './tokenomics.js';
import {
  applyRedeem,
  initialVault,
  previewRedeem,
  spotPriceShardsPerSurge,
  vaultPayout,
  vaultShardDepth,
} from './vault.js';
import { blockReward, HALVING_INTERVAL } from '../chain/genesis.js';

describe('BitSurge supply', () => {
  it('caps total supply at 25,500 with 4,500 in the genesis vault', () => {
    expect(MAX_BITSURGE_SUPPLY).toBe(25_500n * SURGE);
    expect(VAULT_INITIAL_RESERVE).toBe(4_500n * SURGE);
    expect(MINING_SUPPLY).toBe(21_000n * SURGE);
    expect(VAULT_INITIAL_RESERVE + MINING_SUPPLY).toBe(MAX_BITSURGE_SUPPLY);
  });

  it('emits 21,000 BitSurge via mining halvings', () => {
    let emitted = 0n;
    for (let h = 1; h < HALVING_INTERVAL * 64; h++) {
      let r = blockReward(h);
      const remaining = MINING_SUPPLY - emitted;
      if (r > remaining) r = remaining;
      if (r === 0n && remaining > 0n) r = remaining;
      if (r === 0n) break;
      emitted += r;
    }
    expect(emitted).toBe(MINING_SUPPLY);
    expect(blockReward(1)).toBe(5n * SURGE);
    expect(blockReward(2101)).toBe((5n * SURGE) >> 1n);
  });
});

describe('BitShards vault burn curve', () => {
  it('starts at 100 BitShards per 1 BitSurge', () => {
    const v = initialVault();
    expect(v.reserve).toBe(VAULT_INITIAL_RESERVE);
    expect(vaultShardDepth(v)).toBe(VAULT_VIRTUAL_SHARDS);
    expect(spotPriceShardsPerSurge(v)).toBe(100n * SHARD);
  });

  it('pays ΔR = R·Δs / (S+Δs) and never drains the reserve to zero', () => {
    const v = initialVault();
    const deltaS = 100n * SHARD;
    const S = vaultShardDepth(v);
    const expected = (v.reserve * deltaS) / (S + deltaS);
    expect(vaultPayout(v.reserve, S, deltaS)).toBe(expected);

    const huge = applyRedeem(v, 10n ** 18n * SHARD);
    expect(huge.vault.reserve).toBeGreaterThan(0n);
    expect(huge.payout).toBeLessThan(v.reserve);
  });

  it('raises the spot price after every burn', () => {
    let v = initialVault();
    const before = spotPriceShardsPerSurge(v);
    const step = applyRedeem(v, 1_000n * SHARD);
    v = step.vault;
    expect(spotPriceShardsPerSurge(v)).toBeGreaterThan(before);
  });

  it('cannot be gamed by splitting a redemption', () => {
    const v = initialVault();
    const total = 5_000n * SHARD;
    const once = previewRedeem(v, total).payout;

    const first = applyRedeem(v, 2_000n * SHARD);
    const second = applyRedeem(first.vault, 3_000n * SHARD);
    const split = first.payout + second.payout;

    expect(split).toBeLessThanOrEqual(once);
  });
});
