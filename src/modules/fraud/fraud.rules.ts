export type FraudDecision = "ALLOW" | "REVIEW" | "BLOCK";

export interface FraudReason {
  code: string;
  weight: number;
  detail: string;
}

export interface TransferRiskSignals {
  amount: bigint;
  senderBalance: bigint;
  transfersLastMinute: number;
  volumeLast24h: bigint;
  sameRecipientLast10m: number;
  historicalTransferCount: number;
  averageTransferAmount: bigint;
}

export interface FraudAssessmentResult {
  riskScore: number;
  decision: FraudDecision;
  reasons: string[];
  triggeredRules: FraudReason[];
}

export interface FraudThresholds {
  highAmount: bigint;
  veryHighAmount: bigint;
  dailyVolumeLimit: bigint;
  velocityBurstCount: number;
  velocityCriticalCount: number;
  repeatedRecipientCount: number;
  repeatedRecipientHighCount: number;
  minDrainBalance: bigint;
  drainRatioPercent: bigint;
  minBaselineTransfers: number;
  anomalyMultiplier: bigint;
  reviewScoreThreshold: number;
  blockScoreThreshold: number;
}

export const DEFAULT_FRAUD_THRESHOLDS: FraudThresholds = {
  highAmount: 1_000_000n,
  veryHighAmount: 5_000_000n,
  dailyVolumeLimit: 5_000_000n,
  velocityBurstCount: 3,
  velocityCriticalCount: 5,
  repeatedRecipientCount: 2,
  repeatedRecipientHighCount: 3,
  minDrainBalance: 10_000n,
  drainRatioPercent: 95n,
  minBaselineTransfers: 3,
  anomalyMultiplier: 5n,
  reviewScoreThreshold: 40,
  blockScoreThreshold: 70,
};

/**
 * Pure, deterministic rule-based risk engine for outgoing transfers.
 * Uses BigInt arithmetic throughout to avoid floating-point rounding bugs.
 */
export function evaluateTransferRisk(
  signals: TransferRiskSignals,
  thresholds: FraudThresholds = DEFAULT_FRAUD_THRESHOLDS,
): FraudAssessmentResult {
  const triggeredRules: FraudReason[] = [];

  // 1. Absolute transfer size
  if (signals.amount >= thresholds.veryHighAmount) {
    triggeredRules.push({
      code: "VERY_HIGH_AMOUNT",
      weight: 50,
      detail: `Amount ${signals.amount} meets or exceeds very-high threshold ${thresholds.veryHighAmount}`,
    });
  } else if (signals.amount >= thresholds.highAmount) {
    triggeredRules.push({
      code: "HIGH_AMOUNT",
      weight: 30,
      detail: `Amount ${signals.amount} meets or exceeds high threshold ${thresholds.highAmount}`,
    });
  }

  // 2. Short-window transfer velocity (1-minute burst)
  if (signals.transfersLastMinute >= thresholds.velocityCriticalCount) {
    triggeredRules.push({
      code: "VELOCITY_BURST_CRITICAL",
      weight: 45,
      detail: `${signals.transfersLastMinute} completed transfers in the last minute`,
    });
  } else if (signals.transfersLastMinute >= thresholds.velocityBurstCount) {
    triggeredRules.push({
      code: "VELOCITY_BURST",
      weight: 25,
      detail: `${signals.transfersLastMinute} completed transfers in the last minute`,
    });
  }

  // 3. Repeated transfers to the same recipient (10-minute window)
  if (signals.sameRecipientLast10m >= thresholds.repeatedRecipientHighCount) {
    triggeredRules.push({
      code: "REPEATED_RECIPIENT_HIGH",
      weight: 35,
      detail: `${signals.sameRecipientLast10m} completed transfers to the same recipient in the last 10 minutes`,
    });
  } else if (signals.sameRecipientLast10m >= thresholds.repeatedRecipientCount) {
    triggeredRules.push({
      code: "REPEATED_RECIPIENT",
      weight: 15,
      detail: `${signals.sameRecipientLast10m} completed transfers to the same recipient in the last 10 minutes`,
    });
  }

  // 4. Rolling 24-hour outgoing volume limit
  const projectedDailyVolume = signals.volumeLast24h + signals.amount;
  if (projectedDailyVolume >= thresholds.dailyVolumeLimit) {
    triggeredRules.push({
      code: "DAILY_VOLUME_LIMIT_EXCEEDED",
      weight: 40,
      detail: `Projected 24h volume ${projectedDailyVolume} meets or exceeds limit ${thresholds.dailyVolumeLimit}`,
    });
  }

  // 5. Near-full balance drain on non-trivial balances
  if (
    signals.senderBalance >= thresholds.minDrainBalance &&
    signals.amount * 100n >= signals.senderBalance * thresholds.drainRatioPercent
  ) {
    triggeredRules.push({
      code: "NEAR_FULL_BALANCE_DRAIN",
      weight: 25,
      detail: `Transfer drains at least ${thresholds.drainRatioPercent}% of wallet balance`,
    });
  }

  // 6. Behavioural anomaly relative to sender's 30-day average
  if (
    signals.historicalTransferCount >= thresholds.minBaselineTransfers &&
    signals.averageTransferAmount > 0n &&
    signals.amount >= signals.averageTransferAmount * thresholds.anomalyMultiplier
  ) {
    triggeredRules.push({
      code: "AMOUNT_ANOMALY_VS_BASELINE",
      weight: 30,
      detail: `Amount ${signals.amount} is at least ${thresholds.anomalyMultiplier}x the 30-day average ${signals.averageTransferAmount}`,
    });
  }

  const rawScore = triggeredRules.reduce((sum, rule) => sum + rule.weight, 0);
  const riskScore = Math.min(100, rawScore);

  let decision: FraudDecision = "ALLOW";
  if (riskScore >= thresholds.blockScoreThreshold) {
    decision = "BLOCK";
  } else if (riskScore >= thresholds.reviewScoreThreshold) {
    decision = "REVIEW";
  }

  return {
    riskScore,
    decision,
    reasons: triggeredRules.map((rule) => rule.code),
    triggeredRules,
  };
}
