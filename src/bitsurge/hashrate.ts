import { SURGE } from './tokenomics.js';

/** Locked BitSurge that reaches the full +1.5x stake boost. */
export const STAKE_CAP_REF = 100n * SURGE;

/** Per-wallet mining thread cap so extra tabs cannot bypass Sandglass memory-hardness. */
export const MAX_WALLET_MINING_THREADS = 2;

/** Consecutive active mining days needed for the full +0.5x uptime boost. */
export const UPTIME_STREAK_DAYS = 30;

/** Fixed-point scale: 1.0x == 1_000_000. */
export const MULTIPLIER_SCALE = 1_000_000n;

export const BASE_MULTIPLIER = MULTIPLIER_SCALE;
export const MAX_STAKE_BOOST = 1_500_000n;
export const MAX_UPTIME_BOOST = 500_000n;
export const MAX_TOTAL_MULTIPLIER = 3_000_000n;

export interface HashrateBoost {
  lockedSurge: bigint;
  streakDays: number;
  stakeBoost: bigint;
  uptimeBoost: bigint;
  multiplier: bigint;
}

export interface MiningStreak {
  lastDay: number;
  streak: number;
}

function isqrt(n: bigint): bigint {
  if (n <= 0n) return 0n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** Square-root stake boost in multiplier micro-units, capped at +1.5x. */
export function stakeBoostMicro(lockedSurge: bigint): bigint {
  if (lockedSurge <= 0n) return 0n;
  const ratioMicro = (lockedSurge * MULTIPLIER_SCALE) / STAKE_CAP_REF;
  const sqrtMicro = isqrt(ratioMicro * MULTIPLIER_SCALE);
  const boost = (MAX_STAKE_BOOST * sqrtMicro) / MULTIPLIER_SCALE;
  return boost > MAX_STAKE_BOOST ? MAX_STAKE_BOOST : boost;
}

/** Uptime boost in multiplier micro-units, capped at +0.5x after 30 days. */
export function uptimeBoostMicro(streakDays: number): bigint {
  if (streakDays <= 0) return 0n;
  const days = Math.min(streakDays, UPTIME_STREAK_DAYS);
  return (MAX_UPTIME_BOOST * BigInt(days)) / BigInt(UPTIME_STREAK_DAYS);
}

export function totalMultiplierMicro(lockedSurge: bigint, streakDays: number): bigint {
  const raw = BASE_MULTIPLIER + stakeBoostMicro(lockedSurge) + uptimeBoostMicro(streakDays);
  return raw > MAX_TOTAL_MULTIPLIER ? MAX_TOTAL_MULTIPLIER : raw;
}

export function describeBoost(lockedSurge: bigint, streakDays: number): HashrateBoost {
  const stakeBoost = stakeBoostMicro(lockedSurge);
  const uptimeBoost = uptimeBoostMicro(streakDays);
  return {
    lockedSurge,
    streakDays,
    stakeBoost,
    uptimeBoost,
    multiplier: totalMultiplierMicro(lockedSurge, streakDays),
  };
}

/** H_effective = H_Sandglass × multiplier. */
export function effectiveHashrate(baseHashrate: bigint, lockedSurge: bigint, streakDays: number): bigint {
  const base = baseHashrate > 0n ? baseHashrate : 1n;
  return (base * totalMultiplierMicro(lockedSurge, streakDays)) / MULTIPLIER_SCALE;
}

export function miningDay(timestamp: number): number {
  if (timestamp <= 0) return 0;
  return Math.floor(timestamp / 86_400);
}

/** Advance a consecutive-day mining streak from on-chain activity. */
export function nextMiningStreak(prev: MiningStreak | undefined, timestamp: number): MiningStreak {
  const day = miningDay(timestamp);
  if (!prev) return { lastDay: day, streak: day > 0 ? 1 : 0 };
  if (day <= prev.lastDay) return prev;
  if (day === prev.lastDay + 1) return { lastDay: day, streak: prev.streak + 1 };
  return { lastDay: day, streak: 1 };
}

export function formatMultiplier(micro: bigint): string {
  const whole = micro / MULTIPLIER_SCALE;
  const frac = micro % MULTIPLIER_SCALE;
  const fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '');
  return fracStr ? `${whole}.${fracStr}` : `${whole}`;
}

export function clampWalletThreads(requested: number, hardwareMax: number): number {
  const hw = Math.max(1, Math.floor(hardwareMax) || 1);
  const cap = Math.min(MAX_WALLET_MINING_THREADS, hw);
  return Math.max(1, Math.min(cap, Math.floor(requested) || 1));
}
