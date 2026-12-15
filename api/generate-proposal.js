// Owner-only: returns a prospect's proposal, and generating one costs a model call.
import { generateProposalForSession } from "../lib/proposal.js";
import { ownerTokenOk } from "../lib/limits.js";

export function createGenerateProposalHandler({ generate = generateProposalForSession, env = () => process.env } = {}) {
  return {
    async POST(request) {
      if (!ownerTokenOk(request, env())) return Response.json({ error: "Requires the owner token." }, { status: 403 });
      const body = await request.json().catch(() => ({}));
      const conversationId = body.conversation_id || new URL(request.url).searchParams.get("id");
      if (!conversationId) return Response.json({ error: "Missing conversation_id" }, { status: 400 });
      try {
        return Response.json(await generate(conversationId, { force: Boolean(body.force) }));
      } catch (err) {
        return Response.json({ error: err.message || "Proposal generation failed" }, { status: 500 });
      }
    },
  };
}

export const POST = createGenerateProposalHandler().POST;
