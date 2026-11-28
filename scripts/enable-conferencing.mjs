import "dotenv/config";

const { TAVUS_API_KEY, TAVUS_PAL_ID } = process.env;
const [username, ...emails] = process.argv.slice(2);
if (!username) {
  console.error("Usage: node scripts/enable-conferencing.mjs <username> [organizer@email.com]");
  process.exit(1);
}

const headers = { "x-api-key": TAVUS_API_KEY, "Content-Type": "application/json" };
const req = async (method, path, body) => {
  const res = await fetch(`https://tavusapi.com${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} (${res.status}): ${text}`);
  return text ? JSON.parse(text) : {};
};

const check = await req("GET", `/v2/pals/check-username?username=${encodeURIComponent(username)}`);
if (!check.available) throw new Error(`Username "${username}" unavailable: ${check.reason || "taken"}`);

const conferencing = { username, ...(emails.length ? { allowlist: emails } : {}) };
const updated = await req("PATCH", `/v2/pals/${TAVUS_PAL_ID}`, [
  { op: "add", path: "/layers/conferencing", value: conferencing },
]);

console.log("Conferencing enabled!");
console.log("Invite email:", updated.conferencing_email || `${username.toLowerCase()}@tavusinvite.com`);
console.log("Allowlist:", emails.length ? emails : "(open to any organizer)");
