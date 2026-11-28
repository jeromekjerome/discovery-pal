import { generateProposalForSession } from "../lib/proposal.js";

export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const conversationId = body.conversation_id || new URL(request.url).searchParams.get("id");
  if (!conversationId) return Response.json({ error: "Missing conversation_id" }, { status: 400 });
  try {
    return Response.json(await generateProposalForSession(conversationId, { force: Boolean(body.force) }));
  } catch (err) {
    return Response.json({ error: err.message || "Proposal generation failed" }, { status: 500 });
  }
}
