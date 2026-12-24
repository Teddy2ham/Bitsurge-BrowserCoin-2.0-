import { bytesToHex, compareBytes } from '../util/binary.js';
import { MAX_MEMPOOL_TXS, MEMPOOL_TX_TTL_MS, MIN_FEE_PER_BYTE, TARGET_BLOCK_TIME_S } from './genesis.js';
import { getAccount, getLock, getPendingFees, getPendingShards, getPendingSurge, getShards, requiredGasFee, type State } from './state.js';
import { quoteVaultPayout } from '../bitsurge/vault.js';
import { evalScript, scriptHash } from './script.js';
import {
  encodedTxLen,
  isGasFreeAction,
  isLock,
  isRedeem,
  isShardsOnlyClaim,
  redeemSighash,
  surgeDebit,
  txHash,
  txKind,
  TxKind,
  validateTxStructure,
  type Transaction,
} from './transaction.js';

/**
 * Grace before evicting a provably-unminable (nonce-gapped or unfundable) tx,
 * so a predecessor still propagating isn't dropped on a tip change that happens
 * to land in the gap. One block target is ample — the `+16` nonce-ahead window
 * already bounds how far a gap can run. Does NOT apply to nonce-too-low txs:
 * their slot is already consumed, so they're evicted immediately.
 */
const UNMINABLE_GRACE_MS = TARGET_BLOCK_TIME_S * 1000;

/** Block context a Redeem needs to be script-validated for inclusion. */
export interface SelectScriptContext {
  scriptsActive: boolean;
  blockHeight: number;
  blockMtp: number;
}

/** Per-tx entry, keyed by tx hash hex. */
interface MempoolEntry {
  tx: Transaction;
  hashHex: string;
  feePerByte: bigint;
  receivedAt: number;
}

/**
 * In-memory pending-tx pool. Orders by fee-per-byte descending when selecting
 * txs for the next block. Rejects spam (bad sig, low fee, full pool).
 *
 * Three tx kinds flow through here. Transfers and Locks both debit a `from`
 * account and are ordered by its `nonce` (the original machinery). Redeems are
 * authorized by a witness and replay-protected by spending a one-shot lock, so
 * they have no `from`/`nonce`: they're admitted against an existing lock and
 * de-duplicated per lock id, and only selected once their script actually
 * satisfies the candidate block's context.
 */
export class Mempool {
  private entries = new Map<string, MempoolEntry>();

  size(): number {
    return this.entries.size;
  }

  has(hashHex: string): boolean {
    return this.entries.has(hashHex);
  }

  /** Fetch a single pooled tx by its hash hex, or undefined if absent. */
  get(hashHex: string): Transaction | undefined {
    return this.entries.get(hashHex)?.tx;
  }

