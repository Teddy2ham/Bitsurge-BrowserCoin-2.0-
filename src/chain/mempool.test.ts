import { describe, expect, it } from 'vitest';
import { Mempool } from './mempool.js';
import { signAction, signTx, TxKind } from './transaction.js';
import { generateKeyPair } from '../crypto/keys.js';
import { COIN, MEMPOOL_TX_TTL_MS, TARGET_BLOCK_TIME_S } from './genesis.js';
import { emptyState, getPendingFees, requiredGasFee, type State } from './state.js';
import { quoteVaultPayout } from '../bitsurge/vault.js';
import { SHARD } from '../bitsurge/tokenomics.js';

const GRACE_MS = TARGET_BLOCK_TIME_S * 1000;
const BIG_BUDGET = 1 << 20; // plenty of room — these tests never hit the size cap

/** Build a state keyed by address-hex (addresses ARE pubkeys in our chain). */
function stateWith(entries: Array<{ addr: string; balance: bigint; nonce: number }>): State {
  const s: State = emptyState();
  for (const e of entries) s.accounts.set(e.addr, { balance: e.balance, nonce: e.nonce });
  return s;
}

describe('mempool unminable eviction', () => {
  it('never selects a nonce-gapped run and evicts it after the grace window', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    // On-chain nonce is 5, but the pool only holds 6..21 — the predecessor (5)
    // is missing, so the whole run is wedged. (Mirrors the stuck faucet.)
    const state = stateWith([{ addr: alice.address, balance: 1000n * COIN, nonce: 5 }]);
    const mp = new Mempool();
    const t0 = 1_000_000;
    for (let n = 6; n <= 21; n++) {
      const tx = signTx(
        { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: n },
        alice.privateKey,
      );
      expect(mp.add(tx, state, t0)).toBeNull();
    }
    expect(mp.size()).toBe(16);

    // Gap at the bottom → nothing is mineable, so a miner builds empty blocks.
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(0);

    // Within grace: a predecessor might still be propagating — keep them.
    expect(mp.pruneUnminable(state, t0 + 1000)).toBe(0);
    expect(mp.size()).toBe(16);

    // Past grace: the run is dead weight and gets discarded.
    expect(mp.pruneUnminable(state, t0 + GRACE_MS + 1)).toBe(16);
    expect(mp.size()).toBe(0);
  });

  it('refuses the tx that would overdraw once pending sends are counted', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    // Each tx costs amount(1) + fee(200) = 201. Balance funds exactly 3.
    const state = stateWith([{ addr: alice.address, balance: 650n, nonce: 0 }]);
    const mp = new Mempool();
    for (let n = 0; n < 3; n++) {
      const tx = signTx(
        { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: n },
        alice.privateKey,
      );
      expect(mp.add(tx, state, 0)).toBeNull();
    }
    // The 4th still passes a naive `balance >= amount + fee` check (650 >= 201),
    // but the three already pending have spoken for 603 of the 650.
    const overdraw = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: 3 },
      alice.privateKey,
    );
    expect(mp.add(overdraw, state, 0)).toMatch(/insufficient balance/);
    expect(mp.size()).toBe(3);
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(3);
  });

  it('never admits the same coins twice (the double-send the wallet used to allow)', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    // 1000 in the account, two sends that each cost 1000: the classic "I thought
    // it failed, so I sent it again" case. Exactly one can ever be mined.
    const state = stateWith([{ addr: alice.address, balance: 1000n, nonce: 0 }]);
    const mp = new Mempool();
    const first = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 800n, fee: 200n, nonce: 0 },
      alice.privateKey,
    );
    const second = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 800n, fee: 200n, nonce: 1 },
      alice.privateKey,
    );
    expect(mp.add(first, state, 0)).toBeNull();
    expect(mp.add(second, state, 0)).toMatch(/insufficient balance/);
    expect(mp.size()).toBe(1);

    // And a peer relaying it back doesn't sneak it in either, which is what kept
    // it churning in and out of the pool as a phantom "pending" payment.
    expect(mp.add(second, state, GRACE_MS + 1)).toMatch(/insufficient balance/);
    expect(mp.size()).toBe(1);
  });

  it('frees the replaced tx budget on a fee bump', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const state = stateWith([{ addr: alice.address, balance: 1100n, nonce: 0 }]);
    const mp = new Mempool();
    const cheap = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 700n, fee: 200n, nonce: 0 },
      alice.privateKey,
    );
    expect(mp.add(cheap, state, 0)).toBeNull();
    // Same nonce, more fee: replaces the pending tx rather than stacking on top
    // of it, so its 900 goes back in the budget before the funds check. Counting
    // both would put the pair at 2000 against a balance of 1100 and reject it.
    const bumped = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 700n, fee: 400n, nonce: 0 },
      alice.privateKey,
    );
    expect(mp.add(bumped, state, 0)).toBeNull();
    expect(mp.size()).toBe(1);
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
  });

  it('still evicts a queue that goes unfundable after admission', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    // Admitted while rich, so all 10 pass the funds check at the door.
    const rich = stateWith([{ addr: alice.address, balance: 1000n * COIN, nonce: 0 }]);
    const mp = new Mempool();
    for (let n = 0; n < 10; n++) {
      const tx = signTx(
        { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: n },
        alice.privateKey,
      );
      expect(mp.add(tx, rich, 0)).toBeNull();
    }
    expect(mp.size()).toBe(10);

    // A reorg leaves the sender able to fund only 3. Selection and the reaper are
    // the safety net behind the admission check, so they must still hold.
    const poor = stateWith([{ addr: alice.address, balance: 650n, nonce: 0 }]);
    expect(mp.selectForBlock(poor, BIG_BUDGET)).toHaveLength(3);
    expect(mp.pruneUnminable(poor, GRACE_MS + 1)).toBe(7);
    expect(mp.size()).toBe(3);
  });

  it('evicts a nonce-too-low tx immediately (no grace needed)', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const mp = new Mempool();
    // Admit nonce 0 against a fresh account...
    const tx = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: 0 },
      alice.privateKey,
    );
    const admitState = stateWith([{ addr: alice.address, balance: 1000n * COIN, nonce: 0 }]);
    expect(mp.add(tx, admitState, 0)).toBeNull();

    // ...then the slot is consumed on-chain (nonce advances to 1). The pending
    // nonce-0 tx can never apply, so it's reaped on the same tip change, no wait.
    const advanced = stateWith([{ addr: alice.address, balance: 1000n * COIN, nonce: 1 }]);
    expect(mp.pruneUnminable(advanced, 0)).toBe(1);
    expect(mp.size()).toBe(0);
  });

  it('reaps a perfectly mineable tx once it exceeds the TTL backstop', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const state = stateWith([{ addr: alice.address, balance: 1000n * COIN, nonce: 0 }]);
    const mp = new Mempool();
    const tx = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: 0 },
      alice.privateKey,
    );
    expect(mp.add(tx, state, 0)).toBeNull();

    // Mineable, so the unminable path leaves it alone right up to the TTL.
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
    expect(mp.pruneUnminable(state, MEMPOOL_TX_TTL_MS - 1)).toBe(0);

    // At the TTL it's reaped regardless — a sender that abandoned it can resend.
    expect(mp.pruneUnminable(state, MEMPOOL_TX_TTL_MS)).toBe(1);
    expect(mp.size()).toBe(0);
  });

  it('leaves a healthy contiguous, funded queue fully intact', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const state = stateWith([{ addr: alice.address, balance: 1000n * COIN, nonce: 0 }]);
    const mp = new Mempool();
    for (let n = 0; n < 5; n++) {
      const tx = signTx(
        { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: n },
        alice.privateKey,
      );
      expect(mp.add(tx, state, 0)).toBeNull();
    }
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(5);
    // Well past the grace (but under the TTL) the queue is untouched.
    expect(mp.pruneUnminable(state, GRACE_MS + 1)).toBe(0);
    expect(mp.size()).toBe(5);
  });
});

