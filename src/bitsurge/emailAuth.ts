import { sign, type KeyPair } from '../crypto/keys.js';
import { bytesToHex } from '../util/binary.js';

export function emailAuthMessage(input: {
  action: string;
  address: string;
  email?: string;
  kind?: string;
  ts: number;
}): string {
  return [
    'bitsurge-email-v1',
    `action:${input.action}`,
    `address:${input.address.toLowerCase()}`,
    `email:${(input.email ?? '').toLowerCase()}`,
    `kind:${input.kind ?? ''}`,
    `ts:${input.ts}`,
  ].join('\n');
}

export function signEmailAuth(
  wallet: KeyPair,
  input: { action: string; email?: string; kind?: string; ts?: number },
): { address: string; ts: number; signature: string } {
  const ts = input.ts ?? Date.now();
  const message = new TextEncoder().encode(emailAuthMessage({
    action: input.action,
    address: wallet.address,
    email: input.email,
    kind: input.kind,
    ts,
  }));
  return {
    address: wallet.address,
    ts,
    signature: bytesToHex(sign(message, wallet.privateKey)),
  };
}
