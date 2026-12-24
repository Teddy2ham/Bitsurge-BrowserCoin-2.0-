import { sign as edSign, verify as edVerify, type PrivateKey, type PublicKey, type Signature } from '../crypto/keys.js';
import { sha256 } from '../crypto/hash.js';
import { concat, u32be, u64be, u16be, readU32be, readU64be, readU16be, bytesToHex } from '../util/binary.js';
import { CHAIN_ID, MAX_MONEY } from './genesis.js';
import { MAX_SCRIPT_BYTES, MAX_WITNESS_ITEMS, MAX_PUSH_BYTES } from './script.js';
import { MAX_CHAT_CHARS, MAX_USERNAME_CHARS, MIN_USERNAME_CHARS } from '../bitsurge/tokenomics.js';

/**
 * Transaction kinds. `Transfer` is the original plain payment and its wire
 * encoding is byte-for-byte unchanged — existing blocks, hashes and signatures
 * remain valid. `Lock` and `Redeem` are the script-fork additions and only
 * become valid once the fork activates (see genesis.ts / blockchain.ts).
 */
export enum TxKind {
  Transfer = 0,
  Lock = 1,
  Redeem = 2,
  Chat = 3,
  Username = 4,
  PoolJoin = 5,
  PoolLeave = 6,
  ValidatorLock = 7,
  ClaimRewards = 8,
  ClaimFees = 9,
  VaultRedeem = 10,
  Heartbeat = 11,
}

/**
 * One transaction. A single "fat" interface (rather than a union) so that all
 * the existing transfer-only code paths keep compiling unchanged: `kind`
 * defaults to Transfer, and the script fields are only populated for Lock /
 * Redeem. Field meaning by kind:
 *
 *   Transfer: from→to moves `amount` (+`fee`), signed by `from`, ordered by `nonce`.
 *   Lock:     `from` locks `amount` (paying `fee`) under `scriptHash`, signed by
 *             `from`, ordered by `nonce`. `to` is unused.
 *   Redeem:   spends the lock `lockId`, paying `to` (`amount` − `fee`), authorized
 *             by `witness` satisfying `redeemScript`. `from`/`nonce`/`signature`
 *             are unused (replay protection comes from the lock being spent once).
 */
export interface Transaction {
  kind?: TxKind; // undefined ⇒ Transfer (keeps legacy construction working)
  from: PublicKey;     // 32 bytes
  to: PublicKey;       // 32 bytes
  amount: bigint;      // wei
  fee: bigint;         // wei
  nonce: number;       // per-sender, monotonically increasing
  signature: Signature; // 64 bytes
  // --- script extension (Lock / Redeem only) ---
  scriptHash?: Uint8Array;   // Lock: sha256(redeemScript)
  lockId?: Uint8Array;       // Redeem: the lock being spent (= txHash of the Lock)
  redeemScript?: Uint8Array; // Redeem: revealed script (must hash to lock.scriptHash)
  witness?: Uint8Array[];    // Redeem: stack inputs satisfying the script
  // --- BitSurge actions ---
  payload?: Uint8Array;      // Chat / Username / Pool / Heartbeat payload
  room?: number;             // Chat room: 0 network, 1 pool 1, 2 pool 2
  message?: string;          // Chat text or username
  poolId?: number;           // Pool join / heartbeat pool (0 = solo)
  lockDays?: number;         // Validator lock period
  hashrate?: bigint;         // Heartbeat committed hashrate (H/s)
  shares?: number;           // Heartbeat valid share count in the window
}

export function txKind(tx: Transaction): TxKind {
  return tx.kind ?? TxKind.Transfer;
}
export function isTransfer(tx: Transaction): boolean { return txKind(tx) === TxKind.Transfer; }
export function isLock(tx: Transaction): boolean { return txKind(tx) === TxKind.Lock; }
export function isRedeem(tx: Transaction): boolean { return txKind(tx) === TxKind.Redeem; }
export function isAccountTx(tx: Transaction): boolean { return !isRedeem(tx); }

/** BitSurge debited from the sender (excludes BitShard vault burns). */
export function surgeDebit(tx: Transaction): bigint {
  switch (txKind(tx)) {
    case TxKind.Transfer:
    case TxKind.Lock:
    case TxKind.ValidatorLock:
      return tx.amount + tx.fee;
    case TxKind.Redeem:
      return 0n;
    default:
      return tx.fee;
  }
}

