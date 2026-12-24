import {
  VALIDATOR_LOCK_MULTIPLIER_TENTHS,
  VALIDATOR_MULTIPLIER_SCALE,
  type ValidatorPeriodDays,
} from './tokenomics.js';

export interface WeightedValidator {
  id: string;
  owner: string;
  amount: bigint;
  days: number;
}

export function lockMultiplierTenths(days: number): bigint {
  if (days === 30 || days === 60 || days === 90) {
    return VALIDATOR_LOCK_MULTIPLIER_TENTHS[days as ValidatorPeriodDays];
  }
  return VALIDATOR_MULTIPLIER_SCALE;
}

/** effectiveWeight = lockedAmount * multiplier */
export function effectiveValidatorWeight(amount: bigint, days: number): bigint {
  return (amount * lockMultiplierTenths(days)) / VALIDATOR_MULTIPLIER_SCALE;
}

export function totalActiveValidatorWeight(validators: WeightedValidator[]): bigint {
  return validators.reduce((s, v) => s + effectiveValidatorWeight(v.amount, v.days), 0n);
}

/**
 * Split `pool` across active validator positions:
 *   fee share = effectiveWeight / totalActiveValidatorWeight
 * Dust from integer division goes to the last position so the pool is conserved.
 */
export function allocateValidatorFeePool(
  pool: bigint,
  validators: WeightedValidator[],
): Map<string, bigint> {
  const byOwner = new Map<string, bigint>();
  if (pool <= 0n || validators.length === 0) return byOwner;

  const sorted = [...validators].sort((a, b) => a.id.localeCompare(b.id));
  const totalWeight = totalActiveValidatorWeight(sorted);
  let paid = 0n;
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i]!;
    const weight = effectiveValidatorWeight(v.amount, v.days);
    const share = i === sorted.length - 1
      ? pool - paid
      : (totalWeight === 0n ? pool / BigInt(sorted.length) : (pool * weight) / totalWeight);
    byOwner.set(v.owner, (byOwner.get(v.owner) ?? 0n) + share);
    paid += share;
  }
  return byOwner;
}
