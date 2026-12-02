// Shared Meta Ads read-only MCP server, one ad account per client.
// Every Meta call is a GET. Nothing can be created, edited, paused or spent.
//
// Env vars per client, where <KEY> is a short upper-case name such as KENDAMIL or HALWA:
//   META_<KEY>_AD_ACCOUNT_ID   e.g. act_1234567890 (required)
//   META_<KEY>_LABEL           optional display name, e.g. "Halwa Haweli"
//   META_<KEY>_ID_EXAMPLE      optional creative ID example used in ad names, e.g. "HH-012"
//   META_<KEY>_ACCESS_TOKEN    optional; only if this client needs a different token
// Shared:
//   META_ACCESS_TOKEN          system-user token with ONLY ads_read
//   MCP_PATH_KEY               long random secret; URLs only work with it
//   META_API_VERSION           optional, default v23.0
//
// Kendamil keeps working with the old variables: if META_KENDAMIL_AD_ACCOUNT_ID is not set,
// META_AD_ACCOUNT_ID is used for the "kendamil" client.
const crypto = require("crypto");

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DATE_PRESETS = ["today", "yesterday", "last_3d", "last_7d", "last_14d", "last_28d", "last_30d", "last_90d", "this_month", "last_month", "maximum"];
const INSIGHT_FIELDS = [
  "date_start", "date_stop", "campaign_name", "adset_name", "ad_id", "ad_name",
  "spend", "impressions", "reach", "frequency", "clicks", "inline_link_clicks",
  "ctr", "inline_link_click_ctr", "cpc", "cpm", "actions", "action_values",
  "cost_per_action_type", "purchase_roas", "video_play_actions",
].join(",");

