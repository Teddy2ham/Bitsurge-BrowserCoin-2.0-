import { describe, expect, it } from 'vitest';
import { Blockchain } from '../chain/blockchain.js';
import { generateKeyPair } from '../crypto/keys.js';
import { signAction, signTx, TxKind } from '../chain/transaction.js';
import {
  applyBlockTxs,
  cloneState,
  getAccount,
  getPendingFees,
  requiredGasFee,
} from '../chain/state.js';
import { buildBlock, fundWallet } from '../chain/testutil.js';
import { splitFee } from './gas.js';
import { SURGE, VAULT_INITIAL_RESERVE } from './tokenomics.js';
import { allocateValidatorFeePool } from './validatorFees.js';

const ZERO = new Uint8Array(32);

async function lockValidator(
  chain: Blockchain,
  kp: { publicKey: Uint8Array; privateKey: Uint8Array; address: string },
  amount: bigint,
  days: 30 | 60 | 90,
): Promise<void> {
  const tx = signAction(
    {
      kind: TxKind.ValidatorLock,
      from: kp.publicKey,
      to: ZERO,
      amount,
      fee: requiredGasFee(chain.tipState),
      nonce: getAccount(chain.tipState, kp.address).nonce,
      lockDays: days,
    },
    kp.privateKey,
  );
  expect(await chain.addBlock(await buildBlock(chain, kp.publicKey, [tx]))).toBeNull();
}

describe('on-chain validator fee pool', () => {
  it('parks the 50% validator share in the dedicated pool when no validators are active', async () => {
    const chain = new Blockchain();
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    await fundWallet(chain, alice);

    const fee = requiredGasFee(chain.tipState);
    const vaultBefore = chain.tipState.vault.reserve;
    const poolBefore = chain.tipState.validatorFeePool;
    const tx = signTx(
      {
        from: alice.publicKey,
        to: bob.publicKey,
        amount: 1n * SURGE,
        fee,
        nonce: getAccount(chain.tipState, alice.address).nonce,
      },
      alice.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, alice.publicKey, [tx]))).toBeNull();

    const split = splitFee(fee);
    expect(chain.tipState.vault.reserve).toBe(vaultBefore + split.vault);
    expect(chain.tipState.vault.reserve).toBeGreaterThanOrEqual(VAULT_INITIAL_RESERVE);
    expect(chain.tipState.validatorFeePool).toBe(poolBefore + split.validators);
    expect(getPendingFees(chain.tipState, alice.address)).toBe(0n);
  });

  it('weights pending fees by lock duration and pays them only on Claim Earned Fees', async () => {
    const chain = new Blockchain();
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const carol = generateKeyPair();
    await fundWallet(chain, alice);
    await fundWallet(chain, bob);
    await fundWallet(chain, carol);

    await lockValidator(chain, alice, 1n * SURGE, 30);
    await lockValidator(chain, bob, 1n * SURGE, 90);

    const aliceBal = getAccount(chain.tipState, alice.address).balance;
    const bobBal = getAccount(chain.tipState, bob.address).balance;
    const alicePendingBefore = getPendingFees(chain.tipState, alice.address);
    const bobPendingBefore = getPendingFees(chain.tipState, bob.address);
    const vaultBefore = chain.tipState.vault.reserve;
    const fee = requiredGasFee(chain.tipState);
    const tx = signTx(
      {
        from: carol.publicKey,
        to: alice.publicKey,
        amount: 1n,
        fee,
        nonce: getAccount(chain.tipState, carol.address).nonce,
      },
      carol.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, carol.publicKey, [tx]))).toBeNull();

    const split = splitFee(fee);
    expect(chain.tipState.vault.reserve).toBe(vaultBefore + split.vault);
    expect(chain.tipState.validatorFeePool).toBe(0n);

    // 30d weight 1.0 vs 90d weight 2.0 → 1/3 and 2/3 of the validator share.
    const expected = allocateValidatorFeePool(split.validators, chain.tipState.validators);
    expect(getPendingFees(chain.tipState, alice.address)).toBe(
      alicePendingBefore + (expected.get(alice.address) ?? 0n),
    );
    expect(getPendingFees(chain.tipState, bob.address)).toBe(
      bobPendingBefore + (expected.get(bob.address) ?? 0n),
    );
    expect(expected.get(bob.address)! > expected.get(alice.address)!).toBe(true);
    expect(getAccount(chain.tipState, alice.address).balance).toBe(aliceBal + 1n);
    expect(getAccount(chain.tipState, bob.address).balance).toBe(bobBal);

    const pendingClaim = getPendingFees(chain.tipState, alice.address);
    const balBeforeClaim = getAccount(chain.tipState, alice.address).balance;
    const claimFee = requiredGasFee(chain.tipState);
    const claim = signAction(
      {
        kind: TxKind.ClaimFees,
        from: alice.publicKey,
        to: ZERO,
        amount: 0n,
        fee: claimFee,
        nonce: getAccount(chain.tipState, alice.address).nonce,
      },
      alice.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, alice.publicKey, [claim]))).toBeNull();
    expect(getAccount(chain.tipState, alice.address).balance).toBe(balBeforeClaim - claimFee + pendingClaim);
    // Claim pays out the accrued pending balance; the claim tx's own fee then
    // accrues a fresh pending share for the still-active lock.
    const afterClaim = allocateValidatorFeePool(splitFee(claimFee).validators, chain.tipState.validators);
    expect(getPendingFees(chain.tipState, alice.address)).toBe(afterClaim.get(alice.address) ?? 0n);
  });

  it('returns locked principal automatically on the unlock date without claiming fees', async () => {
    const chain = new Blockchain();
    const alice = generateKeyPair();
    await fundWallet(chain, alice);
    await lockValidator(chain, alice, 1n * SURGE, 30);

    const locked = chain.tipState.validators[0]!;
    const balBefore = getAccount(chain.tipState, alice.address).balance;
    const pendingBefore = getPendingFees(chain.tipState, alice.address);
    const next = cloneState(chain.tipState);
    const err = applyBlockTxs(next, chain.height + 1, alice.publicKey, [], {
      scriptsActive: false,
      blockMtp: locked.unlockTime,
      blockTimestamp: locked.unlockTime,
    });
    expect(err).toBeNull();
    expect(next.validators).toHaveLength(0);
    expect(getAccount(next, alice.address).balance).toBe(balBefore + 1n * SURGE);
    expect(getPendingFees(next, alice.address)).toBe(pendingBefore);
  });
});
