// Owner-only: sessions hold prospects' transcripts and contact details.
import { getSession, listRecentSessions } from "../lib/db.js";
import { ownerTokenOk } from "../lib/limits.js";

export function createSessionsHandler({ getSession: load = getSession, listRecentSessions: list = listRecentSessions, env = () => process.env } = {}) {
  return {
    async GET(request) {
      if (!ownerTokenOk(request, env())) return Response.json({ error: "Requires the owner token." }, { status: 403 });
      const id = new URL(request.url).searchParams.get("id");
      if (id) {
        const session = await load(id);
        if (!session) return Response.json({ error: "Session not found" }, { status: 404 });
        return Response.json({ session });
      }
      return Response.json({ sessions: await list(20) });
    },
  };
}

export const GET = createSessionsHandler().GET;
