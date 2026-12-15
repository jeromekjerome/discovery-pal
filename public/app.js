const STAGES = [
  ["01_workflow_pain", "1. Workflow & Pain"],
  ["02_systems_and_data", "2. Systems & Data"],
  ["03_volume_and_roi", "3. Volume & ROI"],
  ["04_scope_and_handoff", "4. Scope & Handoff"],
];

let activeId = null;
let currentSession = null;
let pollTimer = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => {
  const d = document.createElement("div");
  d.textContent = String(s ?? "");
  return d.innerHTML.replace(/"/g, "\x26quot;").replace(/'/g, "\x26#39;");
};
const usd = (n) => "$" + Number(n || 0).toLocaleString("en-US");
// Draft retries exhausted without a Gmail draft: the owner has to act.
const needsAttention = (s) => Number(s.attempts) >= 5 && !s.gmail_draft_id;

async function fetchJson(url, opts) {
  const res = await fetch(url, { ...opts, headers: { ...opts?.headers, ...startTokenHeader() } });
  const data = await res.json().catch(() => ({}));
  if (res.status === 403) $("tokenForm").classList.remove("hidden");
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function loadSessions() {
  try {
    const { sessions } = await fetchJson("/api/sessions");
    $("tokenForm").classList.add("hidden");
    if (!sessions.length) {
      $("sessionList").innerHTML = '<p class="sub">No discovery sessions yet. Start one above.</p>';
      return;
    }
    $("sessionList").innerHTML = sessions.map((s) => `
      <div class="session-item ${s.conversation_id === activeId ? "active" : ""}" data-id="${esc(s.conversation_id)}">
        <div class="row-between"><strong>${esc(s.conversation_id.slice(0, 14))}</strong><span>${needsAttention(s) ? '<span class="pill pill-warn" title="Draft retries exhausted; see the session for the last error">needs attention</span> ' : ""}<span class="pill">${esc(s.status)}</span></span></div>
        <div class="sub">${new Date(s.updated_at).toLocaleString()}</div>
      </div>`).join("");
    document.querySelectorAll(".session-item").forEach((el) => el.addEventListener("click", () => selectSession(el.dataset.id)));
    if (!activeId) selectSession(sessions[0].conversation_id);
  } catch (err) {
    $("sessionList").innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

function syncVideoPanel(url) {
  const card = $("videoCard"), frame = $("videoFrame");
  if (!url) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");
  $("openTabLink").href = url;
  if (frame.dataset.url !== url) { frame.dataset.url = url; frame.src = url; }
}

function renderSession(s) {
  currentSession = s;
  $("activeTitle").textContent = `Session ${s.conversation_id}`;
  $("activeMeta").textContent = `Status: ${s.status} • Updated ${new Date(s.updated_at).toLocaleTimeString()}${s.last_error || s.draft_skipped_reason ? ` • ${s.last_error || s.draft_skipped_reason}` : ""}`;
  $("liveBadge").textContent = s.status;
  $("genBtn").disabled = false;
  $("regenBtn").disabled = !s.proposal_markdown;
  $("copyBtn").disabled = !s.proposal_markdown;
  $("downloadBtn").disabled = !s.proposal_markdown;
  syncVideoPanel(s.conversation_url);

  const objs = s.objectives || {};
  $("stageGrid").innerHTML = STAGES.map(([key, label]) => {
    const vars = objs[key]?.variables || objs[key];
    const entries = vars && typeof vars === "object" ? Object.entries(vars) : [];
    const body = entries.length ? entries.map(([k, v]) => `<div><strong>${esc(k)}:</strong> ${esc(v)}</div>`).join("") : '<span class="sub">Waiting for objective webhook...</span>';
    return `<div class="stage-card ${entries.length ? "done" : ""}"><strong>${label}</strong><div style="margin-top:6px">${body}</div></div>`;
  }).join("");

  const m = s.roi_metrics?.metrics;
  $("roiGrid").innerHTML = m ? [["Annual Savings", usd(m.annual_labor_savings_usd)], ["Est. Build", usd(m.estimated_build_cost_usd)], ["Payback", m.payback_months ? `${m.payback_months} mo` : "N/A"], ["Year-1 ROI", `${m.first_year_roi_pct}%`]]
    .map(([l, v]) => `<div class="kpi"><div class="label">${l}</div><div class="val">${v}</div></div>`).join("") : '<p class="sub">ROI metrics appear once proposal synthesis runs.</p>';

  const guards = Array.isArray(s.guardrail_events) ? s.guardrail_events : [];
  const percep = s.perception_analysis ? JSON.stringify(s.perception_analysis) : "None captured yet";
  $("telemetryExtra").innerHTML = `<div><strong>Guardrail Events (${guards.length}):</strong> ${esc(guards.map((g) => g.guardrail).join(", ") || "None triggered")}</div><div><strong>Raven-2 Screen Perception:</strong> ${esc(percep.slice(0, 260))}</div>`;
  $("proposalView").textContent = s.proposal_markdown || 'No proposal generated yet. Complete a call or click "Generate Proposal".';
}

async function selectSession(id) {
  activeId = id;
  clearInterval(pollTimer);
  try {
    const { session } = await fetchJson(`/api/sessions?id=${encodeURIComponent(id)}`);
    renderSession(session);
    document.querySelectorAll(".session-item").forEach((el) => el.classList.toggle("active", el.dataset.id === id));
    if (!["proposal_ready", "draft_ready"].includes(session.status)) pollTimer = setInterval(() => refreshActive(), 4000);
  } catch (err) {
    $("activeMeta").textContent = err.message;
  }
}

async function refreshActive() {
  if (!activeId) return;
  try {
    const { session } = await fetchJson(`/api/sessions?id=${encodeURIComponent(activeId)}`);
    renderSession(session);
    if (["proposal_ready", "draft_ready"].includes(session.status)) clearInterval(pollTimer);
  } catch {}
}

$("startForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("launchError").classList.add("hidden");
  $("startBtn").disabled = true;
  $("startBtn").textContent = "Launching Tavus PAL...";
  try {
    const data = await fetchJson("/api/start-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prospectName: $("prospectName").value.trim(), companyName: $("companyName").value.trim(), meetingUrl: $("meetingUrl").value.trim(), customContext: $("customContext").value.trim() }),
    });
    activeId = data.conversation_id;
    await loadSessions();
    await selectSession(data.conversation_id);
  } catch (err) { $("launchError").textContent = err.message; $("launchError").classList.remove("hidden"); }
  finally { $("startBtn").disabled = false; $("startBtn").textContent = "Start Discovery Session"; }
});

async function runProposal(force) {
  if (!activeId) return;
  const btn = force ? $("regenBtn") : $("genBtn");
  const prev = btn.textContent;
  btn.disabled = true; btn.textContent = "Synthesizing...";
  try {
    await fetchJson("/api/generate-proposal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conversation_id: activeId, force }) });
    await refreshActive();
    await loadSessions();
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; btn.textContent = prev; }
}

$("genBtn").addEventListener("click", () => runProposal(false));
$("regenBtn").addEventListener("click", () => runProposal(true));
$("refreshListBtn").addEventListener("click", loadSessions);
$("tokenForm").addEventListener("submit", (e) => {
  e.preventDefault();
  try { sessionStorage.setItem("dpal_start_token", $("ownerToken").value.trim()); } catch {}
  $("ownerToken").value = "";
  loadSessions();
});
$("toggleEmbedBtn").addEventListener("click", () => { const f = $("videoFrame"); f.classList.toggle("hidden"); $("toggleEmbedBtn").textContent = f.classList.contains("hidden") ? "Show Video" : "Hide Video"; });
$("copyBtn").addEventListener("click", async () => { if (currentSession?.proposal_markdown) { await navigator.clipboard.writeText(currentSession.proposal_markdown); $("copyBtn").textContent = "Copied!"; setTimeout(() => ($("copyBtn").textContent = "Copy Markdown"), 1500); } });
$("downloadBtn").addEventListener("click", () => { if (!currentSession?.proposal_markdown) return; const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([currentSession.proposal_markdown], { type: "text/markdown" })); a.download = `proposal-${activeId}.md`; a.click(); });

loadSessions();

// Owner endpoints need START_SESSION_TOKEN on every request. The owner types it into the page once per tab; it
// is kept in this tab's sessionStorage (key dpal_start_token) and is never in the page source or its address.
function startTokenHeader() {
  try {
    const token = sessionStorage.getItem("dpal_start_token");
    return token ? { "x-start-token": token } : {};
  } catch { return {}; }
}
