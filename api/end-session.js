import { startTokenRequired, startTokenOk } from "../lib/limits.js";

// Ends a running conversation so the account's one call slot is free again. It exists only where
// START_SESSION_TOKEN is set, and needs that token, so it cannot be used to end other people's calls.
export async function POST(request) {
  if (!startTokenRequired()) return Response.json({ error: "Not found" }, { status: 404 });
  if (!startTokenOk(request)) return Response.json({ error: "Ending a session needs the start token." }, { status: 403 });
  const apiKey = process.env.TAVUS_API_KEY;
  if (!apiKey) return Response.json({ error: "Missing TAVUS_API_KEY" }, { status: 500 });

  const body = await request.json().catch(() => ({}));
  const id = String(body.conversation_id || "").trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) return Response.json({ error: "conversation_id is required" }, { status: 400 });

  const res = await fetch(`https://tavusapi.com/v2/conversations/${encodeURIComponent(id)}/end`, {
    method: "POST",
    headers: { "x-api-key": apiKey },
  });
  const text = await res.text();
  if (!res.ok) return Response.json({ error: `Tavus error (${res.status})`, details: text }, { status: 502 });
  return Response.json({ conversation_id: id, ended: true });
}
