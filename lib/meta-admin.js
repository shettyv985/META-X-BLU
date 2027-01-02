// Meta Ads ADMIN MCP server: everything the read-only connector does, plus switching
// campaigns / ad sets / ads on and off, changing budgets and renaming.
//
// Endpoint: https://<project>.vercel.app/api/meta-admin/<client>/<ADMIN KEY>
// Clients get an admin endpoint with BOTH of these env vars, or by being listed in META_ADMIN_CLIENTS
// (then META_ADMIN_PATH_KEY / META_ADMIN_ACCESS_TOKEN are used unless per-client ones exist):
//   META_<KEY>_ADMIN_PATH_KEY      a separate secret for this link (never the shared MCP_PATH_KEY)
//   META_<KEY>_ADMIN_ACCESS_TOKEN  a system-user token WITH ads_management, used only for changes
// The normal /api/meta/<client>/<MCP_PATH_KEY> link is untouched and stays read-only
// (it only ever sends GET requests, with the ads_read token).
//
// Safety:
// - Every change first checks that the object belongs to this client's ad account.
// - Budget increases above 2x (or above META_<KEY>_ADMIN_MAX_DAILY_BUDGET) need confirm_large_change: true.
// - No delete / billing. Creating ads is only possible when META_<KEY>_ADMIN_CREATE=1 (see meta-create.js);
//   new ads are created switched off unless go_live is passed.
// - Every change is written to the Vercel log as an [meta-admin] line (before -> after).
const meta = require("./meta");
const create = require("./meta-create");

const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "HUF", "TWD", "PYG", "COP", "CRC", "IDR"]);
const API = () => `https://graph.facebook.com/${process.env.META_API_VERSION || "v23.0"}`;

function masterClients() {
  return new Set(String(process.env.META_ADMIN_CLIENTS || "").toLowerCase().split(/[\s,]+/).filter(Boolean));
}

function adminClient(key) {
  const c = meta.client(key);
  if (!c) return null;
  const K = c.key.toUpperCase();
  // Master admin: clients listed in META_ADMIN_CLIENTS share META_ADMIN_PATH_KEY and
  // META_ADMIN_ACCESS_TOKEN (per-client values, if set, take priority).
  const inMaster = masterClients().has(c.key);
  const ownKey = process.env[`META_${K}_ADMIN_PATH_KEY`];
  const masterKey = inMaster ? process.env.META_ADMIN_PATH_KEY : undefined;
  const pathKey = ownKey || masterKey;
  // A client with its own admin key AND on the master list opens with either key.
  const pathKeys = [ownKey, masterKey].filter(Boolean);
  const writeToken = process.env[`META_${K}_ADMIN_ACCESS_TOKEN`] || (inMaster ? process.env.META_ADMIN_ACCESS_TOKEN : undefined);
  if (!pathKey || !writeToken) return null;
  const maxDaily = Number(process.env[`META_${K}_ADMIN_MAX_DAILY_BUDGET`] || 0) || null;
  return { ...c, pathKey, pathKeys, writeToken, maxDaily };
}

async function get(c, id, fields) {
  const u = new URL(`${API()}/${id}`);
  if (fields) u.searchParams.set("fields", fields);
  u.searchParams.set("access_token", c.writeToken);
  const r = await fetch(u);
  const b = await r.json().catch(() => ({}));
  if (b.error) throw new Error(`Meta API: ${b.error.error_user_msg || b.error.message} (code ${b.error.code})`);
  return b;
}