/**
 * A ClaimRewards tx that only collects BitShards (`pendingSurge === 0` and
 * `pendingShards > 0`) may pay `fee = 0` so a zero-balance miner can claim
 * shards and later redeem them at the Genesis Vault.
 */
export function isShardsOnlyClaim(
  tx: Transaction,
  pendingSurge: bigint,
  pendingShards: bigint,
): boolean {
  return txKind(tx) === TxKind.ClaimRewards
    && tx.fee === 0n
    && pendingSurge === 0n
    && pendingShards > 0n;
}

/** Username, heartbeat, and pool join/leave are gas-free onboarding actions. */
export function isGasFreeAction(tx: Transaction): boolean {
  const kind = txKind(tx);
  return kind === TxKind.Username
    || kind === TxKind.Heartbeat
    || kind === TxKind.PoolJoin
    || kind === TxKind.PoolLeave;
}

/** First-4-bytes tags used to self-identify Lock / Redeem encodings on the wire. */
const LOCK_TAG = 0x4c4f434b; // 'LOCK'
const REDEEM_TAG = 0x52444d31; // 'RDM1'
const ACTION_TAGS: Record<number, number> = {
  [TxKind.Chat]: 0x43484154, // CHAT
  [TxKind.Username]: 0x4e414d45, // NAME
  [TxKind.PoolJoin]: 0x504a4f49, // PJOI
  [TxKind.PoolLeave]: 0x504c4556, // PLEV
  [TxKind.ValidatorLock]: 0x56414c44, // VALD
  [TxKind.ClaimRewards]: 0x434c4d52, // CLMR
  [TxKind.ClaimFees]: 0x434c4d46, // CLMF
  [TxKind.VaultRedeem]: 0x56524544, // VRED
  [TxKind.Heartbeat]: 0x42454154, // BEAT
};
const TAG_TO_KIND = new Map<number, TxKind>(
  Object.entries(ACTION_TAGS).map(([k, tag]) => [tag, Number(k) as TxKind]),
);

// ===========================================================================
// Transfer (legacy — UNCHANGED encoding)
// ===========================================================================

/** Length of the un-signed transfer preimage we sign over. */
export const TX_PREIMAGE_LEN = 4 /*chainId*/ + 32 /*from*/ + 32 /*to*/ + 8 /*amount*/ + 8 /*fee*/ + 4 /*nonce*/;

/** Length of a fully encoded transfer on the wire. */
export const TX_ENCODED_LEN = TX_PREIMAGE_LEN + 64; // + signature

/** Bytes that get hashed/signed, chain id + (from, to, amount, fee, nonce). */
export function txPreimage(tx: Omit<Transaction, 'signature'>): Uint8Array {
  return concat(
    u32be(CHAIN_ID),
    tx.from,
    tx.to,
    u64be(tx.amount),
    u64be(tx.fee),
    u32be(tx.nonce),
  );
}

function encodeTransfer(tx: Transaction): Uint8Array {
  return concat(txPreimage(tx), tx.signature);
}

function decodeTransfer(buf: Uint8Array, off: number): { tx: Transaction; next: number } {
  if (buf.length - off < TX_ENCODED_LEN) throw new Error('tx truncated');
  const chainId = readU32be(buf, off);
  if (chainId !== CHAIN_ID) throw new Error(`tx chain id mismatch (got ${chainId})`);
  let p = off + 4;
  const from = buf.slice(p, p + 32); p += 32;
  const to = buf.slice(p, p + 32); p += 32;
  const amount = readU64be(buf, p); p += 8;
  const fee = readU64be(buf, p); p += 8;
  const nonce = readU32be(buf, p); p += 4;
  const signature = buf.slice(p, p + 64); p += 64;
  return { tx: { kind: TxKind.Transfer, from, to, amount, fee, nonce, signature }, next: p };
}

// ===========================================================================
// Lock
// ===========================================================================

const ZERO32 = new Uint8Array(32);

