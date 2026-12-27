import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword } from "../src/lib/password.js";

describe("Argon2 password helpers", () => {
  it("hashes a password with a random salt and verifies accurately", async () => {
    const plain = "CorrectHorseBatteryStaple!";
    const hashA = await hashPassword(plain);
    const hashB = await hashPassword(plain);

    assert.notEqual(hashA, plain);
    assert.match(hashA, /^\$argon2/);
    assert.notEqual(hashA, hashB);

    assert.equal(await verifyPassword(plain, hashA), true);
    assert.equal(await verifyPassword(plain, hashB), true);
    assert.equal(await verifyPassword("wrong-password", hashA), false);
  });
});
