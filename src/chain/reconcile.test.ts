import { describe, expect, it } from 'vitest';
import { Blockchain } from './blockchain.js';
import { Mempool } from './mempool.js';
import { signTx, txHash } from './transaction.js';
import { generateKeyPair } from '../crypto/keys.js';
import { buildBlock, emptyMine, fundWallet } from './testutil.js';
import { getAccount } from './state.js';
import { bytesToHex } from '../util/binary.js';

/**
 * Mempool ↔ chain reconciliation: a tx must never be lost. It only leaves the
 * mempool when it confirms on the *canonical* chain, and a reorg that displaces
 * a block returns its txs to the pool so they can be re-mined.
 *
 * Kept in its own file (not chain.test.ts) so the Argon2id PoW these tests mine
 * doesn't push that file's single-worker CPU burst past vitest's RPC heartbeat.
 */

/**
 * Wire a mempool to a chain exactly like Node/api do via `onTipChanged`.
 * Returns the mempool for assertions.
 */
function wireMempool(chain: Blockchain): Mempool {
  const mp = new Mempool();
  chain.onTipChanged(({ confirmed, restored }) => {
    for (const tx of restored) mp.add(tx, chain.tipState);
    mp.removeMany(confirmed);
  });
  return mp;
}

describe('mempool ↔ chain reconciliation (no lost txs)', () => {
  it('evicts a tx only when it confirms on the canonical chain', async () => {
    const chain = new Blockchain();
    const mp = wireMempool(chain);
    const alice = generateKeyPair();
    const bob = generateKeyPair();

    await fundWallet(chain, alice);
    const tx = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: getAccount(chain.tipState, alice.address).nonce },
      alice.privateKey,
    );
    expect(mp.add(tx, chain.tipState)).toBeNull();
    const txHex = bytesToHex(txHash(tx));
    expect(mp.has(txHex)).toBe(true);

    // Confirm it in a canonical block — now it should leave the mempool.
    await chain.addBlock(await buildBlock(chain, alice.publicKey, [tx]));
    expect(mp.has(txHex)).toBe(false);
  });

  it('does NOT evict a tx that appears only in a losing fork block', async () => {
    const chain = new Blockchain();
    const mp = wireMempool(chain);
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const minerB = generateKeyPair();

    await fundWallet(chain, alice);
    const fundedHeight = chain.height;
    await chain.addBlock(await emptyMine(chain, minerB.publicKey));
    await chain.addBlock(await emptyMine(chain, minerB.publicKey));
    const tipAfter = chain.height;

    const tx = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: getAccount(chain.tipState, alice.address).nonce },
      alice.privateKey,
    );
    expect(mp.add(tx, chain.tipState)).toBeNull();
    const txHex = bytesToHex(txHash(tx));

    const sandbox = new Blockchain();
    const prefix = [...chain.iterateCanonical()].map((cb) => cb.block).filter((b) => b.header.height > 0 && b.header.height <= fundedHeight).sort((a, b) => a.header.height - b.header.height);
    for (const b of prefix) expect(await sandbox.addBlock(b)).toBeNull();
    const forkWithTx = await buildBlock(sandbox, minerB.publicKey, [tx]);
    const err = await chain.addBlock(forkWithTx);
    expect(err).toBeNull();
    expect(chain.height).toBe(tipAfter);
    expect(mp.has(txHex)).toBe(true);
  });

  it('restores displaced txs to the mempool on a reorg', async () => {
    const chain = new Blockchain();
    const mp = wireMempool(chain);
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const minerB = generateKeyPair();

    await fundWallet(chain, alice);
    const fundedHeight = chain.height;

    const tx = signTx(
      { from: alice.publicKey, to: bob.publicKey, amount: 1n, fee: 200n, nonce: getAccount(chain.tipState, alice.address).nonce },
      alice.privateKey,
    );
    mp.add(tx, chain.tipState);
    const a2 = await buildBlock(chain, alice.publicKey, [tx]);
    await chain.addBlock(a2);
    const txHex = bytesToHex(txHash(tx));
    expect(mp.has(txHex)).toBe(false);

    const sandbox = new Blockchain();
    const prefix = [...chain.iterateCanonical()].map((cb) => cb.block).filter((b) => b.header.height > 0 && b.header.height <= fundedHeight).sort((a, b) => a.header.height - b.header.height);
    for (const b of prefix) expect(await sandbox.addBlock(b)).toBeNull();
    const b2 = await emptyMine(sandbox, minerB.publicKey);
    await sandbox.addBlock(b2);
    const b3 = await emptyMine(sandbox, minerB.publicKey);
    await sandbox.addBlock(b3);

    await chain.addBlock(b2);
    expect(mp.has(txHex)).toBe(false);
    await chain.addBlock(b3);
    expect(chain.height).toBe(fundedHeight + 2);
    expect(mp.has(txHex)).toBe(true);
  });
});
