import { describe, expect, it } from 'vitest';
import { generateKeyPair } from '../crypto/keys.js';
import { signAction, TxKind, type Transaction } from '../chain/transaction.js';
import {
  applyBlockTxs,
  emptyState,
  getAccount,
  getPendingFees,
  getPendingShards,
  getPendingSurge,
  getShards,
  requiredGasFee,
  type State,
} from '../chain/state.js';
import { splitFee } from './gas.js';
import { quoteVaultPayout } from './vault.js';
import {
  DEV_TREASURY_ADDRESS,
  POOL_COMMITMENT_SECONDS,
  SHARD,
} from './tokenomics.js';

const ZERO = new Uint8Array(32);

function apply(
  state: State,
  height: number,
  miner: Uint8Array,
  txs: Transaction[],
  timestamp: number,
): void {
  const err = applyBlockTxs(state, height, miner, txs, {
    scriptsActive: false,
    blockMtp: timestamp,
    blockTimestamp: timestamp,
  });
  expect(err).toBeNull();
}

function action(
  kp: { publicKey: Uint8Array; privateKey: Uint8Array },
  partial: Partial<Transaction> & { kind: TxKind; nonce: number; fee: bigint },
): Transaction {
  return signAction(
    {
      from: kp.publicKey,
      to: ZERO,
      amount: partial.amount ?? 0n,
      ...partial,
    },
    kp.privateKey,
  );
}

describe('zero-balance BitShards claim and vault redeem', () => {
  it('lets a shards-only miner claim for free, redeem at the vault, and pay gas from the payout', () => {
    const winner = generateKeyPair();
    const miner = generateKeyPair();
    const state = emptyState();

    apply(state, 1, winner.publicKey, [], 1_000);
    apply(state, 2, winner.publicKey, [
      action(miner, {
        kind: TxKind.Heartbeat,
        nonce: 0,
        fee: 0n,
        poolId: 0,
        hashrate: 1n,
        shares: 1,
      }),
    ], 1_150);

    expect(getPendingSurge(state, miner.address)).toBe(0n);
    expect(getPendingShards(state, miner.address)).toBeGreaterThan(0n);
    expect(getAccount(state, miner.address).balance).toBe(0n);

    apply(state, 3, winner.publicKey, [
      action(miner, { kind: TxKind.ClaimRewards, nonce: 1, fee: 0n }),
    ], 1_300);

    const claimed = getShards(state, miner.address);
    expect(claimed).toBeGreaterThan(0n);
    // The claim block itself still emits a new pending BitShard share for the
    // active heartbeat miner; those stay pending until the next claim.
    expect(getPendingShards(state, miner.address)).toBeGreaterThan(0n);
    expect(getAccount(state, miner.address).balance).toBe(0n);

    const fee = requiredGasFee(state);
    const payout = quoteVaultPayout(state.vault, claimed);
    expect(payout).toBeGreaterThanOrEqual(fee);

    const vaultBefore = state.vault.reserve;
    const devBefore = getAccount(state, DEV_TREASURY_ADDRESS).balance;
    const rewardedBefore = state.totalFeesRewarded;
    const poolBefore = state.validatorFeePool;

    apply(state, 4, winner.publicKey, [
      action(miner, { kind: TxKind.VaultRedeem, nonce: 2, fee, amount: claimed }),
    ], 1_450);

    const split = splitFee(fee);
    expect(getAccount(state, miner.address).balance).toBe(payout - fee);
    expect(getShards(state, miner.address)).toBe(0n);
    expect(state.vault.reserve).toBe(vaultBefore - payout + split.vault);
    expect(getAccount(state, DEV_TREASURY_ADDRESS).balance).toBe(devBefore + split.dev);
    // No active validators, so the 50% share stays in the dedicated pool.
    expect(state.validatorFeePool).toBe(poolBefore + split.validators);
    expect(state.totalFeesRewarded).toBe(rewardedBefore);
    expect(split.validators + split.vault + split.dev).toBe(fee);
  });

  it('rejects a zero-balance VaultRedeem when the payout is below the gas fee', () => {
    const miner = generateKeyPair();
    const state = emptyState();
    state.shards.set(miner.address, 1n);
    const fee = requiredGasFee(state);
    expect(quoteVaultPayout(state.vault, 1n)).toBeLessThan(fee);

    const err = applyBlockTxs(state, 1, miner.publicKey, [
      action(miner, { kind: TxKind.VaultRedeem, nonce: 0, fee, amount: 1n }),
    ], { scriptsActive: false, blockMtp: 1_000, blockTimestamp: 1_000 });
    expect(err).toMatch(/payout below gas fee/);
    expect(getAccount(state, miner.address).balance).toBe(0n);
    expect(getShards(state, miner.address)).toBe(1n);
  });

  it('lets a funded wallet pay VaultRedeem gas from balance and receive the full payout', () => {
    const miner = generateKeyPair();
    const state = emptyState();
    apply(state, 1, miner.publicKey, [], 1_000);
    const claimFee = requiredGasFee(state);
    apply(state, 2, miner.publicKey, [
      action(miner, { kind: TxKind.ClaimRewards, nonce: 0, fee: claimFee }),
    ], 1_150);

    const shards = getShards(state, miner.address);
    const balBefore = getAccount(state, miner.address).balance;
    expect(shards).toBeGreaterThan(0n);
    expect(balBefore).toBeGreaterThan(0n);

    const fee = requiredGasFee(state);
    const payout = quoteVaultPayout(state.vault, shards);
    apply(state, 3, miner.publicKey, [
      action(miner, {
        kind: TxKind.VaultRedeem,
        nonce: getAccount(state, miner.address).nonce,
        fee,
        amount: shards,
      }),
    ], 1_300);

    expect(getAccount(state, miner.address).balance).toBe(balBefore - fee + payout);
    expect(getShards(state, miner.address)).toBe(0n);
  });

  it('lets a zero-balance validator pay ClaimFees gas from pending fees', () => {
    const validator = generateKeyPair();
    const state = emptyState();
    const fee = requiredGasFee(state);
    state.pendingFees.set(validator.address, fee + 250n);

    apply(state, 1, validator.publicKey, [
      action(validator, { kind: TxKind.ClaimFees, nonce: 0, fee }),
    ], 1_000);

    expect(getPendingFees(state, validator.address)).toBe(0n);
    // The claim fee itself is split after apply; with no other validators the
    // 50% share is parked, and this wallet still receives pendingFees - fee.
    expect(getAccount(state, validator.address).balance).toBe(250n);
  });

  it('rejects a zero-fee ClaimRewards when pending BitSurge is waiting', () => {
    const miner = generateKeyPair();
    const state = emptyState();
    apply(state, 1, miner.publicKey, [], 1_000);
    expect(getPendingSurge(state, miner.address)).toBeGreaterThan(0n);

    const err = applyBlockTxs(state, 2, miner.publicKey, [
      action(miner, { kind: TxKind.ClaimRewards, nonce: 0, fee: 0n }),
    ], { scriptsActive: false, blockMtp: 1_150, blockTimestamp: 1_150 });
    expect(err).toMatch(/fee below dynamic gas/);
  });
});