describe('BitSurge fee-exempt actions', () => {
  it('admits username and heartbeat txs that pay no fee', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    const mp = new Mempool();
    const username = signAction(
      {
        kind: TxKind.Username,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 0,
        message: 'QAClaim',
      },
      alice.privateKey,
    );
    const heartbeat = signAction(
      {
        kind: TxKind.Heartbeat,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 1,
        poolId: 0,
        hashrate: 10n,
        shares: 1,
      },
      alice.privateKey,
    );
    expect(mp.add(username, state)).toBeNull();
    expect(mp.add(heartbeat, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(2);
  });

  it('admits a ClaimRewards tx paid from pending BitSurge when spendable balance is 0', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    state.pendingSurge.set(alice.address, 5n * COIN);
    const mp = new Mempool();
    const claim = signAction(
      {
        kind: TxKind.ClaimRewards,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: requiredGasFee(state),
        nonce: 0,
      },
      alice.privateKey,
    );
    expect(mp.add(claim, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
  });

  it('admits a zero-fee shards-only ClaimRewards from a zero-balance miner', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    state.pendingShards.set(alice.address, 2n * SHARD);
    const mp = new Mempool();
    const claim = signAction(
      {
        kind: TxKind.ClaimRewards,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 0,
      },
      alice.privateKey,
    );
    expect(mp.add(claim, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
  });

  it('admits a zero-balance VaultRedeem when the vault payout covers gas', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    const amount = 2n * SHARD;
    state.shards.set(alice.address, amount);
    const fee = requiredGasFee(state);
    expect(quoteVaultPayout(state.vault, amount)).toBeGreaterThanOrEqual(fee);
    const mp = new Mempool();
    const redeem = signAction(
      {
        kind: TxKind.VaultRedeem,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount,
        fee,
        nonce: 0,
      },
      alice.privateKey,
    );
    expect(mp.add(redeem, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
  });

  it('rejects a zero-balance VaultRedeem when the payout is below gas', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    state.shards.set(alice.address, 1n);
    const fee = requiredGasFee(state);
    expect(quoteVaultPayout(state.vault, 1n)).toBeLessThan(fee);
    const mp = new Mempool();
    const redeem = signAction(
      {
        kind: TxKind.VaultRedeem,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 1n,
        fee,
        nonce: 0,
      },
      alice.privateKey,
    );
    expect(mp.add(redeem, state)).toMatch(/payout below gas fee/);
    expect(mp.size()).toBe(0);
  });

  it('admits a zero-balance ClaimFees tx paid from pending fees', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    const fee = requiredGasFee(state);
    state.pendingFees.set(alice.address, fee + 1n);
    expect(getPendingFees(state, alice.address)).toBeGreaterThanOrEqual(fee);
    const mp = new Mempool();
    const claim = signAction(
      {
        kind: TxKind.ClaimFees,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee,
        nonce: 0,
      },
      alice.privateKey,
    );
    expect(mp.add(claim, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
  });

  it('admits gas-free pool join and leave txs from a zero-balance wallet', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    const mp = new Mempool();
    const join = signAction(
      {
        kind: TxKind.PoolJoin,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 0,
        poolId: 1,
      },
      alice.privateKey,
    );
    expect(mp.add(join, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);

    state.pools.set(alice.address, { poolId: 1, joinTime: 1, shares: 0 });
    state.accounts.set(alice.address, { balance: 0n, nonce: 1 });
    mp.clear();
    const leave = signAction(
      {
        kind: TxKind.PoolLeave,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 1,
      },
      alice.privateKey,
    );
    expect(mp.add(leave, state)).toBeNull();
    expect(mp.selectForBlock(state, BIG_BUDGET)).toHaveLength(1);
  });

  it('keeps a long heartbeat session from pushing ClaimRewards past the nonce window', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    state.pendingSurge.set(alice.address, 355n * COIN);
    state.pendingShards.set(alice.address, 35_500n * COIN);
    const mp = new Mempool();
    for (let i = 0; i < 20; i++) {
      const pending = mp.pendingHeartbeat(alice.address);
      const hb = signAction(
        {
          kind: TxKind.Heartbeat,
          from: alice.publicKey,
          to: new Uint8Array(32),
          amount: 0n,
          fee: 0n,
          nonce: pending ? pending.nonce : mp.nextNonceFor(alice.address, 0),
          poolId: 0,
          hashrate: BigInt(i + 1),
          shares: 1,
        },
        alice.privateKey,
      );
      expect(mp.add(hb, state)).toBeNull();
    }
    expect(mp.size()).toBe(1);
    expect(mp.nextNonceFor(alice.address, 0)).toBe(1);

    const claim = signAction(
      {
        kind: TxKind.ClaimRewards,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: requiredGasFee(state),
        nonce: mp.nextNonceFor(alice.address, 0),
      },
      alice.privateKey,
    );
    expect(mp.add(claim, state)).toBeNull();
    const picked = mp.selectForBlock(state, BIG_BUDGET);
    expect(picked.map((tx) => tx.nonce)).toEqual([0, 1]);
  });

  it('admits a zero-fee PoolJoin while a payout-funded ClaimRewards is still pending', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    state.pendingSurge.set(alice.address, 355n * COIN);
    const mp = new Mempool();
    const claim = signAction(
      {
        kind: TxKind.ClaimRewards,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: requiredGasFee(state),
        nonce: 0,
      },
      alice.privateKey,
    );
    expect(mp.add(claim, state)).toBeNull();
    expect(mp.pendingDebitFor(alice.address, 0, undefined, state)).toBe(0n);

    const join = signAction(
      {
        kind: TxKind.PoolJoin,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 1,
        poolId: 1,
      },
      alice.privateKey,
    );
    expect(mp.add(join, state)).toBeNull();
    const picked = mp.selectForBlock(state, BIG_BUDGET);
    expect(picked).toHaveLength(2);
    expect(picked.map((tx) => tx.nonce).sort((a, b) => a - b)).toEqual([0, 1]);
  });

  it('mines a paid ClaimRewards after an earlier zero-fee Heartbeat', () => {
    const alice = generateKeyPair();
    const state = emptyState();
    state.pendingSurge.set(alice.address, 5n * COIN);
    const mp = new Mempool();
    const hb = signAction(
      {
        kind: TxKind.Heartbeat,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: 0n,
        nonce: 0,
        poolId: 0,
        hashrate: 10n,
        shares: 1,
      },
      alice.privateKey,
    );
    const claim = signAction(
      {
        kind: TxKind.ClaimRewards,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee: requiredGasFee(state),
        nonce: 1,
      },
      alice.privateKey,
    );
    expect(mp.add(hb, state)).toBeNull();
    expect(mp.add(claim, state)).toBeNull();
    const picked = mp.selectForBlock(state, BIG_BUDGET);
    expect(picked.map((tx) => tx.nonce)).toEqual([0, 1]);
  });
});
