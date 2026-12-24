import { describe, expect, it } from 'vitest';
import { GENESIS_TIMESTAMP } from '../chain/genesis.js';
import { INITIAL_BLOCK_REWARD } from './tokenomics.js';
import {
  POOL_FEE_BPS,
  PREFERRED_POOL_FEE_BPS,
  PREFERRED_POOL_FEE_DISCOUNT_PCT,
  PREFERRED_POOL_ROTATION_SECONDS,
} from './tokenomics.js';
import {
  formatFeePct,
  nextPreferredPoolRotation,
  poolFeeAmount,
  poolFeeBps,
  poolMemberReward,
  preferredPoolEpoch,
  preferredPoolId,
  secondsUntilPreferredPoolRotation,
} from './pools.js';

const G = GENESIS_TIMESTAMP;
const WEEK = PREFERRED_POOL_ROTATION_SECONDS;

describe('preferred pool 7-day rotation', () => {
  it('starts with Crypto Crazies (Pool 1) for the first 7 days', () => {
    expect(preferredPoolEpoch(G)).toBe(0);
    expect(preferredPoolId(G)).toBe(1);
    expect(preferredPoolId(G + WEEK - 1)).toBe(1);
    expect(nextPreferredPoolRotation(G)).toBe(G + WEEK);
    expect(secondsUntilPreferredPoolRotation(G)).toBe(WEEK);
  });

  it('rotates to Pool 2 at the 7-day boundary and back to Pool 1 after 14 days', () => {
    expect(preferredPoolId(G + WEEK)).toBe(2);
    expect(preferredPoolEpoch(G + WEEK)).toBe(1);
    expect(preferredPoolId(G + 2 * WEEK - 1)).toBe(2);
    expect(preferredPoolId(G + 2 * WEEK)).toBe(1);
    expect(nextPreferredPoolRotation(G + WEEK)).toBe(G + 2 * WEEK);
  });

  it('keeps rotating deterministically from genesis time', () => {
    expect(preferredPoolId(G + 3 * WEEK)).toBe(2);
    expect(preferredPoolId(G + 4 * WEEK)).toBe(1);
    expect(preferredPoolId(G + 5 * WEEK + 123)).toBe(2);
  });
});

describe('preferred pool fee discount', () => {
  it('charges 1% normally and 0.25% for the preferred pool', () => {
    expect(POOL_FEE_BPS).toBe(100);
    expect(PREFERRED_POOL_FEE_DISCOUNT_PCT).toBe(75);
    expect(PREFERRED_POOL_FEE_BPS).toBe(25);
    expect(PREFERRED_POOL_FEE_BPS).toBe(POOL_FEE_BPS * (100 - PREFERRED_POOL_FEE_DISCOUNT_PCT) / 100);

    expect(poolFeeBps(1, G)).toBe(25);
    expect(poolFeeBps(2, G)).toBe(100);
    expect(poolFeeBps(1, G + WEEK)).toBe(100);
    expect(poolFeeBps(2, G + WEEK)).toBe(25);
    expect(formatFeePct(PREFERRED_POOL_FEE_BPS)).toBe('0.25%');
    expect(formatFeePct(POOL_FEE_BPS)).toBe('1%');
  });

  it('takes 0.25% of a 5 BitSurge reward for the preferred pool and 1% otherwise', () => {
    const reward = INITIAL_BLOCK_REWARD;
    expect(poolFeeAmount(reward, 1, G)).toBe(reward / 400n); // 0.25%
    expect(poolFeeAmount(reward, 2, G)).toBe(reward / 100n); // 1%
    expect(poolMemberReward(reward, 1, G)).toBe(reward - reward / 400n);
    expect(poolMemberReward(reward, 2, G)).toBe(reward - reward / 100n);
    expect(poolFeeAmount(reward, 1, G + WEEK)).toBe(reward / 100n);
    expect(poolFeeAmount(reward, 2, G + WEEK)).toBe(reward / 400n);
  });
});
