# Ledger

A wallet and payment ledger API built with TypeScript, Fastify, and PostgreSQL. It implements JWT authentication (Argon2 password hashing), double-entry accounting, idempotent transfers and deposits, concurrency-safe balance checks, real-time rule-based fraud detection, and a PostgreSQL-backed transactional outbox worker.

**Live API:** https://ledger-beige-alpha.vercel.app/health

> **Note:** Earlier planning notes live in [architecture.md](./architecture.md) and [core-entities.md](./core-entities.md). This README reflects the **currently implemented** system.

---

## System Architecture

```mermaid
flowchart TB
    Client["Client"]

    subgraph API["Fastify API (src/app.ts)"]
        direction TB
        MW["Logging & JWT Auth Hook<br/>(@fastify/jwt + JSON Schema)"]
        Health["GET /health"]
        Auth["Auth Module<br/>/auth/register · /auth/login · /auth/me"]
        Wallet["Wallet Module<br/>/wallets · /wallets/:walletId"]
        Deposit["Deposit Module<br/>POST /deposits"]
        Transfer["Transfer Module<br/>POST /transfers"]
        Fraud["Fraud Module<br/>fraud.rules.ts · fraud.service.ts"]
        MW --> Auth & Wallet & Deposit & Transfer
        Transfer --> Fraud
    end

    subgraph DB["PostgreSQL"]
        direction LR
        Users[("users")]
        Wallets[("wallets")]
        Tx[("transactions")]
        Entries[("ledger_entries")]
        FraudTbl[("fraud_assessments")]
        Jobs[("jobs<br/>(transactional outbox)")]
    end

    subgraph Worker["Background Worker (src/modules/jobs)"]
        Runner["job.runner.ts<br/>(poll 1s · recovery 60s)"]
        JobSvc["job.service.ts<br/>claimJob · recoverStaleJobs"]
        JobWkr["job.worker.ts<br/>processNextJob (retry + backoff)"]
        Runner --> JobWkr --> JobSvc
    end

    Client -->|"HTTP / JSON"| API
    Health --> DB
    Auth --> Users
    Wallet --> Wallets
    Deposit -->|"sql.begin + FOR UPDATE"| Wallets & Tx & Entries
    Transfer -->|"sql.begin + ordered FOR UPDATE"| Wallets & Tx & Entries & Jobs
    Fraud -->|"velocity queries + audit insert"| Tx & Entries & FraudTbl
    JobSvc -->|"FOR UPDATE SKIP LOCKED"| Jobs
```

---

## Preventing Double-Spending & Race Conditions

Financial correctness is enforced in PostgreSQL across both the transfer/deposit path and the background job worker.

### Concurrent Transfer Flow

```mermaid
sequenceDiagram
    participant A as Request A (Wallet 2 → 1)
    participant B as Request B (Wallet 1 → 2)
    participant DB as PostgreSQL

    Note over A,B: Both sort wallet IDs ascending: [1, 2]
    A->>DB: BEGIN
    B->>DB: BEGIN
    A->>DB: SELECT ... FROM wallets WHERE id = 1 FOR UPDATE
    DB-->>A: Row lock acquired (wallet 1)
    B->>DB: SELECT ... FROM wallets WHERE id = 1 FOR UPDATE
    Note over B,DB: Blocked until A commits or rolls back
    A->>DB: SELECT ... FROM wallets WHERE id = 2 FOR UPDATE
    DB-->>A: Row lock acquired (wallet 2)
    A->>DB: Check idempotency key in transactions
    A->>DB: Verify ownership, ACTIVE status, matching currency
    A->>DB: SELECT COALESCE(SUM(amount), 0) FROM ledger_entries
    A->>DB: INSERT transaction (PENDING) + debit/credit entries
    A->>DB: UPDATE transaction (COMPLETED) + INSERT outbox job
    A->>DB: COMMIT (locks released)
    DB-->>B: Row lock acquired (wallet 1) with committed ledger state
    Note over B,DB: B now sees the updated balance (or 409 InsufficientBalanceError)
```

