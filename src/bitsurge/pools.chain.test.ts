import { describe, expect, it } from 'vitest';
import { GENESIS_TIMESTAMP, blockReward } from '../chain/genesis.js';
import { applyBlockTxs, emptyState, getAccount, getPendingSurge } from '../chain/state.js';
import { bytesToHex } from '../util/binary.js';
import { DEV_TREASURY_ADDRESS, PREFERRED_POOL_ROTATION_SECONDS } from './tokenomics.js';
import { poolFeeAmount, poolMemberReward } from './pools.js';

function minerBytes(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill);
}

describe('pool block reward fee', () => {
  it('deducts the preferred 0.25% fee from Pool 1 during the launch week', () => {
    const miner = minerBytes(1);
    const minerHex = bytesToHex(miner);
    const state = emptyState();
    state.pools.set(minerHex, { poolId: 1, joinTime: GENESIS_TIMESTAMP, shares: 1 });

    const ts = GENESIS_TIMESTAMP + 150;
    const err = applyBlockTxs(state, 1, miner, [], {
      scriptsActive: false,
      blockMtp: ts,
      blockTimestamp: ts,
    });
    expect(err).toBeNull();

    const reward = blockReward(1);
    const fee = poolFeeAmount(reward, 1, ts);
    expect(fee).toBe(reward / 400n);
    expect(getPendingSurge(state, minerHex)).toBe(poolMemberReward(reward, 1, ts));
    expect(getAccount(state, DEV_TREASURY_ADDRESS).balance).toBe(fee);
  });

  it('charges Pool 1 the standard 1% after preferred status rotates to Pool 2', () => {
    const miner = minerBytes(2);
    const minerHex = bytesToHex(miner);
    const state = emptyState();
    state.pools.set(minerHex, { poolId: 1, joinTime: GENESIS_TIMESTAMP, shares: 1 });

    const ts = GENESIS_TIMESTAMP + PREFERRED_POOL_ROTATION_SECONDS;
    const err = applyBlockTxs(state, 1, miner, [], {
      scriptsActive: false,
      blockMtp: ts,
      blockTimestamp: ts,
    });
    expect(err).toBeNull();

    const reward = blockReward(1);
    expect(getPendingSurge(state, minerHex)).toBe(reward - reward / 100n);
    expect(getAccount(state, DEV_TREASURY_ADDRESS).balance).toBe(reward / 100n);
  });
});