/** Preimage the Lock's creator signs over (and which `from` is checked against). */
export function lockPreimage(tx: Omit<Transaction, 'signature'>): Uint8Array {
  return concat(
    u32be(LOCK_TAG),
    u32be(CHAIN_ID),
    tx.from,
    u64be(tx.amount),
    u64be(tx.fee),
    u32be(tx.nonce),
    tx.scriptHash ?? ZERO32,
  );
}

function encodeLock(tx: Transaction): Uint8Array {
  return concat(lockPreimage(tx), tx.signature);
}

function decodeLock(buf: Uint8Array, off: number): { tx: Transaction; next: number } {
  let p = off + 4; // skip LOCK_TAG
  const chainId = readU32be(buf, p); p += 4;
  if (chainId !== CHAIN_ID) throw new Error(`lock chain id mismatch (got ${chainId})`);
  const from = buf.slice(p, p + 32); p += 32;
  const amount = readU64be(buf, p); p += 8;
  const fee = readU64be(buf, p); p += 8;
  const nonce = readU32be(buf, p); p += 4;
  const scriptHash = buf.slice(p, p + 32); p += 32;
  const signature = buf.slice(p, p + 64); p += 64;
  return {
    tx: { kind: TxKind.Lock, from, to: new Uint8Array(32), amount, fee, nonce, signature, scriptHash },
    next: p,
  };
}

// ===========================================================================
// Redeem
// ===========================================================================

/**
 * The 32-byte message that every witness signature is verified against. It
 * commits to which lock is spent and exactly where the value goes, so a valid
 * signature cannot be replayed to redirect funds to a different destination.
 */
export function redeemSighash(tx: Transaction): Uint8Array {
  return sha256(concat(
    u32be(REDEEM_TAG),
    u32be(CHAIN_ID),
    tx.lockId ?? ZERO32,
    tx.to,
    u64be(tx.amount),
    u64be(tx.fee),
    tx.redeemScript ?? new Uint8Array(0),
  ));
}

function encodeRedeem(tx: Transaction): Uint8Array {
  const redeemScript = tx.redeemScript ?? new Uint8Array(0);
  const witness = tx.witness ?? [];
  const parts: Uint8Array[] = [
    u32be(REDEEM_TAG),
    tx.lockId ?? ZERO32,
    tx.to,
    u64be(tx.amount),
    u64be(tx.fee),
    u16be(redeemScript.length),
    redeemScript,
    new Uint8Array([witness.length]),
  ];
  for (const w of witness) {
    parts.push(u16be(w.length), w);
  }
  return concat(...parts);
}

function decodeRedeem(buf: Uint8Array, off: number): { tx: Transaction; next: number } {
  let p = off + 4; // skip REDEEM_TAG
  const lockId = buf.slice(p, p + 32); p += 32;
  const to = buf.slice(p, p + 32); p += 32;
  const amount = readU64be(buf, p); p += 8;
  const fee = readU64be(buf, p); p += 8;
  const scriptLen = readU16be(buf, p); p += 2;
  if (scriptLen > MAX_SCRIPT_BYTES) throw new Error('redeem script too long');
  const redeemScript = buf.slice(p, p + scriptLen); p += scriptLen;
  const witnessCount = buf[p]!; p += 1;
  if (witnessCount > MAX_WITNESS_ITEMS) throw new Error('too many witness items');
  const witness: Uint8Array[] = [];
  for (let i = 0; i < witnessCount; i++) {
    const wlen = readU16be(buf, p); p += 2;
    if (wlen > MAX_PUSH_BYTES) throw new Error('witness item too large');
    witness.push(buf.slice(p, p + wlen)); p += wlen;
  }
  return {
    tx: { kind: TxKind.Redeem, from: new Uint8Array(32), to, amount, fee, nonce: 0, signature: new Uint8Array(0), lockId, redeemScript, witness },
    next: p,
  };
}

// ===========================================================================
// Dispatch
// ===========================================================================

const TEXT = new TextEncoder();
const TEXT_DEC = new TextDecoder();

export function encodeUtf8(s: string): Uint8Array {
  return TEXT.encode(s);
}
export function decodeUtf8(b: Uint8Array): string {
  return TEXT_DEC.decode(b);
}

