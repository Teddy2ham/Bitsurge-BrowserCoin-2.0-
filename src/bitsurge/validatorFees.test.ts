import { describe, expect, it } from 'vitest';
import { SURGE } from './tokenomics.js';
import {
  allocateValidatorFeePool,
  effectiveValidatorWeight,
  lockMultiplierTenths,
  totalActiveValidatorWeight,
} from './validatorFees.js';

describe('validator lock multipliers', () => {
  it('uses 1.0x / 1.5x / 2.0x for 30 / 60 / 90 day locks', () => {
    expect(lockMultiplierTenths(30)).toBe(10n);
    expect(lockMultiplierTenths(60)).toBe(15n);
    expect(lockMultiplierTenths(90)).toBe(20n);
    expect(effectiveValidatorWeight(10n * SURGE, 30)).toBe(10n * SURGE);
    expect(effectiveValidatorWeight(10n * SURGE, 60)).toBe(15n * SURGE);
    expect(effectiveValidatorWeight(10n * SURGE, 90)).toBe(20n * SURGE);
  });

  it('weights fee shares by lockedAmount * multiplier', () => {
    const validators = [
      { id: 'a', owner: 'alice', amount: 10n * SURGE, days: 30 }, // weight 10
      { id: 'b', owner: 'bob', amount: 10n * SURGE, days: 90 },   // weight 20
    ];
    expect(totalActiveValidatorWeight(validators)).toBe(30n * SURGE);

    const pool = 300n * SURGE;
    const shares = allocateValidatorFeePool(pool, validators);
    expect(shares.get('alice')).toBe(100n * SURGE);
    expect(shares.get('bob')).toBe(200n * SURGE);
    expect((shares.get('alice') ?? 0n) + (shares.get('bob') ?? 0n)).toBe(pool);
  });

  it('gives a 60-day lock 1.5x weight against a 30-day lock', () => {
    const validators = [
      { id: 'a', owner: 'alice', amount: 10n * SURGE, days: 60 }, // weight 15
      { id: 'b', owner: 'bob', amount: 10n * SURGE, days: 30 },   // weight 10
    ];
    expect(totalActiveValidatorWeight(validators)).toBe(25n * SURGE);
    const shares = allocateValidatorFeePool(250n * SURGE, validators);
    expect(shares.get('alice')).toBe(150n * SURGE);
    expect(shares.get('bob')).toBe(100n * SURGE);
  });

  it('aggregates multiple positions owned by the same wallet', () => {
    const shares = allocateValidatorFeePool(100n, [
      { id: '1', owner: 'alice', amount: 10n, days: 30 }, // 10
      { id: '2', owner: 'alice', amount: 10n, days: 60 }, // 15
      { id: '3', owner: 'bob', amount: 10n, days: 30 },   // 10
    ]);
    // Per-position integer division: alice 10/35 + 15/35 of 100 = 28 + 42 = 70; bob gets the dust.
    expect(shares.get('alice')).toBe(70n);
    expect(shares.get('bob')).toBe(30n);
    expect((shares.get('alice') ?? 0n) + (shares.get('bob') ?? 0n)).toBe(100n);
  });
});
