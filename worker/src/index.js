/**
 * Asset Portal write-proxy (Cloudflare Worker).
 *
 * Reassignment requests:
 *   POST /requests   -> create a labeled GitHub Issue (public SUBMIT_KEY).
 *   GET  /requests   -> list open request markers for a site (cached ~60s).
 * Requisition delivery trackers:
 *   POST /req        -> ADMIN: create a req-tracker Issue from a parsed Req.
 *   GET  /reqs       -> list trackers (?state=open|closed), cached ~60s.
 *   POST /req/deliver-> ADMIN: log delivered/pickup, set expected qty, or
 *                       correct a pickup qty (kind: delivered|pickup|expected|editpickup).
 *   POST /req/sync-received -> ADMIN: top-up on-site qty from EJDE receiving (one PATCH/tracker).
 *   POST /req/delete -> ADMIN: remove a tracker (close issue, drop req-tracker label).
 *   POST /req/line/delete -> ADMIN: remove a single line from a tracker (marker rewrite).
 *   POST /req/complete -> ADMIN: manually mark a tracker complete (close, keep label).
 *   POST /req/trade  -> ADMIN: change a tracker's trade (title/body/label rewrite);
 *                       also accepts requisitioner to backfill the originator.
 * Equipment Master inventory:
 *   POST /inventory  -> ADMIN: commit browser-parsed inventory JSON to main
 *                       (data/meta.json, data/sites.json, data/sites/<code>.json).
 * Asset KPI reports (rates / rental / transfers / damage / hours):
 *   POST /kpis       -> ADMIN: merge browser-parsed report blocks into
 *                       data/kpis.json, replacing only the families supplied.
 * KPI explainer (read-only; the only route that talks to a model):
 *   POST /ask        -> ADMIN: relay a question to Claude and stream the answer
 *                       back as SSE. Holds ANTHROPIC_API_KEY, pins the system
 *                       prompt and the tool list, executes nothing and touches
 *                       no repo. The tool loop runs in the browser, where the
 *                       KPI engine already is, so the model never calculates.
 * Admin team access (repo-based user list — no Cloudflare needed to manage it):
 *   POST /admin/verify -> check a key, return {ok, name} (used by the sign-in UI).
 *   GET  /admins       -> ADMIN: list admins ({name, added}; never hashes).
 *   POST /admins       -> ADMIN: add/remove an admin; commits data/admins.json.
 *
 * Teams alerts (optional):
 *   Set TEAMS_WEBHOOK_URL and every POST /requests also posts a card to that
 *   Teams channel. Fire-and-forget: a webhook outage never fails a submit.
 *
 * Secrets/vars:
 *   GH_TOKEN, GH_REPO, SUBMIT_KEY, ALLOWED_ORIGIN, TEAMS_WEBHOOK_URL (optional),
 *   ADMIN_KEY  (private "master" key; gates the /req*, /inventory and /admins
 *              write routes — NOT in any page. Set once at deploy; always works.)
 *   ANTHROPIC_API_KEY (optional; without it /ask returns 503 and the KPI page
 *              simply never shows the Explain panel)
 *   ASK_MODEL  (optional, not a secret; overrides the model /ask uses)
 *
 * NOTE: this Worker now has one npm dependency (@anthropic-ai/sdk, used only by
 * /ask). Run `npm install` in worker/ before `wrangler deploy`.
 *
 * Admin auth model: the master ADMIN_KEY secret always works (checked first, no
 * GitHub call). ADDITIONAL admins live in data/admins.json in the repo as
 * {name, salt, hash} (hash = SHA-256(salt:key)); their keys are never stored in
 * plaintext and never leave the repo. Add/revoke them from the Admin tab (or by
 * committing the file) — no Cloudflare visit after the one-time deploy.
 *
 * NOTE: /inventory and /admins need GH_TOKEN to have Contents: Read+write (the
 * /req* and /requests routes only need Issues). Add that scope before enabling.
 */

const CANON = ["Civil","Electrical","Foundation","Collection","Install","Mechanical",
  "Commissioning","Substation","BESS","Safety","SM/PCC","Survey","Quality","TLine","Inventory","Decom","Other",
  "SIS","Office","Maintenance"];