function actionPayload(tx: Transaction): Uint8Array {
  if (tx.payload) return tx.payload;
  switch (txKind(tx)) {
    case TxKind.Chat: {
      const msg = encodeUtf8(tx.message ?? '');
      return concat(new Uint8Array([tx.room ?? 0]), u16be(msg.length), msg);
    }
    case TxKind.Username:
      return encodeUtf8(tx.message ?? '');
    case TxKind.PoolJoin:
      return new Uint8Array([tx.poolId ?? 0]);
    case TxKind.Heartbeat:
      return concat(new Uint8Array([tx.poolId ?? 0]), u64be(tx.hashrate ?? 0n), u32be(tx.shares ?? 1));
    case TxKind.ValidatorLock:
      return concat(u64be(tx.amount), new Uint8Array([tx.lockDays ?? 30]));
    case TxKind.VaultRedeem:
      return u64be(tx.amount);
    default:
      return new Uint8Array(0);
  }
}

export function actionPreimage(tx: Omit<Transaction, 'signature'>): Uint8Array {
  const kind = txKind(tx as Transaction);
  const tag = ACTION_TAGS[kind];
  if (!tag) throw new Error('not an action tx');
  const payload = actionPayload(tx as Transaction);
  return concat(
    u32be(tag),
    u32be(CHAIN_ID),
    tx.from,
    u64be(tx.fee),
    u32be(tx.nonce),
    u16be(payload.length),
    payload,
  );
}

function encodeAction(tx: Transaction): Uint8Array {
  return concat(actionPreimage(tx), tx.signature);
}

function decodeAction(buf: Uint8Array, off: number, kind: TxKind): { tx: Transaction; next: number } {
  let p = off + 4;
  if (buf.length - off < 4 + 4 + 32 + 8 + 4 + 2 + 64) throw new Error('action tx truncated');
  const chainId = readU32be(buf, p); p += 4;
  if (chainId !== CHAIN_ID) throw new Error(`action chain id mismatch (got ${chainId})`);
  const from = buf.slice(p, p + 32); p += 32;
  const fee = readU64be(buf, p); p += 8;
  const nonce = readU32be(buf, p); p += 4;
  const plen = readU16be(buf, p); p += 2;
  if (buf.length - p < plen + 64) throw new Error('action payload truncated');
  const payload = buf.slice(p, p + plen); p += plen;
  const signature = buf.slice(p, p + 64); p += 64;
  const tx: Transaction = {
    kind,
    from,
    to: new Uint8Array(32),
    amount: 0n,
    fee,
    nonce,
    signature,
    payload,
  };
  hydrateAction(tx);
  return { tx, next: p };
}

function hydrateAction(tx: Transaction): void {
  const payload = tx.payload ?? new Uint8Array(0);
  switch (txKind(tx)) {
    case TxKind.Chat: {
      if (payload.length < 3) throw new Error('chat payload truncated');
      tx.room = payload[0];
      const len = readU16be(payload, 1);
      tx.message = decodeUtf8(payload.slice(3, 3 + len));
      break;
    }
    case TxKind.Username:
      tx.message = decodeUtf8(payload);
      break;
    case TxKind.PoolJoin:
      tx.poolId = payload[0] ?? 0;
      break;
    case TxKind.Heartbeat:
      if (payload.length < 13) throw new Error('heartbeat payload truncated');
      tx.poolId = payload[0] ?? 0;
      tx.hashrate = readU64be(payload, 1);
      tx.shares = readU32be(payload, 9);
      break;
    case TxKind.ValidatorLock:
      if (payload.length < 9) throw new Error('validator payload truncated');
      tx.amount = readU64be(payload, 0);
      tx.lockDays = payload[8];
      break;
    case TxKind.VaultRedeem:
      if (payload.length < 8) throw new Error('vault payload truncated');
      tx.amount = readU64be(payload, 0);
      break;
    default:
      break;
  }
}

export function encodeTx(tx: Transaction): Uint8Array {
  switch (txKind(tx)) {
    case TxKind.Lock: return encodeLock(tx);
    case TxKind.Redeem: return encodeRedeem(tx);
    case TxKind.Transfer: return encodeTransfer(tx);
    default: return encodeAction(tx);
  }
}

