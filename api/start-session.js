import { ensureSession } from "../lib/db.js";
import { startTokenOk, conversationProperties, meetingUrlRefused, isBusyRefusal, BUSY_MESSAGE } from "../lib/limits.js";

export async function POST(request) {
  if (!startTokenOk(request)) return Response.json({ error: "Starting a session needs the start token." }, { status: 403 });
  const apiKey = process.env.TAVUS_API_KEY;
  const palId = process.env.TAVUS_PAL_ID;
  if (!apiKey || !palId) return Response.json({ error: "Missing TAVUS_API_KEY or TAVUS_PAL_ID" }, { status: 500 });

  const body = await request.json().catch(() => ({}));
  const meetingUrl = body.meetingUrl?.trim() || undefined;
  if (meetingUrl && meetingUrlRefused()) return Response.json({ error: "This deployment does not join outside meetings. Leave the meeting URL blank." }, { status: 400 });
  const properties = conversationProperties();
  const baseUrl = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
  const secret = process.env.TAVUS_CALLBACK_SECRET;

  const ctx = [
    body.prospectName && `Prospect name: ${body.prospectName}`,
    body.companyName && `Company: ${body.companyName}`,
    body.customContext && `Notes: ${body.customContext}`,
  ].filter(Boolean);

  const tavusBody = {
    pal_id: palId,
    conversation_name: body.companyName ? `Discovery - ${body.companyName}` : "AI Workflow Discovery",
    ...(ctx.length ? { conversational_context: ctx.join("\n") } : {}),
    ...(meetingUrl ? { meeting_url: meetingUrl } : {}),
    ...(properties ? { properties } : {}),
    ...(baseUrl ? { callback_url: `${baseUrl}/api/webhooks/tavus`, ...(secret ? { callback_secret: secret } : {}) } : {}),
  };

  const res = await fetch("https://tavusapi.com/v2/conversations", {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(tavusBody),
  });
  const text = await res.text();
  if (!res.ok && isBusyRefusal(res.status, text)) return Response.json({ error: BUSY_MESSAGE, busy: true }, { status: 409 });
  if (!res.ok) return Response.json({ error: `Tavus error (${res.status})`, details: text }, { status: 502 });

  const data = JSON.parse(text);
  const session = await ensureSession(data.conversation_id, {
    conversationUrl: data.conversation_url || null,
    meetingUrl: meetingUrl || null,
    status: "active",
  });
  return Response.json({ conversation_id: session.conversation_id, conversation_url: session.conversation_url, meeting_url: session.meeting_url, status: session.status });
}
