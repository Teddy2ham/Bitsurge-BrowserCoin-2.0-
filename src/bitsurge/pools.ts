import { GENESIS_TIMESTAMP } from '../chain/genesis.js';
import {
  POOL_1_NAME,
  POOL_2_NAME,
  POOL_FEE_BPS,
  PREFERRED_POOL_FEE_BPS,
  PREFERRED_POOL_ROTATION_SECONDS,
  type PoolId,
} from './tokenomics.js';

export function poolDisplayName(poolId: number): string {
  if (poolId === 1) return POOL_1_NAME;
  if (poolId === 2) return POOL_2_NAME;
  return `Pool ${poolId}`;
}

/**
 * Whole 7-day epochs elapsed since genesis. Epoch 0 is the launch window
 * when Crypto Crazies (Pool 1) is preferred.
 */
export function preferredPoolEpoch(
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): number {
  if (timestamp <= genesis) return 0;
  return Math.floor((timestamp - genesis) / PREFERRED_POOL_ROTATION_SECONDS);
}

/** Pool 1 on even epochs, Pool 2 on odd epochs. */
export function preferredPoolId(
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): PoolId {
  return preferredPoolEpoch(timestamp, genesis) % 2 === 0 ? 1 : 2;
}

/** Unix seconds when preferred status next flips. */
export function nextPreferredPoolRotation(
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): number {
  const epoch = preferredPoolEpoch(timestamp, genesis);
  return genesis + (epoch + 1) * PREFERRED_POOL_ROTATION_SECONDS;
}

export function secondsUntilPreferredPoolRotation(
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): number {
  return Math.max(0, nextPreferredPoolRotation(timestamp, genesis) - timestamp);
}

export function poolFeeBps(
  poolId: number,
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): number {
  return poolId === preferredPoolId(timestamp, genesis) ? PREFERRED_POOL_FEE_BPS : POOL_FEE_BPS;
}

/** Integer pool/dev fee taken from a pool block reward. */
export function poolFeeAmount(
  reward: bigint,
  poolId: number,
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): bigint {
  if (reward <= 0n) return 0n;
  return (reward * BigInt(poolFeeBps(poolId, timestamp, genesis))) / 10_000n;
}

export function poolMemberReward(
  reward: bigint,
  poolId: number,
  timestamp: number,
  genesis: number = GENESIS_TIMESTAMP,
): bigint {
  return reward - poolFeeAmount(reward, poolId, timestamp, genesis);
}

export function formatFeePct(bps: number): string {
  const pct = bps / 100;
  return `${pct.toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function formatRotationCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3_600);
  const minutes = Math.floor((s % 3_600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
}
