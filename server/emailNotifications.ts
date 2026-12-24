import { promises as fs } from 'node:fs';

export interface EmailEventPrefs {
  wins: boolean;
  pending: boolean;
  unlocks: boolean;
  rotations: boolean;
}

export interface EmailSubscription {
  address: string;
  email: string;
  events: EmailEventPrefs;
  updatedAt: number;
}

const ADDRESS_RE = /^[0-9a-f]{64}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DEFAULT_EMAIL_EVENTS: EmailEventPrefs = {
  wins: true,
  pending: true,
  unlocks: true,
  rotations: true,
};

export function normalizeAddress(address: string): string | null {
  const trimmed = address.trim().toLowerCase();
  return ADDRESS_RE.test(trimmed) ? trimmed : null;
}

export function normalizeEmail(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  if (trimmed.length < 5 || trimmed.length > 254) return null;
  return EMAIL_RE.test(trimmed) ? trimmed : null;
}

export function normalizeEvents(raw: unknown): EmailEventPrefs {
  const src = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return {
    wins: src.wins !== false,
    pending: src.pending !== false,
    unlocks: src.unlocks !== false,
    rotations: src.rotations !== false,
  };
}

export class EmailNotificationStore {
  private subs = new Map<string, EmailSubscription>();
  private loaded = false;

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const text = await fs.readFile(this.file, 'utf-8');
      const data = JSON.parse(text) as { subscriptions?: EmailSubscription[] };
      for (const sub of data.subscriptions ?? []) {
        const address = normalizeAddress(sub.address);
        const email = normalizeEmail(sub.email);
        if (!address || !email) continue;
        this.subs.set(address, {
          address,
          email,
          events: normalizeEvents(sub.events),
          updatedAt: Number(sub.updatedAt) || Date.now(),
        });
      }
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') throw e;
    }
    this.loaded = true;
  }

  get(address: string): EmailSubscription | undefined {
    const key = normalizeAddress(address);
    return key ? this.subs.get(key) : undefined;
  }

  list(): EmailSubscription[] {
    return [...this.subs.values()];
  }

  async upsert(address: string, email: string, events?: unknown): Promise<EmailSubscription> {
    await this.load();
    const key = normalizeAddress(address);
    const mail = normalizeEmail(email);
    if (!key) throw new Error('invalid wallet address');
    if (!mail) throw new Error('invalid email');
    const sub: EmailSubscription = {
      address: key,
      email: mail,
      events: normalizeEvents(events ?? DEFAULT_EMAIL_EVENTS),
      updatedAt: Date.now(),
    };
    this.subs.set(key, sub);
    await this.persist();
    return sub;
  }

  async remove(address: string): Promise<boolean> {
    await this.load();
    const key = normalizeAddress(address);
    if (!key) throw new Error('invalid wallet address');
    const existed = this.subs.delete(key);
    if (existed) await this.persist();
    return existed;
  }

  private async persist(): Promise<void> {
    const payload = JSON.stringify({ v: 1, subscriptions: this.list() }, null, 2);
    await fs.writeFile(this.file, payload, 'utf-8');
  }
}