const DEFAULTS = {
  KENDAMIL: { label: "Kendamil Qatar", idExample: "KQ-016", legacyAccountVar: "META_AD_ACCOUNT_ID" },
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function client(key) {
  const k = String(key || "").trim().toUpperCase();
  if (!/^[A-Z0-9]+$/.test(k)) return null;
  const d = DEFAULTS[k] || {};
  let acct = (process.env[`META_${k}_AD_ACCOUNT_ID`] || (d.legacyAccountVar && process.env[d.legacyAccountVar]) || "").trim();
  if (!acct) return null;
  if (!acct.startsWith("act_")) acct = "act_" + acct;
  return {
    key: k.toLowerCase(),
    acct,
    label: process.env[`META_${k}_LABEL`] || d.label || k.charAt(0) + k.slice(1).toLowerCase(),
    idExample: process.env[`META_${k}_ID_EXAMPLE`] || d.idExample || "",
    token: process.env[`META_${k}_ACCESS_TOKEN`] || process.env.META_ACCESS_TOKEN || "",
  };
}

function tools(c) {
  const idHint = c.idExample ? ` Ad names contain the creative ID (e.g. '${c.idExample}').` : "";
  const filterEg = c.idExample ? `e.g. '${c.idExample}' or ' AR'` : "e.g. part of an ad name";
  return [
    {
      name: "get_account_overview",
      description: `${c.label} ad account: name, currency, time zone, status and total spend/results for a period (account totals; purchases_primary / purchase_value_primary / roas_primary match Ads Manager's Purchases column).`,
      inputSchema: { type: "object", properties: { date_preset: { type: "string", enum: DATE_PRESETS, description: "Period. Default last_7d." } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_ad_performance",
      description: `${c.label}: performance per ad (or adset/campaign) for a period: spend, impressions, reach, clicks, link clicks, CTR, CPC, CPM, purchases, purchase value, ROAS (use purchases_primary / purchase_value_primary / roas_primary — these match Ads Manager's Purchases column; the purchases map lists overlapping versions of the same purchases and must not be added up), plus every other result Meta reports (all_actions, all_action_values, cost_per_action): leads, initiate checkout, registrations, subscriptions, app installs, custom events and custom conversions (shown with their names).${idHint} Use name_contains to filter.`,
      inputSchema: {
        type: "object",
        properties: {
          level: { type: "string", enum: ["ad", "adset", "campaign"], description: "Default ad." },
          date_preset: { type: "string", enum: DATE_PRESETS, description: "Default last_7d. Ignored if since/until given." },
          since: { type: "string", description: "YYYY-MM-DD (use with until)." },
          until: { type: "string", description: "YYYY-MM-DD (use with since)." },
          daily: { type: "boolean", description: "true = one row per day per item." },
          breakdown: { type: "string", enum: ["age", "gender", "publisher_platform", "platform_position", "region", "device_platform"], description: "Optional breakdown." },
          name_contains: { type: "string", description: `Only rows whose ad/adset/campaign name contains this text, ${filterEg}.` },
          limit: { type: "integer", description: "Max rows returned (default 200, max 1000). The result says has_more:true if rows were cut off." },
        },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_pixel_event_counts",
      description: `${c.label}: how many times each event name (standard and custom, e.g. Lead, Purchase, "TD Completed", "Booked") was received by the account's pixels/datasets in a period, from browser pixel and Conversions API. These are raw totals received by the pixel, not limited to people who saw an ad.`,
      inputSchema: {
        type: "object",
        properties: {
          pixel_id: { type: "string", description: "Optional: one pixel/dataset id from list_pixels. Default: every pixel on the ad account." },
          since: { type: "string", description: "YYYY-MM-DD (Asia/Kolkata midnight). Default: first day of this month." },
          until: { type: "string", description: "YYYY-MM-DD inclusive. Default: today." },
          event_contains: { type: "string", description: "Optional: only events whose name contains this text (case-insensitive), e.g. 'book'." },
        },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "list_custom_conversions",
      description: `${c.label}: custom conversions on the account (id, name, event type, rule, last fired, pixel). Their results appear in get_ad_performance as offsite_conversion.custom.<id>.`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: "list_pixels",
      description: `${c.label}: Meta pixels/datasets on the ad account and when each last received an event. Use it to check whether events are firing at all.`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: "list_ads",
      description: `${c.label}: the ads in this ad account — use this (not web search or the public Meta Ads Library) for any question about live/active/running/paused ads, creatives or ad links. Returns per ad: ad ID, name, status, campaign, ad set, dates, headline, primary text, CTA, destination URL, full-size image URL, video ID/link, a shareable ad preview link, the Facebook/Instagram post links, and ads_library_link: the page's live ads in the public Meta Ads Library (opens without a Facebook login; find the ad there by its text/creative — Ads Manager ad IDs are not searchable in the Ads Library). For people without Ads Manager access, prefer ads_library_link, instagram_post_link and image_url; ad_preview_link and facebook_post_link may need a Facebook login. status=ACTIVE gives the live ads.${c.idExample ? " Use to match ads to creative IDs." : ""}`,
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["ACTIVE", "PAUSED", "ALL"], description: "ACTIVE = live ads now. Default ALL (excluding deleted/archived)." },
          name_contains: { type: "string" },
          limit: { type: "integer", description: "Default 100, max 500." },
        },
      },
      annotations: { readOnlyHint: true },
    },
  ];
}

async function graphGet(c, path, params, maxRows = 1000) {
  if (!c.token) throw new Error("Server not configured: set META_ACCESS_TOKEN in Vercel.");
  const url = new URL(`https://graph.facebook.com/${process.env.META_API_VERSION || "v23.0"}/${path}`);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
  url.searchParams.set("access_token", c.token);
  let next = url.toString();
  const rows = [];
  let single = null;
  while (next && rows.length < maxRows) {
    const r = await fetch(next);
    const body = await r.json();
    if (body.error) throw new Error(`Meta API: ${body.error.message} (code ${body.error.code})`);
    if (!Array.isArray(body.data)) { single = body; break; }
    rows.push(...body.data);
    next = body.paging && body.paging.next;
  }
  return single || rows.slice(0, maxRows);
}

function timeParams(a) {
  if (a.since && a.until) return { time_range: { since: a.since, until: a.until } };
  return { date_preset: DATE_PRESETS.includes(a.date_preset) ? a.date_preset : "last_7d" };
}

function pick(list, types) {
  if (!Array.isArray(list)) return undefined;
  const out = {};
  for (const x of list) if (types.some(t => x.action_type === t || x.action_type.endsWith(t))) out[x.action_type] = Number(x.value);
  return Object.keys(out).length ? out : undefined;
}

// Every action type Meta returned, as { action_type: number }. Custom conversions
// (offsite_conversion.custom.<id>) get their name appended when it is known.
function allOf(list, names) {
  if (!Array.isArray(list) || !list.length) return undefined;
  const out = {};
  for (const x of list) {
    let k = x.action_type;
    const m = /^offsite_conversion\.custom\.(\d+)$/.exec(k);
    if (m && names && names[m[1]]) k = `${k} (${names[m[1]]})`;
    out[k] = Number(x.value);
  }
  return out;
}

// One headline purchase figure. Meta reports the same purchases under several overlapping
// action types (omni_purchase, purchase, onsite_web_purchase, offsite_conversion.fb_pixel_purchase, ...);
// they must never be added together. Ads Manager's "Purchases" column uses omni_purchase.
const PRIMARY_PURCHASE_ORDER = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"];
function primaryPurchase(row) {
  const find = (list, t) => Array.isArray(list) ? list.find(x => x.action_type === t) : undefined;
  for (const t of PRIMARY_PURCHASE_ORDER) {
    const c = find(row.actions, t);
    if (c) {
      const v = find(row.action_values, t);
      const spend = Number(row.spend || 0);
      const value = v ? Number(v.value) : null;
      return { purchase_action_type: t, purchases_primary: Number(c.value), purchase_value_primary: value,
        roas_primary: value !== null && spend > 0 ? Math.round((value / spend) * 10000) / 10000 : null };
    }
  }
  return {};
}

function tidy(row, names) {
  const num = k => (row[k] !== undefined ? Number(row[k]) : undefined);
  const purchaseTypes = ["purchase", "offsite_conversion.fb_pixel_purchase", "omni_purchase"];
  return {
    ...primaryPurchase(row),
    date_start: row.date_start, date_stop: row.date_stop,
    campaign: row.campaign_name, adset: row.adset_name, ad_id: row.ad_id, ad: row.ad_name,
    age: row.age, gender: row.gender, platform: row.publisher_platform, position: row.platform_position, region: row.region, device: row.device_platform,
    spend: num("spend"), impressions: num("impressions"), reach: num("reach"), frequency: num("frequency"),
    clicks: num("clicks"), link_clicks: num("inline_link_clicks"), ctr_pct: num("ctr"), link_ctr_pct: num("inline_link_click_ctr"),
    cpc: num("cpc"), cpm: num("cpm"),
    purchases: pick(row.actions, purchaseTypes),
    purchase_value: pick(row.action_values, purchaseTypes),
    add_to_cart: pick(row.actions, ["add_to_cart"]),
    landing_page_views: pick(row.actions, ["landing_page_view"]),
    roas: pick(row.purchase_roas, purchaseTypes),
    // Common non-purchase results, picked out for convenience
    leads: pick(row.actions, ["lead"]),
    initiate_checkout: pick(row.actions, ["initiate_checkout"]),
    complete_registration: pick(row.actions, ["complete_registration"]),
    subscribe: pick(row.actions, ["subscribe"]),
    app_installs: pick(row.actions, ["mobile_app_install", "app_install"]),
    custom_events: pick(row.actions, ["offsite_conversion.fb_pixel_custom"]),
    custom_conversions: allOf((row.actions || []).filter(x => /^offsite_conversion\.custom\./.test(x.action_type)), names),
    // Full lists exactly as Meta returned them (every event, standard and custom)
    all_actions: allOf(row.actions, names),
    all_action_values: allOf(row.action_values, names),
    cost_per_action: allOf(row.cost_per_action_type, names),
  };
}

// Custom conversion id -> name for the account. Empty if the token can't read them.
async function conversionNames(c) {
  try {
    const list = await graphGet(c, `${c.acct}/customconversions`, { fields: "id,name", limit: 200 }, 1000);
    const out = {}; for (const x of list) out[x.id] = x.name; return out;
  } catch { return {}; }
}

async function callTool(c, name, a = {}) {
  const acct = c.acct;
  if (name === "get_account_overview") {
    const info = await graphGet(c, acct, { fields: "name,currency,timezone_name,account_status,amount_spent" });
    const [tot, names] = await Promise.all([
      graphGet(c, `${acct}/insights`, { level: "account", fields: INSIGHT_FIELDS, ...timeParams(a) }),
      conversionNames(c),
    ]);
    return { account: info, period: a.date_preset || "last_7d", totals: Array.isArray(tot) ? tot.map(r => tidy(r, names)) : tot };
  }
  if (name === "get_ad_performance") {
    const level = ["ad", "adset", "campaign"].includes(a.level) ? a.level : "ad";
    const limit = Math.min(Math.max(parseInt(a.limit || 200, 10), 1), 1000);
    const p = { level, fields: INSIGHT_FIELDS, limit: 500, ...timeParams(a) };
    if (a.daily) p.time_increment = 1;
    if (a.breakdown) p.breakdowns = a.breakdown;
    if (a.name_contains) p.filtering = [{ field: `${level}.name`, operator: "CONTAIN", value: a.name_contains }];
    const [got, names] = await Promise.all([graphGet(c, `${acct}/insights`, p, limit + 1), conversionNames(c)]);
    const more = got.length > limit;
    const rows = more ? got.slice(0, limit) : got;
    return { level, returned: rows.length, limit, has_more: more,
      ...(more ? { note: `More rows exist than the limit of ${limit}. Raise limit (max 1000), use level=campaign/adset, or filter with name_contains. Totals across these rows are NOT account totals; use get_account_overview for those.` } : {}),
      rows: rows.map(r => tidy(r, names)) };
  }
  if (name === "list_ads") {
    const limit = Math.min(Math.max(parseInt(a.limit || 100, 10), 1), 500);
    const filters = [];
    if (a.status && a.status !== "ALL") filters.push({ field: "effective_status", operator: "IN", value: [a.status] });
    else filters.push({ field: "effective_status", operator: "NOT_IN", value: ["DELETED", "ARCHIVED"] });
    if (a.name_contains) filters.push({ field: "name", operator: "CONTAIN", value: a.name_contains });
    const base = "id,name,effective_status,created_time,updated_time,adset{name},campaign{name}";
    const crFields = "title,body,image_url,thumbnail_url,video_id,object_story_spec,asset_feed_spec,effective_object_story_id,effective_instagram_media_id,instagram_permalink_url,call_to_action_type";
    let ads;
    try {
      // Large thumbnails + shareable preview link; fall back to the basic field set if Meta rejects any of it.
      ads = await graphGet(c, `${acct}/ads`, { fields: `${base},preview_shareable_link,creative.thumbnail_width(1080).thumbnail_height(1080){${crFields}}`, filtering: filters, limit: 100 }, limit);
    } catch (e) {
      ads = await graphGet(c, `${acct}/ads`, { fields: `${base},creative{title,body,image_url,thumbnail_url,object_story_spec,asset_feed_spec}`, filtering: filters, limit: 100 }, limit);
    }
    return {
      ads: ads.map(ad => {
        const cr = ad.creative || {};
        const oss = cr.object_story_spec || {};
        const link = oss.link_data || {};
        const vid = oss.video_data || {};
        const feed = cr.asset_feed_spec || {};
        const cards = (link.child_attachments || []).map(x => ({ headline: x.name, image_url: x.picture, link: x.link })).filter(x => x.image_url || x.headline);
        const cta = (link.call_to_action || vid.call_to_action || {});
        const videoId = cr.video_id || vid.video_id || ((feed.videos || [])[0] || {}).video_id;
        const story = cr.effective_object_story_id;
        const pageId = oss.page_id || (story && story.split("_")[0]);
        const row = {
          ad_id: ad.id, name: ad.name, status: ad.effective_status, created: ad.created_time, updated: ad.updated_time,
          campaign: ad.campaign && ad.campaign.name, adset: ad.adset && ad.adset.name,
          headline: cr.title || link.name || vid.title || ((feed.titles || [])[0] || {}).text,
          primary_text: cr.body || link.message || vid.message || ((feed.bodies || [])[0] || {}).text,
          call_to_action: cr.call_to_action_type || cta.type,
          destination_url: [cta.value && cta.value.link, link.link, ((feed.link_urls || [])[0] || {}).website_url].find(u => u && !/^https?:\/\/fb\.me\/?$/i.test(u)),
          image_url: cr.image_url || vid.image_url || link.picture || cr.thumbnail_url,
          video_id: videoId,
          video_link: videoId ? `https://www.facebook.com/watch/?v=${videoId}` : undefined,
          ad_preview_link: ad.preview_shareable_link,
          facebook_post_link: story ? `https://www.facebook.com/${story}` : undefined,
          instagram_post_link: cr.instagram_permalink_url,
          ads_library_link: pageId ? `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=${pageId}` : undefined,
        };
        if (cards.length) row.carousel_cards = cards;
        Object.keys(row).forEach(k => row[k] === undefined && delete row[k]);
        return row;
      }),
    };
  }
  if (name === "list_custom_conversions") {
    const list = await graphGet(c, `${acct}/customconversions`, { fields: "id,name,custom_event_type,rule,is_archived,last_fired_time,pixel{id,name}", limit: 200 }, 1000);
    return { custom_conversions: list.map(x => ({ id: x.id, name: x.name, event_type: x.custom_event_type, rule: x.rule, archived: x.is_archived,
      last_fired: x.last_fired_time, pixel: x.pixel && x.pixel.name, action_type: `offsite_conversion.custom.${x.id}` })) };
  }
  if (name === "get_pixel_event_counts") {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
    const pad = n => String(n).padStart(2, "0");
    const since = a.since || `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-01`;
    const until = a.until || `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error("since/until must be YYYY-MM-DD");
    const start = Math.floor(new Date(`${since}T00:00:00+05:30`).getTime() / 1000);
    const end = Math.min(Math.floor(new Date(`${until}T23:59:59+05:30`).getTime() / 1000), Math.floor(now.getTime() / 1000));
    let pixels;
    if (a.pixel_id) pixels = [{ id: String(a.pixel_id).replace(/\D/g, ""), name: undefined }];
    else pixels = await graphGet(c, `${acct}/adspixels`, { fields: "id,name", limit: 50 }, 200);
    const filter = (a.event_contains || "").toLowerCase();
    const out = [];
    for (const px of pixels) {
      try {
        const buckets = await graphGet(c, `${px.id}/stats`, { aggregation: "event", start_time: start, end_time: end }, 5000);
        const totals = {};
        for (const b of buckets) for (const e of b.data || []) {
          if (filter && !String(e.value).toLowerCase().includes(filter)) continue;
          totals[e.value] = (totals[e.value] || 0) + Number(e.count || 0);
        }
        const events = Object.entries(totals).sort((x, y) => y[1] - x[1]).map(([event, count]) => ({ event, count }));
        out.push({ pixel_id: px.id, pixel: px.name, events });
      } catch (e) {
        out.push({ pixel_id: px.id, pixel: px.name, error: String(e.message || e) });
      }
    }
    return { since, until, timezone: "Asia/Kolkata", pixels: out,
      note: "Raw events received by each pixel/dataset (browser + Conversions API), including events not caused by ads. An error usually means the dataset isn't assigned to the system user." };
  }
  if (name === "list_pixels") {
    const list = await graphGet(c, `${acct}/adspixels`, { fields: "id,name,last_fired_time,is_unavailable", limit: 50 }, 200);
    return { pixels: list.map(x => ({ id: x.id, name: x.name, last_fired: x.last_fired_time, unavailable: x.is_unavailable })),
      note: "last_fired is when the pixel last received any event. If a pixel is missing or the call fails, assign the dataset to the system user (Business Settings → Data sources → Datasets → Assign → View)." };
  }
  throw new Error(`Unknown tool: ${name}`);
}

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMessage(c, msg) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null; // notification: no response
  try {
    if (method === "initialize") {
      const v = params && params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(v) ? v : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `${c.key}-meta-ads`, version: "1.5.0" },
        instructions: `Read-only Meta Ads data for the ${c.label} ad account. For live/active ads, creatives and ad links use list_ads (not web search or the public Ads Library).${c.idExample ? ` Ad names carry the creative ID (e.g. ${c.idExample}).` : ""}`,
      });
    }
    if (method === "ping") return rpcResult(id, {});
    if (method === "tools/list") return rpcResult(id, { tools: tools(c) });
    if (method === "tools/call") {
      try {
        const out = await callTool(c, params && params.name, (params && params.arguments) || {});
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError: false });
      } catch (e) {
        return rpcResult(id, { content: [{ type: "text", text: String(e.message || e) }], isError: true });
      }
    }
    if (method === "resources/list") return rpcResult(id, { resources: [] });
    if (method === "prompts/list") return rpcResult(id, { prompts: [] });
    return rpcError(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    return rpcError(id, -32603, String(e.message || e));
  }
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) return typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

// Vercel handler. clientKey comes from the URL (/api/meta/<client>/<key>) or is fixed (old Kendamil URL).
async function serve(req, res, clientKey) {
  const expected = process.env.MCP_PATH_KEY;
  if (!expected || !safeEqual((req.query && req.query.key) || "", expected)) { res.statusCode = 404; return res.end("Not found"); }
  const c = client(clientKey);
  if (!c) { res.statusCode = 404; return res.end("Not found"); }
  if (req.method === "GET") { res.statusCode = 405; res.setHeader("Allow", "POST"); return res.end(); }
  if (req.method === "DELETE") { res.statusCode = 200; return res.end(); }
  if (req.method !== "POST") { res.statusCode = 405; return res.end(); }
  let body;
  try { body = await readBody(req); } catch { res.statusCode = 400; res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(rpcError(null, -32700, "Parse error"))); }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map(m => handleMessage(c, m)))).filter(Boolean);
  if (!replies.length) { res.statusCode = 202; return res.end(); }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(batch ? replies : replies[0]));
}

module.exports = { serve, client, tools, handleMessage, callTool, tidy };
