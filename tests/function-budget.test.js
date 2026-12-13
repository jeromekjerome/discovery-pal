import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const API = fileURLToPath(new URL("../api/", import.meta.url));
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : n.endsWith(".js") ? [p] : [];
});

test("deployment stays within the Vercel Hobby limit of 12 functions", () => {
  const files = walk(API);
  assert.ok(files.length <= 12, `${files.length} functions under api/: ${files.map((f) => f.slice(API.length)).join(", ")}`);
});
