/**
 * Integration & concurrency test suite for the Ledger API and PostgreSQL database.
 *
 * Prerequisites:
 *   1. DATABASE_URL points to a test PostgreSQL database with all tables AND
 *      src/db/migrations/001_fraud_assessments.sql applied.
 *   2. The API server is running (default: http://127.0.0.1:3000, override with API_BASE_URL).
 *
 * Run with:
 *   npm run test:integration
 */
import "dotenv/config";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

const API_BASE_URL = process.env.API_BASE_URL ?? "http://127.0.0.1:3000";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set to run integration tests");
}

const sql = postgres(process.env.DATABASE_URL);
const { recoverStaleJobs } = await import(
  "../../src/modules/jobs/job.service.js"
);

const runId = randomUUID().slice(0, 8);
const createdUserIds: number[] = [];
const createdAccountIds: number[] = [];
const createdWalletIds: number[] = [];
const createdJobIds: number[] = [];

type UserSession = {
  userId: number;
  email: string;
  token: string;
  walletId: number;
};

async function apiRequest(
  path: string,
  options: {
    method?: string;
    token?: string;
    idempotencyKey?: string;
    body?: Record<string, unknown>;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (options.body) headers["content-type"] = "application/json";
  if (options.token) headers["authorization"] = `Bearer ${options.token}`;
  if (options.idempotencyKey) {
    headers["idempotency-key"] = options.idempotencyKey;
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });

  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function createUserWithWallet(label: string): Promise<UserSession> {
  const email = `test-${runId}-${label}@example.com`;
  const password = "StrongTestPassword123!";

  const reg = await apiRequest("/auth/register", {
    method: "POST",
    body: { email, name: `Test ${label}`, password },
  });
  assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.data)}`);
  const userId = Number(reg.data.id);
  createdUserIds.push(userId);

  const login = await apiRequest("/auth/login", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(login.status, 200);
  const token = login.data.token as string;

  const [account] = await sql`
    INSERT INTO accounts (user_id, status)
    VALUES (${userId}, 'ACTIVE')
    RETURNING id
  `;
  const accountId = Number(account?.id);
  createdAccountIds.push(accountId);

  const [wallet] = await sql`
    INSERT INTO wallets (account_id, currency, status)
    VALUES (${accountId}, 'NGN', 'ACTIVE')
    RETURNING id
  `;
  const walletId = Number(wallet?.id);
  createdWalletIds.push(walletId);

  return { userId, email, token, walletId };
}

async function getBalance(walletId: number): Promise<bigint> {
  const [row] = await sql`
    SELECT COALESCE(SUM(amount), 0)::text AS balance
    FROM ledger_entries
    WHERE wallet_id = ${walletId}
  `;
  return BigInt(row?.balance ?? "0");
}

describe("ledger integration & concurrency tests", () => {
  let alice: UserSession;
  let bob: UserSession;

  before(async () => {
    const health = await apiRequest("/health");
    assert.equal(health.status, 200, "API server must be running on API_BASE_URL");

    alice = await createUserWithWallet("alice");
    bob = await createUserWithWallet("bob");
  });

  after(async () => {
    try {
      if (createdWalletIds.length > 0) {
        const txRows = await sql`
          SELECT DISTINCT transaction_id
          FROM ledger_entries
          WHERE wallet_id = ANY(${createdWalletIds})
        `;
        const txIds = txRows.map((row) => Number(row.transaction_id));

        await sql`
          DELETE FROM fraud_assessments
          WHERE transaction_id IN (
            SELECT id FROM transactions WHERE initiated_by_user_id = ANY(${createdUserIds})
          )
        `;
        await sql`
          DELETE FROM jobs
          WHERE id = ANY(${createdJobIds})
             OR (payload->>'transactionId')::bigint IN (
               SELECT id FROM transactions WHERE initiated_by_user_id = ANY(${createdUserIds})
             )
        `;
        await sql`
          DELETE FROM ledger_entries WHERE wallet_id = ANY(${createdWalletIds})
        `;
        if (txIds.length > 0) {
          await sql`
            DELETE FROM transactions
            WHERE id = ANY(${txIds})
               OR initiated_by_user_id = ANY(${createdUserIds})
          `;
        } else if (createdUserIds.length > 0) {
          await sql`
            DELETE FROM transactions WHERE initiated_by_user_id = ANY(${createdUserIds})
          `;
        }
        await sql`DELETE FROM wallets WHERE id = ANY(${createdWalletIds})`;
      }
      if (createdAccountIds.length > 0) {
        await sql`DELETE FROM accounts WHERE id = ANY(${createdAccountIds})`;
      }
      if (createdUserIds.length > 0) {
        await sql`DELETE FROM users WHERE id = ANY(${createdUserIds})`;
      }
    } finally {
      await sql.end();
    }
  });

  it("enforces authentication on protected routes", async () => {
    assert.equal((await apiRequest("/auth/me")).status, 401);
    assert.equal((await apiRequest("/wallets")).status, 401);
    assert.equal(
      (
        await apiRequest("/deposits", {
          method: "POST",
          idempotencyKey: `unauth-dep-${runId}`,
          body: { walletId: alice.walletId, amount: "100" },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await apiRequest("/transfers", {
          method: "POST",
          idempotencyKey: `unauth-tx-${runId}`,
          body: {
            fromWalletId: alice.walletId,
            toWalletId: bob.walletId,
            amount: "100",
          },
        })
      ).status,
      401,
    );
  });

  it("validates deposit schema, ownership, and idempotency", async () => {
    const missingKey = await apiRequest("/deposits", {
      method: "POST",
      token: alice.token,
      body: { walletId: alice.walletId, amount: "1000" },
    });
    assert.equal(missingKey.status, 400);

    const invalidAmount = await apiRequest("/deposits", {
      method: "POST",
      token: alice.token,
      idempotencyKey: `bad-amt-${runId}`,
      body: { walletId: alice.walletId, amount: "0" },
    });
    assert.equal(invalidAmount.status, 400);

    const wrongOwner = await apiRequest("/deposits", {
      method: "POST",
      token: alice.token,
      idempotencyKey: `wrong-owner-${runId}`,
      body: { walletId: bob.walletId, amount: "1000" },
    });
    assert.equal(wrongOwner.status, 403);

    const key = `dep-init-${runId}`;
    const first = await apiRequest("/deposits", {
      method: "POST",
      token: alice.token,
      idempotencyKey: key,
      body: { walletId: alice.walletId, amount: "1000" },
    });
    const replay = await apiRequest("/deposits", {
      method: "POST",
      token: alice.token,
      idempotencyKey: key,
      body: { walletId: alice.walletId, amount: "1000" },
    });

    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(first.data.id, replay.data.id);
    assert.equal(await getBalance(alice.walletId), 1000n);
  });

  it("prevents double-spending under concurrent transfers", async () => {
    // Alice has 1000. Fire 5 simultaneous transfers of 400 each (2000 total).
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        apiRequest("/transfers", {
          method: "POST",
          token: alice.token,
          idempotencyKey: `race-${runId}-${idx}`,
          body: {
            fromWalletId: alice.walletId,
            toWalletId: bob.walletId,
            amount: "400",
          },
        }),
      ),
    );

    const succeeded = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);

    assert.equal(succeeded.length, 2, "Only 2 transfers of 400 fit in 1000");
    assert.equal(conflicts.length, 3);
    assert.equal(await getBalance(alice.walletId), 200n);
    assert.equal(await getBalance(bob.walletId), 800n);
  });

  it("deduplicates concurrent transfer retries sharing an idempotency key", async () => {
    const key = `idem-race-${runId}`;
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        apiRequest("/transfers", {
          method: "POST",
          token: alice.token,
          idempotencyKey: key,
          body: {
            fromWalletId: alice.walletId,
            toWalletId: bob.walletId,
            amount: "100",
          },
        }),
      ),
    );

    for (const r of responses) {
      assert.equal(r.status, 201);
      assert.equal(r.data.id, responses[0]?.data.id);
    }

    assert.equal(await getBalance(alice.walletId), 100n);
    assert.equal(await getBalance(bob.walletId), 900n);
  });

  it("avoids deadlocks on concurrent opposite-direction transfers", async () => {
    const [aToB, bToA] = await Promise.all([
      apiRequest("/transfers", {
        method: "POST",
        token: alice.token,
        idempotencyKey: `dl-ab-${runId}`,
        body: {
          fromWalletId: alice.walletId,
          toWalletId: bob.walletId,
          amount: "50",
        },
      }),
      apiRequest("/transfers", {
        method: "POST",
        token: bob.token,
        idempotencyKey: `dl-ba-${runId}`,
        body: {
          fromWalletId: bob.walletId,
          toWalletId: alice.walletId,
          amount: "50",
        },
      }),
    ]);

    assert.equal(aToB.status, 201);
    assert.equal(bToA.status, 201);
    assert.equal(
      (await getBalance(alice.walletId)) + (await getBalance(bob.walletId)),
      1000n,
    );
  });

  it("blocks high-risk transfers, persists BLOCKED audit trail, and moves no funds", async () => {
    const deposit = await apiRequest("/deposits", {
      method: "POST",
      token: alice.token,
      idempotencyKey: `fraud-dep-${runId}`,
      body: { walletId: alice.walletId, amount: "6000000" },
    });
    assert.equal(deposit.status, 201);

    const balanceBefore = await getBalance(alice.walletId);
    const fraudKey = `fraud-tx-${runId}`;

    const blocked = await apiRequest("/transfers", {
      method: "POST",
      token: alice.token,
      idempotencyKey: fraudKey,
      body: {
        fromWalletId: alice.walletId,
        toWalletId: bob.walletId,
        amount: "5000000",
      },
    });
    assert.equal(blocked.status, 403);
    assert.ok(blocked.data.riskScore >= 70);
    assert.ok(Array.isArray(blocked.data.reasons));

    // Retry with same idempotency key should consistently return 403
    const retry = await apiRequest("/transfers", {
      method: "POST",
      token: alice.token,
      idempotencyKey: fraudKey,
      body: {
        fromWalletId: alice.walletId,
        toWalletId: bob.walletId,
        amount: "5000000",
      },
    });
    assert.equal(retry.status, 403);

    // Balance must be unchanged and ledger_entries empty for the blocked tx
    assert.equal(await getBalance(alice.walletId), balanceBefore);

    const [txRow] = await sql`
      SELECT id, status FROM transactions
      WHERE initiated_by_user_id = ${alice.userId}
        AND idempotency_key = ${fraudKey}
    `;
    assert.equal(txRow?.status, "BLOCKED");

    const entries = await sql`
      SELECT id FROM ledger_entries WHERE transaction_id = ${txRow?.id}
    `;
    assert.equal(entries.length, 0);

    const [assessment] = await sql`
      SELECT decision, risk_score FROM fraud_assessments
      WHERE transaction_id = ${txRow?.id}
    `;
    assert.equal(assessment?.decision, "BLOCK");
  });

  it("preserves attempt count during stale-job recovery and fails exhausted jobs", async () => {
    const [retryable] = await sql`
      INSERT INTO jobs (type, payload, status, attempts, locked_at)
      VALUES (
        'SEND_TRANSFER_NOTIFICATION',
        ${sql.json({ transactionId: -1, walletId: -1 })},
        'PROCESSING',
        2,
        NOW() - INTERVAL '10 minutes'
      )
      RETURNING id
    `;
    const [exhausted] = await sql`
      INSERT INTO jobs (type, payload, status, attempts, locked_at)
      VALUES (
        'SEND_TRANSFER_NOTIFICATION',
        ${sql.json({ transactionId: -2, walletId: -2 })},
        'PROCESSING',
        6,
        NOW() - INTERVAL '10 minutes'
      )
      RETURNING id
    `;

    createdJobIds.push(Number(retryable?.id), Number(exhausted?.id));

    await recoverStaleJobs();

    const [retryableAfter] = await sql`
      SELECT status, attempts, locked_at FROM jobs WHERE id = ${retryable?.id}
    `;
    const [exhaustedAfter] = await sql`
      SELECT status, locked_at FROM jobs WHERE id = ${exhausted?.id}
    `;

    assert.equal(retryableAfter?.status, "PENDING");
    assert.equal(Number(retryableAfter?.attempts), 2);
    assert.equal(retryableAfter?.locked_at, null);

    assert.equal(exhaustedAfter?.status, "FAILED");
    assert.equal(exhaustedAfter?.locked_at, null);
  });
});
