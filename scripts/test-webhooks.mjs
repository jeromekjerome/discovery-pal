import "dotenv/config";
import crypto from "node:crypto";
import { POST as tavusPost } from "../api/webhooks/tavus.js";
import { POST as objPost } from "../api/webhooks/objectives.js";
import { getSession, getSql } from "../lib/db.js";

const id = `test-${Date.now()}`;
const objBody = JSON.stringify({ conversation_id: id, objective_name: "01_workflow_pain", output_variables: { workflow_name: "Invoice Triage", weekly_hours: 18 } });
const objRes = await objPost(new Request(`https://local.test/api/webhooks/objectives?token=${process.env.WEBHOOK_TOKEN}`, { method: "POST", body: objBody }));

const tBody = JSON.stringify({ event_id: `evt-${Date.now()}`, event_type: "application.transcription_ready", conversation_id: id, properties: { transcript: [{ role: "user", content: "18 hours/week on invoices." }] } });
const sig = crypto.createHmac("sha256", process.env.TAVUS_CALLBACK_SECRET).update(tBody).digest("hex");
const mkReq = () => new Request("https://local.test/api/webhooks/tavus", { method: "POST", headers: { "x-tavus-signature": sig }, body: tBody });

const r1 = await tavusPost(mkReq());
const r2 = await tavusPost(mkReq());
const row = await getSession(id);

await getSql()`DELETE FROM webhook_events WHERE conversation_id = ${id}`;
await getSql()`DELETE FROM discovery_sessions WHERE conversation_id = ${id}`;

console.log({ objectiveStatus: objRes.status, first: await r1.json(), duplicate: await r2.json(), status: row.status, objectives: Object.keys(row.objectives) });
