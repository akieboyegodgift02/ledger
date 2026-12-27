import { sql } from "../../../db/index.js";
import { WalletNotFoundError } from "../../../errors/wallet-not-found-error.js";

export async function getUserWallets(userId: number) {
  const wallets = await sql`
    SELECT
      w.id,
      w.account_id,
      w.currency,
      w.status
    FROM wallets w
    JOIN accounts a ON a.id = w.account_id
    WHERE a.user_id = ${userId}
    ORDER BY w.id
  `;

  return wallets;
}

export async function getUserWallet(
  userId: number,
  walletId: number,
) {
  const [wallet] = await sql`
    SELECT
      w.id,
      w.account_id,
      w.currency,
      w.status
    FROM wallets w
    JOIN accounts a ON a.id = w.account_id
    WHERE w.id = ${walletId}
      AND a.user_id = ${userId}
  `;

  if (!wallet) {
    throw new WalletNotFoundError();
  }

  return wallet;
}
