import { ensureSession } from "../lib/db.js";

export async function POST(request) {
  const apiKey = process.env.TAVUS_API_KEY;
  const palId = process.env.TAVUS_PAL_ID;
  if (!apiKey || !palId) {
    return Response.json({ error: "Missing TAVUS_API_KEY or TAVUS_PAL_ID" }, { status: 500 });
  }

  const body = await request.json().catch(() => ({}));
  const meetingUrl = body.meetingUrl?.trim() || undefined;
  const baseUrl = (process.env.APP_BASE_URL || "").replace(/\/$/, "");

  const contextParts = [];
  if (body.prospectName) contextParts.push(`Prospect name: ${body.prospectName}`);
  if (body.companyName) contextParts.push(`Company: ${body.companyName}`);
  if (body.customContext) contextParts.push(`Notes: ${body.customContext}`);

  const tavusBody = {
    persona_id: palId,
    conversation_name: body.companyName ? `Discovery - ${body.companyName}` : "AI Workflow Discovery",
    ...(contextParts.length ? { conversational_context: contextParts.join("\n") } : {}),
    ...(meetingUrl ? { meeting_url: meetingUrl } : {}),
    ...(baseUrl ? { callback_url: `${baseUrl}/api/webhooks/tavus` } : {}),
  };

  const res = await fetch("https://tavusapi.com/v2/conversations", {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(tavusBody),
  });

  const text = await res.text();
  if (!res.ok) {
    return Response.json({ error: `Tavus error (${res.status})`, details: text }, { status: 502 });
  }

  const data = JSON.parse(text);
  const session = await ensureSession(data.conversation_id, {
    conversationUrl: data.conversation_url || null,
    meetingUrl: meetingUrl || null,
    status: "active",
  });

  return Response.json({
    conversation_id: session.conversation_id,
    conversation_url: session.conversation_url,
    meeting_url: session.meeting_url,
    status: session.status,
  });
}
