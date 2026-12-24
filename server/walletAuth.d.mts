export function emailAuthMessage(input: {
  action: string;
  address: string;
  email?: string;
  kind?: string;
  ts: number;
}): string;
export function verifyWalletAuth(
  input: Record<string, unknown>,
  expected: { action: string; email?: string; kind?: string },
  now?: number,
): { ok: true; address: string } | { ok: false; error: string };
