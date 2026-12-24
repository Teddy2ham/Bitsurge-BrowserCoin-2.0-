import {
  BASE_GAS_FEE,
  FEE_SPLIT_DEV_PCT,
  FEE_SPLIT_VALIDATORS_PCT,
  FEE_SPLIT_VAULT_PCT,
  GAS_TARGET_TXS_PER_BLOCK,
  GAS_USAGE_MULTIPLIER,
  GAS_USAGE_WINDOW,
  GAS_VALIDATOR_CAPACITY,
  MAX_GAS_FEE,
} from './tokenomics.js';

export interface GasInputs {
  /** Tx counts of the most recent blocks (oldest → newest), excluding genesis. */
  recentTxCounts: number[];
  /** Active (unexpired) validator lockups. */
  validatorCount: number;
  /** Optional mempool depth; UI may pass this, consensus uses 0. */
  mempoolSize?: number;
}

/**
 * Network utilization in basis points (0 = empty, 10_000 = at target,
 * higher = congested). Driven by recent block fill plus optional mempool.
 */
export function networkUsageBps(inputs: GasInputs): number {
  const window = inputs.recentTxCounts.slice(-GAS_USAGE_WINDOW);
  const blocks = Math.max(window.length, 1);
  const txs = window.reduce((s, n) => s + n, 0) + (inputs.mempoolSize ?? 0);
  const capacity = blocks * GAS_TARGET_TXS_PER_BLOCK;
  return Math.floor((txs * 10_000) / Math.max(capacity, 1));
}

/**
 * Dynamic gas fee:
 *   fee = BASE * (1 + usage * multiplier) / (1 + validators / capacity)
 *
 * Higher usage raises the fee; more validators expand effective capacity
 * and dampen spikes. Result is clamped to [BASE_GAS_FEE, MAX_GAS_FEE].
 */
export function dynamicGasFee(inputs: GasInputs): bigint {
  const usageBps = networkUsageBps(inputs);
  const usageFactor = 10_000 + usageBps * GAS_USAGE_MULTIPLIER;
  const validatorFactor = 10_000 + Math.floor((inputs.validatorCount * 10_000) / GAS_VALIDATOR_CAPACITY);
  let fee = (BASE_GAS_FEE * BigInt(usageFactor)) / BigInt(validatorFactor);
  if (fee < BASE_GAS_FEE) fee = BASE_GAS_FEE;
  if (fee > MAX_GAS_FEE) fee = MAX_GAS_FEE;
  return fee;
}

export interface FeeSplit {
  validators: bigint;
  vault: bigint;
  dev: bigint;
}

/** Split a collected fee 50% validators / 30% vault / 20% dev. Dust goes to validators. */
export function splitFee(fee: bigint): FeeSplit {
  if (fee <= 0n) return { validators: 0n, vault: 0n, dev: 0n };
  const vault = (fee * BigInt(FEE_SPLIT_VAULT_PCT)) / 100n;
  const dev = (fee * BigInt(FEE_SPLIT_DEV_PCT)) / 100n;
  const validators = fee - vault - dev;
  // Keep the named validator share honest when rounding: validators get the remainder
  // which is at least FEE_SPLIT_VALIDATORS_PCT because integer division truncates vault/dev.
  void FEE_SPLIT_VALIDATORS_PCT;
  return { validators, vault, dev };
}
