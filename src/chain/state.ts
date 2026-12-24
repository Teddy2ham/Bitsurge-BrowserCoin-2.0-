import { sha256 } from '../crypto/hash.js';
import { bytesToHex, hexToBytes, concat, u32be, u64be } from '../util/binary.js';
import { merkleRoot } from '../util/merkle.js';
import { blockReward, MAX_MINING_SUPPLY } from './genesis.js';
import { evalScript, scriptHash as hashScript, type ScriptContext } from './script.js';
import {
  redeemSighash,
  isGasFreeAction,
  isShardsOnlyClaim,
  surgeDebit,
  txHash,
  txKind,
  TxKind,
  type Transaction,
} from './transaction.js';
import {
  ACTIVE_MINER_WINDOW,
  DEV_TREASURY_ADDRESS,
  GAS_USAGE_WINDOW,
  MAX_VALIDATORS_PER_WALLET,
  POOL_COMMITMENT_SECONDS,
} from '../bitsurge/tokenomics.js';
import { dynamicGasFee, splitFee } from '../bitsurge/gas.js';
import { applyRedeem as applyVaultRedeem, initialVault, type VaultState } from '../bitsurge/vault.js';
import { distributeBitShards } from '../bitsurge/shards.js';
import { allocateValidatorFeePool } from '../bitsurge/validatorFees.js';
import { poolFeeAmount } from '../bitsurge/pools.js';
import {
  effectiveHashrate,
  nextMiningStreak,
  totalMultiplierMicro,
  type MiningStreak,
} from '../bitsurge/hashrate.js';

export interface Account {
  balance: bigint;
  nonce: number; // next expected tx nonce (starts at 0)
}

/**
 * A script-locked commitment: `amount` BRC redeemable by anyone who can satisfy
 * the script whose hash is `scriptHash`. Created by a Lock tx, deleted when
 * spent by a Redeem tx. Keyed in `State.locks` by lock-id hex (the Lock's hash).
 */
export interface Lock {
  amount: bigint;
  scriptHash: Uint8Array; // 32 bytes
  createdHeight: number;
}

export interface PoolMembership {
  poolId: number;
  joinTime: number;
  shares: number;
}

export interface ValidatorLockup {
  id: string;
  owner: string;
  amount: bigint;
  days: number;
  unlockTime: number;
}

export interface ChatInscription {
  height: number;
  timestamp: number;
  room: number;
  from: string;
  username: string;
  text: string;
  kind: 'chat' | 'notification';
}

export interface RewardHistory {
  solo: bigint;
  pool1: bigint;
  pool2: bigint;
}

/**
 * Full chain state: accounts, script locks, and BitSurge protocol maps
 * (BitShards, pending claims, pools, validators, vault, chat).
 */
export interface State {
  accounts: Map<string, Account>;
  locks: Map<string, Lock>;
  shards: Map<string, bigint>;
  pendingSurge: Map<string, bigint>;
  pendingShards: Map<string, bigint>;
  pendingFees: Map<string, bigint>;
  usernames: Map<string, string>;
  usernameOwners: Map<string, string>;
  pools: Map<string, PoolMembership>;
  validators: ValidatorLockup[];
  heartbeats: Map<string, { height: number; poolId: number; hashrate: bigint; shares: number }>;
  miningStreaks: Map<string, MiningStreak>;
  vault: VaultState;
  /** Dedicated 50% validator share of gas fees, separate from the BitShards vault. */
  validatorFeePool: bigint;
  chat: ChatInscription[];
  history: Map<string, RewardHistory>;
  recentTxCounts: number[];
  totalFeesRewarded: bigint;
  miningEmitted: bigint;
}

/** Everything a Redeem needs from its including block to be validated. */
export interface ApplyContext {
  scriptsActive: boolean;
  blockHeight: number;
  blockMtp: number;
  blockTimestamp?: number;
  /** Locks created earlier in THIS block, not yet spendable (see applyRedeem). */
  locksCreatedThisBlock: Set<string>;
}

export function emptyState(): State {
  return {
    accounts: new Map(),
    locks: new Map(),
    shards: new Map(),
    pendingSurge: new Map(),
    pendingShards: new Map(),
    pendingFees: new Map(),
    usernames: new Map(),
    usernameOwners: new Map(),
    pools: new Map(),
    validators: [],
    heartbeats: new Map(),
    miningStreaks: new Map(),
    vault: initialVault(),
    validatorFeePool: 0n,
    chat: [],
    history: new Map(),
    recentTxCounts: [],
    totalFeesRewarded: 0n,
    miningEmitted: 0n,
  };
}