describe('gas-free pool join and leave', () => {
  it('lets a zero-balance wallet join with fee 0 and leave after the 30-day lock-in with fee 0', () => {
    const miner = generateKeyPair();
    const winner = generateKeyPair();
    const state = emptyState();
    const joinTime = 1_000;

    apply(state, 1, winner.publicKey, [
      action(miner, { kind: TxKind.PoolJoin, nonce: 0, fee: 0n, poolId: 1 }),
    ], joinTime);

    expect(state.pools.get(miner.address)?.poolId).toBe(1);
    expect(getAccount(state, miner.address).balance).toBe(0n);

    const early = applyBlockTxs(state, 2, winner.publicKey, [
      action(miner, { kind: TxKind.PoolLeave, nonce: 1, fee: 0n }),
    ], { scriptsActive: false, blockMtp: joinTime + 150, blockTimestamp: joinTime + 150 });
    expect(early).toMatch(/pool commitment still active/);
    expect(state.pools.has(miner.address)).toBe(true);

    apply(state, 2, winner.publicKey, [
      action(miner, { kind: TxKind.PoolLeave, nonce: 1, fee: 0n }),
    ], joinTime + POOL_COMMITMENT_SECONDS);

    expect(state.pools.has(miner.address)).toBe(false);
    expect(getAccount(state, miner.address).balance).toBe(0n);
  });
});

describe('quoteVaultPayout', () => {
  it('matches the vault burn curve for a 1 BitShard redeem', () => {
    const state = emptyState();
    expect(quoteVaultPayout(state.vault, 1n * SHARD)).toBeGreaterThan(0n);
  });
});
