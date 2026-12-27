import { describe, it } from "node:test";
import assert from "node:assert/strict";

// Lazy postgres.js pool: no connection is opened unless a query is executed.
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:5432/ledger_unit_test";

const { createTransfer } = await import(
  "../src/modules/api/transfer/transfer.service.js"
);
const { createDeposit } = await import(
  "../src/modules/api/deposit/deposit.service.js"
);

describe("service-layer input validation", () => {
  it("rejects zero and negative transfer amounts", async () => {
    await assert.rejects(
      () => createTransfer(1, 1, 2, 0n, "key-zero"),
      /Amount must be greater than zero/,
    );
    await assert.rejects(
      () => createTransfer(1, 1, 2, -100n, "key-neg"),
      /Amount must be greater than zero/,
    );
  });

  it("rejects self-transfers", async () => {
    await assert.rejects(
      () => createTransfer(1, 7, 7, 100n, "key-self"),
      /Cannot transfer to the same wallet/,
    );
  });

  it("rejects zero and negative deposit amounts", async () => {
    await assert.rejects(
      () => createDeposit(1, 1, 0n, "dep-zero"),
      /Deposit amount must be greater than zero/,
    );
    await assert.rejects(
      () => createDeposit(1, 1, -50n, "dep-neg"),
      /Deposit amount must be greater than zero/,
    );
  });
});