export function getAccount(state: State, address: string): Account {
  return state.accounts.get(address) ?? { balance: 0n, nonce: 0 };
}

export function getLock(state: State, lockIdHex: string): Lock | undefined {
  return state.locks.get(lockIdHex);
}

export function getPendingSurge(state: State, address: string): bigint {
  return state.pendingSurge.get(address) ?? 0n;
}
export function getPendingShards(state: State, address: string): bigint {
  return state.pendingShards.get(address) ?? 0n;
}
export function getPendingFees(state: State, address: string): bigint {
  return state.pendingFees.get(address) ?? 0n;
}
export function getShards(state: State, address: string): bigint {
  return state.shards.get(address) ?? 0n;
}

export function lockedSurgeOf(state: State, address: string, now?: number): bigint {
  return state.validators
    .filter((v) => v.owner === address && (now === undefined || v.unlockTime > now))
    .reduce((s, v) => s + v.amount, 0n);
}

export function streakDaysOf(state: State, address: string): number {
  return state.miningStreaks.get(address)?.streak ?? 0;
}

export function minerMultiplier(state: State, address: string, now?: number): bigint {
  return totalMultiplierMicro(lockedSurgeOf(state, address, now), streakDaysOf(state, address));
}

export function minerEffectiveHashrate(state: State, address: string, baseHashrate: bigint, now?: number): bigint {
  return effectiveHashrate(baseHashrate, lockedSurgeOf(state, address, now), streakDaysOf(state, address));
}

function touchMiningStreak(state: State, address: string, timestamp: number): void {
  state.miningStreaks.set(address, nextMiningStreak(state.miningStreaks.get(address), timestamp));
}

function cloneMapBig(src: Map<string, bigint>): Map<string, bigint> {
  return new Map(src);
}

export function cloneState(s: State): State {
  const accounts = new Map<string, Account>();
  for (const [k, v] of s.accounts) accounts.set(k, { balance: v.balance, nonce: v.nonce });
  const locks = new Map<string, Lock>();
  for (const [k, v] of s.locks) locks.set(k, { amount: v.amount, scriptHash: v.scriptHash, createdHeight: v.createdHeight });
  const pools = new Map<string, PoolMembership>();
  for (const [k, v] of s.pools) pools.set(k, { ...v });
  const heartbeats = new Map<string, { height: number; poolId: number; hashrate: bigint; shares: number }>();
  for (const [k, v] of s.heartbeats) heartbeats.set(k, { ...v });
  const miningStreaks = new Map<string, MiningStreak>();
  for (const [k, v] of s.miningStreaks) miningStreaks.set(k, { ...v });
  const history = new Map<string, RewardHistory>();
  for (const [k, v] of s.history) history.set(k, { ...v });
  return {
    accounts,
    locks,
    shards: cloneMapBig(s.shards),
    pendingSurge: cloneMapBig(s.pendingSurge),
    pendingShards: cloneMapBig(s.pendingShards),
    pendingFees: cloneMapBig(s.pendingFees),
    usernames: new Map(s.usernames),
    usernameOwners: new Map(s.usernameOwners),
    pools,
    validators: s.validators.map((v) => ({ ...v })),
    heartbeats,
    miningStreaks,
    vault: { ...s.vault },
    validatorFeePool: s.validatorFeePool,
    chat: s.chat.map((c) => ({ ...c })),
    history,
    recentTxCounts: [...s.recentTxCounts],
    totalFeesRewarded: s.totalFeesRewarded,
    miningEmitted: s.miningEmitted,
  };
}

// --- persistence rows (snapshots) ------------------------------------------
/** Account row: [addressHex, balance(decimal), nonce]. */
export type StateRow = [string, string, number];
/** Lock row: [lockIdHex, amount(decimal), scriptHashHex, createdHeight]. */
export type LockRow = [string, string, string, number];

export interface ExtraStateSnapshot {
  shards: [string, string][];
  pendingSurge: [string, string][];
  pendingShards: [string, string][];
  pendingFees: [string, string][];
  usernames: [string, string][];
  usernameOwners: [string, string][];
  pools: [string, number, number, number][];
  validators: [string, string, string, number, number][];
  heartbeats: [string, number, number, string, number][];
  miningStreaks?: [string, number, number][];
  vaultReserve: string;
  shardsBurned: string;
  validatorFeePool: string;
  chat: ChatInscription[];
  history: [string, string, string, string][];
  recentTxCounts: number[];
  totalFeesRewarded: string;
  miningEmitted: string;
}