export function decodeTx(buf: Uint8Array, off = 0): { tx: Transaction; next: number } {
  if (buf.length - off < 4) throw new Error('tx truncated');
  const tag = readU32be(buf, off);
  if (tag === CHAIN_ID) return decodeTransfer(buf, off);
  if (tag === LOCK_TAG) return decodeLock(buf, off);
  if (tag === REDEEM_TAG) return decodeRedeem(buf, off);
  const kind = TAG_TO_KIND.get(tag);
  if (kind !== undefined) return decodeAction(buf, off, kind);
  throw new Error(`unknown tx tag 0x${tag.toString(16)}`);
}

export function txHash(tx: Transaction): Uint8Array {
  return sha256(encodeTx(tx));
}

/** Actual encoded byte length of any tx kind (transfers are always TX_ENCODED_LEN). */
export function encodedTxLen(tx: Transaction): number {
  return encodeTx(tx).length;
}

// ===========================================================================
// Construction helpers
// ===========================================================================

export function signTx(unsigned: Omit<Transaction, 'signature'>, privKey: PrivateKey): Transaction {
  const sig = edSign(txPreimage(unsigned), privKey);
  return { ...unsigned, kind: TxKind.Transfer, signature: sig };
}

/** Build + sign a BitSurge action tx (chat, pool, validator, claim, vault, …). */
export function signAction(unsigned: Omit<Transaction, 'signature'>, privKey: PrivateKey): Transaction {
  const base = { ...unsigned, payload: unsigned.payload ?? actionPayload(unsigned as Transaction) };
  const sig = edSign(actionPreimage(base), privKey);
  const tx = { ...base, signature: sig };
  hydrateAction(tx);
  return tx;
}

/** Build + sign a Lock tx. `scriptHash` must be sha256(redeemScript). */
export function signLock(unsigned: Omit<Transaction, 'signature' | 'kind'>, privKey: PrivateKey): Transaction {
  const base = { ...unsigned, kind: TxKind.Lock as const };
  const sig = edSign(lockPreimage(base), privKey);
  return { ...base, signature: sig };
}

/** The lock id used to reference a Lock later (its tx hash). */
export function lockIdOf(lockTx: Transaction): Uint8Array {
  return txHash(lockTx);
}

// ===========================================================================
// Verification / validation
// ===========================================================================

/** Verify the signature on a Transfer or Lock. Redeems carry no `from` signature. */
export function verifyTxSignature(tx: Transaction): boolean {
  if (isLock(tx)) {
    if (tx.from.length !== 32 || tx.signature.length !== 64 || (tx.scriptHash?.length ?? 0) !== 32) return false;
    return edVerify(tx.signature, lockPreimage(tx), tx.from);
  }
  if (isRedeem(tx)) return true;
  if (!isTransfer(tx)) {
    if (tx.from.length !== 32 || tx.signature.length !== 64) return false;
    return edVerify(tx.signature, actionPreimage(tx), tx.from);
  }
  if (tx.from.length !== 32 || tx.to.length !== 32 || tx.signature.length !== 64) return false;
  return edVerify(tx.signature, txPreimage(tx), tx.from);
}

/**
 * Structural sanity checks (no state, no script execution). Script execution for
 * Redeems happens in state.applyTx where the lock + block context are available.
 */
export function validateTxStructure(tx: Transaction): string | null {
  switch (txKind(tx)) {
    case TxKind.Lock: return validateLockStructure(tx);
    case TxKind.Redeem: return validateRedeemStructure(tx);
    case TxKind.Transfer: return validateTransferStructure(tx);
    default: return validateActionStructure(tx);
  }
}