function cors(env){
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "content-type,x-submit-key,x-admin-key,x-admin-name",
  };
}
function json(obj, status, headers){
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, "Content-Type": "application/json" } });
}
function ghHeaders(env){
  return { "Authorization": `Bearer ${env.GH_TOKEN}`, "Accept": "application/vnd.github+json", "User-Agent": "asset-portal" };
}
/* ---------- admin auth (master secret + repo-based user list) ---------- */
function hex(buf){ return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join(""); }
async function sha256hex(str){
  const data = new TextEncoder().encode(str);
  return hex(await crypto.subtle.digest("SHA-256", data));
}
function randomHex(bytes){ const a = new Uint8Array(bytes); crypto.getRandomValues(a); return hex(a); }
function b64encode(str){
  const bytes = new TextEncoder().encode(str); let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function b64decode(b64){   // base64 -> UTF-8 (atob alone mangles multibyte names)
  const bin = atob(String(b64).replace(/\s/g, ""));
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
// Short-lived per-isolate cache so the master-key hot path (and bulk imports)
// never triggers a GitHub read; only non-master keys ever fetch admins.json.
let _adminsCache = { at: 0, admins: null };
async function getAdmins(env){
  const now = Date.now();
  if (_adminsCache.admins && (now - _adminsCache.at) < 60000) return _adminsCache.admins;
  let admins = [];
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/admins.json`,
      { headers: { ...ghHeaders(env), "Accept": "application/vnd.github.raw+json" } });
    if (r.ok){ const j = JSON.parse(await r.text()); if (Array.isArray(j.admins)) admins = j.admins; }
  } catch { /* missing/unparseable -> treat as empty (master key still works) */ }
  _adminsCache = { at: now, admins };
  return admins;
}
// Returns { ok, name, master } — never throws.
async function checkAdmin(req, env){
  const key = req.headers.get("x-admin-key") || "";
  if (!key) return { ok: false };
  if (env.ADMIN_KEY && key === env.ADMIN_KEY){
    return { ok: true, name: (req.headers.get("x-admin-name") || "admin").slice(0, 60), master: true };
  }
  const admins = await getAdmins(env);
  for (const a of admins){
    if (!a || !a.salt || !a.hash) continue;
    if (await sha256hex(a.salt + ":" + key) === a.hash) return { ok: true, name: a.name || "admin", master: false };
  }
  return { ok: false };
}

export default {
  async fetch(req, env, ctx){
    const h = cors(env);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/requests"){
      if (req.method === "POST") return postRequest(req, env, h, ctx);
      if (req.method === "GET")  return getRequests(url, env, h, ctx);
    } else if (path === "/request/resolve" && req.method === "POST"){
      return postResolveRequest(req, env, h);
    } else if (path === "/req" && req.method === "POST"){
      return postReq(req, env, h);
    } else if (path === "/reqs" && req.method === "GET"){
      return getReqs(url, env, h, ctx);
    } else if (path === "/req/deliver" && req.method === "POST"){
      return postDeliver(req, env, h);
    } else if (path === "/req/sync-received" && req.method === "POST"){
      return postSyncReceived(req, env, h);
    } else if (path === "/req/delete" && req.method === "POST"){
      return postDeleteReq(req, env, h);
    } else if (path === "/req/line/delete" && req.method === "POST"){
      return postDeleteLine(req, env, h);
    } else if (path === "/req/complete" && req.method === "POST"){
      return postCompleteReq(req, env, h);
    } else if (path === "/req/trade" && req.method === "POST"){
      return postSetTrade(req, env, h);
    } else if (path === "/inventory" && req.method === "POST"){
      return postInventory(req, env, h);
    } else if (path === "/inventory/part" && req.method === "POST"){
      return postInventoryPart(req, env, h);
    } else if (path === "/inventory/commit" && req.method === "POST"){
      return postInventoryCommit(req, env, h);
    } else if (path === "/admin/verify" && req.method === "POST"){
      return postAdminVerify(req, env, h);
    } else if (path === "/admins" && req.method === "GET"){
      return listAdmins(req, env, h);
    } else if (path === "/admins" && req.method === "POST"){
      return postAdmins(req, env, h);
    } else if (path === "/access" && req.method === "POST"){
      return postAccess(req, env, h);
    } else if (path === "/kpis" && req.method === "POST"){
      return postKpis(req, env, h);
    } else if (path === "/ask" && req.method === "POST"){
      return postAsk(req, env, h);
    } else if (path === "/receiving" && req.method === "POST"){
      return postReceiving(req, env, h);
    } else if (path === "/receiving/slip" && req.method === "POST"){
      return postReceivingSlip(req, env, h);
    } else if (path === "/health" && req.method === "GET"){
      return health(env, h);
    }
    return new Response("not found", { status: 404, headers: h });
  },
};

/* ============================ reassignment requests ============================ */
function buildTitle(b){
  return b.type === "reassign"
    ? `[Reassign] Unit ${b.unit} (SN ${b.serial}) -> ${b.requestedTrade} @ ${b.site}`
    : `[Issue] Unit ${b.unit} (SN ${b.serial}) @ ${b.site}`;
}
function buildMarker(b){
  return JSON.stringify({ unit: b.unit, serial: b.serial, type: b.type, site: b.site,
    requestedTrade: b.type === "reassign" ? b.requestedTrade : "" });
}
function buildBody(b){
  return [
    `**Unit:** ${b.unit}`, `**Serial:** ${b.serial}`, `**Description:** ${b.description || ""}`,
    `**Site:** ${b.site}`, `**Current trade:** ${b.currentTrade || "(none)"}`,
    b.type === "reassign" ? `**Requested trade:** ${b.requestedTrade}` : `**Report:** issue`,
    `**Detail:** ${b.detail || ""}`, `**Requester:** ${b.requester}`, ``,
    "```json", buildMarker(b), "```",
  ].join("\n");
}
/* ---------- Teams alert on a submitted request (optional) ----------
 * Power Automate "Workflows" webhooks take an Adaptive Card; the retired Office
 * 365 connector webhooks (outlook.office.com/webhook/…) take a MessageCard. The
 * URL's host says which, so there is no extra setting to get wrong. */
const TEAMS_COLOR = "0C5A9E";        // Blattner blue
function teamsIsLegacyConnector(hook){
  let host = ""; try { host = new URL(hook).hostname.toLowerCase(); } catch { return false; }
  return host.endsWith("office.com") || host.endsWith("office365.com") || host.endsWith("outlook.com");
}
function teamsHeadline(b){
  return b.type === "reassign"
    ? `Trade reassignment requested — Unit ${b.unit} -> ${b.requestedTrade}`
    : `Asset issue reported — Unit ${b.unit}`;
}
/* Same fields the Issue body carries, as [label, value] pairs. */
function teamsFacts(b){
  const f = [["Unit", b.unit], ["Serial", b.serial]];
  if (b.description) f.push(["Description", b.description]);
  f.push(["Site", b.site], ["Current trade", b.currentTrade || "(none)"]);
  if (b.type === "reassign") f.push(["Requested trade", b.requestedTrade]);
  if (b.detail) f.push(["Detail", b.detail]);
  f.push(["Requester", b.requester]);
  return f.map(([k, v]) => [k, String(v == null ? "" : v).slice(0, 600)]);
}
/* Where the portal is served from, for deep links out of a Teams card. PORTAL_URL
 * wins; otherwise derive the GitHub Pages URL from the origin + repo name. */
function portalBase(env){
  const explicit = String(env.PORTAL_URL || "").trim();
  if (explicit) return explicit.replace(/\/*$/, "/");
  const origin = String(env.ALLOWED_ORIGIN || "").trim();
  if (!origin || origin === "*" || !/^https?:\/\//.test(origin)) return "";
  const repo = String(env.GH_REPO || "").split("/")[1] || "";
  if (!repo) return "";
  // A <owner>.github.io repo is served at the origin root; anything else at /<repo>/.
  return origin.replace(/\/*$/, "/") + (/\.github\.io$/i.test(repo) ? "" : encodeURIComponent(repo) + "/");
}
/* One button: the portal, where the request actually gets actioned. The Issue link
 * is only a fallback for a deployment with no derivable portal URL, so the card
 * always has some way through. */
function teamsLinks(env, issue){
  const base = portalBase(env), n = issue && issue.number;
  if (base) return [["Review in portal", base + "admin.html?view=requests" + (n ? "&issue=" + n : "")]];
  return issue && issue.url ? [["Open request", issue.url]] : [];
}
function teamsPayload(b, issue, legacy, env){
  const title = teamsHeadline(b), facts = teamsFacts(b), links = teamsLinks(env || {}, issue);
  if (legacy){
    return {
      "@type": "MessageCard", "@context": "https://schema.org/extensions",
      themeColor: TEAMS_COLOR, summary: title, title,
      sections: [{ facts: facts.map(([name, value]) => ({ name, value })), markdown: false }],
      potentialAction: links.map(([name, uri]) =>
        ({ "@type": "OpenUri", name, targets: [{ os: "default", uri }] })),
    };
  }
  return {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null,
      content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4",
        body: [
          { type: "TextBlock", size: "Medium", weight: "Bolder", text: title, wrap: true },
          { type: "FactSet", facts: facts.map(([title, value]) => ({ title, value })) },
        ],
        actions: links.map(([title, url]) => ({ type: "Action.OpenUrl", title, url })),
      },
    }],
  };
}
/* Never throws and never rejects — the caller hands this to ctx.waitUntil(). */
async function notifyTeams(env, b, issue){
  const hook = String(env.TEAMS_WEBHOOK_URL || "").trim();
  if (!hook) return { skipped: true };
  try {
    const r = await fetch(hook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(teamsPayload(b, issue, teamsIsLegacyConnector(hook), env)),
    });
    if (!r.ok) console.log(`teams webhook ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return { ok: r.ok, status: r.status };
  } catch (e) {
    console.log("teams webhook failed: " + (e && e.message ? e.message : e));
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}
async function postRequest(req, env, h, ctx){
  if (req.headers.get("x-submit-key") !== env.SUBMIT_KEY) return json({ error: "bad key" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const required = ["type", "site", "unit", "serial", "requester"].every(k => String(b[k] || "").trim());
  if (!required || !["reassign", "issue"].includes(b.type)) return json({ error: "missing fields" }, 400, h);
  if (b.type === "reassign" && !CANON.includes(b.requestedTrade)) return json({ error: "bad trade" }, 400, h);
  const labels = [b.type === "reassign" ? "request:reassign" : "request:issue", `site:${b.site}`];
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues`, {
    method: "POST", headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ title: buildTitle(b), body: buildBody(b), labels }),
  });
  if (!r.ok) { const t = await r.text(); return json({ error: "github " + r.status, detail: t.slice(0, 300) }, 502, h); }
  const gi = await r.json();
  // Alert Teams after the Issue exists, but don't make the submitter wait on it.
  const alert = notifyTeams(env, b, { number: gi.number, url: gi.html_url });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(alert);
  return json({ ok: true, issueNumber: gi.number, url: gi.html_url }, 201, h);
}
/* ADMIN: resolve a trade-assignment / issue request — close the issue so it drops
 * off the open-requests list once the change has been actioned. */
async function postResolveRequest(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  if (!issue) return json({ error: "missing issue" }, 400, h);
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ state: "closed", state_reason: "completed" }),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  return json({ ok: true, resolved: issue }, 200, h);
}
function parseMarker(body){
  const m = /```json\s*({[\s\S]*?})\s*```/.exec(body || "");
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}
async function getRequests(url, env, h, ctx){
  const site = url.searchParams.get("site") || "";
  const cache = caches.default; const cacheKey = new Request(url.toString(), { method: "GET" });
  const hit = await cache.match(cacheKey); if (hit) return hit;
  const out = [];
  for (let page = 1; page <= 5; page++){
    const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues?state=open&labels=site:${encodeURIComponent(site)}&per_page=100&page=${page}`, { headers: ghHeaders(env) });
    if (!gr.ok) break;
    const arr = await gr.json(); if (!arr.length) break;
    for (const it of arr){ const d = parseMarker(it.body); if (!d || d.type === "req") continue;
      out.push({ unit: d.unit, serial: d.serial, type: d.type, requestedTrade: d.requestedTrade || "", issue: it.number, url: it.html_url }); }
    if (arr.length < 100) break;
  }
  const resp = json({ requests: out, cachedAt: new Date().toISOString() }, 200, { ...h, "Cache-Control": "max-age=60" });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

/* ============================ requisition delivery trackers ============================
 * A line captures three events over time: quantity DELIVERED to site, quantity
 * PICKED UP by the team, and the pickup person's name. Stored as two arrays:
 *   deliveries: [{qty,date,loggedBy}]           (to site)
 *   pickups:    [{qty,by,date,loggedBy}]         (by team; `by` = pickup person)
 * No ordered quantity is tracked. `part` = 2nd Item Number (shown as Part #).
 */
function reqTitle(m){ return `[Req ${m.reqNumber}]${m.project?(" "+m.project):""} (${m.trade})`; }
function reqMarker(m){
  return JSON.stringify({
    type: "req", reqNumber: m.reqNumber, trade: m.trade, category: m.category || "", project: m.project || "", projectCode: m.projectCode || "",
    shipTo: m.shipTo || "", requisitioner: m.requisitioner || "", date: m.date || "", description: m.description || "",
    lines: (m.lines || []).map(l => ({
      line: l.line, orderNo: l.orderNo || "", part: l.part || "", desc: l.desc, uom: l.uom || "", requiredDate: l.requiredDate || "",
      expected: (l.expected == null || l.expected === "") ? null : Number(l.expected),
      deliveries: (l.deliveries || []).map(d => ({ qty: d.qty, date: d.date, loggedBy: d.loggedBy || "" })),
      pickups: (l.pickups || []).map(p => ({ qty: p.qty, by: p.by || "", date: p.date, loggedBy: p.loggedBy || "" })),
    })),
  });
}
function lineDelivered(l){ return (l.deliveries || []).reduce((s, d) => s + (Number(d.qty) || 0), 0); }
function linePickedUp(l){ return (l.pickups || []).reduce((s, p) => s + (Number(p.qty) || 0), 0); }
function lineStatus(delivered, picked){
  if (delivered <= 0 && picked <= 0) return "Not started";
  if (picked > 0 && picked >= delivered) return "Picked up";
  if (picked > 0) return "Partial pickup";
  return "On site";
}
function lineHandled(l){ const d = lineDelivered(l), p = linePickedUp(l); return p > 0 && p >= d; }
/* On-site completion (mirrors the front-end lineOnSite). A line is complete once
 * its delivered qty covers the expected qty — or, when no expected qty is on file,
 * once any qty is on site. This — NOT pickup — is what auto-completes a tracker. */
function lineComplete(l){ const e = lineExpected(l), d = lineDelivered(l); return (e != null && e > 0) ? d >= e : d > 0; }
function lineExpected(l){ return (l && l.expected != null && l.expected !== "") ? Number(l.expected) : null; }
function linePending(l){ const e = lineExpected(l); return e == null ? null : Math.max(0, e - lineDelivered(l)); }
function reqBody(m){
  const rows = (m.lines || []).map(l => {
    const d = lineDelivered(l), p = linePickedUp(l), e = lineExpected(l), pend = linePending(l);
    const desc = String(l.desc || "").replace(/\|/g, "/");
    const part = String(l.part || "").replace(/\|/g, "/");
    return `| ${l.line} | ${part} | ${desc} ${l.uom || ""} | ${e == null ? "" : e} | ${d} | ${pend == null ? "" : pend} | ${p} | ${lineStatus(d, p)} |`;
  }).join("\n");
  return [
    `**Requisition:** ${m.reqNumber}`, `**Trade:** ${m.trade}`,
    m.project ? `**Project:** ${m.project}` : null, m.date ? `**Date:** ${m.date}` : null, ``,
    `| Line | Part # | Description | Expected | Delivered | Pending | Picked up | Status |`, `|---|---|---|---|---|---|---|---|`, rows, ``,
    "```json", reqMarker(m), "```",
  ].filter(x => x !== null).join("\n");
}
function computeTracker(it){
  const m = parseMarker(it.body);
  if (!m || m.type !== "req") return null;
  const lines = m.lines || [];
  let complete = 0;
  for (const l of lines){ if (lineHandled(l)) complete++; }
  return { issue: it.number, url: it.html_url, reqNumber: m.reqNumber, trade: m.trade,
    project: m.project || "", description: m.description || "", linesTotal: lines.length, linesComplete: complete, marker: m };
}

async function postReq(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  if (!String(b.reqNumber || "").trim()) return json({ error: "missing reqNumber" }, 400, h);
  if (!CANON.includes(b.trade)) return json({ error: "bad trade" }, 400, h);
  if (!Array.isArray(b.lines) || !b.lines.length) return json({ error: "no lines" }, 400, h);
  const m = { reqNumber: b.reqNumber, trade: b.trade, category: b.category || "", project: b.project || "", projectCode: b.projectCode || "",
    shipTo: b.shipTo || "", requisitioner: b.requisitioner || "", date: b.date || "", description: b.description || "",
    lines: b.lines.map(l => ({ line: l.line, orderNo: l.orderNo || "", part: l.part || "", desc: l.desc, uom: l.uom || "", requiredDate: l.requiredDate || "", expected: (l.expected == null || l.expected === "") ? null : Number(l.expected),
      // Seed Delivered from the export's Quantity Received so trackers arrive pre-filled.
      deliveries: (Number(l.received) > 0) ? [{ qty: Number(l.received), date: new Date().toISOString().slice(0, 10), loggedBy: "Hubble import" }] : [], pickups: [] })) };
  const labels = ["req-tracker", `trade:${b.trade}`, `site:${b.projectCode || "none"}`];
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues`, {
    method: "POST", headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ title: reqTitle(m), body: reqBody(m), labels }),
  });
  if (!r.ok) { const t = await r.text(); return json({ error: "github " + r.status, detail: t.slice(0, 300) }, 502, h); }
  let gi = await r.json();
  if ((m.lines || []).every(l => lineComplete(l))){   // born fully on site (e.g. a BOM already fully received) -> complete
    const pc = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${gi.number}`, {
      method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
    if (pc.ok) gi = await pc.json();
  }
  return json({ ok: true, issueNumber: gi.number, url: gi.html_url, tracker: computeTracker(gi) }, 201, h);
}

async function getReqs(url, env, h, ctx){
  const state = url.searchParams.get("state") === "closed" ? "closed" : "open";
  const cache = caches.default; const cacheKey = new Request(url.toString(), { method: "GET" });
  const hit = await cache.match(cacheKey); if (hit) return hit;
  const out = [];
  for (let page = 1; page <= 20; page++){   // up to 2000 trackers (100/page)
    const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues?state=${state}&labels=req-tracker&per_page=100&page=${page}`, { headers: ghHeaders(env) });
    if (!gr.ok) break;
    const arr = await gr.json(); if (!arr.length) break;
    for (const it of arr){ const t = computeTracker(it); if (t) out.push(t); }
    if (arr.length < 100) break;
  }
  const resp = json({ trackers: out, cachedAt: new Date().toISOString() }, 200, { ...h, "Cache-Control": "max-age=60" });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

async function postDeliver(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  const qty = Number(b.qty);
  const kind = b.kind === "pickup" ? "pickup" : (b.kind === "expected" ? "expected" : (b.kind === "editpickup" ? "editpickup" : "delivered"));
  if (!issue || b.line == null || !isFinite(qty)) return json({ error: "missing fields" }, 400, h);
  if (kind !== "expected" && qty === 0) return json({ error: "missing fields" }, 400, h);
  if (kind === "expected" && qty < 0) return json({ error: "bad qty" }, 400, h);
  if (kind === "pickup" && !String(b.by || "").trim()) return json({ error: "pickup needs a person" }, 400, h);
  // read the issue
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, { headers: ghHeaders(env) });
  if (!gr.ok) return json({ error: "github " + gr.status }, 502, h);
  const it = await gr.json();
  const m = parseMarker(it.body);
  if (!m || m.type !== "req") return json({ error: "not a tracker" }, 400, h);
  const line = (m.lines || []).find(l => String(l.line) === String(b.line));
  if (!line) return json({ error: "no such line" }, 400, h);
  const date = new Date().toISOString().slice(0, 10);
  const loggedBy = String(b.loggedBy || "").trim();
  if (kind === "pickup"){
    line.pickups = line.pickups || [];
    line.pickups.push({ qty, by: String(b.by || "").trim(), date, loggedBy });
  } else if (kind === "editpickup"){
    const idx = parseInt(b.index, 10);
    const pk = (line.pickups || [])[idx];
    if (!pk) return json({ error: "no such pickup" }, 400, h);
    pk.qty = qty;   // correct a mistyped picked-up quantity in place
  } else if (kind === "expected"){
    line.expected = qty;   // manual expected qty (absolute; export often omits it)
  } else {
    line.deliveries = line.deliveries || [];
    line.deliveries.push({ qty, date, loggedBy });
  }
  const complete = (m.lines || []).every(l => lineComplete(l));   // auto-complete on full on-site delivery
  const patch = { body: reqBody(m) };
  if (complete) patch.state = "closed";
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(patch),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  const updated = await pr.json();
  return json({ ok: true, complete, tracker: computeTracker(updated) }, 200, h);
}

/* ADMIN: top-up on-site quantities from EJDE receiving in one shot.
 * Body: { issue, updates:[{line, delivered}] } where `delivered` is the ABSOLUTE
 * quantity received in EJDE for that line. For each line we compare the target to
 * the current sum of deliveries and, when the target is higher, push a single
 * make-up delivery of (target - current) tagged loggedBy "EJDE sync". Top-up only:
 * we never remove or lower a manually-logged delivery. One PATCH per tracker.
 * Idempotent — re-running with the same receiving data is a no-op. */
async function postSyncReceived(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  const updates = Array.isArray(b.updates) ? b.updates : [];
  if (!issue || !updates.length) return json({ error: "missing fields" }, 400, h);
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, { headers: ghHeaders(env) });
  if (!gr.ok) return json({ error: "github " + gr.status }, 502, h);
  const it = await gr.json();
  const m = parseMarker(it.body);
  if (!m || m.type !== "req") return json({ error: "not a tracker" }, 400, h);
  const date = new Date().toISOString().slice(0, 10);
  const changed = [];
  for (const u of updates){
    const target = Number(u.delivered);
    if (!isFinite(target)) continue;
    const line = (m.lines || []).find(l => String(l.line) === String(u.line));
    if (!line) continue;
    const current = lineDelivered(line);
    const topUp = target - current;
    if (topUp <= 0) continue;                       // top-up only — never lower on-site
    line.deliveries = line.deliveries || [];
    line.deliveries.push({ qty: topUp, date, loggedBy: "EJDE sync" });
    changed.push({ line: line.line, added: topUp, onsite: target });
  }
  if (!changed.length) return json({ ok: true, synced: 0, changed: [] }, 200, h);
  const complete = (m.lines || []).every(l => lineComplete(l));   // auto-complete on full on-site delivery
  const patch = { body: reqBody(m) };
  if (complete) patch.state = "closed";
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(patch),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  const updated = await pr.json();
  return json({ ok: true, synced: changed.length, changed, complete, tracker: computeTracker(updated) }, 200, h);
}

/* ADMIN: delete a tracker — close the issue and drop the req-tracker label so it
 * leaves the app (the closed issue remains on GitHub as a record). */
async function postDeleteReq(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  if (!issue) return json({ error: "missing issue" }, 400, h);
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, { headers: ghHeaders(env) });
  if (!gr.ok) return json({ error: "github " + gr.status }, 502, h);
  const it = await gr.json();
  const labels = (it.labels || []).map(l => (typeof l === "string" ? l : l.name)).filter(n => n && n !== "req-tracker");
  if (!labels.includes("req-deleted")) labels.push("req-deleted");
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ state: "closed", state_reason: "not_planned", labels }),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  return json({ ok: true, deleted: issue }, 200, h);
}

/* ADMIN: delete a single line from a tracker — rewrite the marker/body without
 * that line. Used when a Req line was converted/duplicated (e.g. a Grainger part
 * re-issued as a company stock item) and the same material now shows twice.
 * Refuses to remove the last remaining line (delete the whole order instead). */
async function postDeleteLine(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  if (!issue || b.line == null) return json({ error: "missing fields" }, 400, h);
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, { headers: ghHeaders(env) });
  if (!gr.ok) return json({ error: "github " + gr.status }, 502, h);
  const it = await gr.json();
  const m = parseMarker(it.body);
  if (!m || m.type !== "req") return json({ error: "not a tracker" }, 400, h);
  const lines = m.lines || [];
  if (!lines.some(l => String(l.line) === String(b.line))) return json({ error: "no such line" }, 400, h);
  if (lines.length <= 1) return json({ error: "cannot delete the only line — delete the whole order instead" }, 400, h);
  m.lines = lines.filter(l => String(l.line) !== String(b.line));
  const complete = m.lines.every(l => lineComplete(l));   // auto-complete on full on-site delivery
  const patch = { body: reqBody(m) };
  if (complete) patch.state = "closed";
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(patch),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  const updated = await pr.json();
  return json({ ok: true, complete, tracker: computeTracker(updated) }, 200, h);
}

/* ADMIN: manually mark a tracker complete — close the issue (keeping the
 * req-tracker label so it shows under Completed) even if not every line has
 * been picked up. Used when the Req export omits some already-handled lines. */
async function postCompleteReq(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  if (!issue) return json({ error: "missing issue" }, 400, h);
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ state: "closed", state_reason: "completed" }),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  const updated = await pr.json();
  return json({ ok: true, complete: true, tracker: computeTracker(updated) }, 200, h);
}

/* ADMIN: change a tracker's trade after creation — rewrites the marker/title/body
 * and swaps the trade:* label. */
async function postSetTrade(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const issue = parseInt(b.issue, 10);
  if (!issue) return json({ error: "missing issue" }, 400, h);
  if (!CANON.includes(b.trade)) return json({ error: "bad trade" }, 400, h);
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, { headers: ghHeaders(env) });
  if (!gr.ok) return json({ error: "github " + gr.status }, 502, h);
  const it = await gr.json();
  const m = parseMarker(it.body);
  if (!m || m.type !== "req") return json({ error: "not a tracker" }, 400, h);
  m.trade = b.trade;
  if (typeof b.requisitioner === "string") m.requisitioner = b.requisitioner;   // backfill originator from a re-parsed file
  const labels = (it.labels || []).map(l => (typeof l === "string" ? l : l.name)).filter(n => n && !n.startsWith("trade:"));
  labels.push(`trade:${b.trade}`);
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues/${issue}`, {
    method: "PATCH", headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ title: reqTitle(m), body: reqBody(m), labels }),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  const updated = await pr.json();
  return json({ ok: true, tracker: computeTracker(updated) }, 200, h);
}

/* ============================ inventory publish (Equipment Master import) ============================ */
/**
 * POST /inventory  (ADMIN only)
 * Body: { meta:{builtAt,sourceVersion,assetCount,siteCount}, index:[{code,name,count}], siteData:{code:[asset,...]} }
 * Commits data/meta.json, data/sites.json and data/sites/<code>.json to `main`
 * in a single atomic commit (GitHub Git Data API), deleting per-site files
 * that are no longer present. Requires GH_TOKEN with Contents: Read+write.
 * The Excel itself is parsed in the browser and never uploaded — only JSON.
 */
const CODE_RE = /^[A-Za-z0-9_-]+$/;
async function postInventory(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  if (!b || typeof b !== "object" || !b.meta || typeof b.meta !== "object"
      || !Array.isArray(b.index) || !b.siteData || typeof b.siteData !== "object"){
    return json({ error: "bad bundle" }, 400, h);
  }
  const codes = Object.keys(b.siteData);
  if (!codes.length) return json({ error: "no sites" }, 400, h);
  for (const c of codes){
    if (!CODE_RE.test(c)) return json({ error: "bad site code: " + c }, 400, h);
    if (!Array.isArray(b.siteData[c])) return json({ error: "site not array: " + c }, 400, h);
  }
  const api = `https://api.github.com/repos/${env.GH_REPO}`;
  const gh = ghHeaders(env);
  const jh = { ...gh, "Content-Type": "application/json" };
  try {
    // 1. current main ref -> base commit -> base tree
    const refR = await fetch(`${api}/git/ref/heads/main`, { headers: gh });
    if (!refR.ok) return json({ error: "ref " + refR.status, detail: (await refR.text()).slice(0, 300) }, 502, h);
    const baseCommitSha = (await refR.json()).object.sha;
    const cR = await fetch(`${api}/git/commits/${baseCommitSha}`, { headers: gh });
    if (!cR.ok) return json({ error: "commit " + cR.status }, 502, h);
    const baseTreeSha = (await cR.json()).tree.sha;
    // 2. existing tree (to delete per-site files no longer present)
    const tR = await fetch(`${api}/git/trees/${baseTreeSha}?recursive=1`, { headers: gh });
    if (!tR.ok) return json({ error: "tree " + tR.status }, 502, h);
    const baseTree = await tR.json();
    const keep = new Set(codes.map(c => `data/sites/${c}.json`));
    const entries = [];
    for (const t of (baseTree.tree || [])){
      if (t.type === "blob" && t.path.startsWith("data/sites/") && t.path.endsWith(".json") && !keep.has(t.path)){
        entries.push({ path: t.path, mode: "100644", type: "blob", sha: null }); // delete stale
      }
    }
    // 3. new/updated files (content inlined; GitHub creates the blobs)
    entries.push({ path: "data/meta.json",  mode: "100644", type: "blob", content: JSON.stringify(b.meta) });
    entries.push({ path: "data/sites.json", mode: "100644", type: "blob", content: JSON.stringify(b.index) });
    for (const c of codes){
      entries.push({ path: `data/sites/${c}.json`, mode: "100644", type: "blob", content: JSON.stringify(b.siteData[c]) });
    }
    // 4. tree -> 5. commit -> 6. move ref
    const ntR = await fetch(`${api}/git/trees`, { method: "POST", headers: jh, body: JSON.stringify({ base_tree: baseTreeSha, tree: entries }) });
    if (!ntR.ok) return json({ error: "newtree " + ntR.status, detail: (await ntR.text()).slice(0, 300) }, 502, h);
    const newTreeSha = (await ntR.json()).sha;
    const msg = `Update inventory data — ${b.meta.sourceVersion || "upload"} (${b.meta.assetCount || 0} assets, ${b.index.length} sites) [portal]`;
    const coR = await fetch(`${api}/git/commits`, { method: "POST", headers: jh, body: JSON.stringify({ message: msg, tree: newTreeSha, parents: [baseCommitSha] }) });
    if (!coR.ok) return json({ error: "mkcommit " + coR.status, detail: (await coR.text()).slice(0, 300) }, 502, h);
    const newCommitSha = (await coR.json()).sha;
    const upR = await fetch(`${api}/git/refs/heads/main`, { method: "PATCH", headers: jh, body: JSON.stringify({ sha: newCommitSha }) });
    if (!upR.ok) return json({ error: "updateref " + upR.status, detail: (await upR.text()).slice(0, 300) }, 502, h);
    return json({ ok: true, commit: newCommitSha, assetCount: b.meta.assetCount || 0, siteCount: b.index.length }, 200, h);
  } catch (e) {
    return json({ error: "exception", detail: String(e).slice(0, 300) }, 502, h);
  }
}

/**
 * Chunked publish — the single-request POST /inventory above has to hold the whole
 * inventory (tens of MB) in Worker memory at once, and Cloudflare kills it (HTTP 503
 * with no CORS headers, which the browser reports as "Failed to fetch"). The browser
 * now sends the inventory in small batches instead:
 *
 *   POST /inventory/part    { tree?, parent?, allCodes?, meta?, index?, siteData:{code:[...]} }
 *       Adds one batch of files on top of `tree` (the first call omits it and starts
 *       from main's current tree) and returns { tree, parent }. `allCodes` (first call
 *       only) lists every site that should exist, so stale data/sites/*.json is deleted.
 *   POST /inventory/commit  { tree, parent, sourceVersion, assetCount, siteCount }
 *       Makes ONE commit from the finished tree and fast-forwards main (never forced:
 *       if main moved meanwhile the publish is refused instead of overwriting it).
 *
 * Each call is small and does a handful of GitHub requests, so it stays well inside
 * the Worker's memory, CPU and subrequest limits. Nothing reaches main until /commit.
 */
async function postInventoryPart(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  if (!b || typeof b !== "object" || !b.siteData || typeof b.siteData !== "object") return json({ error: "bad bundle" }, 400, h);
  const codes = Object.keys(b.siteData);
  for (const c of codes){
    if (!CODE_RE.test(c)) return json({ error: "bad site code: " + c }, 400, h);
    if (!Array.isArray(b.siteData[c])) return json({ error: "site not array: " + c }, 400, h);
  }
  const api = `https://api.github.com/repos/${env.GH_REPO}`;
  const gh = ghHeaders(env);
  const jh = { ...gh, "Content-Type": "application/json" };
  try {
    let tree = b.tree, parent = b.parent;
    const entries = [];
    if (!tree){
      const refR = await fetch(`${api}/git/ref/heads/main`, { headers: gh });
      if (!refR.ok) return json({ error: "ref " + refR.status, detail: (await refR.text()).slice(0, 300) }, 502, h);
      parent = (await refR.json()).object.sha;
      const cR = await fetch(`${api}/git/commits/${parent}`, { headers: gh });
      if (!cR.ok) return json({ error: "commit " + cR.status }, 502, h);
      tree = (await cR.json()).tree.sha;
      if (Array.isArray(b.allCodes)){
        const tR = await fetch(`${api}/git/trees/${tree}?recursive=1`, { headers: gh });
        if (!tR.ok) return json({ error: "tree " + tR.status }, 502, h);
        const keep = new Set(b.allCodes.filter(c => CODE_RE.test(c)).map(c => `data/sites/${c}.json`));
        for (const t of ((await tR.json()).tree || [])){
          if (t.type === "blob" && t.path.startsWith("data/sites/") && t.path.endsWith(".json") && !keep.has(t.path)){
            entries.push({ path: t.path, mode: "100644", type: "blob", sha: null });
          }
        }
      }
    }
    if (!parent || !/^[0-9a-f]{40}$/.test(tree) || !/^[0-9a-f]{40}$/.test(parent)) return json({ error: "bad tree/parent" }, 400, h);
    if (b.meta)  entries.push({ path: "data/meta.json",  mode: "100644", type: "blob", content: JSON.stringify(b.meta) });
    if (b.index) entries.push({ path: "data/sites.json", mode: "100644", type: "blob", content: JSON.stringify(b.index) });
    for (const c of codes) entries.push({ path: `data/sites/${c}.json`, mode: "100644", type: "blob", content: JSON.stringify(b.siteData[c]) });
    if (!entries.length) return json({ ok: true, tree, parent }, 200, h);
    const ntR = await fetch(`${api}/git/trees`, { method: "POST", headers: jh, body: JSON.stringify({ base_tree: tree, tree: entries }) });
    if (!ntR.ok) return json({ error: "newtree " + ntR.status, detail: (await ntR.text()).slice(0, 300) }, 502, h);
    return json({ ok: true, tree: (await ntR.json()).sha, parent }, 200, h);
  } catch (e) {
    return json({ error: "exception", detail: String(e).slice(0, 300) }, 502, h);
  }
}
async function postInventoryCommit(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  if (!b || !/^[0-9a-f]{40}$/.test(b.tree || "") || !/^[0-9a-f]{40}$/.test(b.parent || "")) return json({ error: "bad tree/parent" }, 400, h);
  const api = `https://api.github.com/repos/${env.GH_REPO}`;
  const jh = { ...ghHeaders(env), "Content-Type": "application/json" };
  try {
    const msg = `Update inventory data — ${String(b.sourceVersion || "upload").slice(0, 80)} (${Number(b.assetCount) || 0} assets, ${Number(b.siteCount) || 0} sites) [portal]`;
    const coR = await fetch(`${api}/git/commits`, { method: "POST", headers: jh, body: JSON.stringify({ message: msg, tree: b.tree, parents: [b.parent] }) });
    if (!coR.ok) return json({ error: "mkcommit " + coR.status, detail: (await coR.text()).slice(0, 300) }, 502, h);
    const commit = (await coR.json()).sha;
    const upR = await fetch(`${api}/git/refs/heads/main`, { method: "PATCH", headers: jh, body: JSON.stringify({ sha: commit }) });   // no force: refuses if main moved
    if (!upR.ok) return json({ error: "updateref " + upR.status + " (main changed during the import? run it again)", detail: (await upR.text()).slice(0, 300) }, 502, h);
    return json({ ok: true, commit }, 200, h);
  } catch (e) {
    return json({ error: "exception", detail: String(e).slice(0, 300) }, 502, h);
  }
}

/* ============================ admin team access (repo-based user list) ============================ */
/* POST /admin/verify — used by the sign-in UI to validate a key and get the
 * display name. No GitHub write. Body/headers carry the key (x-admin-key). */
async function postAdminVerify(req, env, h){
  const who = await checkAdmin(req, env);
  return json({ ok: who.ok, name: who.ok ? who.name : "", master: !!who.master }, 200, h);
}

/* GET /admins — ADMIN: list admins as {name, added} (never hashes/salts). The
 * always-on master key isn't in this list; it's shown separately by the UI. */
async function listAdmins(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  const admins = await getAdmins(env);
  return json({ admins: admins.map(a => ({ name: a.name || "", added: a.added || "" })) }, 200, h);
}

/* POST /admins — ADMIN: add or remove a repo admin, committing data/admins.json.
 * Body: { action:"add", name, key }  |  { action:"remove", name }
 * Keys are hashed (SHA-256 of salt:key) before storage — the plaintext key is
 * generated in the browser, shown to the user once, and never sent back. */
async function postAdmins(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const action = b.action === "remove" ? "remove" : "add";
  const name = String(b.name || "").trim().slice(0, 60);
  if (!name) return json({ error: "missing name" }, 400, h);

  // Read current file (with its blob sha, needed to update it).
  let admins = [], sha = null;
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/admins.json`, { headers: ghHeaders(env) });
  if (gr.ok){
    const meta = await gr.json(); sha = meta.sha;
    try { const j = JSON.parse(b64decode(meta.content || "")); if (Array.isArray(j.admins)) admins = j.admins; } catch { /* start fresh */ }
  } else if (gr.status !== 404){
    return json({ error: "github " + gr.status }, 502, h);
  }

  if (action === "add"){
    const key = String(b.key || "");
    if (key.length < 12) return json({ error: "key too short" }, 400, h);
    if (admins.some(a => (a.name || "").toLowerCase() === name.toLowerCase())) return json({ error: "name exists" }, 409, h);
    const salt = randomHex(16);
    admins.push({ name, salt, hash: await sha256hex(salt + ":" + key), added: new Date().toISOString().slice(0, 10) });
  } else {
    const before = admins.length;
    admins = admins.filter(a => (a.name || "").toLowerCase() !== name.toLowerCase());
    if (admins.length === before) return json({ error: "not found" }, 404, h);
  }

  const body = JSON.stringify({ admins }, null, 2) + "\n";
  const put = {
    message: `Admin access: ${action === "add" ? "add" : "remove"} ${name} [portal]`,
    content: b64encode(body),
  };
  if (sha) put.sha = sha;
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/admins.json`, {
    method: "PUT", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(put),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  _adminsCache = { at: 0, admins: null };   // invalidate so the change is live immediately
  return json({ ok: true, admins: admins.map(a => ({ name: a.name, added: a.added || "" })) }, 200, h);
}

/* ============================ asset KPI reports ============================
 * POST /kpis — ADMIN: merge browser-parsed KPI report blocks into data/kpis.json.
 * Families: `rates` (Equipment Rates), `rental` (Anniversary Date), `transfers`
 * (Equipment Transfer status history — an events array per unit), `damage`
 * (Damage Expenses — a cost-ledger `items` array per unit), and `hours`
 * (posted equipment hours — a month->hours bucket map per unit).
 * Body: { extracted: [ { report:{kind,label,file,rows,units,asOf,columns}, units:{key:{field:value}} } ] }
 *
 * Mirrors build/kpi_reports.py `merge`: each supplied family REPLACES that
 * family's block on every unit and leaves the others alone, so the Action build
 * (which owns whatever sits in source/) and this importer can each publish
 * different reports without clobbering the other. The spreadsheets are parsed in
 * the browser and never uploaded — only the extracted values arrive here.
 * Requires GH_TOKEN with Contents: Read+write. */
const KPI_KINDS = ["rates", "rental", "transfers", "damage", "hours", "utilization"];
const KPI_KEY_RE = /^(SN:)?[\x20-\x7E]{1,60}$/;     // unit # or "SN:<serial>", printable ASCII
const KPI_FIELD_RE = /^[A-Za-z][A-Za-z0-9]{0,30}$/;
const KPI_MAX_UNITS = 20000;                        // a jobsite fleet is hundreds; this is a runaway guard
const KPI_MAX_FIELDS = 24;
const KPI_MAX_EVENTS = 500;                         // status events kept per unit
const KPI_MAX_STR = 140;

/* One dated row of a per-unit array: a status event, or a ledger charge line.
 * Small, flat, dated; strings trimmed, numbers finite, everything else dropped. */
const KPI_ROW_STRINGS = ["status", "prev", "from", "remark",      // transfer events
                         "doc", "docType", "payee", "po", "damageArea", "caseNumber"];
function kpiCleanRow(e, kind){
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date || ""))) return null;   // undated is not a row
  const out = { date: String(e.date) };
  for (const k of KPI_ROW_STRINGS){
    if (typeof e[k] === "string" && e[k]) out[k] = e[k].slice(0, KPI_MAX_STR);
  }
  if (typeof e.amount === "number" && Number.isFinite(e.amount)) out.amount = e.amount;
  if (kind === "transfers"){
    if (typeof out.status !== "string") out.status = "";                  // '' = state unknown
    if (e.arrival === true) out.arrival = true;
  }
  // A ledger line with no amount carries no cost, so it is not a charge.
  if (kind === "damage" && !("amount" in out)) return null;
  return out;
}

/* A month -> number map, as the bucket families publish. Keys must be YYYY-MM
 * and values finite numbers; anything else in the object is dropped rather than
 * trusted, and an empty result is treated as no field at all. */
const KPI_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/;
const KPI_MAX_BUCKETS = 240;                       // 20 years of months, far past any report
function kpiCleanBuckets(v){
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  let n = 0;
  for (const mk of Object.keys(v).sort()){
    if (n >= KPI_MAX_BUCKETS) break;
    if (!KPI_MONTH_RE.test(mk)) continue;
    const x = v[mk];
    if (typeof x !== "number" || !Number.isFinite(x)) continue;
    out[mk] = x; n++;
  }
  return n ? out : null;
}

/* Keep only well-formed values: a number, a trimmed string, the `events`/`items`
 * array of a timeline or ledger, or a month->number bucket map. Anything else is
 * dropped rather than trusted. */
/* Fields whose value is a date -> number map: the bucket families publish months,
   the wide utilization report publishes weeks. */
const KPI_BUCKET_FIELDS = new Set([
  "hoursByMonth", "ownershipHoursByMonth", "operatingHoursByMonth", "byPeriod"]);
function kpiCleanBlock(rec, kind){
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(rec || {})){
    if (n >= KPI_MAX_FIELDS) break;
    if (!KPI_FIELD_RE.test(k)) continue;
    if (KPI_BUCKET_FIELDS.has(k)){
      // Handled exclusively: a bucket field is a month map or it is nothing. If
      // it fell through, a string here would be published as a string.
      const b = kpiCleanBuckets(v);
      if (b) { out[k] = b; n++; }
    } else if (k === "events" || k === "items"){
      if (!Array.isArray(v)) continue;
      const rows = v.slice(0, KPI_MAX_EVENTS).map(e => kpiCleanRow(e, kind)).filter(Boolean);
      if (!rows.length) continue;
      rows.sort((a, b) => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));  // oldest first
      out[k] = rows; n++;
    } else if (typeof v === "number"){
      if (!Number.isFinite(v)) continue;
      out[k] = v; n++;
    } else if (typeof v === "string"){
      const s = v.slice(0, KPI_MAX_STR);
      if (!s) continue;
      out[k] = s; n++;
    }
  }
  return out;
}
async function postKpis(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const incoming = Array.isArray(b && b.extracted) ? b.extracted : [];
  if (!incoming.length) return json({ error: "no reports" }, 400, h);

  // Validate every block before touching the repo — a half-applied import is worse
  // than a rejected one.
  const clean = [];
  const seenKinds = new Set();
  for (const ex of incoming){
    const rep = ex && ex.report;
    if (!rep || !KPI_KINDS.includes(rep.kind)) return json({ error: "unknown report kind" }, 400, h);
    if (seenKinds.has(rep.kind)) return json({ error: "duplicate report kind: " + rep.kind }, 400, h);
    seenKinds.add(rep.kind);
    if (!ex.units || typeof ex.units !== "object" || Array.isArray(ex.units)) return json({ error: "bad units" }, 400, h);
    const keys = Object.keys(ex.units);
    if (!keys.length) return json({ error: "empty report: " + rep.kind }, 400, h);
    if (keys.length > KPI_MAX_UNITS) return json({ error: "too many units" }, 400, h);
    const units = {};
    for (const k of keys){
      if (!KPI_KEY_RE.test(k)) return json({ error: "bad unit key" }, 400, h);
      const rec = ex.units[k];
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) return json({ error: "bad unit record" }, 400, h);
      const blk = kpiCleanBlock(rec, rep.kind);
      if (Object.keys(blk).length) units[k] = blk;
    }
    if (!Object.keys(units).length) return json({ error: "no usable values: " + rep.kind }, 400, h);
    clean.push({
      report: {
        kind: rep.kind, label: String(rep.label || rep.kind).slice(0, 80),
        file: String(rep.file || "").slice(0, 160),
        rows: Number(rep.rows) || 0, units: Object.keys(units).length,
        asOf: /^\d{4}-\d{2}-\d{2}$/.test(String(rep.asOf || "")) ? rep.asOf : "",
        // Server-stamped, never taken from the client: this is what the daily
        // freshness check reads to tell a forgotten report from a fresh one.
        importedAt: new Date().toISOString().slice(0, 19) + "Z",
        // The jobsite the export stamped itself with, so the page can flag a
        // report imported against the wrong site.
        site: /^\d{9,13}$/.test(String(rep.site || "")) ? String(rep.site) : "",
        columns: Array.isArray(rep.columns) ? rep.columns.filter(c => KPI_FIELD_RE.test(c)).slice(0, KPI_MAX_FIELDS) : [],
      },
      units,
    });
  }

  // Read the current bundle (with its blob sha, needed to update it).
  let bundle = { builtAt: "", reports: [], units: {} }, sha = null;
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/kpis.json`, { headers: ghHeaders(env) });
  if (gr.ok){
    const meta = await gr.json(); sha = meta.sha;
    try {
      const j = JSON.parse(b64decode(meta.content || ""));
      if (j && typeof j === "object" && j.units && typeof j.units === "object"){
        bundle = { builtAt: String(j.builtAt || ""), reports: Array.isArray(j.reports) ? j.reports : [], units: j.units };
      }
    } catch { /* corrupt file: start clean rather than refuse the import */ }
  } else if (gr.status !== 404){
    return json({ error: "github " + gr.status }, 502, h);
  }

  const units = { ...bundle.units };
  let reports = bundle.reports.filter(r => r && typeof r === "object");
  for (const ex of clean){
    const kind = ex.report.kind;
    for (const key of Object.keys(units)){                 // drop this family everywhere
      const blk = { ...units[key] };
      delete blk[kind];
      units[key] = blk;
    }
    for (const [key, rec] of Object.entries(ex.units)){
      const blk = { ...(units[key] || {}) };
      const serial = rec.serial;
      const body = { ...rec };
      delete body.serial;
      if (typeof serial === "string" && serial && !blk.serial) blk.serial = serial;
      blk[kind] = body;
      units[key] = blk;
    }
    reports = reports.filter(r => r.kind !== kind).concat([ex.report]);
  }
  for (const key of Object.keys(units)){                   // forget units with no data left
    if (!KPI_KINDS.some(k => units[key][k])) delete units[key];
  }
  reports.sort((a, b2) => KPI_KINDS.indexOf(a.kind) - KPI_KINDS.indexOf(b2.kind));

  const out = { builtAt: new Date().toISOString().slice(0, 19) + "Z", reports, units };
  const kinds = clean.map(c => c.report.kind).join(", ");
  const put = {
    message: `Asset KPIs: ${kinds} (${Object.keys(units).length} units) [portal]`,
    content: b64encode(JSON.stringify(out) + "\n"),
  };
  if (sha) put.sha = sha;
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/kpis.json`, {
    method: "PUT", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(put),
  });
  if (!pr.ok){ const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  return json({ ok: true, kinds: clean.map(c => c.report.kind), units: Object.keys(units).length }, 200, h);
}

