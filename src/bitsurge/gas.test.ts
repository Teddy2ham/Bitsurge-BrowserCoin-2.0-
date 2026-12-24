import { describe, expect, it } from 'vitest';
import { BASE_GAS_FEE, MAX_GAS_FEE } from './tokenomics.js';
import { dynamicGasFee, networkUsageBps, splitFee } from './gas.js';

describe('dynamic gas fee', () => {
  it('sits on the base floor when the network is idle', () => {
    const fee = dynamicGasFee({ recentTxCounts: [0, 0, 0], validatorCount: 0 });
    expect(fee).toBe(BASE_GAS_FEE);
  });

  it('rises as recent block utilization rises', () => {
    const idle = dynamicGasFee({ recentTxCounts: [0, 0, 0, 0], validatorCount: 0 });
    const busy = dynamicGasFee({ recentTxCounts: [20, 24, 18, 22], validatorCount: 0 });
    expect(busy).toBeGreaterThan(idle);
    expect(networkUsageBps({ recentTxCounts: [20, 24, 18, 22], validatorCount: 0 })).toBeGreaterThan(
      networkUsageBps({ recentTxCounts: [0, 0, 0, 0], validatorCount: 0 }),
    );
  });

  it('is dampened by a larger active validator set', () => {
    const usage = { recentTxCounts: [30, 30, 30, 30], validatorCount: 0 };
    const few = dynamicGasFee(usage);
    const many = dynamicGasFee({ ...usage, validatorCount: 40 });
    expect(many).toBeLessThan(few);
    expect(many).toBeGreaterThanOrEqual(BASE_GAS_FEE);
  });

  it('never exceeds the configured ceiling', () => {
    const fee = dynamicGasFee({ recentTxCounts: Array(10).fill(500), validatorCount: 0, mempoolSize: 5_000 });
    expect(fee).toBeLessThanOrEqual(MAX_GAS_FEE);
  });
});

describe('3-way fee split', () => {
  it('splits 50% validators / 30% vault / 20% dev and conserves the fee', () => {
    const fee = 1_000_000n;
    const split = splitFee(fee);
    expect(split.vault).toBe(300_000n);
    expect(split.dev).toBe(200_000n);
    expect(split.validators).toBe(500_000n);
    expect(split.validators + split.vault + split.dev).toBe(fee);
  });

  it('assigns rounding dust to validators so the split still sums to the fee', () => {
    const fee = 7n;
    const split = splitFee(fee);
    expect(split.validators + split.vault + split.dev).toBe(fee);
    expect(split.vault).toBe(2n); // 7 * 30 / 100 = 2
    expect(split.dev).toBe(1n); // 7 * 20 / 100 = 1
    expect(split.validators).toBe(4n);
  });
});