### 1. Atomic Database Transactions (`sql.begin`)
Both `createTransfer` ([transfer.service.ts](src/modules/api/transfer/transfer.service.ts)) and `createDeposit` ([deposit.service.ts](src/modules/api/deposit/deposit.service.ts)) execute inside a single PostgreSQL transaction via `sql.begin(...)`.
- For transfers, wallet locking, idempotency lookup, balance verification, `transactions` creation, debit/credit `ledger_entries`, status update to `COMPLETED`, and insertion of the `SEND_TRANSFER_NOTIFICATION` outbox job all commit or roll back atomically.
- If any step fails, PostgreSQL rolls back the entire operation so a wallet is never debited without crediting the recipient, and no orphan notification job is created.

### 2. Pessimistic Row-Level Locking (`SELECT ... FOR UPDATE`)
Before reading a wallet's status or balance, the service acquires an exclusive row lock on the involved wallet rows:
- **Transfers** lock both sender and recipient rows (`WHERE id = $1 FOR UPDATE`) inside `lockWallet`.
- **Deposits** lock the target wallet row (`WHERE id = $1 FOR UPDATE`).

If two concurrent requests attempt to spend from the same wallet (a classic time-of-check to time-of-use race), the second transaction blocks on `FOR UPDATE` until the first commits or rolls back. Once unblocked, the second transaction computes the balance from the newly committed ledger entries and rejects with `InsufficientBalanceError` (`409 Conflict`) if funds are no longer available.

### 3. Deterministic Lock Ordering (Deadlock Prevention)
When two transfers involve the same pair of wallets in opposite directions (e.g. wallet `1 → 2` and wallet `2 → 1` concurrently), locking in request order can cause a deadlock. `createTransfer` avoids this by sorting wallet IDs in ascending numeric order before acquiring locks:

```ts
const walletIds = [fromWalletId, toWalletId].sort(
  (a, b) => Number(a) - Number(b)
);
```

Every transaction acquires locks in the exact same global order, eliminating circular wait conditions.

### 4. Double-Entry Ledger & `BigInt` Balance Computation
- Transfers never overwrite a mutable balance column with a blind read-modify-write. Instead, every transfer writes two immutable entries to `ledger_entries` that sum to zero: `-amount` for the sender and `+amount` for the recipient.
- The sender's balance is derived inside the locked transaction via:
  ```sql
  SELECT COALESCE(SUM(amount), 0) AS balance
  FROM ledger_entries
  WHERE wallet_id = $1
  ```
- Amounts are validated (`amount > 0n`, `fromWalletId !== toWalletId`) and compared using JavaScript `BigInt` arithmetic to prevent floating-point precision bugs.

### 5. Two-Layer Idempotency (Duplicate & Retry Protection)
Both `POST /transfers` and `POST /deposits` require an `idempotency-key` header enforced by Fastify JSON Schema validation. Duplicate requests are handled safely at two layers:
1. **In-transaction check:** After locking the wallet row(s), `createTransfer` and `createDeposit` query `transactions` for an existing record matching `(initiated_by_user_id, idempotency_key)` and return it directly without creating duplicate ledger entries. (`createDeposit` verifies ownership before checking the idempotency key.)
2. **Unique constraint fallback:** If concurrent requests race on the same key, PostgreSQL's `transaction_user_idempotency_key_unique` constraint rejects the duplicate insert with SQLSTATE `23505`. The `catch` block catches that exact constraint error, fetches the committed transaction, and returns it.

### 6. Transactional Outbox & Worker Claim Safety (`FOR UPDATE SKIP LOCKED`)
- Notification jobs are written to the `jobs` table inside the same database transaction as the transfer, guaranteeing at-least-once handoff without lost events or phantom notifications for rolled-back transfers.
- Background workers ([job.service.ts](src/modules/jobs/job.service.ts), [job.worker.ts](src/modules/jobs/job.worker.ts)) claim `PENDING` jobs and sweep stale `PROCESSING` jobs (locked longer than 5 minutes) using `SELECT ... FOR UPDATE SKIP LOCKED`. Multiple worker processes can poll concurrently without claiming the same job twice or blocking each other.
- Failed jobs are retried with exponential backoff (`5 * 2^(attempts - 1)` seconds, up to `MAX_RETRIES = 5`) before transitioning to `FAILED`.

