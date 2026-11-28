import crypto from "node:crypto";

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyTavusSignature(rawBody, signatureHeader, secret = process.env.TAVUS_CALLBACK_SECRET) {
  if (!secret) return { ok: false, reason: "TAVUS_CALLBACK_SECRET is not configured" };
  if (!signatureHeader) return { ok: false, reason: "Missing X-Tavus-Signature header" };

  const received = signatureHeader.replace(/^sha256=/i, "").trim().toLowerCase();
  const expected = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");

  return safeEqual(received, expected)
    ? { ok: true }
    : { ok: false, reason: "Invalid HMAC signature" };
}

export function verifyWebhookToken(requestUrl, expectedToken = process.env.WEBHOOK_TOKEN) {
  if (!expectedToken) return { ok: false, reason: "WEBHOOK_TOKEN is not configured" };
  const token = new URL(requestUrl).searchParams.get("token") || "";
  return safeEqual(token, expectedToken)
    ? { ok: true }
    : { ok: false, reason: "Invalid webhook token" };
}

export function buildEventId(source, payload, rawBody) {
  const explicit = payload?.event_id || payload?.message_id || payload?.id;
  if (explicit) return `${source}:${explicit}`;
  const digest = crypto.createHash("sha256").update(`${source}:${rawBody}`, "utf8").digest("hex").slice(0, 32);
  return `${source}:${digest}`;
}
