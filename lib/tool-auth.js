import crypto from "node:crypto";

export function verifyToolBearer(request) {
  const expected = process.env.TAVUS_TOOL_SECRET || "";
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const a = Buffer.from(token, "utf8"), b = Buffer.from(expected, "utf8");
  return expected.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function readToolArgs(request) {
  const body = await request.json().catch(() => ({}));
  if (typeof body?.arguments === "string") {
    try { return JSON.parse(body.arguments); } catch { return body; }
  }
  return body?.arguments || body;
}