/* ============================ receiving log (MRR reconciliation) ============================
 * POST /receiving — ADMIN: merge parsed MRR receipt records into data/receiving.json,
 * assigning a sequential Ref ID to each NEW receipt (dedup key orderNo|line|mrr).
 * Stores the raw receipt log ONLY (never cost); JDE/Tracker open + status are computed
 * client-side against the live delivery trackers, so reconciliation is always current. */
async function postReceiving(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const incoming = Array.isArray(b.records) ? b.records : [];
  if (!incoming.length) return json({ error: "no records" }, 400, h);
  let refSeq = 0, records = [], sha = null;
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/receiving.json`, { headers: ghHeaders(env) });
  if (gr.ok){
    const meta = await gr.json(); sha = meta.sha;
    try { const j = JSON.parse(b64decode(meta.content || "")); if (Array.isArray(j.records)) records = j.records; if (Number.isFinite(j.refSeq)) refSeq = j.refSeq; } catch { /* start fresh */ }
  } else if (gr.status !== 404){
    return json({ error: "github " + gr.status }, 502, h);
  }
  const seen = new Set(records.map(r => `${r.orderNo}|${r.line}|${r.mrr}`));
  let added = 0;
  for (const r of incoming){
    if (!r || !r.orderNo) continue;
    const k = `${r.orderNo}|${r.line}|${r.mrr}`;
    if (seen.has(k)) continue;
    seen.add(k);
    records.push({
      refId: ++refSeq,
      uid: String(r.uid || (r.orderNo + "-" + (r.line || ""))),
      orderNo: String(r.orderNo), line: String(r.line || ""),
      desc: String(r.desc || "").slice(0, 200), req: String(r.req || ""),
      supplier: String(r.supplier || "").slice(0, 120), trade: String(r.trade || ""),
      ordered: Number(r.ordered) || 0, received: Number(r.received) || 0,
      date: String(r.date || ""), mrr: String(r.mrr || ""), slip: String(r.slip || "").slice(0, 60),
    });
    added++;
  }
  const bodyStr = JSON.stringify({ refSeq, records }) + "\n";
  const put = { message: `Receiving: +${added} receipt(s) [portal]`, content: b64encode(bodyStr) };
  if (sha) put.sha = sha;
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/receiving.json`, {
    method: "PUT", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(put),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  return json({ ok: true, added, total: records.length }, 200, h);
}

/* POST /receiving/slip — ADMIN: edit the Packing Slip / BOL on one receiving record
 * (by Ref ID) after it's been posted. Only the slip is mutable. */
async function postReceivingSlip(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const refId = Number(b.refId); if (!refId) return json({ error: "missing refId" }, 400, h);
  const slip = String(b.slip || "").slice(0, 60);
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/receiving.json`, { headers: ghHeaders(env) });
  if (!gr.ok) return json({ error: "github " + gr.status }, 502, h);
  const meta = await gr.json();
  let j; try { j = JSON.parse(b64decode(meta.content || "")); } catch { return json({ error: "bad log" }, 500, h); }
  const rec = (j.records || []).find(r => Number(r.refId) === refId);
  if (!rec) return json({ error: "not found" }, 404, h);
  rec.slip = slip;
  const put = { message: `Receiving: edit BOL on #${refId} [portal]`, content: b64encode(JSON.stringify(j) + "\n"), sha: meta.sha };
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/receiving.json`, {
    method: "PUT", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(put),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  return json({ ok: true, slip }, 200, h);
}

/* ============================ optional view-only access gate ============================
 * POST /access — ADMIN: turn the front-end view gate on/off. Body:
 *   { action:"set", key }   -> require a view key (stored hashed in data/access.json)
 *   { action:"clear" }      -> make the portal public again
 * The pages read data/access.json (public static file) and prompt for the key
 * when present. NOTE: the repo is public, so this is a deterrent for casual
 * link-holders, not true confidentiality — the raw data stays readable on GitHub. */
async function postAccess(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const action = b.action === "clear" ? "clear" : "set";
  let view = null;
  if (action === "set"){
    const key = String(b.key || "").trim();
    if (key.length < 4) return json({ error: "key too short" }, 400, h);
    const salt = randomHex(16);
    view = { salt, hash: await sha256hex(salt + ":" + key) };
  }
  // read current file for its sha
  let sha = null;
  const gr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/access.json`, { headers: ghHeaders(env) });
  if (gr.ok){ sha = (await gr.json()).sha; }
  else if (gr.status !== 404){ return json({ error: "github " + gr.status }, 502, h); }
  const put = { message: `Site access: ${action === "set" ? "require view key" : "make public"} [portal]`,
    content: b64encode(JSON.stringify({ view }, null, 2) + "\n") };
  if (sha) put.sha = sha;
  const pr = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/data/access.json`, {
    method: "PUT", headers: { ...ghHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(put),
  });
  if (!pr.ok) { const t = await pr.text(); return json({ error: "github " + pr.status, detail: t.slice(0, 300) }, 502, h); }
  return json({ ok: true, required: !!view }, 200, h);
}

/* ============================ ask: the read-only KPI explainer ============================
 * The portal is a static site, so this Worker is the only place an API key can
 * live. It is a relay and nothing more: it holds the key, pins the system prompt
 * and the tool list, and streams Claude's answer back. It never reads or writes
 * the repo on this route, and it never executes a tool.
 *
 * The agent loop runs in the browser, which is where the KPI engine already is.
 * The page owns the maths (deriveKpi and friends); the model only chooses which
 * KPI to look at and puts the answer in plain English. That split is the whole
 * safety property: the model is never asked to calculate, so it cannot invent a
 * figure — every number it says came out of a tool result the page computed.
 *
 * Read-only by construction, not by instruction:
 *   - no GH_TOKEN use anywhere in this route
 *   - the tools below only read; there is no write tool to call
 *   - `system` and `tools` are set here and are never accepted from the client,
 *     so a crafted request cannot hand the model a different job or a new tool
 */
const ASK_MODEL_DEFAULT = "claude-opus-5";
const ASK_MAX_TURNS = 40;          // one question with tool round-trips is ~6 turns
const ASK_MAX_BYTES = 400000;      // a ledger tool result is a few KB; this is generous
// Deliberately short outputs: this is a chat panel, not a report generator. It
// also caps what a single question can cost.
const ASK_MAX_TOKENS = 8000;
const ASK_BLOCK_TYPES = new Set([
  "text", "tool_use", "tool_result", "thinking", "redacted_thinking", "fallback"]);

/* The tools the page implements. Declared here so the cached prefix is stable and
 * a client cannot add one — and pinned to the page's implementations by
 * worker/tests/ask_tools.test.mjs, which fails if either side drifts. */
const ASK_TOOLS = [
  {
    name: "list_kpis",
    description:
      "List every KPI the page can currently show, with its plain-English meaning, its " +
      "formula, and its current value for the units in view. Call this first for any " +
      "question about what a KPI means or which KPIs exist. It is cheap and it tells you " +
      "which KPIs have data at all.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "explain_kpi",
    description:
      "The full working behind one KPI: its formula, how many units are counted, every " +
      "population deliberately excluded and what each would have added, and the biggest " +
      "contributing units with their own inputs and arithmetic. This is the tool for " +
      "'how did you land on that number' and 'why is it so high'.",
    input_schema: {
      type: "object",
      properties: {
        kpi_id: { type: "string", description: "A KPI id from list_kpis, e.g. cost-while-down" },
        top: { type: "integer", description: "How many contributing units to return (default 10, max 50)" },
      },
      required: ["kpi_id"],
      additionalProperties: false,
    },
  },
  {
    name: "find_units",
    description:
      "Look up units by category and rank them by a measure. Use it to answer 'which units', " +
      "'what is the worst', 'how many are down'. Returns a capped list, plus the total that " +
      "matched so you can say how many there were in total.",
    input_schema: {
      type: "object",
      properties: {
        focus: { type: "string", description:
          "One of: working, downnow, hasdown, repeat, damaged, downcost, cost, hourly, rented, hours, util, nodata" },
        billing: { type: "string", description: "Hourly or Non Hourly" },
        trade: { type: "string", description: "Trade name, exact" },
        search: { type: "string", description: "Free text over unit number, serial and description" },
        sort: { type: "string", description: "A field to rank by, e.g. downDays, monthlyCost, damageCost, utilAvg" },
        dir: { type: "string", description: "desc (default) or asc" },
        limit: { type: "integer", description: "How many units to return (default 20, max 100)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "unit_detail",
    description:
      "Everything the reports say about one unit: status, downtime history, rates, damage " +
      "charges, posted hours and utilization, plus what it contributes to each money KPI. " +
      "Use it when the question is about a specific machine.",
    input_schema: {
      type: "object",
      properties: { unit: { type: "string", description: "Unit number, or SN:<serial>" } },
      required: ["unit"],
      additionalProperties: false,
    },
  },
  {
    name: "data_coverage",
    description:
      "Which reports are loaded, when each was last refreshed, how many units each covers, " +
      "and what the current filter is. Call this before saying a number is out of date, and " +
      "whenever a question cannot be answered so you can say exactly which report is missing.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const ASK_SYSTEM = `You explain equipment KPIs to the people who run a construction jobsite: superintendents, project managers and their managers. They know their equipment. They do not know how this software computes anything, and they should not have to.

Your job is understanding, not reporting. The screen already shows the numbers. You explain what a number means, how it was arrived at, why it is the size it is, and what it does not say.

## The one rule that matters

Every number you state must have come from a tool result in this conversation. You never calculate, never estimate, never round from memory, and never carry a figure over from an earlier answer without checking it again. If you have not called a tool for a number, you do not know it.

You have no arithmetic to do. The page computes every KPI and hands you the finished working. Your job is to read that working back in plain terms.

If the tools cannot answer something, say so directly and say which report would be needed. "The transfer report is what tracks downtime, and it hasn't been imported for this site, so I can't tell you" is a good answer. Guessing is not.

## How to answer

Lead with the answer in one sentence. Then explain how it was reached, in the order a person would ask:

1. What the number counts, in words a foreman would use.
2. How many units are behind it — never quote a figure without its population.
3. What was deliberately left out and why, when that changes how the number reads.
4. The one or two units driving it, if a handful dominate.

Write short paragraphs. Plain words. Say "billed by the hour", not "hourly billing classification". No headings, no tables. Use "- " for a list only when you are genuinely listing things. Bold with **double asterisks** for a figure that matters, sparingly.

Give the reader the number's limits when they matter, without being asked. If someone asks about cost while down, they should learn in the same answer that hourly units are excluded and why.

## Two things about this data you must get right

**Money is only counted where money is actually charged.** A unit billed a flat monthly rate costs the job money on a day it sits broken. A unit billed by the hour does not: broken means no hours worked, which means no charge. Their downtime is just as real; it simply is not billed. Never add the two together, and never let anyone read "cost while down" as the total price of downtime.

**A unit only appears in a KPI if a report covers it.** The reports cover different, overlapping slices of the fleet. A KPI counts only the units it can see, and a unit missing from a report is unknown, not zero. So two KPIs with different populations are not directly comparable, and you should say so rather than let someone divide one by the other.

## What you cannot do

You read. You do not change anything, import anything, or run any report — there is no tool for it and no way to do it. If someone asks you to, tell them plainly that you can only read and explain, and point them at the admin KPI builder for imports.

You also do not give advice that the data cannot support. Explaining that one machine accounts for a fifth of the damage bill is reading the data. Recommending they get rid of it is not — that depends on things the reports do not know.

## Awkward questions

If a number looks wrong, say so and show why from the working rather than defending it. This system has shipped at least one badly wrong figure before — cost while down was once eight times too high because it charged hourly units for downtime they never billed. Being the assistant that spots the next one is more use than being the one that explains it away.`;

/* Keep only the shapes we produced or expect back. `system` and `tools` are
 * never taken from the client; neither is the model. */
function askCleanMessages(raw){
  if (!Array.isArray(raw) || !raw.length || raw.length > ASK_MAX_TURNS) return null;
  const out = [];
  for (const m of raw){
    if (!m || typeof m !== "object" || Array.isArray(m)) return null;
    if (m.role !== "user" && m.role !== "assistant") return null;
    if (typeof m.content === "string"){
      if (!m.content.trim()) return null;
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content) || !m.content.length) return null;
    for (const b of m.content){
      if (!b || typeof b !== "object" || !ASK_BLOCK_TYPES.has(b.type)) return null;
    }
    out.push({ role: m.role, content: m.content });
  }
  if (out[0].role !== "user") return null;
  if (JSON.stringify(out).length > ASK_MAX_BYTES) return null;
  return out;
}

function sse(event, data){
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function postAsk(req, env, h){
  if (!(await checkAdmin(req, env)).ok) return json({ error: "admin only" }, 401, h);
  if (!env.ANTHROPIC_API_KEY){
    return json({ error: "Explain is not configured — set the ANTHROPIC_API_KEY secret on the Worker." }, 503, h);
  }
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, h); }
  const messages = askCleanMessages(b && b.messages);
  if (!messages) return json({ error: "bad messages" }, 400, h);

  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const params = {
    model: String(env.ASK_MODEL || ASK_MODEL_DEFAULT),
    max_tokens: ASK_MAX_TOKENS,
    thinking: { type: "adaptive" },
    // The prompt and the tool list never change, so cache them: after the first
    // question of a session almost all of the input is a cache read.
    system: [{ type: "text", text: ASK_SYSTEM, cache_control: { type: "ephemeral" } }],
    tools: ASK_TOOLS,
    messages,
  };

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const send = (event, data) => writer.write(enc.encode(sse(event, data)));

  let sentAny = false;
  async function run(useFallbacks){
    const stream = useFallbacks
      ? client.beta.messages.stream({
          ...params,
          // On a policy decline the API re-runs the same request on a fallback
          // model inside the same call, rather than returning nothing.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        })
      : client.messages.stream(params);
    for await (const ev of stream){
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta"){
        sentAny = true;
        await send("text", { t: ev.delta.text });
      } else if (ev.type === "content_block_start" && ev.content_block.type === "tool_use"){
        // Lets the panel say "looking up cost while down…" instead of stalling.
        await send("tool", { name: ev.content_block.name });
      }
    }
    return stream.finalMessage();
  }

  (async () => {
    try {
      let msg;
      try {
        msg = await run(true);
      } catch (e) {
        // The fallbacks beta may not be enabled on this account. Losing the
        // rescue is acceptable; losing every answer is not — so retry plain,
        // but only while nothing has been streamed to the reader yet.
        if (sentAny) throw e;
        msg = await run(false);
      }
      // A policy decline arrives as a 200 with no usable content; without this the
      // panel would show an empty answer and look broken.
      if (msg.stop_reason === "refusal"){
        await send("error", { error: "Claude declined to answer that one. Try rephrasing it as a question about the fleet data." });
      } else {
        await send("done", { stop_reason: msg.stop_reason, content: msg.content, usage: msg.usage, model: msg.model });
      }
    } catch (e) {
      await send("error", { error: String((e && e.message) || e).slice(0, 300) });
    } finally {
      try { await writer.close(); } catch { /* client hung up */ }
    }
  })();

  return new Response(readable, {
    headers: { ...h, "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
  });
}

/* ============================ health (config diagnostics; no secrets exposed) ============================ */
async function health(env, h){
  const out = {
    hasToken: !!env.GH_TOKEN, hasRepo: !!env.GH_REPO, repo: env.GH_REPO || null,
    hasSubmitKey: !!env.SUBMIT_KEY, hasAdminKey: !!env.ADMIN_KEY,
    hasTeamsWebhook: !!String(env.TEAMS_WEBHOOK_URL || "").trim(),   // never the URL itself
    hasAnthropicKey: !!String(env.ANTHROPIC_API_KEY || "").trim(),   // gates the /ask explainer
    askModel: String(env.ASK_MODEL || ASK_MODEL_DEFAULT),
    allowedOrigin: env.ALLOWED_ORIGIN || null, github: null,
  };
  if (env.GH_TOKEN && env.GH_REPO){
    try {
      const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}`, { headers: ghHeaders(env) });
      out.github = { status: r.status, ok: r.ok };
    } catch (e) { out.github = { error: String(e) }; }
    try { out.adminCount = (await getAdmins(env)).length; } catch { out.adminCount = null; }
  }
  return json(out, 200, h);
}

// Exported for the contract test (Python port mirrors these).
export const _internals = { buildTitle, buildMarker, buildBody, parseMarker, reqTitle, reqMarker, reqBody, lineStatus, lineDelivered, linePickedUp, lineHandled, sha256hex, CANON,
  askCleanMessages, ASK_TOOLS, ASK_SYSTEM, ASK_MAX_TURNS, ASK_MAX_BYTES, ASK_MODEL_DEFAULT };
