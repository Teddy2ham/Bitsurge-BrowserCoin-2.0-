import { describe, expect, it } from 'vitest';
import { Blockchain } from '../chain/blockchain.js';
import { generateKeyPair } from '../crypto/keys.js';
import { signAction, TxKind } from '../chain/transaction.js';
import {
  getAccount,
  getPendingShards,
  getPendingSurge,
  getShards,
  requiredGasFee,
} from '../chain/state.js';
import { buildBlock, fundWallet } from '../chain/testutil.js';
import { splitFee } from './gas.js';
import { quoteVaultPayout } from './vault.js';
import { DEV_TREASURY_ADDRESS } from './tokenomics.js';

const ZERO = new Uint8Array(32);

describe('on-chain zero-balance vault redeem', () => {
  it('claims shards-only rewards, redeems at the vault, and splits gas 50/30/20', async () => {
    const chain = new Blockchain();
    const winner = generateKeyPair();
    const miner = generateKeyPair();

    expect(await chain.addBlock(await buildBlock(chain, winner.publicKey, []))).toBeNull();

    const heartbeat = signAction(
      {
        kind: TxKind.Heartbeat,
        from: miner.publicKey,
        to: ZERO,
        amount: 0n,
        fee: 0n,
        nonce: 0,
        poolId: 0,
        hashrate: 1n,
        shares: 1,
      },
      miner.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, winner.publicKey, [heartbeat]))).toBeNull();

    expect(getPendingSurge(chain.tipState, miner.address)).toBe(0n);
    expect(getPendingShards(chain.tipState, miner.address)).toBeGreaterThan(0n);
    expect(getAccount(chain.tipState, miner.address).balance).toBe(0n);

    const claim = signAction(
      {
        kind: TxKind.ClaimRewards,
        from: miner.publicKey,
        to: ZERO,
        amount: 0n,
        fee: 0n,
        nonce: getAccount(chain.tipState, miner.address).nonce,
      },
      miner.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, winner.publicKey, [claim]))).toBeNull();

    const shards = getShards(chain.tipState, miner.address);
    expect(shards).toBeGreaterThan(0n);
    expect(getAccount(chain.tipState, miner.address).balance).toBe(0n);

    const fee = requiredGasFee(chain.tipState);
    const payout = quoteVaultPayout(chain.tipState.vault, shards);
    expect(payout).toBeGreaterThanOrEqual(fee);
    const vaultBefore = chain.tipState.vault.reserve;
    const devBefore = getAccount(chain.tipState, DEV_TREASURY_ADDRESS).balance;
    const poolBefore = chain.tipState.validatorFeePool;

    const redeem = signAction(
      {
        kind: TxKind.VaultRedeem,
        from: miner.publicKey,
        to: ZERO,
        amount: shards,
        fee,
        nonce: getAccount(chain.tipState, miner.address).nonce,
      },
      miner.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, winner.publicKey, [redeem]))).toBeNull();

    const split = splitFee(fee);
    expect(getAccount(chain.tipState, miner.address).balance).toBe(payout - fee);
    expect(chain.tipState.vault.reserve).toBe(vaultBefore - payout + split.vault);
    expect(getAccount(chain.tipState, DEV_TREASURY_ADDRESS).balance).toBe(devBefore + split.dev);
    expect(chain.tipState.validatorFeePool).toBe(poolBefore + split.validators);
  });

  it('lets a funded wallet pay VaultRedeem gas from balance and receive the full payout', async () => {
    const chain = new Blockchain();
    const miner = generateKeyPair();
    await fundWallet(chain, miner);

    const shards = getShards(chain.tipState, miner.address);
    const balBefore = getAccount(chain.tipState, miner.address).balance;
    const fee = requiredGasFee(chain.tipState);
    const payout = quoteVaultPayout(chain.tipState.vault, shards);
    expect(balBefore).toBeGreaterThanOrEqual(fee);

    const redeem = signAction(
      {
        kind: TxKind.VaultRedeem,
        from: miner.publicKey,
        to: ZERO,
        amount: shards,
        fee,
        nonce: getAccount(chain.tipState, miner.address).nonce,
      },
      miner.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, miner.publicKey, [redeem]))).toBeNull();
    expect(getAccount(chain.tipState, miner.address).balance).toBe(balBefore - fee + payout);
  });

  it('lets a zero-balance wallet join Pool 1 with fee 0', async () => {
    const chain = new Blockchain();
    const winner = generateKeyPair();
    const miner = generateKeyPair();
    const join = signAction(
      {
        kind: TxKind.PoolJoin,
        from: miner.publicKey,
        to: ZERO,
        amount: 0n,
        fee: 0n,
        nonce: 0,
        poolId: 1,
      },
      miner.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, winner.publicKey, [join]))).toBeNull();
    expect(chain.tipState.pools.get(miner.address)?.poolId).toBe(1);
    expect(getAccount(chain.tipState, miner.address).balance).toBe(0n);
  });
});
