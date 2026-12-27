-- Fraud detection schema migration
-- Ensures timestamp columns exist for velocity queries and creates fraud_assessments.

ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS fraud_assessments (
    id BIGSERIAL PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES transactions(id),
    risk_score INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
    decision TEXT NOT NULL CHECK (decision IN ('ALLOW', 'REVIEW', 'BLOCK')),
    reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fraud_assessments_transaction_id
    ON fraud_assessments(transaction_id);

CREATE INDEX IF NOT EXISTS idx_fraud_assessments_decision_created_at
    ON fraud_assessments(decision, created_at);

CREATE INDEX IF NOT EXISTS idx_transactions_user_created_at
    ON transactions(initiated_by_user_id, created_at);
