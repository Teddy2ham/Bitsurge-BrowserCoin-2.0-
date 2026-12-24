import { describe, expect, it } from 'vitest';
import { Blockchain } from '../chain/blockchain.js';
import { generateKeyPair } from '../crypto/keys.js';
import { signAction, TxKind } from '../chain/transaction.js';
import { getAccount, requiredGasFee } from '../chain/state.js';
import { buildBlock, fundWallet } from '../chain/testutil.js';

describe('on-chain chat inscriptions', () => {
  it('inscribes a network chat message and a block-win notification', async () => {
    const chain = new Blockchain();
    const alice = generateKeyPair();
    await fundWallet(chain, alice);

    const fee = requiredGasFee(chain.tipState);
    const nonce = getAccount(chain.tipState, alice.address).nonce;
    const chat = signAction(
      {
        kind: TxKind.Chat,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee,
        nonce,
        room: 0,
        message: 'This is fire!',
      },
      alice.privateKey,
    );
    expect(await chain.addBlock(await buildBlock(chain, alice.publicKey, [chat]))).toBeNull();

    const messages = chain.tipState.chat;
    expect(messages.some((m) => m.kind === 'chat' && m.text === 'This is fire!' && m.room === 0)).toBe(true);
    expect(messages.some((m) => m.kind === 'notification' && m.text.includes('Blockreward'))).toBe(true);
  });

  it('rejects pool chat from a wallet that is not in that pool', async () => {
    const chain = new Blockchain();
    const alice = generateKeyPair();
    await fundWallet(chain, alice);
    const fee = requiredGasFee(chain.tipState);
    const chat = signAction(
      {
        kind: TxKind.Chat,
        from: alice.publicKey,
        to: new Uint8Array(32),
        amount: 0n,
        fee,
        nonce: getAccount(chain.tipState, alice.address).nonce,
        room: 1,
        message: 'pool only',
      },
      alice.privateKey,
    );
    await expect(buildBlock(chain, alice.publicKey, [chat])).rejects.toThrow(/not a member/);
  });
});