---

## API Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | No | Checks API and PostgreSQL connectivity |
| `POST` | `/auth/register` | No | Registers a user with an Argon2-hashed password |
| `POST` | `/auth/login` | No | Verifies credentials and returns a JWT |
| `GET` | `/auth/me` | JWT | Returns the authenticated user payload |
| `GET` | `/wallets` | JWT | Lists wallets belonging to the authenticated user |
| `GET` | `/wallets/:walletId` | JWT | Returns a single wallet owned by the user |
| `POST` | `/deposits` | JWT + `idempotency-key` | Credits an owned wallet inside a locked, idempotent DB transaction |
| `POST` | `/transfers` | JWT + `idempotency-key` | Performs an atomic double-entry transfer and enqueues a notification job |

### Error Mapping (`src/app.ts`)

| Error | HTTP Status |
| --- | --- |
| Schema validation error | `400 Bad Request` |
| `InvalidCredentialsError` / invalid JWT | `401 Unauthorized` |
| `WalletOwnershipError` / `FraudBlockedError` | `403 Forbidden` |
| `WalletNotFoundError` | `404 Not Found` |
| `InsufficientBalanceError` / `EmailAlreadyExistsError` | `409 Conflict` |
| Unhandled error | `500 Internal Server Error` |

---

## Fraud Detection

Outgoing transfers run through a real-time, rule-based risk engine ([fraud.rules.ts](src/modules/fraud/fraud.rules.ts), [fraud.service.ts](src/modules/fraud/fraud.service.ts)) **inside** the locked transfer transaction so velocity and volume signals reflect the latest committed ledger state:

| Rule | Signal | Weight |
| --- | --- | --- |
| `HIGH_AMOUNT` / `VERY_HIGH_AMOUNT` | Amount `>= 1,000,000` / `>= 5,000,000` | `+30` / `+50` |
| `VELOCITY_BURST` / `VELOCITY_BURST_CRITICAL` | `>= 3` / `>= 5` completed transfers in 1 min | `+25` / `+45` |
| `REPEATED_RECIPIENT` / `REPEATED_RECIPIENT_HIGH` | `>= 2` / `>= 3` transfers to same wallet in 10 min | `+15` / `+35` |
| `DAILY_VOLUME_LIMIT_EXCEEDED` | Projected 24h outgoing volume `>= 5,000,000` | `+40` |
| `NEAR_FULL_BALANCE_DRAIN` | Draining `>= 95%` of a balance `>= 10,000` | `+25` |
| `AMOUNT_ANOMALY_VS_BASELINE` | Amount `>= 5×` 30-day average (with `>= 3` prior transfers) | `+30` |

Scores are capped at `100` and mapped to decisions: `ALLOW` (`0–39`), `REVIEW` (`40–69`, transfer completes + queues `FRAUD_ALERT`), and `BLOCK` (`70–100`).

When a transfer is **blocked**:
- `transactions` stores the attempt with `status = 'BLOCKED'`, `fraud_assessments` stores `{ risk_score, decision, reasons }`, and a `FRAUD_ALERT` job is inserted into `jobs`.
- `sql.begin` returns instead of throwing so PostgreSQL **commits** the audit trail while writing **zero** `ledger_entries`.
- `FraudBlockedError` (`403 Forbidden`) is thrown *after* commit, and idempotent retries with the same key replay the same `403` response.

Apply the schema migration before running transfers against PostgreSQL:
```bash
psql "$DATABASE_URL" -f src/db/migrations/001_fraud_assessments.sql
```

---

## Running Locally

Required environment variables (`.env`):
- `DATABASE_URL` — PostgreSQL connection string
- `JWT_SECRET` — secret used to sign and verify JWTs

```bash
npm install

# Run the Fastify API (watch mode on http://127.0.0.1:3000)
npm run dev

# Run the background outbox worker (separate terminal)
npm run worker

# Unit tests (no database required)
npm test

# Integration & concurrency tests (requires running API + migrated test DB)
npm run test:integration

# Typecheck / build / start production bundle
npm run typecheck
npm run build
npm start
```
