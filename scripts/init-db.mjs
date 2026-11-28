import dotenv from "dotenv";
dotenv.config();
import { neon } from "@neondatabase/serverless";

const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("Missing DATABASE_URL in .env.");
}

const sql = neon(connectionString);

await sql`
  CREATE TABLE IF NOT EXISTS discovery_sessions (
    conversation_id TEXT PRIMARY KEY,
    conversation_url TEXT,
    meeting_url TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    objectives JSONB NOT NULL DEFAULT '{}'::jsonb,
    guardrail_events JSONB NOT NULL DEFAULT '[]'::jsonb,
    transcript JSONB,
    perception_analysis JSONB,
    roi_metrics JSONB,
    proposal_markdown TEXT,
    proposal_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

await sql`
  CREATE TABLE IF NOT EXISTS webhook_events (
    event_id TEXT PRIMARY KEY,
    conversation_id TEXT,
    source TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

await sql`
  CREATE INDEX IF NOT EXISTS idx_webhook_events_conversation
  ON webhook_events (conversation_id, received_at DESC);
`;

console.log("Neon tables ready: discovery_sessions, webhook_events");
