import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyToolBearer } from "../lib/tool-auth.js";
import { ownerTokenOk } from "../lib/limits.js";

const LONG = "x".repeat(40);
const reqWith = (headers) => new Request("http://localhost/api/x", { method: "POST", headers });

test("verifyToolBearer refuses when the secret is unset", () => {
  assert.equal(verifyToolBearer(reqWith({ authorization: "Bearer " }), {}), false);
  assert.equal(verifyToolBearer(reqWith({ authorization: "Bearer anything" }), {}), false);
});

test("verifyToolBearer refuses a secret shorter than 32 chars even when it matches", () => {
  const short = "s".repeat(21);
  assert.equal(verifyToolBearer(reqWith({ authorization: `Bearer ${short}` }), { TAVUS_TOOL_SECRET: short }), false);
});

test("verifyToolBearer accepts a matching long secret and rejects a wrong one", () => {
  const env = { TAVUS_TOOL_SECRET: LONG };
  assert.equal(verifyToolBearer(reqWith({ authorization: `Bearer ${LONG}` }), env), true);
  assert.equal(verifyToolBearer(reqWith({ authorization: `Bearer ${"y".repeat(40)}` }), env), false);
  assert.equal(verifyToolBearer(reqWith({}), env), false);
});

test("ownerTokenOk refuses everything when START_SESSION_TOKEN is unset", () => {
  assert.equal(ownerTokenOk(reqWith({ "x-start-token": "abc" }), {}), false);
  assert.equal(ownerTokenOk(reqWith({}), {}), false);
});

test("ownerTokenOk checks the x-start-token header", () => {
  const env = { START_SESSION_TOKEN: "tok-123" };
  assert.equal(ownerTokenOk(reqWith({ "x-start-token": "tok-123" }), env), true);
  assert.equal(ownerTokenOk(reqWith({ "x-start-token": "tok-124" }), env), false);
});
