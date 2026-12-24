export function normalizeEmail(email: unknown): string | null;
export function normalizeAddress(address: unknown): string | null;
export function emailProviderConfigured(env?: Record<string, string | undefined>): boolean;
export function rateLimitOk(key: string, max: number, now?: number): boolean;
export function resetAlertRateLimits(): void;
export function renderAlertEmail(input: {
  kind: string;
  title?: string;
  body?: string;
  address?: string | null;
}): { subject: string; text: string; html: string };
export function dispatchAlert(
  input: Record<string, unknown>,
  opts?: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    now?: number;
    ip?: string;
  },
): Promise<{ status: number; body: { error?: string; ok?: boolean } }>;
