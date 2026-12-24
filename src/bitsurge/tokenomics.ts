/**
 * BitSurge tokenomics — single source of truth for supply, vault, fees,
 * pools, validators, and the configurable developer treasury address.
 *
 * Adjust percentages or the dev wallet here; consensus and the UI both read
 * these named constants.
 */

/** 1 BitSurge = 1e8 base units (same precision as BrowserCoin). */
export const SURGE = 100_000_000n;

/** 1 BitShard = 1e8 base units. BitShards are uncapped. */
export const SHARD = 100_000_000n;

/** Hard cap: 21,000 mining emission + 4,500 genesis vault. */
export const MAX_BITSURGE_SUPPLY = 25_500n * SURGE;

/** BitSurge emitted via mining block rewards. */
export const MINING_SUPPLY = 21_000n * SURGE;

/** Genesis allocation locked in the on-chain BitSurge Vault. */
export const VAULT_INITIAL_RESERVE = 4_500n * SURGE;

/**
 * Virtual BitShard depth at genesis. Spot price = S / R.
 * S0 / R0 = 450,000 / 4,500 = 100 BitShards per 1 BitSurge.
 */
export const VAULT_VIRTUAL_SHARDS = 450_000n * SHARD;

/** Initial block subsidy (5 BitSurge). Halves every HALVING_INTERVAL. */
export const INITIAL_BLOCK_REWARD = 5n * SURGE;

/** 5 * 2100 * (1 + 1/2 + 1/4 + …) = 21,000 BitSurge. */
export const HALVING_INTERVAL = 2_100;

/**
 * Initial BitShard emission (500 BitShards). Halves every HALVING_INTERVAL,
 * mirroring BitSurge: 500 → 250 → 125 → …
 * BitShards themselves stay uncapped because halvings continue forever
 * toward dust rather than a hard mint stop.
 */
export const INITIAL_BITSHARDS_PER_BLOCK = 500n * SHARD;

/** @deprecated Use bitShardsForBlock(height). Kept as the Era-1 emission. */
export const BITSHARDS_PER_BLOCK = INITIAL_BITSHARDS_PER_BLOCK;

/**
 * Guaranteed floor per active miner, in basis points of that block's
 * BitShard emission. Era 1: 0.2% of 500 = 1 BitShard.
 */
export const BITSHARD_FLOOR_BPS = 20;

/**
 * Equity-pool cap for the equal floor, as a percent of the block's
 * BitShard emission. Era 1: 20% of 500 = 100 BitShards.
 * If active miners exceed this cap / floor, the pool splits evenly.
 */
export const BITSHARD_EQUITY_POOL_PCT = 20;

/** Remainder after the equity floor is paid by committed hashrate. */
export const BITSHARD_HASHRATE_POOL_PCT = 80;

/** Heartbeats newer than this many blocks count as actively mining. */
export const ACTIVE_MINER_WINDOW = 20;

/** Pool membership minimum commitment. */
export const POOL_COMMITMENT_SECONDS = 30 * 24 * 60 * 60;

/** Standard pool/dev fee in basis points (1% = 100 bps). */
export const POOL_FEE_BPS = 100;

/** Preferred-pool fee discount versus the standard pool/dev fee. */
export const PREFERRED_POOL_FEE_DISCOUNT_PCT = 75;

/**
 * Preferred-pool fee after the 75% discount: 1% * (1 - 0.75) = 0.25% = 25 bps.
 */
export const PREFERRED_POOL_FEE_BPS = 25;

/** Preferred status rotates between Pool 1 and Pool 2 every 7 days. */
export const PREFERRED_POOL_ROTATION_SECONDS = 7 * 24 * 60 * 60;

/** Pool 1 display name. Preferred at network launch for the first 7 days. */
export const POOL_1_NAME = 'Crypto Crazies';
export const POOL_2_NAME = 'Pool 2';

/** Maximum concurrent validator lockups per wallet. */
export const MAX_VALIDATORS_PER_WALLET = 5;

export const VALIDATOR_PERIODS_DAYS = [30, 60, 90] as const;
export type ValidatorPeriodDays = (typeof VALIDATOR_PERIODS_DAYS)[number];

/**
 * Lock-duration multipliers in tenths (10 = 1.0x).
 * effectiveWeight = lockedAmount * multiplier
 * 30 days = 1.0x, 60 days = 1.5x, 90 days = 2.0x.
 */
export const VALIDATOR_LOCK_MULTIPLIER_TENTHS: Record<ValidatorPeriodDays, bigint> = {
  30: 10n,
  60: 15n,
  90: 20n,
};
export const VALIDATOR_MULTIPLIER_SCALE = 10n;

/** Floor gas fee in BitSurge base units (0.0001 BitSurge). */
export const BASE_GAS_FEE = 10_000n;

/** Ceiling so a usage spike cannot demand an unbounded fee. */
export const MAX_GAS_FEE = 10_000_000n; // 0.1 BitSurge

/** Recent blocks inspected for utilization when pricing gas. */
export const GAS_USAGE_WINDOW = 10;

/** Target txs per block used to normalize utilization (0..1+). */
export const GAS_TARGET_TXS_PER_BLOCK = 8;

/** How strongly utilization lifts the fee above the floor. */
export const GAS_USAGE_MULTIPLIER = 4;

/**
 * Validator count that fully "shares the load". More validators dampen
 * fee spikes toward the floor even under high usage.
 */
export const GAS_VALIDATOR_CAPACITY = 20;

/** 3-way fee split. Must sum to 100. */
export const FEE_SPLIT_VALIDATORS_PCT = 50;
export const FEE_SPLIT_VAULT_PCT = 30;
export const FEE_SPLIT_DEV_PCT = 20;

/**
 * Developer treasury address (64 hex chars = 32-byte Ed25519 pubkey).
 * Change this constant to retarget the 20% dev share.
 */
export const DEV_TREASURY_ADDRESS =
  'b175dec0ffee0000000000000000000000000000000000000000000000000001';

/** Chat inscription limits. */
export const MAX_CHAT_CHARS = 280;
export const MAX_USERNAME_CHARS = 24;
export const MIN_USERNAME_CHARS = 3;

export const POOL_IDS = [1, 2] as const;
export type PoolId = (typeof POOL_IDS)[number];

export const NETWORK_CHAT_ROOM = 0;

/** GitBook / Discord destinations shown in the BitSurge chrome. */
export const GITBOOK_URL = 'https://bitsurge.gitbook.io';
export const DISCORD_URL = 'https://discord.gg/bitsurge';
