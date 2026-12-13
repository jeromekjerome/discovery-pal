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

await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS calendar_event_id TEXT;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS gmail_draft_id TEXT;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS draft_recipient TEXT;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS last_error TEXT;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS alerted_at TIMESTAMPTZ;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS draft_skipped_reason TEXT;`;
await sql`ALTER TABLE discovery_sessions ADD COLUMN IF NOT EXISTS lease_token TEXT;`;

await sql`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_calendar_event_drafted
  ON discovery_sessions (calendar_event_id)
  WHERE gmail_draft_id IS NOT NULL;
`;

await sql`
  CREATE TABLE IF NOT EXISTS app_alerts (
    key TEXT PRIMARY KEY,
    sent_at TIMESTAMPTZ NOT NULL
  );
`;

console.log("Neon tables ready: discovery_sessions, webhook_events, app_alerts");

await sql`
  CREATE TABLE IF NOT EXISTS deals (
    deal_id TEXT PRIMARY KEY,
    discovery_conversation_id TEXT REFERENCES discovery_sessions(conversation_id),
    closing_conversation_id TEXT,
    company_name TEXT NOT NULL,
    prospect_name TEXT,
    prospect_email TEXT,
    proposal_summary TEXT NOT NULL,
    list_price_usd INTEGER NOT NULL,
    optional_phase_name TEXT,
    optional_phase_price_usd INTEGER NOT NULL DEFAULT 0,
    max_discount_pct INTEGER NOT NULL DEFAULT 15,
    deposit_pct INTEGER NOT NULL DEFAULT 20,
    invoice_net_days INTEGER NOT NULL DEFAULT 7,
    milestone_splits JSONB NOT NULL DEFAULT '[{"name":"Milestone 1 - Staging & QA","pct":40},{"name":"Milestone 2 - Production Launch","pct":40}]'::jsonb,
    agreed_terms JSONB,
    closing_transcript JSONB,
    stripe_customer_id TEXT,
    stripe_invoice_id TEXT,
    stripe_hosted_invoice_url TEXT,
    status TEXT NOT NULL DEFAULT 'ready_to_close',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;
await sql`CREATE INDEX IF NOT EXISTS idx_deals_email ON deals (LOWER(prospect_email));`;
await sql`ALTER TABLE deals ADD COLUMN IF NOT EXISTS invoicing_started_at TIMESTAMPTZ;`;
await sql`ALTER TABLE deals ADD COLUMN IF NOT EXISTS invoice_error TEXT;`;
console.log("Neon table ready: deals");

await sql`
  CREATE TABLE IF NOT EXISTS prospect_research (
    calendar_event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    prospect_email TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INT NOT NULL DEFAULT 0,
    brief JSONB,
    error TEXT,
    last_attempt_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;
await sql`CREATE INDEX IF NOT EXISTS idx_research_email ON prospect_research (LOWER(prospect_email));`;
console.log("Neon table ready: prospect_research");