export function serializeState(s: State): StateRow[] {
  const out: StateRow[] = [];
  for (const [k, v] of s.accounts) out.push([k, v.balance.toString(), v.nonce]);
  return out;
}

export function serializeLocks(s: State): LockRow[] {
  const out: LockRow[] = [];
  for (const [k, v] of s.locks) out.push([k, v.amount.toString(), bytesToHex(v.scriptHash), v.createdHeight]);
  return out;
}

function serBig(m: Map<string, bigint>): [string, string][] {
  return [...m.entries()].map(([k, v]) => [k, v.toString()]);
}
function deBig(rows: [string, string][] | undefined): Map<string, bigint> {
  const m = new Map<string, bigint>();
  for (const [k, v] of rows ?? []) m.set(k, BigInt(v));
  return m;
}

export function serializeExtra(s: State): ExtraStateSnapshot {
  return {
    shards: serBig(s.shards),
    pendingSurge: serBig(s.pendingSurge),
    pendingShards: serBig(s.pendingShards),
    pendingFees: serBig(s.pendingFees),
    usernames: [...s.usernames.entries()],
    usernameOwners: [...s.usernameOwners.entries()],
    pools: [...s.pools.entries()].map(([k, v]) => [k, v.poolId, v.joinTime, v.shares]),
    validators: s.validators.map((v) => [v.id, v.owner, v.amount.toString(), v.days, v.unlockTime]),
    heartbeats: [...s.heartbeats.entries()].map(([k, v]) => [k, v.height, v.poolId, v.hashrate.toString(), v.shares]),
    miningStreaks: [...s.miningStreaks.entries()].map(([k, v]) => [k, v.lastDay, v.streak]),
    vaultReserve: s.vault.reserve.toString(),
    shardsBurned: s.vault.shardsBurned.toString(),
    validatorFeePool: s.validatorFeePool.toString(),
    chat: s.chat.map((c) => ({ ...c })),
    history: [...s.history.entries()].map(([k, v]) => [k, v.solo.toString(), v.pool1.toString(), v.pool2.toString()]),
    recentTxCounts: [...s.recentTxCounts],
    totalFeesRewarded: s.totalFeesRewarded.toString(),
    miningEmitted: s.miningEmitted.toString(),
  };
}

/** Round-trip helper used by snapshot restore and tests. */
export function restoreState(s: State): State {
  return deserializeState(serializeState(s), serializeLocks(s), serializeExtra(s));
}

/** Rebuild state from rows. Inverse of serializeState + serializeLocks. */
export function deserializeState(rows: StateRow[], lockRows: LockRow[] = [], extra?: ExtraStateSnapshot): State {
  const state = emptyState();
  for (const [k, b, n] of rows) state.accounts.set(k, { balance: BigInt(b), nonce: n });
  for (const [id, amt, sh, h] of lockRows) state.locks.set(id, { amount: BigInt(amt), scriptHash: hexToBytes(sh), createdHeight: h });
  if (!extra) return state;
  state.shards = deBig(extra.shards);
  state.pendingSurge = deBig(extra.pendingSurge);
  state.pendingShards = deBig(extra.pendingShards);
  state.pendingFees = deBig(extra.pendingFees);
  state.usernames = new Map(extra.usernames);
  state.usernameOwners = new Map(extra.usernameOwners);
  for (const [k, poolId, joinTime, shares] of extra.pools) state.pools.set(k, { poolId, joinTime, shares });
  state.validators = extra.validators.map(([id, owner, amount, days, unlockTime]) => ({
    id, owner, amount: BigInt(amount), days, unlockTime,
  }));
  for (const row of extra.heartbeats) {
    const [k, height, poolId, hashrate, shares] = row;
    state.heartbeats.set(k, { height, poolId, hashrate: BigInt(hashrate ?? '0'), shares: shares ?? 1 });
  }
  for (const [k, lastDay, streak] of extra.miningStreaks ?? []) {
    state.miningStreaks.set(k, { lastDay, streak });
  }
  state.vault = { reserve: BigInt(extra.vaultReserve), shardsBurned: BigInt(extra.shardsBurned) };
  state.validatorFeePool = BigInt(extra.validatorFeePool ?? '0');
  state.chat = extra.chat.map((c) => ({ ...c }));
  for (const [k, solo, pool1, pool2] of extra.history) {
    state.history.set(k, { solo: BigInt(solo), pool1: BigInt(pool1), pool2: BigInt(pool2) });
  }
  state.recentTxCounts = [...extra.recentTxCounts];
  state.totalFeesRewarded = BigInt(extra.totalFeesRewarded);
  state.miningEmitted = BigInt(extra.miningEmitted);
  return state;
}

