import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EmailNotificationStore } from '../../server/emailNotifications.js';

const ADDR = 'ab'.repeat(32);

describe('email notification store', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function freshStore(): Promise<EmailNotificationStore> {
    const dir = await mkdtemp(path.join(tmpdir(), 'bitsurge-email-'));
    dirs.push(dir);
    const store = new EmailNotificationStore(path.join(dir, 'subs.json'));
    await store.load();
    return store;
  }

  it('saves, updates, and removes a subscription', async () => {
    const store = await freshStore();
    const saved = await store.upsert(ADDR, 'Miner@Example.com', { wins: true, pending: false });
    expect(saved.email).toBe('miner@example.com');
    expect(saved.events.pending).toBe(false);
    expect(store.get(ADDR)?.email).toBe('miner@example.com');

    const updated = await store.upsert(ADDR, 'other@example.com');
    expect(updated.email).toBe('other@example.com');
    expect(store.list()).toHaveLength(1);

    expect(await store.remove(ADDR)).toBe(true);
    expect(store.get(ADDR)).toBeUndefined();
    expect(await store.remove(ADDR)).toBe(false);
  });

  it('rejects invalid addresses and emails', async () => {
    const store = await freshStore();
    await expect(store.upsert('not-an-address', 'ok@example.com')).rejects.toThrow(/address/);
    await expect(store.upsert(ADDR, 'not-an-email')).rejects.toThrow(/email/);
  });

  it('reloads subscriptions from disk', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bitsurge-email-'));
    dirs.push(dir);
    const file = path.join(dir, 'subs.json');
    const first = new EmailNotificationStore(file);
    await first.upsert(ADDR, 'keep@example.com');

    const second = new EmailNotificationStore(file);
    await second.load();
    expect(second.get(ADDR)?.email).toBe('keep@example.com');
  });
});
