import {
  BITSHARD_EQUITY_POOL_PCT,
  BITSHARD_FLOOR_BPS,
  HALVING_INTERVAL,
  INITIAL_BITSHARDS_PER_BLOCK,
} from './tokenomics.js';

export interface ShardMiner {
  address: string;
  /** Committed hashrate used for the proportional 80%+ pool. */
  hashrate: bigint;
}

export function eraIndex(height: number): number {
  if (height <= 0) return 0;
  return Math.floor((height - 1) / HALVING_INTERVAL);
}

/** BitShard subsidy at `height`, halved every HALVING_INTERVAL. */
export function bitShardsForBlock(height: number): bigint {
  if (height <= 0) return 0n;
  const halvings = eraIndex(height);
  if (halvings >= 64) return 0n;
  return INITIAL_BITSHARDS_PER_BLOCK >> BigInt(halvings);
}

/** Per-miner floor: 0.2% of the block emission (1 BitShard in Era 1). */
export function floorShardAmount(height: number): bigint {
  return (bitShardsForBlock(height) * BigInt(BITSHARD_FLOOR_BPS)) / 10_000n;
}

/** 20% equity-pool cap (100 BitShards in Era 1). */
export function equityPoolCap(height: number): bigint {
  return (bitShardsForBlock(height) * BigInt(BITSHARD_EQUITY_POOL_PCT)) / 100n;
}

/**
 * Distribute one block's BitShards:
 * 1. Each active miner receives the era floor, unless miners × floor would
 *    exceed the 20% equity cap — then the cap splits evenly.
 * 2. Everything left (80%+) is paid strictly proportional to committed hashrate.
 */
export function distributeBitShards(height: number, miners: ShardMiner[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  if (miners.length === 0) return out;

  const sorted = [...miners].sort((a, b) => a.address.localeCompare(b.address));
  const blockShards = bitShardsForBlock(height);
  const floorUnit = floorShardAmount(height);
  const cap = equityPoolCap(height);
  const n = BigInt(sorted.length);

  let floorEach: bigint;
  let floorPool: bigint;
  if (n * floorUnit <= cap) {
    floorEach = floorUnit;
    floorPool = floorUnit * n;
  } else {
    floorPool = cap;
    floorEach = cap / n;
  }

  const remainder = blockShards - floorPool;
  const totalHash = sorted.reduce((s, m) => s + (m.hashrate > 0n ? m.hashrate : 0n), 0n);

  let paid = 0n;
  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i]!;
    let hashShare = 0n;
    if (remainder > 0n) {
      if (totalHash === 0n) hashShare = remainder / n;
      else hashShare = (remainder * (m.hashrate > 0n ? m.hashrate : 0n)) / totalHash;
    }
    const share = i === sorted.length - 1 ? blockShards - paid : floorEach + hashShare;
    out.set(m.address, share);
    paid += share;
  }
  return out;
}
