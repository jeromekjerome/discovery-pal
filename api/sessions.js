import { getSession, listRecentSessions } from "../lib/db.js";

export async function GET(request) {
  const id = new URL(request.url).searchParams.get("id");
  if (id) {
    const session = await getSession(id);
    if (!session) return Response.json({ error: "Session not found" }, { status: 404 });
    return Response.json({ session });
  }
  const sessions = await listRecentSessions(20);
  return Response.json({ sessions });
}
