import type { TransactionSql } from "postgres";
import { sql } from "../../db/index.js";
import {
  DEFAULT_FRAUD_THRESHOLDS,
  evaluateTransferRisk,
  type FraudAssessmentResult,
  type FraudThresholds,
  type TransferRiskSignals,
} from "./fraud.rules.js";

/**
 * Collects real-time behavioural signals inside the locked DB transaction
 * so velocity and volume checks reflect the latest committed ledger state.
 */
export async function collectTransferRiskSignals(
  tx: TransactionSql,
  fromWalletId: number,
  toWalletId: number,
  amount: bigint,
  senderBalance: bigint,
): Promise<TransferRiskSignals> {
  const [velocityRow] = await tx`
    SELECT
      COUNT(*) FILTER (WHERE t.created_at >= NOW() - INTERVAL '1 minute') AS transfers_last_minute,
      COALESCE(SUM(-le.amount) FILTER (WHERE t.created_at >= NOW() - INTERVAL '24 hours'), 0)::text AS volume_last_24h,
      COUNT(*) FILTER (WHERE t.created_at >= NOW() - INTERVAL '30 days') AS historical_transfer_count,
      FLOOR(COALESCE(AVG(-le.amount) FILTER (WHERE t.created_at >= NOW() - INTERVAL '30 days'), 0))::bigint::text AS average_transfer_amount
    FROM ledger_entries le
    JOIN transactions t ON t.id = le.transaction_id
    WHERE le.wallet_id = ${fromWalletId}
      AND le.amount < 0
      AND t.type = 'TRANSFER'
      AND t.status = 'COMPLETED'
  `;

  const [recipientRow] = await tx`
    SELECT COUNT(*) AS same_recipient_last_10m
    FROM ledger_entries sender_le
    JOIN ledger_entries recipient_le
      ON recipient_le.transaction_id = sender_le.transaction_id
    JOIN transactions t ON t.id = sender_le.transaction_id
    WHERE sender_le.wallet_id = ${fromWalletId}
      AND sender_le.amount < 0
      AND recipient_le.wallet_id = ${toWalletId}
      AND recipient_le.amount > 0
      AND t.type = 'TRANSFER'
      AND t.status = 'COMPLETED'
      AND t.created_at >= NOW() - INTERVAL '10 minutes'
  `;

  return {
    amount,
    senderBalance,
    transfersLastMinute: Number(velocityRow?.transfers_last_minute ?? 0),
    volumeLast24h: BigInt(velocityRow?.volume_last_24h ?? "0"),
    sameRecipientLast10m: Number(recipientRow?.same_recipient_last_10m ?? 0),
    historicalTransferCount: Number(velocityRow?.historical_transfer_count ?? 0),
    averageTransferAmount: BigInt(velocityRow?.average_transfer_amount ?? "0"),
  };
}

export async function assessTransferRisk(
  tx: TransactionSql,
  fromWalletId: number,
  toWalletId: number,
  amount: bigint,
  senderBalance: bigint,
  thresholds: FraudThresholds = DEFAULT_FRAUD_THRESHOLDS,
): Promise<FraudAssessmentResult> {
  const signals = await collectTransferRiskSignals(
    tx,
    fromWalletId,
    toWalletId,
    amount,
    senderBalance,
  );

  return evaluateTransferRisk(signals, thresholds);
}

export async function recordFraudAssessment(
  tx: TransactionSql,
  transactionId: number | string,
  assessment: FraudAssessmentResult,
) {
  const [record] = await tx`
    INSERT INTO fraud_assessments (
      transaction_id,
      risk_score,
      decision,
      reasons
    )
    VALUES (
      ${transactionId},
      ${assessment.riskScore},
      ${assessment.decision},
      ${sql.json(assessment.reasons)}
    )
    RETURNING *
  `;

  return record;
}
