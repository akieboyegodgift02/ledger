import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EmailAlreadyExistsError } from "../src/errors/email-already-exists-error.js";
import { InsufficientBalanceError } from "../src/errors/insufficient-balance-error.js";
import { InvalidCredentialsError } from "../src/errors/invalid-credentials-error.js";
import { WalletNotFoundError } from "../src/errors/wallet-not-found-error.js";
import { WalletOwnershipError } from "../src/errors/wallet-ownership-error.js";
import { FraudBlockedError } from "../src/errors/fraud-blocked-error.js";

describe("domain error classes", () => {
  it("constructs standard errors with expected names and messages", () => {
    const cases = [
      { err: new EmailAlreadyExistsError(), name: "EmailAlreadyExistsError" },
      {
        err: new InsufficientBalanceError(),
        name: "InsufficientBalanceError",
        message: "Insufficient balance",
      },
      {
        err: new InvalidCredentialsError(),
        name: "InvalidCredentialsError",
        message: "Invalid credentials",
      },
      {
        err: new WalletNotFoundError(),
        name: "WalletNotFoundError",
        message: "Wallet not found",
      },
      {
        err: new WalletOwnershipError(),
        name: "WalletOwnershipError",
        message: "You do not own this wallet",
      },
    ];

    for (const item of cases) {
      assert.ok(item.err instanceof Error);
      assert.equal(item.err.name, item.name);
      if (item.message) {
        assert.equal(item.err.message, item.message);
      }
    }
  });

  it("carries riskScore and reasons on FraudBlockedError", () => {
    const err = new FraudBlockedError(85, ["VERY_HIGH_AMOUNT", "VELOCITY_BURST"]);

    assert.ok(err instanceof Error);
    assert.equal(err.name, "FraudBlockedError");
    assert.equal(err.message, "Transfer blocked by fraud detection");
    assert.equal(err.riskScore, 85);
    assert.deepEqual(err.reasons, ["VERY_HIGH_AMOUNT", "VELOCITY_BURST"]);
  });
});
