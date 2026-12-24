import { describe, expect, it } from 'vitest';
import {
  BITSHARD_EQUITY_POOL_PCT,
  BITSHARD_FLOOR_BPS,
  BITSHARD_HASHRATE_POOL_PCT,
  HALVING_INTERVAL,
  INITIAL_BITSHARDS_PER_BLOCK,
  SHARD,
} from './tokenomics.js';
import {
  bitShardsForBlock,
  distributeBitShards,
  equityPoolCap,
  floorShardAmount,
} from './shards.js';
import { blockReward } from '../chain/genesis.js';

describe('BitSurge / BitShards emission schedule', () => {
  it('starts BitSurge at 5 and halves every 2,100 blocks', () => {
    expect(blockReward(1)).toBe(5n * 100_000_000n);
    expect(blockReward(2_100)).toBe(5n * 100_000_000n);
    expect(blockReward(2_101)).toBe(25n * 10_000_000n); // 2.5
    expect(HALVING_INTERVAL).toBe(2_100);
  });

  it('starts BitShards at 500 and halves every 2,100 blocks', () => {
    expect(INITIAL_BITSHARDS_PER_BLOCK).toBe(500n * SHARD);
    expect(bitShardsForBlock(1)).toBe(500n * SHARD);
    expect(bitShardsForBlock(2_100)).toBe(500n * SHARD);
    expect(bitShardsForBlock(2_101)).toBe(250n * SHARD);
    expect(bitShardsForBlock(4_201)).toBe(125n * SHARD);
  });

  it('keeps the Era-1 floor at 1 BitShard and the equity cap at 100', () => {
    expect(BITSHARD_FLOOR_BPS).toBe(20);
    expect(BITSHARD_EQUITY_POOL_PCT).toBe(20);
    expect(BITSHARD_HASHRATE_POOL_PCT).toBe(80);
    expect(floorShardAmount(1)).toBe(1n * SHARD);
    expect(equityPoolCap(1)).toBe(100n * SHARD);
    expect(floorShardAmount(2_101)).toBe(SHARD / 2n);
    expect(equityPoolCap(2_101)).toBe(50n * SHARD);
  });
});

describe('BitShards floor + hashrate distribution', () => {
  it('pays the 1 BitShard floor plus a hashrate share of the rest', () => {
    const payouts = distributeBitShards(1, [
      { address: 'aa', hashrate: 75n },
      { address: 'bb', hashrate: 25n },
    ]);
    // Floor 1 each, remainder 498 split 75/25 → 373.5 and 124.5
    expect(payouts.get('aa')).toBe(1n * SHARD + (498n * SHARD * 75n) / 100n);
    expect((payouts.get('aa') ?? 0n) + (payouts.get('bb') ?? 0n)).toBe(500n * SHARD);
  });

  it('gives every active miner the Era-1 floor when the equity pool can cover them', () => {
    const miners = Array.from({ length: 100 }, (_, i) => ({
      address: i.toString(16).padStart(2, '0'),
      hashrate: 1n,
    }));
    const payouts = distributeBitShards(1, miners);
    for (const m of miners) {
      expect(payouts.get(m.address)! >= 1n * SHARD).toBe(true);
    }
    const total = [...payouts.values()].reduce((s, v) => s + v, 0n);
    expect(total).toBe(500n * SHARD);
  });

  it('splits the 20% equity pool evenly when active miners exceed 100', () => {
    const miners = Array.from({ length: 200 }, (_, i) => ({
      address: i.toString(16).padStart(4, '0'),
      hashrate: 1n,
    }));
    const payouts = distributeBitShards(1, miners);
    const floorEach = (100n * SHARD) / 200n; // 0.2 * 500 / 200 = 0.5
    const remainderEach = (400n * SHARD) / 200n;
    expect(payouts.get(miners[0]!.address)).toBe(floorEach + remainderEach);
    const total = [...payouts.values()].reduce((s, v) => s + v, 0n);
    expect(total).toBe(500n * SHARD);
  });

  it('pays the 80%+ remainder strictly proportional to committed hashrate', () => {
    const payouts = distributeBitShards(1, [
      { address: 'miner-a', hashrate: 900n },
      { address: 'miner-b', hashrate: 100n },
    ]);
    const a = payouts.get('miner-a')!;
    const b = payouts.get('miner-b')!;
    expect(a - 1n * SHARD).toBe(((498n * SHARD) * 900n) / 1000n);
    expect(a + b).toBe(500n * SHARD);
    expect(a).toBeGreaterThan(b);
  });
});
