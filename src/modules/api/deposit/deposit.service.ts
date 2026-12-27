import { sql } from "../../../db/index.js";
import { randomUUID } from "node:crypto";
import { WalletNotFoundError } from "../../../errors/wallet-not-found-error.js";
import { WalletOwnershipError } from "../../../errors/wallet-ownership-error.js";

export async function createDeposit(
  userId: number,
  walletId: number,
  amount: bigint,
  idempotencyKey: string,
) {
  // Validate the deposit amount
  if (amount <= 0n) {
    throw new Error("Deposit amount must be greater than zero");
  }

  try {
    return await sql.begin(async (tx) => {
      // Lock the wallet row to prevent concurrent modifications
      const [wallet] = await tx`
        SELECT w.id, w.account_id, a.user_id AS owner_user_id, w.currency, w.status
        FROM wallets w
        JOIN accounts a ON a.id = w.account_id
        WHERE w.id = ${walletId}
        FOR UPDATE OF w
      `;

      if (!wallet) {
        throw new WalletNotFoundError();
      }

      if (Number(wallet.owner_user_id) !== userId) {
        throw new WalletOwnershipError();
      }

      const [existingDeposit] = await tx`
        SELECT *
        FROM transactions
        WHERE initiated_by_user_id = ${userId}
          AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;

      if (existingDeposit) {
        return existingDeposit;
      }

      if (wallet.status !== "ACTIVE") {
        throw new Error(`Wallet with id ${walletId} is not active`);
      }

      // Insert the deposit transaction
      const [deposit] = await tx`
        INSERT INTO transactions (
          type,
          status,
          reference,
          initiated_by_user_id,
          idempotency_key
        )
        VALUES (
          'DEPOSIT',
          'PENDING',
          ${randomUUID()},
          ${userId},
          ${idempotencyKey}
        )
        RETURNING *
      `;

      if (!deposit) {
        throw new Error("Failed to create deposit transaction");
      }

      // Insert the ledger entry for the deposit
      await tx`
        INSERT INTO ledger_entries (
          transaction_id,
          wallet_id,
          amount
        )
        VALUES (
          ${deposit.id},
          ${walletId},
          ${amount.toString()}
        )
      `;

      const [completedDeposit] = await tx`
        UPDATE transactions
        SET
          status = 'COMPLETED',
          completed_at = NOW()
        WHERE id = ${deposit.id}
        RETURNING *
      `;

      if (!completedDeposit) {
        throw new Error("Failed to complete deposit transaction");
      }

      return completedDeposit;
    });
  } catch (error: any) {
    if (
      error.code === "23505" &&
      (error.constraint === "transactions_user_idempotency_key_unique" ||
        error.constraint_name === "transactions_user_idempotency_key_unique")
    ) {
      const [existingDeposit] = await sql`
        SELECT *
        FROM transactions
        WHERE initiated_by_user_id = ${userId}
          AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;

      if (existingDeposit) {
        return existingDeposit;
      }
    }

    throw error;
  }
}