function hexToFixed32(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function accountsMerkleRoot(state: State): Uint8Array {
  const keys = [...state.accounts.keys()].sort();
  if (keys.length === 0) return new Uint8Array(32);
  const leaves: Uint8Array[] = [];
  for (const k of keys) {
    const a = state.accounts.get(k)!;
    if (a.balance === 0n && a.nonce === 0) continue;
    leaves.push(concat(hexToFixed32(k), u64be(a.balance), u32be(a.nonce)));
  }
  return merkleRoot(leaves);
}

function locksMerkleRoot(state: State): Uint8Array {
  const keys = [...state.locks.keys()].sort();
  const leaves: Uint8Array[] = [];
  for (const k of keys) {
    const l = state.locks.get(k)!;
    leaves.push(concat(hexToFixed32(k), u64be(l.amount), l.scriptHash, u32be(l.createdHeight)));
  }
  return merkleRoot(leaves);
}

function extraRoot(state: State): Uint8Array {
  const parts: Uint8Array[] = [
    u64be(state.vault.reserve),
    u64be(state.vault.shardsBurned),
    u64be(state.validatorFeePool),
    u64be(state.totalFeesRewarded),
    u64be(state.miningEmitted),
    u32be(state.chat.length),
    u32be(state.validators.length),
    u32be(state.recentTxCounts.length),
  ];
  const maps: Array<Map<string, bigint>> = [state.shards, state.pendingSurge, state.pendingShards, state.pendingFees];
  for (const m of maps) {
    for (const k of [...m.keys()].sort()) {
      parts.push(hexToFixed32(k), u64be(m.get(k)!));
    }
    parts.push(u32be(m.size));
  }
  for (const k of [...state.usernames.keys()].sort()) {
    const name = new TextEncoder().encode(state.usernames.get(k)!);
    parts.push(hexToFixed32(k), u32be(name.length), name);
  }
  for (const k of [...state.pools.keys()].sort()) {
    const p = state.pools.get(k)!;
    parts.push(hexToFixed32(k), u32be(p.poolId), u32be(p.joinTime), u32be(p.shares));
  }
  for (const v of [...state.validators].sort((a, b) => a.id.localeCompare(b.id))) {
    parts.push(hexToFixed32(v.owner), u64be(v.amount), u32be(v.days), u32be(v.unlockTime));
  }
  for (const c of state.chat) {
    const text = new TextEncoder().encode(c.text);
    parts.push(u32be(c.height), u32be(c.room), u32be(text.length), text);
  }
  for (const k of [...state.heartbeats.keys()].sort()) {
    const hb = state.heartbeats.get(k)!;
    parts.push(hexToFixed32(k), u32be(hb.height), u32be(hb.poolId), u64be(hb.hashrate), u32be(hb.shares));
  }
  for (const k of [...state.miningStreaks.keys()].sort()) {
    const st = state.miningStreaks.get(k)!;
    parts.push(hexToFixed32(k), u32be(st.lastDay), u32be(st.streak));
  }
  for (const n of state.recentTxCounts) parts.push(u32be(n));
  return sha256(concat(...parts));
}

/**
 * Deterministic root of state. Commits to accounts, locks, and BitSurge maps.
 */
export function stateRoot(state: State): Uint8Array {
  const accountsRoot = accountsMerkleRoot(state);
  const locksRoot = state.locks.size === 0 ? new Uint8Array(32) : locksMerkleRoot(state);
  return sha256(concat(accountsRoot, locksRoot, extraRoot(state)));
}

export function requiredGasFee(state: State): bigint {
  return dynamicGasFee({
    recentTxCounts: state.recentTxCounts,
    validatorCount: activeValidators(state).length,
  });
}

export function activeValidators(state: State, now?: number): ValidatorLockup[] {
  if (now === undefined) return state.validators;
  return state.validators.filter((v) => v.unlockTime > now);
}

function bump(map: Map<string, bigint>, key: string, delta: bigint): void {
  const next = (map.get(key) ?? 0n) + delta;
  if (next === 0n) map.delete(key);
  else map.set(key, next);
}

function debitSender(state: State, tx: Transaction, extraSurge = 0n): string | null {
  const fromHex = bytesToHex(tx.from);
  const sender = getAccount(state, fromHex);
  const total = surgeDebit(tx) + extraSurge;
  if (sender.balance < total) return 'insufficient balance';
  if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;
  sender.balance -= total;
  sender.nonce += 1;
  if (sender.balance === 0n && sender.nonce === 0) state.accounts.delete(fromHex);
  else state.accounts.set(fromHex, sender);
  return null;
}

function displayName(state: State, address: string): string {
  return state.usernames.get(address) ?? address.slice(0, 8);
}

/**
 * Apply a single transaction to state, mutating in place. Returns null on
 * success or an error string. Caller clones state if rollback may be needed.
 * Coinbase rewards are NOT applied here — see applyBlockTxs.
 */
export function applyTx(state: State, tx: Transaction, ctx: ApplyContext): string | null {
  switch (txKind(tx)) {
    case TxKind.Lock:
      if (!ctx.scriptsActive) return 'lock tx before fork activation';
      return applyLock(state, tx, ctx);
    case TxKind.Redeem:
      if (!ctx.scriptsActive) return 'redeem tx before fork activation';
      return applyRedeem(state, tx, ctx);
    case TxKind.Transfer:
      return applyTransfer(state, tx);
    default:
      return applyAction(state, tx, ctx);
  }
}

function applyTransfer(state: State, tx: Transaction): string | null {
  const fromHex = bytesToHex(tx.from);
  const toHex = bytesToHex(tx.to);

  const sender = getAccount(state, fromHex);
  const total = tx.amount + tx.fee;
  if (sender.balance < total) return 'insufficient balance';
  if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;

  sender.balance -= total;
  sender.nonce += 1;
  if (sender.balance === 0n && sender.nonce === 0) {
    state.accounts.delete(fromHex);
  } else {
    state.accounts.set(fromHex, sender);
  }

  const recipient = getAccount(state, toHex);
  recipient.balance += tx.amount;
  state.accounts.set(toHex, recipient);

  return null;
}

/** Lock: debit `from` (amount + fee), move `amount` into a new script lock. */
function applyLock(state: State, tx: Transaction, ctx: ApplyContext): string | null {
  const fromHex = bytesToHex(tx.from);
  const sender = getAccount(state, fromHex);
  const total = tx.amount + tx.fee;
  if (sender.balance < total) return 'insufficient balance';
  if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;

  const lockId = bytesToHex(txHash(tx));
  if (state.locks.has(lockId)) return 'lock id already exists';

  sender.balance -= total;
  sender.nonce += 1;
  if (sender.balance === 0n && sender.nonce === 0) {
    state.accounts.delete(fromHex);
  } else {
    state.accounts.set(fromHex, sender);
  }

  state.locks.set(lockId, {
    amount: tx.amount,
    scriptHash: tx.scriptHash!,
    createdHeight: ctx.blockHeight,
  });
  ctx.locksCreatedThisBlock.add(lockId);
  return null;
}

/** Redeem: satisfy a lock's script, delete it, pay `to` (lock.amount − fee). */
function applyRedeem(state: State, tx: Transaction, ctx: ApplyContext): string | null {
  const lockId = bytesToHex(tx.lockId!);
  const lock = state.locks.get(lockId);
  if (!lock) return 'unknown or already-spent lock';
  if (ctx.locksCreatedThisBlock.has(lockId)) return 'lock not spendable in its creation block';

  const redeemScript = tx.redeemScript!;
  if (compareScriptHash(hashScript(redeemScript), lock.scriptHash) !== 0) return 'redeem script does not match lock';
  if (tx.amount !== lock.amount) return 'redeem amount mismatch';
  if (tx.fee > lock.amount) return 'redeem fee exceeds locked amount';

  const sctx: ScriptContext = {
    sighash: redeemSighash(tx),
    blockHeight: ctx.blockHeight,
    blockMtp: ctx.blockMtp,
  };
  const r = evalScript(redeemScript, tx.witness ?? [], sctx);
  if (!r.ok) return `script failed: ${r.error}`;

  state.locks.delete(lockId);
  const payout = lock.amount - tx.fee;
  if (payout > 0n) {
    const toHex = bytesToHex(tx.to);
    const recipient = getAccount(state, toHex);
    recipient.balance += payout;
    state.accounts.set(toHex, recipient);
  }
  return null;
}

function applyAction(state: State, tx: Transaction, ctx: ApplyContext): string | null {
  const minFee = requiredGasFee(state);
  const fromHex = bytesToHex(tx.from);
  const shardsOnlyClaim = isShardsOnlyClaim(
    tx,
    getPendingSurge(state, fromHex),
    getPendingShards(state, fromHex),
  );
  const feeExempt = isGasFreeAction(tx) || shardsOnlyClaim;
  if (!feeExempt && tx.fee < minFee) return 'fee below dynamic gas';
  const ts = ctx.blockTimestamp ?? ctx.blockMtp;

  switch (txKind(tx)) {
    case TxKind.Username: {
      if (state.usernames.has(fromHex)) return 'username already set';
      const name = tx.message ?? '';
      const key = name.toLowerCase();
      if (state.usernameOwners.has(key)) return 'username taken';
      const err = debitSender(state, tx);
      if (err) return err;
      state.usernames.set(fromHex, name);
      state.usernameOwners.set(key, fromHex);
      return null;
    }
    case TxKind.Chat: {
      const room = tx.room ?? 0;
      if (room !== 0) {
        const mem = state.pools.get(fromHex);
        if (!mem || mem.poolId !== room) return 'chat: not a member of this pool';
      }
      const err = debitSender(state, tx);
      if (err) return err;
      state.chat.push({
        height: ctx.blockHeight,
        timestamp: ts,
        room,
        from: fromHex,
        username: displayName(state, fromHex),
        text: tx.message ?? '',
        kind: 'chat',
      });
      return null;
    }
    case TxKind.PoolJoin: {
      if (state.pools.has(fromHex)) return 'already in a pool';
      const err = debitSender(state, tx);
      if (err) return err;
      state.pools.set(fromHex, { poolId: tx.poolId ?? 1, joinTime: ts, shares: 0 });
      return null;
    }
    case TxKind.PoolLeave: {
      const mem = state.pools.get(fromHex);
      if (!mem) return 'not in a pool';
      if (ts < mem.joinTime + POOL_COMMITMENT_SECONDS) return 'pool commitment still active';
      const err = debitSender(state, tx);
      if (err) return err;
      state.pools.delete(fromHex);
      return null;
    }
    case TxKind.ValidatorLock: {
      const mine = state.validators.filter((v) => v.owner === fromHex);
      if (mine.length >= MAX_VALIDATORS_PER_WALLET) return 'validator limit reached';
      const err = debitSender(state, tx);
      if (err) return err;
      const days = tx.lockDays ?? 30;
      state.validators.push({
        id: bytesToHex(txHash(tx)),
        owner: fromHex,
        amount: tx.amount,
        days,
        unlockTime: ts + days * 24 * 60 * 60,
      });
      return null;
    }
    case TxKind.ClaimRewards: {
      const pendingS = getPendingSurge(state, fromHex);
      const pendingH = getPendingShards(state, fromHex);
      if (pendingS === 0n && pendingH === 0n) return 'nothing to claim';
      return finishClaimRewards(state, tx, fromHex, pendingS, pendingH);
    }
    case TxKind.ClaimFees: {
      const pending = getPendingFees(state, fromHex);
      if (pending === 0n) return 'nothing to claim';
      const sender = getAccount(state, fromHex);
      if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;
      if (sender.balance >= tx.fee) {
        sender.balance = sender.balance - tx.fee + pending;
      } else if (pending >= tx.fee) {
        sender.balance += pending - tx.fee;
      } else {
        return 'insufficient balance';
      }
      sender.nonce += 1;
      state.accounts.set(fromHex, sender);
      state.pendingFees.delete(fromHex);
      return null;
    }
    case TxKind.VaultRedeem: {
      const shards = getShards(state, fromHex);
      if (shards < tx.amount) return 'insufficient BitShards';
      const sender = getAccount(state, fromHex);
      if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;
      const { vault, payout } = applyVaultRedeem(state.vault, tx.amount);
      let credit = payout;
      if (sender.balance >= tx.fee) {
        sender.balance -= tx.fee;
      } else if (payout >= tx.fee) {
        credit = payout - tx.fee;
      } else {
        return 'payout below gas fee';
      }
      sender.nonce += 1;
      sender.balance += credit;
      state.accounts.set(fromHex, sender);
      const nextShards = shards - tx.amount;
      if (nextShards === 0n) state.shards.delete(fromHex);
      else state.shards.set(fromHex, nextShards);
      state.vault = vault;
      return null;
    }
    case TxKind.Heartbeat: {
      const err = debitSender(state, tx);
      if (err) return err;
      const poolId = tx.poolId ?? 0;
      const mem = state.pools.get(fromHex);
      if (poolId !== 0 && (!mem || mem.poolId !== poolId)) return 'heartbeat: pool mismatch';
      if (poolId === 0 && mem) return 'heartbeat: still in a pool';
      state.heartbeats.set(fromHex, {
        height: ctx.blockHeight,
        poolId,
        hashrate: tx.hashrate ?? 0n,
        shares: tx.shares ?? 1,
      });
      touchMiningStreak(state, fromHex, ts);
      if (mem) {
        mem.shares += 1;
        state.pools.set(fromHex, mem);
      }
      return null;
    }
    default:
      return 'unknown action';
  }
}

function finishClaimRewards(
  state: State,
  tx: Transaction,
  fromHex: string,
  pendingS: bigint,
  pendingH: bigint,
): string | null {
  const sender = getAccount(state, fromHex);
  if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;
  let feeFromPending = false;
  if (sender.balance >= tx.fee) {
    sender.balance -= tx.fee;
  } else if (pendingS >= tx.fee) {
    feeFromPending = true;
  } else {
    return 'insufficient balance';
  }
  sender.nonce += 1;
  sender.balance += feeFromPending ? pendingS - tx.fee : pendingS;
  state.accounts.set(fromHex, sender);
  if (pendingH > 0n) bump(state.shards, fromHex, pendingH);
  state.pendingSurge.delete(fromHex);
  state.pendingShards.delete(fromHex);
  return null;
}

function compareScriptHash(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return 1;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return 1;
  return 0;
}

function creditHistory(state: State, address: string, amount: bigint, poolId: number): void {
  const h = state.history.get(address) ?? { solo: 0n, pool1: 0n, pool2: 0n };
  if (poolId === 1) h.pool1 += amount;
  else if (poolId === 2) h.pool2 += amount;
  else h.solo += amount;
  state.history.set(address, h);
}

function activeMiners(state: State, height: number, minerHex: string, now?: number): { address: string; hashrate: bigint }[] {
  const map = new Map<string, bigint>();
  map.set(minerHex, 1n);
  for (const [addr, hb] of state.heartbeats) {
    if (height - hb.height <= ACTIVE_MINER_WINDOW && hb.shares >= 1) {
      map.set(addr, hb.hashrate > 0n ? hb.hashrate : 1n);
    }
  }
  return [...map.entries()].map(([address, hashrate]) => ({
    address,
    hashrate: minerEffectiveHashrate(state, address, hashrate, now),
  }));
}

function unlockExpiredValidators(state: State, timestamp: number): void {
  const keep: ValidatorLockup[] = [];
  for (const v of state.validators) {
    if (v.unlockTime <= timestamp) {
      const acct = getAccount(state, v.owner);
      acct.balance += v.amount;
      state.accounts.set(v.owner, acct);
    } else {
      keep.push(v);
    }
  }
  state.validators = keep;
}

function distributeFees(state: State, totalFees: bigint, timestamp: number): void {
  if (totalFees <= 0n) return;
  const split = splitFee(totalFees);
  state.vault.reserve += split.vault;
  if (split.dev > 0n) {
    const dev = getAccount(state, DEV_TREASURY_ADDRESS);
    dev.balance += split.dev;
    state.accounts.set(DEV_TREASURY_ADDRESS, dev);
  }
  // 50% of gas fees land in the dedicated Validator Fee Pool, never the BitShards vault.
  state.validatorFeePool += split.validators;
  const live = timestamp > 0
    ? state.validators.filter((v) => v.unlockTime > timestamp)
    : state.validators;
  if (state.validatorFeePool > 0n && live.length > 0) {
    const shares = allocateValidatorFeePool(state.validatorFeePool, live);
    for (const [owner, share] of shares) bump(state.pendingFees, owner, share);
    state.totalFeesRewarded += state.validatorFeePool;
    state.validatorFeePool = 0n;
  }
}

/**
 * Apply all transactions in a block, split fees, credit pending mining
 * rewards + BitShards, inscribe the block-win notification, and unlock
 * matured validator positions.
 */
export function applyBlockTxs(
  state: State,
  height: number,
  miner: Uint8Array,
  txs: Transaction[],
  block: { scriptsActive: boolean; blockMtp: number; blockTimestamp?: number } = { scriptsActive: false, blockMtp: 0 },
): string | null {
  const ctx: ApplyContext = {
    scriptsActive: block.scriptsActive,
    blockHeight: height,
    blockMtp: block.blockMtp,
    blockTimestamp: block.blockTimestamp ?? block.blockMtp,
    locksCreatedThisBlock: new Set(),
  };
  let totalFees = 0n;
  for (const tx of txs) {
    const err = applyTx(state, tx, ctx);
    if (err) return `tx ${bytesToHex(txHash(tx)).slice(0, 8)}…: ${err}`;
    totalFees += tx.fee;
  }

  distributeFees(state, totalFees, ctx.blockTimestamp ?? 0);
  unlockExpiredValidators(state, ctx.blockTimestamp ?? 0);

  const minerHex = bytesToHex(miner);
  let reward = blockReward(height);
  const remainingMineable = MAX_MINING_SUPPLY - state.miningEmitted;
  if (reward > remainingMineable) reward = remainingMineable > 0n ? remainingMineable : 0n;
  // Integer halvings leave a few base units of dust; pay that dust on the
  // first block whose scheduled subsidy drops to zero so mining still emits
  // exactly 21,000 BitSurge.
  if (reward === 0n && remainingMineable > 0n) reward = remainingMineable;
  state.miningEmitted += reward;

  const membership = state.pools.get(minerHex);
  if (membership) {
    const ts = ctx.blockTimestamp ?? 0;
    const fee = poolFeeAmount(reward, membership.poolId, ts);
    if (fee > 0n) {
      const dev = getAccount(state, DEV_TREASURY_ADDRESS);
      dev.balance += fee;
      state.accounts.set(DEV_TREASURY_ADDRESS, dev);
    }
    const distributable = reward - fee;
    const members = [...state.pools.entries()].filter(([, m]) => m.poolId === membership.poolId);
    members.sort((a, b) => a[0].localeCompare(b[0]));
    const weights = members.map(([addr, m]) => {
      const hb = state.heartbeats.get(addr);
      const base = hb && hb.hashrate > 0n ? hb.hashrate : BigInt(Math.max(m.shares, 1));
      const weight = minerEffectiveHashrate(state, addr, base, ts);
      return weight > 0n ? weight : 1n;
    });
    const totalShares = weights.reduce((s, w) => s + w, 0n);
    let paid = 0n;
    for (let i = 0; i < members.length; i++) {
      const [addr, m] = members[i]!;
      const weight = weights[i]!;
      const share = i === members.length - 1
        ? distributable - paid
        : (distributable * weight) / totalShares;
      bump(state.pendingSurge, addr, share);
      creditHistory(state, addr, share, membership.poolId);
      paid += share;
    }
    for (const [addr, m] of members) {
      m.shares = 0;
      state.pools.set(addr, m);
    }
  } else {
    bump(state.pendingSurge, minerHex, reward);
    creditHistory(state, minerHex, reward, 0);
  }

  touchMiningStreak(state, minerHex, ctx.blockTimestamp ?? 0);
  const miners = activeMiners(state, height, minerHex, ctx.blockTimestamp ?? 0);
  const shardPayouts = distributeBitShards(height, miners);
  for (const [addr, share] of shardPayouts) bump(state.pendingShards, addr, share);

  const winnerName = displayName(state, minerHex);
  const rewardLabel = formatReward(reward);
  state.chat.push({
    height,
    timestamp: ctx.blockTimestamp ?? 0,
    room: 0,
    from: minerHex,
    username: 'NOTIFICATION',
    text: `User ${winnerName} just won Blockreward #${height} for ${rewardLabel} BitSurge. Congratulations!`,
    kind: 'notification',
  });

  state.recentTxCounts.push(txs.length);
  if (state.recentTxCounts.length > GAS_USAGE_WINDOW) {
    state.recentTxCounts = state.recentTxCounts.slice(-GAS_USAGE_WINDOW);
  }
  return null;
}

function formatReward(wei: bigint): string {
  const whole = wei / 100_000_000n;
  const frac = wei % 100_000_000n;
  if (frac === 0n) return whole.toString();
  return `${whole}.${frac.toString().padStart(8, '0').replace(/0+$/, '')}`;
}