function validateActionStructure(tx: Transaction): string | null {
  if (tx.from.length !== 32) return 'action: bad from';
  if (tx.fee < 0n) return 'fee negative';
  if (tx.fee > MAX_MONEY) return 'fee exceeds MAX_MONEY';
  if (tx.nonce < 0 || !Number.isInteger(tx.nonce)) return 'nonce invalid';
  if (!verifyTxSignature(tx)) return 'bad signature';
  switch (txKind(tx)) {
    case TxKind.Chat: {
      const msg = tx.message ?? '';
      if (msg.length < 1 || msg.length > MAX_CHAT_CHARS) return 'chat: bad length';
      const room = tx.room ?? 0;
      if (room !== 0 && room !== 1 && room !== 2) return 'chat: bad room';
      return null;
    }
    case TxKind.Username: {
      const name = tx.message ?? '';
      if (name.length < MIN_USERNAME_CHARS || name.length > MAX_USERNAME_CHARS) return 'username: bad length';
      if (!/^[A-Za-z0-9_]+$/.test(name)) return 'username: bad charset';
      return null;
    }
    case TxKind.PoolJoin:
      if (tx.poolId !== 1 && tx.poolId !== 2) return 'pool: bad id';
      return null;
    case TxKind.Heartbeat:
      if (tx.poolId !== 0 && tx.poolId !== 1 && tx.poolId !== 2) return 'heartbeat: bad pool';
      if ((tx.shares ?? 0) < 1) return 'heartbeat: need at least one valid share';
      return null;
    case TxKind.ValidatorLock:
      if (tx.amount <= 0n || tx.amount > MAX_MONEY) return 'validator: bad amount';
      if (tx.lockDays !== 30 && tx.lockDays !== 60 && tx.lockDays !== 90) return 'validator: bad period';
      return null;
    case TxKind.VaultRedeem:
      if (tx.amount <= 0n) return 'vault: nothing to redeem';
      return null;
    case TxKind.ClaimRewards:
      // fee = 0 is structurally valid; consensus admits it only for shards-only claims.
      return null;
    case TxKind.PoolLeave:
    case TxKind.ClaimFees:
      return null;
    default:
      return 'unknown action';
  }
}

function validateTransferStructure(tx: Transaction): string | null {
  if (tx.amount < 0n) return 'amount negative';
  if (tx.fee < 0n) return 'fee negative';
  if (tx.amount > MAX_MONEY) return 'amount exceeds MAX_MONEY';
  if (tx.fee > MAX_MONEY) return 'fee exceeds MAX_MONEY';
  if (tx.amount + tx.fee > MAX_MONEY) return 'amount + fee exceeds MAX_MONEY';
  if (tx.amount === 0n && tx.fee === 0n) return 'tx has no value';
  if (tx.nonce < 0 || !Number.isInteger(tx.nonce)) return 'nonce invalid';
  if (bytesToHex(tx.from) === bytesToHex(tx.to)) return 'self-send forbidden';
  if (!verifyTxSignature(tx)) return 'bad signature';
  return null;
}

function validateLockStructure(tx: Transaction): string | null {
  if (tx.from.length !== 32) return 'lock: bad from';
  if ((tx.scriptHash?.length ?? 0) !== 32) return 'lock: bad scriptHash';
  if (tx.amount < 0n || tx.fee < 0n) return 'lock: negative value';
  if (tx.amount > MAX_MONEY || tx.fee > MAX_MONEY) return 'lock: value exceeds MAX_MONEY';
  if (tx.amount + tx.fee > MAX_MONEY) return 'lock: amount + fee exceeds MAX_MONEY';
  if (tx.amount === 0n) return 'lock: nothing to lock';
  if (tx.nonce < 0 || !Number.isInteger(tx.nonce)) return 'lock: nonce invalid';
  if (!verifyTxSignature(tx)) return 'lock: bad signature';
  return null;
}

function validateRedeemStructure(tx: Transaction): string | null {
  if (tx.to.length !== 32) return 'redeem: bad destination';
  if ((tx.lockId?.length ?? 0) !== 32) return 'redeem: bad lockId';
  if (tx.amount < 0n || tx.fee < 0n) return 'redeem: negative value';
  if (tx.amount > MAX_MONEY) return 'redeem: amount exceeds MAX_MONEY';
  if (tx.fee > tx.amount) return 'redeem: fee exceeds claimed amount';
  const rs = tx.redeemScript;
  if (!rs || rs.length === 0) return 'redeem: empty script';
  if (rs.length > MAX_SCRIPT_BYTES) return 'redeem: script too long';
  const w = tx.witness ?? [];
  if (w.length > MAX_WITNESS_ITEMS) return 'redeem: too many witness items';
  for (const item of w) if (item.length > MAX_PUSH_BYTES) return 'redeem: witness item too large';
  return null;
}
