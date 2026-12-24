import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2';

ed.etc.sha512Sync = (...messages) => sha512(ed.etc.concatBytes(...messages));

const ADDRESS_RE = /^[0-9a-f]{64}$/i;
const SIG_RE = /^[0-9a-f]{128}$/i;
const MAX_SKEW_MS = 5 * 60 * 1000;

export function emailAuthMessage({ action, address, email = '', kind = '', ts }) {
  return [
    'bitsurge-email-v1',
    `action:${action}`,
    `address:${String(address).toLowerCase()}`,
    `email:${String(email).toLowerCase()}`,
    `kind:${kind}`,
    `ts:${ts}`,
  ].join('\n');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function verifyWalletAuth(input, expected, now = Date.now()) {
  const address = String(input?.address ?? '').trim().toLowerCase();
  const signature = String(input?.signature ?? '').trim().toLowerCase();
  const ts = Number(input?.ts);
  if (!ADDRESS_RE.test(address)) return { ok: false, error: 'invalid wallet address' };
  if (!SIG_RE.test(signature)) return { ok: false, error: 'wallet signature required' };
  if (!Number.isFinite(ts) || Math.abs(now - ts) > MAX_SKEW_MS) {
    return { ok: false, error: 'wallet signature expired' };
  }
  const message = new TextEncoder().encode(emailAuthMessage({
    action: expected.action,
    address,
    email: expected.email ?? '',
    kind: expected.kind ?? '',
    ts,
  }));
  try {
    const valid = ed.verify(hexToBytes(signature), message, hexToBytes(address));
    return valid ? { ok: true, address } : { ok: false, error: 'wallet signature required' };
  } catch {
    return { ok: false, error: 'wallet signature required' };
  }
}
