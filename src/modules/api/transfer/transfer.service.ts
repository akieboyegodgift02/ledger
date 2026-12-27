import { randomUUID } from "node:crypto";
import { sql } from "../../../db/index.js";
import postgres, {type TransactionSql} from "postgres"
import { InsufficientBalanceError } from "../../../errors/insufficient-balance-error.js";
import { WalletOwnershipError } from "../../../errors/wallet-ownership-error.js";
import { FraudBlockedError } from "../../../errors/fraud-blocked-error.js";
import {
    assessTransferRisk,
    recordFraudAssessment,
} from "../../fraud/fraud.service.js";

export async function createTransfer (
    //function signature
    userId: number,
    fromWalletId: number,
    toWalletId: number,
    amount: bigint,
    idempotencyKey: string,

) {

    //Validate

    if (amount <= 0n) {
            throw new Error ("Amount must be greater than zero");
    }

    if (fromWalletId === toWalletId) {
        throw new Error("Cannot transfer to the same wallet")
    }

    const walletIds = [fromWalletId, toWalletId].sort(
        (a,b) => Number(a) - Number(b)
    )

    async function lockWallet(
        tx: TransactionSql, 
        walletIds: number[]) {

        const wallets = [];

        for (const walletId of walletIds) {

            const [wallet] = await tx `
                SELECT w.id, w.account_id, a.user_id AS owner_user_id, w.currency, w.status
                FROM wallets w
                JOIN accounts a ON a.id = w.account_id
                WHERE w.id = ${walletId}
                FOR UPDATE OF w
            `

            if (!wallet) {
                throw new Error (`Wallet ID: ${walletId} not found`)
            };

            wallets.push(wallet);
        
        }

        return wallets;

    }


    try {
        const outcome = await sql.begin( async (tx)=>{

            const wallets = await lockWallet(tx, walletIds);

            const senderWallet = wallets.find(
                wallet =>  Number(wallet.id) === fromWalletId
            )

            const recipientWallet = wallets.find(
                wallet => Number(wallet.id) === toWalletId
            )

            if (!senderWallet || !recipientWallet) {
                throw new Error ("One or both wallets not found")
            }

            const [existingTransaction] = await tx`
                SELECT *
                FROM transactions
                WHERE initiated_by_user_id = ${userId}
                AND idempotency_key = ${idempotencyKey}
                LIMIT 1
            `;

            if (existingTransaction) {
                if (existingTransaction.status === "BLOCKED") {
                    const [priorAssessment] = await tx`
                        SELECT risk_score, reasons
                        FROM fraud_assessments
                        WHERE transaction_id = ${existingTransaction.id}
                        ORDER BY id DESC
                        LIMIT 1
                    `;

                    return {
                        blocked: true as const,
                        assessment: {
                            riskScore: Number(priorAssessment?.risk_score ?? 0),
                            reasons: Array.isArray(priorAssessment?.reasons)
                                ? priorAssessment.reasons
                                : [],
                        },
                    };
                }

                return { blocked: false as const, transaction: existingTransaction };
            }

            console.log({
                authenticatedUserId: userId,
                fromWalletId,
                senderWalletOwnerId: Number(senderWallet.account_id),
            });
            
            if (Number(senderWallet.owner_user_id) !== userId) {
                throw new WalletOwnershipError;
            }

            // Validate state
            if(senderWallet.status !== "ACTIVE") {
                throw new Error("Sender wallet is not active")
            }

            if(recipientWallet.status !== "ACTIVE") {
                throw new Error("Recipient wallet is not active")
            }

            if (senderWallet.currency !== recipientWallet.currency) {
                throw new Error ("Wallet currencies must match")
            }

            const [balance] = await tx `
                SELECT COALESCE(SUM(amount), 0) AS balance
                FROM ledger_entries
                WHERE wallet_id = ${fromWalletId}
            `
            
            const currentBalance = BigInt(balance?.balance ?? "0");

            if (currentBalance < amount) {
                throw new InsufficientBalanceError();
            }

            // Evaluate fraud risk inside the locked transaction so velocity checks
            // reflect the latest committed ledger state without race conditions.
            const assessment = await assessTransferRisk(
                tx,
                fromWalletId,
                toWalletId,
                amount,
                currentBalance,
            );

            if (assessment.decision === "BLOCK") {
                const [blockedTransaction] = await tx`
                    INSERT INTO transactions (
                        type,
                        status,
                        reference,
                        initiated_by_user_id,
                        idempotency_key
                    )
                    VALUES (
                        'TRANSFER',
                        'BLOCKED',
                        ${randomUUID()},
                        ${userId},
                        ${idempotencyKey}
                    )
                    RETURNING *
                `;

                if (!blockedTransaction) {
                    throw new Error("Failed to record blocked transfer transaction");
                }

                await recordFraudAssessment(tx, blockedTransaction.id, assessment);

                await tx`
                    INSERT INTO jobs (
                        type,
                        payload
                    )
                    VALUES (
                        'FRAUD_ALERT',
                        ${sql.json({
                            transactionId: Number(blockedTransaction.id),
                            decision: assessment.decision,
                            riskScore: assessment.riskScore,
                            reasons: assessment.reasons,
                        })}
                    )
                `;

                // Return instead of throwing inside sql.begin so PostgreSQL COMMITs
                // the BLOCKED audit trail and alert while moving zero money.
                return { blocked: true as const, assessment };
            }

            const [transaction] = await tx`
                INSERT INTO transactions (
                    type,
                    status,
                    reference,
                    initiated_by_user_id,
                    idempotency_key
                )
                VALUES (
                    'TRANSFER',
                    'PENDING',
                    ${randomUUID()},
                    ${userId},
                    ${idempotencyKey}
                )
                RETURNING *
            `;

            if(!transaction) {
                throw new Error ("Failed to create transfer transaction");
            }

            // Double entry invariant

            await tx `
                INSERT INTO ledger_entries (
                    transaction_id,
                    wallet_id,
                    amount
                )
                VALUES (
                    ${transaction.id},
                    ${fromWalletId},
                    ${(-amount).toString()}
                )
            `;
            

            await tx `
                INSERT INTO ledger_entries (
                    transaction_id,
                    wallet_id,
                    amount
                )

                VALUES (
                    ${transaction.id},
                    ${toWalletId},
                    ${amount.toString()}
                )
            `

            const [completedTransaction] = await tx `
                UPDATE transactions
                SET
                    status = 'COMPLETED',
                    completed_at = NOW()
                WHERE id = ${transaction.id}
                RETURNING *
            `
            if(!completedTransaction) {
                throw new Error("Failed to complete transfer transaction");
            }

            await recordFraudAssessment(tx, completedTransaction.id, assessment);

            await tx`
                INSERT INTO jobs (
                    type,
                    payload
                )
                VALUES (
                    'SEND_TRANSFER_NOTIFICATION',
                    ${sql.json({
                        transactionId: completedTransaction.id,
                        walletId: toWalletId,
                    })}
                )
            `;

            if (assessment.decision === "REVIEW") {
                await tx`
                    INSERT INTO jobs (
                        type,
                        payload
                    )
                    VALUES (
                        'FRAUD_ALERT',
                        ${sql.json({
                            transactionId: Number(completedTransaction.id),
                            decision: assessment.decision,
                            riskScore: assessment.riskScore,
                            reasons: assessment.reasons,
                        })}
                    )
                `;
            }

            return { blocked: false as const, transaction: completedTransaction };

        });

        if (outcome.blocked) {
            throw new FraudBlockedError(
                outcome.assessment.riskScore,
                outcome.assessment.reasons,
            );
        }

        return outcome.transaction;
    } catch (error: any) {
        if (
            error.code === "23505" &&
            (error.constraint === "transactions_user_idempotency_key_unique" ||
                error.constraint_name === "transactions_user_idempotency_key_unique")
        ) {
            const [existingTransaction] = await  sql`
                SELECT *
                FROM transactions
                WHERE initiated_by_user_id = ${userId}
                    AND idempotency_key = ${idempotencyKey}
                LIMIT 1
            `;

            if (existingTransaction) {
                return existingTransaction;
            }
        }

        throw error;
    }
}