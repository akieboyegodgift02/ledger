import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FRAUD_THRESHOLDS,
  evaluateTransferRisk,
  type TransferRiskSignals,
} from "../src/modules/fraud/fraud.rules.js";

function baseSignals(overrides: Partial<TransferRiskSignals> = {}): TransferRiskSignals {
  return {
    amount: 500n,
    senderBalance: 100_000n,
    transfersLastMinute: 0,
    volumeLast24h: 0n,
    sameRecipientLast10m: 0,
    historicalTransferCount: 0,
    averageTransferAmount: 0n,
    ...overrides,
  };
}

describe("evaluateTransferRisk", () => {
  it("allows a normal low-risk transfer with score 0", () => {
    const result = evaluateTransferRisk(baseSignals());

    assert.equal(result.decision, "ALLOW");
    assert.equal(result.riskScore, 0);
    assert.deepEqual(result.reasons, []);
  });

  it("flags HIGH_AMOUNT without triggering VERY_HIGH_AMOUNT", () => {
    const result = evaluateTransferRisk(
      baseSignals({
        amount: 1_000_000n,
        senderBalance: 10_000_000n,
      }),
    );

    assert.equal(result.decision, "ALLOW");
    assert.equal(result.riskScore, 30);
    assert.deepEqual(result.reasons, ["HIGH_AMOUNT"]);
  });

  it("triggers VERY_HIGH_AMOUNT and DAILY_VOLUME_LIMIT_EXCEEDED together", () => {
    const result = evaluateTransferRisk(
      baseSignals({
        amount: 5_000_000n,
        senderBalance: 20_000_000n,
      }),
    );

    assert.equal(result.decision, "BLOCK");
    assert.equal(result.riskScore, 90);
    assert.deepEqual(result.reasons, [
      "VERY_HIGH_AMOUNT",
      "DAILY_VOLUME_LIMIT_EXCEEDED",
    ]);
  });

  it("detects 1-minute velocity burst and escalates at critical threshold", () => {
    const burst = evaluateTransferRisk(baseSignals({ transfersLastMinute: 3 }));
    assert.equal(burst.riskScore, 25);
    assert.equal(burst.decision, "ALLOW");
    assert.deepEqual(burst.reasons, ["VELOCITY_BURST"]);

    const critical = evaluateTransferRisk(baseSignals({ transfersLastMinute: 5 }));
    assert.equal(critical.riskScore, 45);
    assert.equal(critical.decision, "REVIEW");
    assert.deepEqual(critical.reasons, ["VELOCITY_BURST_CRITICAL"]);
  });

  it("returns REVIEW when score reaches exactly the review threshold (40)", () => {
    const result = evaluateTransferRisk(
      baseSignals({
        transfersLastMinute: 3, // +25
        sameRecipientLast10m: 2, // +15
      }),
    );

    assert.equal(result.riskScore, 40);
    assert.equal(result.decision, "REVIEW");
    assert.deepEqual(result.reasons, ["VELOCITY_BURST", "REPEATED_RECIPIENT"]);
  });

  it("blocks repeated high-frequency transfers to the same recipient during a burst", () => {
    const result = evaluateTransferRisk(
      baseSignals({
        transfersLastMinute: 5, // +45
        sameRecipientLast10m: 3, // +35
      }),
    );

    assert.equal(result.riskScore, 80);
    assert.equal(result.decision, "BLOCK");
    assert.deepEqual(result.reasons, [
      "VELOCITY_BURST_CRITICAL",
      "REPEATED_RECIPIENT_HIGH",
    ]);
  });

  it("respects the exact boundary for daily volume limit", () => {
    const justBelow = evaluateTransferRisk(
      baseSignals({
        amount: 500_000n,
        senderBalance: 10_000_000n,
        volumeLast24h: DEFAULT_FRAUD_THRESHOLDS.dailyVolumeLimit - 500_001n,
      }),
    );
    assert.equal(justBelow.reasons.includes("DAILY_VOLUME_LIMIT_EXCEEDED"), false);

    const exactLimit = evaluateTransferRisk(
      baseSignals({
        amount: 500_000n,
        senderBalance: 10_000_000n,
        volumeLast24h: DEFAULT_FRAUD_THRESHOLDS.dailyVolumeLimit - 500_000n,
      }),
    );
    assert.equal(exactLimit.reasons.includes("DAILY_VOLUME_LIMIT_EXCEEDED"), true);
    assert.equal(exactLimit.riskScore, 40);
    assert.equal(exactLimit.decision, "REVIEW");
  });

  it("detects near-full balance drain only for non-trivial balances", () => {
    const smallWallet = evaluateTransferRisk(
      baseSignals({
        amount: 5_000n,
        senderBalance: 5_000n,
      }),
    );
    assert.equal(smallWallet.reasons.includes("NEAR_FULL_BALANCE_DRAIN"), false);

    const ninetyFourPercent = evaluateTransferRisk(
      baseSignals({
        amount: 94_000n,
        senderBalance: 100_000n,
      }),
    );
    assert.equal(
      ninetyFourPercent.reasons.includes("NEAR_FULL_BALANCE_DRAIN"),
      false,
    );

    const ninetyFivePercent = evaluateTransferRisk(
      baseSignals({
        amount: 95_000n,
        senderBalance: 100_000n,
      }),
    );
    assert.equal(
      ninetyFivePercent.reasons.includes("NEAR_FULL_BALANCE_DRAIN"),
      true,
    );
    assert.equal(ninetyFivePercent.riskScore, 25);
  });

  it("flags rapid burst draining exactly at block threshold (70)", () => {
    const result = evaluateTransferRisk(
      baseSignals({
        amount: 95_000n,
        senderBalance: 100_000n,
        transfersLastMinute: 5, // +45
      }),
    );

    assert.equal(result.riskScore, 70);
    assert.equal(result.decision, "BLOCK");
    assert.deepEqual(result.reasons, [
      "VELOCITY_BURST_CRITICAL",
      "NEAR_FULL_BALANCE_DRAIN",
    ]);
  });

  it("evaluates baseline anomaly only when sufficient history exists", () => {
    const tooFewHistory = evaluateTransferRisk(
      baseSignals({
        amount: 10_000n,
        senderBalance: 500_000n,
        historicalTransferCount: 2,
        averageTransferAmount: 1_000n,
      }),
    );
    assert.equal(
      tooFewHistory.reasons.includes("AMOUNT_ANOMALY_VS_BASELINE"),
      false,
    );

    const anomaly = evaluateTransferRisk(
      baseSignals({
        amount: 5_000n,
        senderBalance: 500_000n,
        historicalTransferCount: 3,
        averageTransferAmount: 1_000n,
      }),
    );
    assert.equal(anomaly.reasons.includes("AMOUNT_ANOMALY_VS_BASELINE"), true);
    assert.equal(anomaly.riskScore, 30);
  });

  it("caps combined risk score at 100", () => {
    const result = evaluateTransferRisk({
      amount: 10_000_000n,
      senderBalance: 10_000_000n,
      transfersLastMinute: 10,
      volumeLast24h: 10_000_000n,
      sameRecipientLast10m: 5,
      historicalTransferCount: 20,
      averageTransferAmount: 1_000n,
    });

    assert.equal(result.riskScore, 100);
    assert.equal(result.decision, "BLOCK");
    assert.equal(result.reasons.length, 6);
  });

  it("preserves BigInt precision beyond Number.MAX_SAFE_INTEGER", () => {
    const huge = 10_000_000_000_000_000_001n;
    const result = evaluateTransferRisk(
      baseSignals({
        amount: huge,
        senderBalance: huge,
        historicalTransferCount: 5,
        averageTransferAmount: 100n,
      }),
    );

    assert.equal(result.decision, "BLOCK");
    assert.equal(result.riskScore, 100);
    assert.equal(result.reasons.includes("VERY_HIGH_AMOUNT"), true);
    assert.equal(result.reasons.includes("NEAR_FULL_BALANCE_DRAIN"), true);
  });

  it("supports custom threshold overrides", () => {
    const result = evaluateTransferRisk(
      baseSignals({
        amount: 200n,
        senderBalance: 10_000n,
      }),
      {
        ...DEFAULT_FRAUD_THRESHOLDS,
        highAmount: 100n,
        reviewScoreThreshold: 20,
      },
    );

    assert.equal(result.riskScore, 30);
    assert.equal(result.decision, "REVIEW");
    assert.deepEqual(result.reasons, ["HIGH_AMOUNT"]);
  });
});
