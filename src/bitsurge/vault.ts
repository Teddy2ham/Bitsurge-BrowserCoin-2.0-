import {
  SHARD,
  SURGE,
  VAULT_INITIAL_RESERVE,
  VAULT_VIRTUAL_SHARDS,
} from './tokenomics.js';

export interface VaultState {
  /** Remaining BitSurge reserve R, in base units. */
  reserve: bigint;
  /** Cumulative BitShards burned (not including the virtual depth S0). */
  shardsBurned: bigint;
}

export function initialVault(): VaultState {
  return { reserve: VAULT_INITIAL_RESERVE, shardsBurned: 0n };
}

/** S = S0 + totalShardsBurned */
export function vaultShardDepth(vault: VaultState): bigint {
  return VAULT_VIRTUAL_SHARDS + vault.shardsBurned;
}

/**
 * Constant-product asymptotic payout for burning `deltaS` BitShards:
 *   ΔR = (R · Δs) / (S + Δs)
 * Integer division truncates toward zero so the reserve can never be
 * drained to zero by a finite burn, and splitting a burn cannot extract
 * more than a single combined burn (the curve is concave).
 */
export function vaultPayout(reserve: bigint, shardDepth: bigint, deltaS: bigint): bigint {
  if (deltaS <= 0n || reserve <= 0n || shardDepth <= 0n) return 0n;
  return (reserve * deltaS) / (shardDepth + deltaS);
}

export function previewRedeem(vault: VaultState, deltaS: bigint): {
  payout: bigint;
  nextReserve: bigint;
  nextShardsBurned: bigint;
  nextSpotPrice: bigint;
  priceImpactBps: bigint;
} {
  const S = vaultShardDepth(vault);
  const payout = vaultPayout(vault.reserve, S, deltaS);
  const nextReserve = vault.reserve - payout;
  const nextShardsBurned = vault.shardsBurned + deltaS;
  const nextS = VAULT_VIRTUAL_SHARDS + nextShardsBurned;
  const nextSpotPrice = nextReserve === 0n ? 0n : (nextS * SURGE) / nextReserve;
  const spotBefore = vault.reserve === 0n ? 0n : (S * SURGE) / vault.reserve;
  const priceImpactBps = spotBefore === 0n ? 0n : ((nextSpotPrice - spotBefore) * 10_000n) / spotBefore;
  return { payout, nextReserve, nextShardsBurned, nextSpotPrice, priceImpactBps };
}

/** Spot price in BitShard base units per 1 BitSurge (SURGE). */
export function spotPriceShardsPerSurge(vault: VaultState): bigint {
  if (vault.reserve === 0n) return 0n;
  return (vaultShardDepth(vault) * SURGE) / vault.reserve;
}

/** Human spot price: BitShards (whole tokens) per 1 BitSurge. */
export function spotPriceWhole(vault: VaultState): number {
  const raw = spotPriceShardsPerSurge(vault);
  return Number(raw) / Number(SHARD);
}

export function applyRedeem(vault: VaultState, deltaS: bigint): { vault: VaultState; payout: bigint } {
  const preview = previewRedeem(vault, deltaS);
  return {
    vault: { reserve: preview.nextReserve, shardsBurned: preview.nextShardsBurned },
    payout: preview.payout,
  };
}

/** Quoted BitSurge payout for burning `deltaS` BitShards against `vault`. */
export function quoteVaultPayout(vault: VaultState, deltaS: bigint): bigint {
  return previewRedeem(vault, deltaS).payout;
}
