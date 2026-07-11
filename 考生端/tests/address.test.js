import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAddress } from "../src/address.js";

test("normalizes valid proctor addresses to the candidate root", () => {
  assert.equal(
    normalizeAddress("192.168.137.1:3000"),
    "http://192.168.137.1:3000/",
  );
  assert.equal(
    normalizeAddress(" https://exam.local:3443/admin?x=1 "),
    "https://exam.local:3443/",
  );
  assert.equal(normalizeAddress("[::1]:3000"), "http://[::1]:3000/");
});

test("rejects empty, malformed, credentialed, and non-http addresses", () => {
  for (const value of [
    "",
    "http://",
    "http://host:99999",
    "http://user:password@host:3000",
    "javascript:alert(1)",
  ]) {
    assert.equal(normalizeAddress(value), "", value);
  }
});