  /** Hash hexes of every pooled tx, used for `inv`-style hash announcements. */
  hashes(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Try to admit a transaction. Returns null on success, or an error string.
   * `state` is the current chain-tip state — used for sender-nonce / balance
   * checks (Transfer/Lock) or lock lookup (Redeem).
   */
  add(tx: Transaction, state: State, now = Date.now()): string | null {
    const sErr = validateTxStructure(tx);
    if (sErr) return sErr;

    const fromHex = isRedeem(tx) ? '' : bytesToHex(tx.from);
    const shardsOnlyClaim = !isRedeem(tx) && isShardsOnlyClaim(
      tx,
      getPendingSurge(state, fromHex),
      getPendingShards(state, fromHex),
    );
    const feeExempt = isGasFreeAction(tx) || shardsOnlyClaim;
    const feePerByte = tx.fee / BigInt(encodedTxLen(tx));
    if (!feeExempt && feePerByte < MIN_FEE_PER_BYTE) return 'fee too low';
    if (!isRedeem(tx) && !feeExempt && txKind(tx) !== TxKind.Transfer && txKind(tx) !== TxKind.Lock && tx.fee < requiredGasFee(state)) {
      return 'fee below dynamic gas';
    }

    const hashHex = bytesToHex(txHash(tx));
    if (this.entries.has(hashHex)) return null;

    if (isRedeem(tx)) return this.addRedeem(tx, state, feePerByte, hashHex, now);

    // Transfer / Lock: both debit `from` (amount + fee) and consume `nonce`.
    const sender = getAccount(state, fromHex);
    // We allow nonces ≥ current expected (so a sender can queue a few ahead),
    // but cap how far ahead they can go to avoid memory pinning.
    if (tx.nonce < sender.nonce) return 'nonce too low';
    if (tx.nonce > sender.nonce + 16) return 'nonce too far ahead';

    // A miner only needs one unconfirmed heartbeat. Extra heartbeats used to
    // take fresh nonces every 45s; once 17 sat unmined, ClaimRewards failed
    // with "nonce too far ahead". Keep a single pending heartbeat per sender.
    if (txKind(tx) === TxKind.Heartbeat) {
      for (const e of this.entries.values()) {
        if (isRedeem(e.tx) || txKind(e.tx) !== TxKind.Heartbeat) continue;
        if (bytesToHex(e.tx.from) !== fromHex) continue;
        if (e.tx.nonce !== tx.nonce) return null;
      }
    }

    // Replace-by-fee: a sender may hold only ONE tx per nonce in the pool.
    // Block validation requires strictly sequential nonces, so two txs sharing a
    // (sender, nonce) can never both be mined — keep whichever pays more.
    // Heartbeats refresh in place even when the fee stays 0.
    let replaced: MempoolEntry | null = null;
    for (const e of this.entries.values()) {
      if (!isRedeem(e.tx) && e.tx.nonce === tx.nonce && bytesToHex(e.tx.from) === fromHex) {
        const heartbeatRefresh = txKind(tx) === TxKind.Heartbeat && txKind(e.tx) === TxKind.Heartbeat;
        if (!heartbeatRefresh && feePerByte <= e.feePerByte) return 'nonce already pending';
        replaced = e;
        break;
      }
    }

    // Funds are checked against the balance NET of what this sender already has
    // pending, not the raw tip balance. Every pooled tx of theirs is mined ahead
    // of this one, so only the remainder is genuinely spendable. Checking the
    // tip balance alone let two sends of 90 from a balance of 100 BOTH sit in
    // the pool, where exactly one could ever confirm while the other lingered as
    // "pending" until the sender happened to top up — and a receiver watching
    // the explorer saw a pending payment that was never funded. The tx being
    // replaced by fee frees its own commitment again.
    const committed = this.pendingDebitFor(fromHex, sender.nonce, replaced?.hashHex, state);
    const debit = surgeDebit(tx);
    const vaultPayout = txKind(tx) === TxKind.VaultRedeem
      ? quoteVaultPayout(state.vault, tx.amount)
      : 0n;
    const claimCredit = txKind(tx) === TxKind.ClaimRewards
      ? getPendingSurge(state, fromHex)
      : txKind(tx) === TxKind.ClaimFees
        ? getPendingFees(state, fromHex)
        : vaultPayout;
    if (txKind(tx) === TxKind.VaultRedeem) {
      if (getShards(state, fromHex) < tx.amount) return 'insufficient BitShards';
      const walletPays = sender.balance >= committed + debit;
      const payoutPays = sender.balance >= committed
        && sender.balance + vaultPayout >= committed + tx.fee
        && vaultPayout >= tx.fee;
      if (!walletPays && !payoutPays) {
        return vaultPayout < tx.fee && sender.balance < committed + debit
          ? 'payout below gas fee'
          : committed > 0n
            ? 'insufficient balance (unconfirmed sends already committed)'
            : 'insufficient balance';
      }
    } else if (sender.balance + claimCredit < committed + debit) {
      return committed > 0n ? 'insufficient balance (unconfirmed sends already committed)' : 'insufficient balance';
    }

    if (replaced) this.entries.delete(replaced.hashHex);

    const full = this.evictForRoom(feePerByte);
    if (full) {
      if (replaced) this.entries.set(replaced.hashHex, replaced);
      return full;
    }
    this.entries.set(hashHex, { tx, hashHex, feePerByte, receivedAt: now });
    return null;
  }

  /** Admit a Redeem: its lock must be confirmed, the script must match, and the
   * pool holds at most one Redeem per lock (highest fee wins). */
  private addRedeem(tx: Transaction, state: State, feePerByte: bigint, hashHex: string, now: number): string | null {
    const lockIdHex = bytesToHex(tx.lockId!);
    const lock = getLock(state, lockIdHex);
    if (!lock) return 'unknown or unconfirmed lock';
    if (compareBytes(scriptHash(tx.redeemScript!), lock.scriptHash) !== 0) return 'redeem script does not match lock';
    if (tx.amount !== lock.amount) return 'redeem amount mismatch';
    if (tx.fee > lock.amount) return 'redeem fee exceeds locked amount';

    // One Redeem per lock in the pool — only one can ever be mined.
    for (const e of this.entries.values()) {
      if (isRedeem(e.tx) && e.tx.lockId && bytesToHex(e.tx.lockId) === lockIdHex) {
        if (feePerByte <= e.feePerByte) return 'lock already being redeemed';
        this.entries.delete(e.hashHex);
        break;
      }
    }

    const full = this.evictForRoom(feePerByte);
    if (full) return full;
    this.entries.set(hashHex, { tx, hashHex, feePerByte, receivedAt: now });
    return null;
  }

  /** Make room when the pool is full by evicting the lowest-fee entry. Returns
   * an error string if the incoming tx doesn't out-bid the worst already held. */
  private evictForRoom(feePerByte: bigint): string | null {
    if (this.entries.size < MAX_MEMPOOL_TXS) return null;
    let worst: MempoolEntry | null = null;
    for (const e of this.entries.values()) {
      if (!worst || e.feePerByte < worst.feePerByte) worst = e;
    }
    if (worst && worst.feePerByte >= feePerByte) return 'mempool full';
    if (worst) this.entries.delete(worst.hashHex);
    return null;
  }

  /** Drop any tx in `txs` from the pool. Called after block apply. */
  removeMany(txs: Transaction[]): void {
    for (const tx of txs) {
      this.entries.delete(bytesToHex(txHash(tx)));
    }
  }

  /**
   * The nonce a sender should assign to a *new* tx, accounting for txs already
   * pending in this pool. Returns `onChainNonce` when the sender has nothing
   * pending. Redeems carry no nonce and are ignored.
   */
  nextNonceFor(addressHex: string, onChainNonce: number): number {
    let next = onChainNonce;
    for (const e of this.entries.values()) {
      if (isRedeem(e.tx)) continue;
      if (bytesToHex(e.tx.from) === addressHex && e.tx.nonce >= next) {
        next = e.tx.nonce + 1;
      }
    }
    return next;
  }

  /**
   * Total `amount + fee` a sender already has committed to still-mineable pooled
   * txs. Anything below `onChainNonce` is dead weight (its slot is already spent)
   * and is excluded, as is `excludeHashHex` — used by `add` to ignore the entry a
   * replace-by-fee is about to evict. Redeems carry no `from`, so they're skipped.
   *
   * This is what makes "spendable" different from "balance": coins already
   * promised to a pending tx are gone even though the tip state still shows them.
   */
  pendingDebitFor(addressHex: string, onChainNonce: number, excludeHashHex?: string, state?: State): bigint {
    if (state) {
      const start = getAccount(state, addressHex).balance;
      const end = this.projectedBalance(state, addressHex, excludeHashHex);
      return end >= start ? 0n : start - end;
    }
    let total = 0n;
    for (const e of this.entries.values()) {
      if (isRedeem(e.tx)) continue;
      if (e.hashHex === excludeHashHex) continue;
      if (e.tx.nonce < onChainNonce) continue;
      if (bytesToHex(e.tx.from) !== addressHex) continue;
      total += this.walletDebit(e.tx);
    }
    return total;
  }

  /** Wallet balance after applying this sender's mineable pending prefix. */
  projectedBalance(state: State, addressHex: string, excludeHashHex?: string): bigint {
    const start = getAccount(state, addressHex).balance;
    const pending = this.senderEntries(addressHex, excludeHashHex);
    if (pending.length === 0) return start;
    const { keep } = this.mineablePrefix(state, addressHex, pending);
    return this.balanceAfter(state, addressHex, keep);
  }

  /** Pending heartbeat for `addressHex`, if one is already queued. */
  pendingHeartbeat(addressHex: string): Transaction | undefined {
    for (const e of this.entries.values()) {
      if (txKind(e.tx) === TxKind.Heartbeat && bytesToHex(e.tx.from) === addressHex) return e.tx;
    }
    return undefined;
  }

  private senderEntries(addressHex: string, excludeHashHex?: string): MempoolEntry[] {
    const out: MempoolEntry[] = [];
    for (const e of this.entries.values()) {
      if (isRedeem(e.tx)) continue;
      if (e.hashHex === excludeHashHex) continue;
      if (bytesToHex(e.tx.from) !== addressHex) continue;
      out.push(e);
    }
    return out;
  }

  /**
   * BitSurge actually taken from the wallet. Claim and vault fees paid from a
   * payout do not reduce spendable balance, so they are not committed here.
   */
  private walletDebit(tx: Transaction): bigint {
    switch (txKind(tx)) {
      case TxKind.ClaimRewards:
      case TxKind.ClaimFees:
      case TxKind.VaultRedeem:
        return 0n;
      default:
        return surgeDebit(tx);
    }
  }

  /**
   * Split one sender's pooled account-txs into the prefix that can actually be
   * mined against `state` and the rest (dead weight). A tx is mineable only if
   * its nonce continues the sequence from the on-chain nonce AND the sender's
   * running balance still covers `amount + fee`. Mirrors what block validation
   * enforces, so a kept set never makes `applyBlockTxs` fail. (Locks debit
   * `amount + fee` too, so they're handled identically to transfers here.)
   */
  private mineablePrefix(
    state: State,
    senderHex: string,
    entries: MempoolEntry[],
  ): { keep: MempoolEntry[]; drop: MempoolEntry[] } {
    const sorted = [...entries].sort((a, b) => a.tx.nonce - b.tx.nonce);
    const acct = getAccount(state, senderHex);
    let expected = acct.nonce;
    let balance = acct.balance;
    let pendingSurge = getPendingSurge(state, senderHex);
    let pendingFees = getPendingFees(state, senderHex);
    let pendingShards = getPendingShards(state, senderHex);
    let shards = getShards(state, senderHex);
    let vault = { ...state.vault };
    const minFee = requiredGasFee(state);
    let i = 0;
    for (; i < sorted.length; i++) {
      const e = sorted[i]!;
      const cost = surgeDebit(e.tx);
      if (txKind(e.tx) === TxKind.ClaimRewards) {
        if (e.tx.nonce !== expected) break;
        if (pendingSurge === 0n && pendingShards === 0n) break;
        const shardsOnly = pendingSurge === 0n && pendingShards > 0n && e.tx.fee === 0n;
        if (!shardsOnly && e.tx.fee < minFee) break;
        let feeFromPending = false;
        if (balance >= e.tx.fee) {
          balance -= e.tx.fee;
        } else if (pendingSurge >= e.tx.fee) {
          feeFromPending = true;
        } else {
          break;
        }
        balance += feeFromPending ? pendingSurge - e.tx.fee : pendingSurge;
        shards += pendingShards;
        pendingSurge = 0n;
        pendingShards = 0n;
        expected += 1;
        continue;
      }
      if (txKind(e.tx) === TxKind.ClaimFees) {
        if (e.tx.nonce !== expected || pendingFees === 0n) break;
        if (e.tx.fee < minFee) break;
        if (balance >= e.tx.fee) {
          balance = balance - e.tx.fee + pendingFees;
        } else if (pendingFees >= e.tx.fee) {
          balance += pendingFees - e.tx.fee;
        } else {
          break;
        }
        pendingFees = 0n;
        expected += 1;
        continue;
      }
      if (txKind(e.tx) === TxKind.VaultRedeem) {
        if (e.tx.nonce !== expected || shards < e.tx.amount) break;
        const payout = quoteVaultPayout(vault, e.tx.amount);
        if (balance >= cost) {
          balance = balance - cost + payout;
        } else if (balance + payout >= cost && payout >= e.tx.fee) {
          // Zero-balance redeem: gas comes out of the vault payout.
          balance = balance + payout - e.tx.fee;
        } else {
          break;
        }
        shards -= e.tx.amount;
        vault = {
          reserve: vault.reserve - payout,
          shardsBurned: vault.shardsBurned + e.tx.amount,
        };
        expected += 1;
        continue;
      }
      if (e.tx.nonce !== expected || balance < cost) break;
      balance -= cost;
      expected += 1;
    }
    return { keep: sorted.slice(0, i), drop: sorted.slice(i) };
  }

  private balanceAfter(state: State, senderHex: string, keep: MempoolEntry[]): bigint {
    const acct = getAccount(state, senderHex);
    let balance = acct.balance;
    let pendingSurge = getPendingSurge(state, senderHex);
    let pendingFees = getPendingFees(state, senderHex);
    let vault = { ...state.vault };
    for (const e of keep) {
      if (txKind(e.tx) === TxKind.ClaimRewards) {
        if (balance >= e.tx.fee) balance = balance - e.tx.fee + pendingSurge;
        else balance += pendingSurge - e.tx.fee;
        pendingSurge = 0n;
        continue;
      }
      if (txKind(e.tx) === TxKind.ClaimFees) {
        if (balance >= e.tx.fee) balance = balance - e.tx.fee + pendingFees;
        else balance += pendingFees - e.tx.fee;
        pendingFees = 0n;
        continue;
      }
      if (txKind(e.tx) === TxKind.VaultRedeem) {
        const payout = quoteVaultPayout(vault, e.tx.amount);
        if (balance >= e.tx.fee) balance = balance - e.tx.fee + payout;
        else balance += payout - e.tx.fee;
        vault = { reserve: vault.reserve - payout, shardsBurned: vault.shardsBurned + e.tx.amount };
        continue;
      }
      balance -= surgeDebit(e.tx);
    }
    return balance;
  }

  /**
   * Drop every pooled tx that can't be mined against `state`, so "pending"
   * always means "actually mineable" and a wedged pool self-heals on each tip
   * change. Covers nonce-too-low (evicted now), nonce-gapped/unfundable account
   * txs and Redeems whose lock has vanished (evicted after a grace window), and
   * a TTL backstop for anything abandoned. Returns the number removed.
   */
  pruneUnminable(state: State, now = Date.now()): number {
    let removed = 0;
    const bySender = new Map<string, MempoolEntry[]>();
    for (const e of this.entries.values()) {
      if (isRedeem(e.tx)) continue; // redeems handled below
      const k = bytesToHex(e.tx.from);
      if (!bySender.has(k)) bySender.set(k, []);
      bySender.get(k)!.push(e);
    }
    for (const [sender, list] of bySender) {
      const senderNonce = getAccount(state, sender).nonce;
      const { drop } = this.mineablePrefix(state, sender, list);
      for (const e of drop) {
        const dead = e.tx.nonce < senderNonce;
        if (dead || now - e.receivedAt >= UNMINABLE_GRACE_MS) {
          this.entries.delete(e.hashHex);
          removed++;
        }
      }
    }
    // Redeems: unminable once their lock is gone (spent or never confirmed).
    for (const e of this.entries.values()) {
      if (!isRedeem(e.tx)) continue;
      const lock = getLock(state, bytesToHex(e.tx.lockId!));
      if (!lock && now - e.receivedAt >= UNMINABLE_GRACE_MS) {
        this.entries.delete(e.hashHex);
        removed++;
      }
    }
    // TTL backstop: evict anything stale regardless of why.
    for (const e of [...this.entries.values()]) {
      if (now - e.receivedAt >= MEMPOOL_TX_TTL_MS) {
        this.entries.delete(e.hashHex);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Pick a set of txs to include in the next block. Walks each sender's mineable
   * prefix (contiguous, fundable nonces), adds any Redeems whose lock is
   * confirmed and whose script satisfies `scriptCtx`, then sorts by fee-per-byte
   * and packs to `maxBytes`. Redeems are only considered when `scriptCtx` says
   * the fork is active — pre-fork they can't be mined.
   */
  selectForBlock(state: State, maxBytes: number, scriptCtx?: SelectScriptContext): Transaction[] {
    const bySender = new Map<string, MempoolEntry[]>();
    const redeems: MempoolEntry[] = [];
    for (const e of this.entries.values()) {
      if (isRedeem(e.tx)) { redeems.push(e); continue; }
      const k = bytesToHex(e.tx.from);
      if (!bySender.has(k)) bySender.set(k, []);
      bySender.get(k)!.push(e);
    }

    const prefixes = new Map<string, MempoolEntry[]>();
    for (const [sender, list] of bySender) {
      let keep = this.mineablePrefix(state, sender, list).keep;
      // Pre-activation a Lock can't be mined; stop the prefix there so the
      // transfers ahead of it still flow (and the Lock waits for the fork).
      if (!scriptCtx?.scriptsActive) {
        const lockIdx = keep.findIndex((e) => isLock(e.tx));
        if (lockIdx >= 0) keep = keep.slice(0, lockIdx);
      }
      if (keep.length > 0) prefixes.set(sender, keep);
    }

    const redeemEligible: MempoolEntry[] = [];
    if (scriptCtx?.scriptsActive) {
      for (const e of redeems) {
        const lock = getLock(state, bytesToHex(e.tx.lockId!));
        if (!lock) continue; // lock must be confirmed in a prior block
        if (compareBytes(scriptHash(e.tx.redeemScript!), lock.scriptHash) !== 0) continue;
        if (e.tx.amount !== lock.amount || e.tx.fee > lock.amount) continue;
        const r = evalScript(e.tx.redeemScript!, e.tx.witness ?? [], {
          sighash: redeemSighash(e.tx),
          blockHeight: scriptCtx.blockHeight,
          blockMtp: scriptCtx.blockMtp,
        });
        if (r.ok) redeemEligible.push(e);
      }
    }

    // Pack by fee-per-byte, but only ever emit a sender's next nonce. Sorting
    // the whole pool by fee used to put a paid ClaimRewards ahead of an earlier
    // zero-fee Heartbeat, apply failed, and the miner fell back to empty blocks.
    const picked: Transaction[] = [];
    const usedLocks = new Set<string>();
    const cursor = new Map<string, number>();
    let bytesUsed = 0;
    while (true) {
      let best: MempoolEntry | null = null;
      let bestSender = '';
      for (const [sender, keep] of prefixes) {
        const i = cursor.get(sender) ?? 0;
        if (i >= keep.length) continue;
        const e = keep[i]!;
        if (!best || e.feePerByte > best.feePerByte || (e.feePerByte === best.feePerByte && e.tx.nonce < best.tx.nonce)) {
          best = e;
          bestSender = sender;
        }
      }
      for (const e of redeemEligible) {
        const lid = bytesToHex(e.tx.lockId!);
        if (usedLocks.has(lid)) continue;
        if (!best || e.feePerByte > best.feePerByte) {
          best = e;
          bestSender = '';
        }
      }
      if (!best) break;
      const sz = encodedTxLen(best.tx);
      if (bytesUsed + sz > maxBytes) break;
      if (isRedeem(best.tx)) {
        usedLocks.add(bytesToHex(best.tx.lockId!));
        redeemEligible.splice(redeemEligible.indexOf(best), 1);
      } else {
        cursor.set(bestSender, (cursor.get(bestSender) ?? 0) + 1);
      }
      picked.push(best.tx);
      bytesUsed += sz;
    }
    return picked;
  }

  list(): Transaction[] {
    return [...this.entries.values()].map((e) => e.tx);
  }

  /** Like `list()` but also exposes when each tx hit the pool, used by the UI. */
  listEntries(): Array<{ tx: Transaction; receivedAt: number; feePerByte: bigint }> {
    return [...this.entries.values()].map((e) => ({
      tx: e.tx,
      receivedAt: e.receivedAt,
      feePerByte: e.feePerByte,
    }));
  }

  clear(): void {
    this.entries.clear();
  }
}