async function post(c, id, params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) body.set(k, String(v));
  body.set("access_token", c.writeToken);
  const r = await fetch(`${API()}/${id}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const b = await r.json().catch(() => ({}));
  if (b.error) throw new Error(`Meta API refused the change: ${b.error.error_user_msg || b.error.message} (code ${b.error.code})`);
  return b;
}

// Look an object up, work out what it is, and make sure it belongs to this ad account.
async function owned(c, id) {
  if (!/^\d{5,25}$/.test(String(id || ""))) throw new Error("object_id must be the numeric ID of a campaign, ad set or ad in this account (get it from list_structure or get_ad_performance).");
  // Work out the type by asking for type-specific fields (ad -> ad set -> campaign).
  const probes = [
    ["ad", "id,name,status,effective_status,account_id,campaign_id,adset_id,creative"],
    ["adset", "id,name,status,effective_status,account_id,campaign_id,daily_budget,lifetime_budget,optimization_goal"],
    ["campaign", "id,name,status,effective_status,account_id,daily_budget,lifetime_budget,objective"],
  ];
  let o, type, lastErr;
  for (const [t, f] of probes) {
    try { o = await get(c, id, f); type = t; break; } catch (e) { lastErr = e; }
  }
  if (!o) throw new Error(`Object ${id} is not a campaign, ad set or ad this connector can see (${lastErr ? lastErr.message : "unknown"}). Nothing was changed.`);
  delete o.creative; delete o.optimization_goal;
  if (String(o.account_id) !== c.acct.replace(/^act_/, "")) throw new Error(`Object ${id} does not belong to the ${c.label} ad account; nothing was changed.`);
  return { ...o, type };
}

function audit(c, action, before, after) {
  console.log("[meta-admin]", JSON.stringify({ at: new Date().toISOString(), client: c.key, action, before, after }));
}

async function currency(c) {
  const info = await meta.accountInfo(c);
  const cur = info.currency || "INR";
  return { cur, factor: ZERO_DECIMAL.has(cur) ? 1 : 100 };
}

const STATUS_DESC = "ACTIVE switches it on, PAUSED switches it off.";
function adminTools(c) {
  const read = meta.tools(c);
  const extra = create.createEnabled(c) ? create.createTools(c) : [];
  return read.concat(extra, [
    {
      name: "list_structure",
      description: `${c.label}: every campaign and ad set with its ID, on/off status, delivery status and budget (in ${"account currency"}), and optionally the ads inside. Use it to find the IDs to change.`,
      inputSchema: { type: "object", properties: {
        include_ads: { type: "boolean", description: "Also list ads under each ad set. Default false." },
        only_active: { type: "boolean", description: "Only items that are switched on. Default false (paused ones too; deleted/archived never)." },
      } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "set_status",
      description: `${c.label}: switch a campaign, ad set or ad ON or OFF. ${STATUS_DESC} Changes live ads. Always tell the user exactly which item (name + ID) and confirm before calling.`,
      inputSchema: { type: "object", required: ["object_id", "status"], properties: {
        object_id: { type: "string", description: "Campaign, ad set or ad ID." },
        status: { type: "string", enum: ["ACTIVE", "PAUSED"], description: STATUS_DESC },
      } },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    {
      name: "set_budget",
      description: `${c.label}: change the daily or lifetime budget of a campaign (CBO) or ad set, in the account currency (e.g. 1500 = ₹1,500). Changes live spend. Confirm the item, old budget and new budget with the user before calling. Increases above 2x need confirm_large_change: true.`,
      inputSchema: { type: "object", required: ["object_id"], properties: {
        object_id: { type: "string", description: "Campaign or ad set ID (whichever holds the budget)." },
        daily_budget: { type: "number", description: "New daily budget in account currency." },
        lifetime_budget: { type: "number", description: "New lifetime budget in account currency." },
        confirm_large_change: { type: "boolean", description: "Required for increases above 2x the current budget or above the configured cap." },
      } },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    {
      name: "rename",
      description: `${c.label}: rename a campaign, ad set or ad. Confirm the new name with the user before calling.`,
      inputSchema: { type: "object", required: ["object_id", "name"], properties: {
        object_id: { type: "string" },
        name: { type: "string", description: "New name (max 400 characters)." },
      } },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
  ]);
}

async function adminCall(c, name, a = {}) {
  if (name === "list_structure") {
    const { cur, factor } = await currency(c);
    const money = v => (v === undefined || v === null || v === "" || v === "0" ? undefined : Number(v) / factor);
    const status = a.only_active ? ["ACTIVE"] : ["ACTIVE", "PAUSED"];
    const listAll = async (edge, fields) => {
      const out = []; let after;
      for (let i = 0; i < 20; i++) {
        const u = new URL(`${API()}/${c.acct}/${edge}`);
        u.searchParams.set("fields", fields); u.searchParams.set("limit", "200");
        u.searchParams.set("filtering", JSON.stringify([{ field: "effective_status", operator: "IN", value: status.concat(a.only_active ? [] : ["CAMPAIGN_PAUSED", "ADSET_PAUSED", "WITH_ISSUES", "IN_PROCESS", "PENDING_REVIEW", "DISAPPROVED"]) }]));
        if (after) u.searchParams.set("after", after);
        u.searchParams.set("access_token", c.writeToken);
        const b = await (await fetch(u)).json();
        if (b.error) throw new Error(`Meta API: ${b.error.message}`);
        out.push(...(b.data || []));
        after = b.paging && b.paging.next && b.paging.cursors && b.paging.cursors.after;
        if (!after) break;
      }
      return out;
    };
    const [camps, sets, ads] = await Promise.all([
      listAll("campaigns", "id,name,status,effective_status,daily_budget,lifetime_budget,objective"),
      listAll("adsets", "id,name,status,effective_status,daily_budget,lifetime_budget,campaign_id"),
      a.include_ads ? listAll("ads", "id,name,status,effective_status,adset_id") : Promise.resolve([]),
    ]);
    const tidy = o => { const r = { id: o.id, name: o.name, on: o.status === "ACTIVE", status: o.status, delivery: o.effective_status, daily_budget: money(o.daily_budget), lifetime_budget: money(o.lifetime_budget), objective: o.objective }; Object.keys(r).forEach(k => r[k] === undefined && delete r[k]); return r; };
    return { currency: cur, note: "on = switched on by us; delivery = what Meta is actually doing. Budgets are in account currency. A campaign with a budget uses campaign budget (CBO); otherwise the budget sits on its ad sets.",
      campaigns: camps.map(cp => ({ ...tidy(cp), adsets: sets.filter(s => s.campaign_id === cp.id).map(s => ({ ...tidy(s), ...(a.include_ads ? { ads: ads.filter(x => x.adset_id === s.id).map(tidy) } : {}) })) })) };
  }

  if (name === "set_status") {
    const status = String(a.status || "").toUpperCase();
    if (!["ACTIVE", "PAUSED"].includes(status)) throw new Error("status must be ACTIVE or PAUSED.");
    const o = await owned(c, a.object_id);
    if (o.status === status) return { changed: false, type: o.type, id: o.id, name: o.name, status, note: "It was already in that state." };
    await post(c, o.id, { status });
    const after = await get(c, o.id, "status,effective_status");
    audit(c, "set_status", { id: o.id, name: o.name, status: o.status }, { status: after.status });
    return { changed: true, type: o.type, id: o.id, name: o.name, before: o.status, after: after.status, delivery_now: after.effective_status,
      note: status === "ACTIVE" && o.type !== "campaign" ? "It only delivers if its campaign (and ad set) are also on." : undefined };
  }

  if (name === "set_budget") {
    const hasD = a.daily_budget !== undefined && a.daily_budget !== null && a.daily_budget !== "";
    const hasL = a.lifetime_budget !== undefined && a.lifetime_budget !== null && a.lifetime_budget !== "";
    if (hasD === hasL) throw new Error("Give exactly one of daily_budget or lifetime_budget.");
    const o = await owned(c, a.object_id);
    if (o.type === "ad") throw new Error("Ads have no budget; change the ad set or campaign instead.");
    const field = hasD ? "daily_budget" : "lifetime_budget";
    const { cur, factor } = await currency(c);
    const newVal = Number(hasD ? a.daily_budget : a.lifetime_budget);
    if (!isFinite(newVal) || newVal <= 0) throw new Error("Budget must be a positive number.");
    const old = o[field] && o[field] !== "0" ? Number(o[field]) / factor : null;
    if (old === null) {
      const other = field === "daily_budget" ? "lifetime_budget" : "daily_budget";
      if (o[other] && o[other] !== "0") throw new Error(`This ${o.type} uses a ${other.replace("_", " ")}, not a ${field.replace("_", " ")}. Change ${other} instead.`);
      throw new Error(`This ${o.type} has no budget of its own (the budget is on its ${o.type === "campaign" ? "ad sets" : "campaign"}).`);
    }
    const big = (old && newVal > old * 2) || (field === "daily_budget" && c.maxDaily && newVal > c.maxDaily);
    if (big && a.confirm_large_change !== true) {
      throw new Error(`Not changed: ${o.name} ${field.replace("_", " ")} would go from ${cur} ${old} to ${cur} ${newVal}${c.maxDaily && newVal > c.maxDaily ? ` (above the ${cur} ${c.maxDaily} cap)` : ""}. Confirm with the user, then call again with confirm_large_change: true.`);
    }
    await post(c, o.id, { [field]: Math.round(newVal * factor) });
    const after = await get(c, o.id, field);
    audit(c, "set_budget", { id: o.id, name: o.name, [field]: old }, { [field]: Number(after[field]) / factor });
    return { changed: true, type: o.type, id: o.id, name: o.name, field, currency: cur, before: old, after: Number(after[field]) / factor };
  }

  if (name === "rename") {
    const nm = String(a.name || "").trim();
    if (!nm || nm.length > 400) throw new Error("name must be 1–400 characters.");
    const o = await owned(c, a.object_id);
    await post(c, o.id, { name: nm });
    audit(c, "rename", { id: o.id, name: o.name }, { name: nm });
    return { changed: true, type: o.type, id: o.id, before: o.name, after: nm };
  }

  if (create.createEnabled(c)) {
    const out = await create.createCall(c, name, a, owned);
    if (out !== undefined) return out;
  }
  return meta.callTool(c, name, a);
}

async function handleMessage(c, msg) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null;
  try {
    if (method === "initialize") {
      const v = params && params.protocolVersion;
      return meta.rpcResult(id, {
        protocolVersion: meta.PROTOCOL_VERSIONS.includes(v) ? v : meta.PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `${c.key}-meta-ads-admin`, version: "1.0.0" },
        instructions: `ADMIN connector for the ${c.label} Meta ad account: it can read everything AND switch campaigns/ad sets/ads on or off, change budgets and rename${create.createEnabled(c) ? ", AND create new ads (create_ad, upload_media, list_identities). To post an ad, ask the user ONE QUESTION AT A TIME so they can cross-check with their performance lead: ad set (list_structure), existing ad to copy (template_ad_id), ad name (as shown in Ads Manager – suggest one in the account's naming style), format (single image/video or carousel – for a carousel ask the card order and each card's headline/description/link, fixed vs auto order, end card), link, primary text, headline + optional description + button, tracking (call ad_setup_options and ask Website events: which dataset/pixel, then App events: which app – suggest the client's own app – or none), UTM parameters (suggest the template's), and live now or OFF. Even if earlier chats in this project used certain tracking/UTMs, still ask – offer those as the suggestion. Media must be a public link (Google Drive 'Anyone with the link'). Show a full summary, get a clear yes, then call create_ad. Meta AI / Advantage+ creative features are always switched off. Always share the preview_link" : ""}. Changes affect live ads and spend. Before any change, show the user the exact item (name + ID), the current value and the new value, and get a clear yes. Use list_structure to find IDs. For reports, best/worst creatives and live ads, use the read tools as usual.`,
      });
    }
    if (method === "ping") return meta.rpcResult(id, {});
    if (method === "tools/list") return meta.rpcResult(id, { tools: adminTools(c) });
    if (method === "tools/call") {
      try {
        const out = await adminCall(c, params && params.name, (params && params.arguments) || {});
        return meta.rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      } catch (e) {
        return meta.rpcResult(id, { content: [{ type: "text", text: String(e.message || e) }], isError: true });
      }
    }
    if (method === "resources/list") return meta.rpcResult(id, { resources: [] });
    if (method === "prompts/list") return meta.rpcResult(id, { prompts: [] });
    return meta.rpcError(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    return meta.rpcError(id, -32603, String(e.message || e));
  }
}

async function serve(req, res, clientKey) {
  const c = adminClient(clientKey);
  const key = (req.query && req.query.key) || "";
  // The shared read-only key never opens an admin endpoint.
  if (!c || !(c.pathKeys || [c.pathKey]).some(k => meta.safeEqual(key, k)) || (process.env.MCP_PATH_KEY && meta.safeEqual(key, process.env.MCP_PATH_KEY))) { res.statusCode = 404; return res.end("Not found"); }
  if (req.method === "GET") { res.statusCode = 405; res.setHeader("Allow", "POST"); return res.end(); }
  if (req.method === "DELETE") { res.statusCode = 200; return res.end(); }
  if (req.method !== "POST") { res.statusCode = 405; return res.end(); }
  let body;
  try { body = await meta.readBody(req); } catch { res.statusCode = 400; res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(meta.rpcError(null, -32700, "Parse error"))); }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map(m => handleMessage(c, m)))).filter(Boolean);
  if (!replies.length) { res.statusCode = 202; return res.end(); }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(batch ? replies : replies[0]));
}

module.exports = { serve, adminClient, masterClients, adminTools, adminCall, handleMessage };
