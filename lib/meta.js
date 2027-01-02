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
  "date_start", "date_stop", "campaign_id", "campaign_name", "adset_id", "adset_name", "ad_id", "ad_name",
  "spend", "impressions", "reach", "frequency", "clicks", "inline_link_clicks",
  "ctr", "inline_link_click_ctr", "cpc", "cpm", "actions", "action_values",
  "cost_per_action_type", "purchase_roas", "video_play_actions", "attribution_setting",
].join(",");

const DEFAULTS = {
  KENDAMIL: { label: "Kendamil Qatar", idExample: "KQ-016", legacyAccountVar: "META_AD_ACCOUNT_ID" },
};

// Clients whose result depends on the campaign type. The first type whose `match` fits the campaign
// name wins (then the ad set name, then the ad name). `actions` are Meta action types: the first one
// found is the result; they are never added together.
const TRACKING = {
  MANORAMA: [
    { type: "e-paper", match: /e[\s_-]?paper/i, event: "Mkart e-paper", actions: ["offsite_conversion.custom.1180979471556606"] },
    { type: "app install", match: /\bapp[\s_-]*(install|promotion)/i, event: "Mobile app install", actions: ["mobile_app_install", "omni_app_install"] },
    { type: "techspectations", match: /tech\s*spectation/i, event: "Website purchase", actions: ["offsite_conversion.fb_pixel_purchase"] },
  ],
};
function trackingFor(c, row) {
  const defs = (c && c.tracking) || [];
  for (const name of [row.campaign_name, row.adset_name, row.ad_name]) {
    const d = name && defs.find(x => x.match.test(name));
    if (d) return d;
  }
  return null;
}
function trackingNote(c) {
  return `Results for ${c.label} are counted ONLY by these events, by campaign type: ${c.tracking.map(t => `${t.type} = "${t.event}"`).join("; ")}. Use `;
}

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
    tracking: TRACKING[k],
    idExample: process.env[`META_${k}_ID_EXAMPLE`] || d.idExample || "",
    token: process.env[`META_${k}_ACCESS_TOKEN`] || process.env.META_ACCESS_TOKEN || "",
  };
}

function tools(c) {
  const idHint = c.idExample ? ` Ad names contain the creative ID (e.g. '${c.idExample}').` : "";
  const trackHint = c.tracking ? " " + trackingNote(c) : "";
  const filterEg = c.idExample ? `e.g. '${c.idExample}' or ' AR'` : "e.g. part of an ad name";
  return [
    {
      name: "get_account_overview",
      description: `${c.label} ad account: name, currency, time zone, status, live funds (prepaid balance left, spend limit left, unpaid bill, days left) and total spend/results for a period (account totals; purchases / purchase_value / roas match Ads Manager's Purchases column).${trackHint && trackHint + "tracked_results for results and cost per result."}`,
      inputSchema: { type: "object", properties: { date_preset: { type: "string", enum: DATE_PRESETS, description: "Period. Default last_7d. Ignored if since/until given." }, since: { type: "string", description: "YYYY-MM-DD (use with until)." }, until: { type: "string", description: "YYYY-MM-DD (use with since)." }, detail: { type: "string", enum: ["summary", "full"], description: "Default summary (compact, one number per result). full adds every raw action Meta reports; it is many times larger, so use it only when a needed result is missing from summary." } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_account_funds",
      description: `${c.label} ad account: money left and spend pace – funds remaining (prepaid accounts), whether it is prepaid, account spending limit and what is left under it, unpaid bill (Meta's "balance" = amount owed, NOT money left), average daily spend over the last 7 days, days of funds left at that pace, and low_funds=true when 2 days or less remain. Use it for "how much fund is left", "will the money run out", low-balance alerts. Ad budgets (per campaign/ad set) are different – see list_ads / get_ad_performance.`,
      inputSchema: { type: "object", properties: { warn_days: { type: "number", description: "Flag low_funds when this many days or fewer are left. Default 2." } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_ad_performance",
      description: `${c.label}: performance per ad (or adset/campaign) for a period, sorted by spend (biggest first): spend, impressions, reach, frequency, clicks, link clicks, CTR, CPC, CPM, purchases, purchase value, ROAS and cost per purchase (these match Ads Manager's Purchases column), plus one number each for add to cart, checkouts, view content, landing page views, leads, registrations, app installs, messaging conversations, video views, pixel custom events, and custom conversions by name. At level=ad each row has a creative object (image_url, instagram_post_link, ads_library_link, video_link, headline, short primary text) so "best/worst creatives" answers can show the creative; never build Ads Library links from ad IDs. Default 25 rows: that is enough for "top/best/worst" questions; use next_cursor only if more are really needed, and prefer level=campaign/adset or name_contains to asking for hundreds of ads. context states currency, exact dates and attribution setting.${idHint}${trackHint && trackHint + "tracked_result in each row for results, cost per result and best/worst."}`,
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
          sort_by: { type: "string", enum: Object.keys(SORTS), description: "Order rows highest first before the limit is applied. Default spend (so the biggest ads come first)." },
          limit: { type: "integer", description: "Rows per call (default 25, max 500). Rows are already sorted, so a small limit still gives the top ads." },
          next_cursor: { type: "string", description: "From a previous result with has_more:true: repeat the same arguments and add this to get the next rows." },
          include_creatives: { type: "boolean", description: "level=ad only. Default true (first 50 rows): a creative object with image, Instagram, video and Ads Library links. Set false for pure number pulls." },
          detail: { type: "string", enum: ["summary", "full"], description: "Default summary (compact, one number per result). full adds every raw action Meta reports; it is many times larger, so use it only when a needed result is missing from summary." },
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
          pixel_id: { type: "string", description: "Optional: one pixel/dataset id from list_pixels (must belong to this ad account). Default: every pixel on the ad account." },
          since: { type: "string", description: "YYYY-MM-DD, in the ad account's time zone. Default: first day of this month." },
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
      description: `${c.label}: the ads in this ad account — use this (not web search or the public Meta Ads Library) for questions about live/active/paused ads or their creatives. Per ad: ID, name, status, campaign, ad set, dates, headline, short primary text, CTA, destination URL, image_url, video link, instagram_post_link and ads_library_link (public Ads Library filtered to this advertiser and the ad's text; no login). Never build an Ads Library link from an ad ID. For "best/worst creatives" use get_ad_performance (level=ad) instead: it ranks by results and already includes these links. status=ACTIVE gives the live ads. Default 25 ads, newest first.${c.idExample ? " Use name_contains to find ads by creative ID." : ""}`,
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["ACTIVE", "PAUSED", "ALL"], description: "ACTIVE = live ads now. Default ALL (excluding deleted/archived)." },
          name_contains: { type: "string" },
          limit: { type: "integer", description: "Default 25, max 500." },
          detail: { type: "string", enum: ["summary", "full"], description: "Default summary (compact, one number per result). full adds full primary text, preview and Facebook post links; it is many times larger, so use it only when a needed result is missing from summary." },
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

// One Graph request (no auto-paging); returns the raw body including paging cursors.
async function graphOne(c, path, params) {
  if (!c.token) throw new Error("Server not configured: set META_ACCESS_TOKEN in Vercel.");
  const url = new URL(`https://graph.facebook.com/${process.env.META_API_VERSION || "v23.0"}/${path}`);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
  url.searchParams.set("access_token", c.token);
  const r = await fetch(url);
  const body = await r.json().catch(() => ({}));
  if (body.error) { const e = new Error(`Meta API: ${body.error.message} (code ${body.error.code})`); e.meta = body.error; throw e; }
  if (!r.ok) throw new Error(`Meta API: HTTP ${r.status}`);
  return body;
}

// Account name / currency / time zone, cached per instance for an hour.
const acctCache = {};

// Currencies Meta reports without decimals (amounts are whole units, not cents).
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "COP", "CRC", "HUF", "ISK", "IDR", "PYG", "TWD"]);
function fromMinor(v, cur) {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v); if (!isFinite(n)) return undefined;
  return ZERO_DECIMAL.has(cur) ? n : Math.round(n) / 100;
}
// "Available balance (₹1,234.56 INR)" / "Prepaid balance: $12.00" -> 1234.56
function amountIn(text) {
  if (!text) return undefined;
  const m = String(text).match(/-?\d[\d,]*(?:\.\d+)?/);
  if (!m) return undefined;
  const n = Number(m[0].replace(/,/g, ""));
  return isFinite(n) ? n : undefined;
}

async function accountFunds(c, a) {
  const base = "id,account_id,name,currency,timezone_name,account_status,disable_reason,is_prepay_account,spend_cap,amount_spent,balance";
  let acc, fundingError;
  try { acc = await graphOne(c, c.acct, { fields: base + ",funding_source_details" }); }
  catch (e) { fundingError = e.message; acc = await graphOne(c, c.acct, { fields: base }); }
  const cur = acc.currency;
  const spent = fromMinor(acc.amount_spent, cur);
  const cap = Number(acc.spend_cap) ? fromMinor(acc.spend_cap, cur) : null;
  const fsd = acc.funding_source_details || null;
  const prepaid = acc.is_prepay_account === true;
  let fund = undefined;
  if (fsd && prepaid) fund = amountIn(fsd.display_string);
  // Average daily spend over the last 7 complete days.
  let avg7;
  try {
    const rows = await graphGet(c, `${c.acct}/insights`, { level: "account", fields: "spend", date_preset: "last_7d" });
    const sp = Array.isArray(rows) && rows[0] ? Number(rows[0].spend || 0) : 0;
    avg7 = Math.round((sp / 7) * 100) / 100;
  } catch {}
  const capLeft = cap !== null && spent !== undefined ? Math.round((cap - spent) * 100) / 100 : null;
  const daysLeft = (x) => (x === undefined || x === null || !avg7) ? null : Math.round((x / avg7) * 10) / 10;
  const warn = Number(a.warn_days) > 0 ? Number(a.warn_days) : 2;
  const dFund = daysLeft(fund), dCap = daysLeft(capLeft);
  const limits = [dFund, dCap].filter(x => x !== null);
  const soonest = limits.length ? Math.min(...limits) : null;
  const STATUS = { 1: "active", 2: "disabled", 3: "unsettled (payment due)", 7: "pending risk review", 8: "pending settlement", 9: "in grace period", 100: "pending closure", 101: "closed", 201: "any active", 202: "any closed" };
  return {
    account: { id: acc.id, name: acc.name, currency: cur, timezone: acc.timezone_name, status: STATUS[acc.account_status] || acc.account_status },
    prepaid,
    funds_remaining: prepaid ? (fund !== undefined ? fund : null) : null,
    funds_note: prepaid
      ? (fund !== undefined ? "Prepaid balance left in the account (from Meta's funding source)." : fundingError ? "Meta didn't share the funding source with this connector's access token, so the prepaid balance isn't available here." : "Meta didn't return a prepaid amount.")
      : "Not a prepaid account: ads are charged to a card/credit line, so there is no prepaid fund to run out. Watch spend_limit_left and unpaid_bill instead.",
    funding_source: fsd ? { type: fsd.type, display: fsd.display_string } : null,
    spend_limit: cap, spend_limit_left: capLeft,
    amount_spent_lifetime: spent,
    unpaid_bill: fromMinor(acc.balance, cur),
    unpaid_bill_note: "Meta's 'balance': the amount owed / not yet charged. It is NOT money left.",
    avg_daily_spend_last_7d: avg7,
    days_left_at_current_pace: { funds: dFund, spend_limit: dCap, soonest },
    low_funds: soonest !== null && soonest <= warn,
    warn_days: warn,
    checked_at: new Date().toISOString(),
  };
}

async function accountInfo(c) {
  const hit = acctCache[c.acct];
  if (hit && hit.at > Date.now() - 3600 * 1000) return hit.v;
  const v = await graphOne(c, c.acct, { fields: "id,account_id,name,currency,timezone_name,account_status,amount_spent" });
  acctCache[c.acct] = { at: Date.now(), v };
  return v;
}

// Opaque "next page" token bound to this account and these exact report settings.
function cursorKey(c, a) {
  const keys = ["level", "date_preset", "since", "until", "daily", "breakdown", "name_contains", "sort_by", "limit", "include_creatives", "detail"];
  const basis = c.acct + "|" + keys.map(k => `${k}=${a[k] === undefined ? "" : JSON.stringify(a[k])}`).join("&");
  return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 16);
}
function makeCursor(c, a, after) { return Buffer.from(JSON.stringify({ a: after, h: cursorKey(c, a) })).toString("base64url"); }
function readCursor(c, a, tok) {
  let x; try { x = JSON.parse(Buffer.from(String(tok), "base64url").toString("utf8")); } catch { throw new Error("next_cursor is not valid."); }
  if (!x || x.h !== cursorKey(c, a)) throw new Error("next_cursor belongs to a different report. Repeat the same arguments as the first call and only add next_cursor.");
  return x.a;
}

const SORTS = { spend: "spend_descending", impressions: "impressions_descending", reach: "reach_descending", clicks: "clicks_descending" };

// Words to search for an ad in the public Ads Library (exact phrase from its own text).
function libraryPhrase(text) {
  const words = String(text || "").split(/\n/)[0].replace(/[^\p{L}\p{M}\p{N}'’]+/gu, " ").trim().split(" ").filter(Boolean);
  return words.length >= 3 ? words.slice(0, 6).join(" ") : "";
}

// Links for one ad (shared by list_ads and get_ad_performance).
function creativeLinks(ad, videoFiles, full) {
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
  const headline = cr.title || link.name || vid.title || ((feed.titles || [])[0] || {}).text;
  const primary = cr.body || link.message || vid.message || ((feed.bodies || [])[0] || {}).text;
  const phrase = libraryPhrase(primary) || libraryPhrase(headline);
  const vf = videoId && videoFiles ? videoFiles[videoId] : undefined;
  const out = {
    headline, primary_text: full || !primary || primary.length <= 160 ? primary : primary.slice(0, 157).trimEnd() + "...",
    call_to_action: cr.call_to_action_type || cta.type,
    destination_url: (u => (u && !full ? u.split("?")[0] : u))([cta.value && cta.value.link, link.link, ((feed.link_urls || [])[0] || {}).website_url].find(u => u && !/^https?:\/\/fb\.me\/?$/i.test(u))),
    format: videoId ? "video" : cards.length ? "carousel" : "image",
    image_url: cr.image_url || vid.image_url || link.picture || cr.thumbnail_url,
    video_id: videoId,
    video_file_url: vf || undefined,
    video_link: videoId ? `https://www.facebook.com/watch/?v=${videoId}` : undefined,
    instagram_post_link: cr.instagram_permalink_url,
    ads_library_link: pageId ? `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&view_all_page_id=${pageId}` + (phrase ? `&q=${encodeURIComponent(phrase)}&search_type=keyword_unordered` : "") : undefined,
    ads_library_page_link: full && pageId ? `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=${pageId}` : undefined,
    ad_preview_link: full ? ad.preview_shareable_link : undefined,
    facebook_post_link: full && story ? `https://www.facebook.com/${story}` : undefined,
  };
  if (cards.length) out.carousel_cards = cards;
  Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
  return out;
}
const LINK_NOTE = "Share instagram_post_link / ads_library_link (lasting, no login) and image_url (no login, expires in a few days). Never build Ads Library links from ad IDs.";

const CR_FIELDS = "title,body,image_url,thumbnail_url,video_id,object_story_spec,asset_feed_spec,effective_object_story_id,instagram_permalink_url,call_to_action_type";
// Creative + links for many ads at once (filtered ads query, 50 ids per request).
async function adsWithCreatives(c, ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const filtering = [{ field: "id", operator: "IN", value: ids.slice(i, i + 50) }];
    let rows;
    try { rows = await graphGet(c, `${c.acct}/ads`, { fields: `id,preview_shareable_link,creative.thumbnail_width(1080).thumbnail_height(1080){${CR_FIELDS}}`, filtering, limit: 50 }, 50); }
    catch (e) {
      if (!/field|param/i.test(String(e.message))) throw e;
      rows = await graphGet(c, `${c.acct}/ads`, { fields: "id,creative{title,body,image_url,thumbnail_url,object_story_spec,asset_feed_spec}", filtering, limit: 50 }, 50);
    }
    for (const r of rows) out[r.id] = r;
  }
  return out;
}
// Direct MP4 links for ad videos, when the token may read them. Missing ones are simply left out.
async function videoFiles(c, videoIds) {
  const out = {};
  const ids = [...new Set(videoIds.filter(Boolean))].slice(0, 60);
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(ids.slice(i, i + 10).map(async id => {
      try { const v = await graphOne(c, id, { fields: "source" }); if (v && v.source) out[id] = v.source; } catch { /* not readable: leave out */ }
    }));
  }
  return out;
}

// Summary pulls skip the large per-action cost lists (only needed for detail=full).
function insightFields(a, retailer) {
  const base = a.detail === "full" ? INSIGHT_FIELDS : INSIGHT_FIELDS.split(",").filter(f => !["cost_per_action_type", "purchase_roas", "video_play_actions"].includes(f)).join(",");
  // Collaborative Ads (Blinkit / Zepto / other retailers' catalogs): the retailer's purchases
  // are reported in separate catalog_segment_* fields, not in actions.
  return retailer ? base + ",catalog_segment_actions,catalog_segment_value" : base;
}

// Ask with the retailer fields; if Meta refuses them for this request, ask again without.
async function withRetailerFields(a, run) {
  try { return await run(insightFields(a, true)); }
  catch (e) { if (/catalog_segment/i.test(e.message)) return run(insightFields(a, false)); throw e; }
}

const RETAILER_PURCHASE = ["omni_purchase", "purchase", "onsite_web_app_purchase", "onsite_web_purchase", "offsite_conversion.fb_pixel_purchase", "app_custom_event.fb_mobile_purchase", "onsite_app_purchase"];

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

const r2 = n => (n === undefined || n === null || isNaN(n) ? undefined : Math.round(n * 100) / 100);
// One number per result family (Meta repeats each result under several overlapping names; never add them up).
const RESULT_FAMILIES = {
  add_to_cart: ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"],
  initiate_checkout: ["omni_initiated_checkout", "initiate_checkout", "offsite_conversion.fb_pixel_initiate_checkout"],
  view_content: ["omni_view_content", "view_content", "offsite_conversion.fb_pixel_view_content"],
  landing_page_views: ["landing_page_view", "omni_landing_page_view"],
  leads: ["lead", "onsite_conversion.lead_grouped", "offsite_conversion.fb_pixel_lead"],
  complete_registration: ["omni_complete_registration", "complete_registration", "offsite_conversion.fb_pixel_complete_registration"],
  subscribe: ["subscribe", "offsite_conversion.fb_pixel_subscribe"],
  app_installs: ["omni_app_install", "mobile_app_install", "app_install"],
  messaging_conversations: ["onsite_conversion.messaging_conversation_started_7d"],
  video_views: ["video_view"],
  pixel_custom_events: ["offsite_conversion.fb_pixel_custom"],
};
function firstOf(list, types) {
  if (!Array.isArray(list)) return undefined;
  for (const t of types) { const x = list.find(y => y.action_type === t); if (x) return Number(x.value); }
  return undefined;
}

// Compact by default (what a person compares ads on). full=true adds every action Meta returned.
function tidy(row, names, full) {
  const num = k => (row[k] !== undefined ? Number(row[k]) : undefined);
  const spend = num("spend");
  const pp = primaryPurchase(row);
  const out = {
    date_start: row.date_start, date_stop: row.date_stop,
    campaign_id: row.campaign_id, campaign: row.campaign_name, adset_id: row.adset_id, adset: row.adset_name, ad_id: row.ad_id, ad: row.ad_name,
    age: row.age, gender: row.gender, platform: row.publisher_platform, position: row.platform_position, region: row.region, device: row.device_platform,
    spend: r2(spend), impressions: num("impressions"), reach: num("reach"), frequency: r2(num("frequency")),
    clicks: num("clicks"), link_clicks: num("inline_link_clicks"), ctr_pct: r2(num("ctr")), link_ctr_pct: r2(num("inline_link_click_ctr")),
    cpc: r2(num("cpc")), cpm: r2(num("cpm")),
    purchases: pp.purchases_primary, purchase_value: r2(pp.purchase_value_primary), roas: pp.roas_primary === null || pp.roas_primary === undefined ? undefined : r2(pp.roas_primary),
    cost_per_purchase: pp.purchases_primary ? r2(spend / pp.purchases_primary) : undefined,
  };
  // Retailer (Collaborative Ads) purchases: shown separately, and used as the purchases /
  // ROAS when the account has no purchases of its own (e.g. ads that sell on Blinkit / Zepto).
  const rp = firstOf(row.catalog_segment_actions, RETAILER_PURCHASE);
  const rv = firstOf(row.catalog_segment_value, RETAILER_PURCHASE);
  if (rp !== undefined || rv !== undefined) {
    out.retailer_purchases = rp; out.retailer_purchase_value = r2(rv);
    out.retailer_roas = rv !== undefined && spend ? r2(rv / spend) : undefined;
    out.retailer_cost_per_purchase = rp ? r2(spend / rp) : undefined;
    if (!out.purchases && (rp || rv)) {
      out.purchases = rp; out.purchase_value = r2(rv); out.roas = out.retailer_roas; out.cost_per_purchase = out.retailer_cost_per_purchase;
      out.purchase_source = "retailer (Collaborative Ads – purchases on the retailer's app/site)";
    }
  }
  for (const [k, types] of Object.entries(RESULT_FAMILIES)) out[k] = firstOf(row.actions, types);
  if (out.leads) out.cost_per_lead = r2(spend / out.leads);
  const cc = {};
  for (const x of row.actions || []) {
    const m = /^offsite_conversion\.custom\.(\d+)$/.exec(x.action_type);
    if (m) cc[(names && names[m[1]]) || m[1]] = Number(x.value);
  }
  if (Object.keys(cc).length) out.custom_conversions = cc;
  if (full) {
    out.purchase_action_type = pp.purchase_action_type;
    out.all_actions = allOf(row.actions, names);
    out.all_action_values = allOf(row.action_values, names);
    out.cost_per_action = allOf(row.cost_per_action_type, names);
    if (row.catalog_segment_actions) out.retailer_all_actions = allOf(row.catalog_segment_actions, names);
    if (row.catalog_segment_value) out.retailer_all_values = allOf(row.catalog_segment_value, names);
  }
  Object.keys(out).forEach(k => (out[k] === undefined || out[k] === null) && delete out[k]);
  return out;
}

// tidy() plus, for clients with TRACKING, the one result that counts for this row's campaign type.
// Competing custom conversions are left out of the summary so they are not mistaken for the result.
function tidyFor(c, row, names, full, breakdown) {
  const out = tidy(row, names, full);
  if (!c.tracking) return out;
  const d = trackingFor(c, row);
  if (!full) delete out.custom_conversions;
  if (!d) { out.tracked_result = { campaign_type: "other", event: null, note: "No tracked event is set for this campaign type." }; return out; }
  const n = firstOf(row.actions, d.actions);
  const value = firstOf(row.action_values, d.actions);
  const spend = Number(row.spend || 0);
  out.tracked_result = { campaign_type: d.type, event: d.event,
    // Meta may not report conversions for some breakdowns, so a missing number there is unknown, not zero.
    results: n !== undefined ? n : breakdown ? null : 0,
    cost_per_result: n ? r2(spend / n) : null,
    ...(value !== undefined ? { result_value: r2(value) } : {}) };
  return out;
}

// Period totals per campaign type, from campaign-level rows.
function trackedTotals(c, rows) {
  const add = (acc, r) => { acc.spend += Number(r.spend || 0); return acc; };
  const out = c.tracking.map(d => {
    const mine = rows.filter(r => trackingFor(c, r) === d);
    const t = mine.reduce((acc, r) => { add(acc, r); acc.results += firstOf(r.actions, d.actions) || 0; acc.value += firstOf(r.action_values, d.actions) || 0; return acc; }, { spend: 0, results: 0, value: 0 });
    return { campaign_type: d.type, event: d.event, results: t.results, spend: r2(t.spend), cost_per_result: t.results ? r2(t.spend / t.results) : null,
      ...(t.value ? { result_value: r2(t.value) } : {}) };
  });
  const other = rows.filter(r => !trackingFor(c, r) && Number(r.spend || 0) > 0);
  if (other.length) out.push({ campaign_type: "other", event: null, spend: r2(other.reduce(add, { spend: 0 }).spend), campaigns: other.map(r => r.campaign_name) });
  return out;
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
    const tp = timeParams(a);
    const [info, tot, names, byCampaign, funds] = await Promise.all([
      accountInfo(c),
      withRetailerFields(a, fields => graphGet(c, `${acct}/insights`, { level: "account", fields, ...tp })),
      conversionNames(c),
      c.tracking ? graphGet(c, `${acct}/insights`, { level: "campaign", fields: "campaign_id,campaign_name,spend,actions,action_values", limit: 500, ...tp }, 5000) : null,
      accountFunds(c, {}).catch(() => null),
    ]);
    const rows = Array.isArray(tot) ? tot.map(r => tidy(r, names, a.detail === "full")) : tot;
    if (c.tracking && a.detail !== "full" && Array.isArray(rows)) for (const r of rows) delete r.custom_conversions;
    const first = Array.isArray(tot) && tot[0];
    return { account: info,
      context: { account_id: info.account_id || acct.replace(/^act_/, ""), currency: info.currency, timezone: info.timezone_name,
        requested: tp.time_range ? { since: a.since, until: a.until } : { date_preset: tp.date_preset },
        date_start: first ? first.date_start : null, date_stop: first ? first.date_stop : null },
      period: tp.time_range ? `${a.since} to ${a.until}` : tp.date_preset,
      ...(c.tracking ? { tracking: trackingNote(c) + "tracked_results for results and cost per result; never add the types together.", tracked_results: trackedTotals(c, Array.isArray(byCampaign) ? byCampaign : []) } : {}),
      ...(funds ? { funds: { prepaid: funds.prepaid, funds_remaining: funds.funds_remaining, funds_note: funds.funds_note,
        spend_limit: funds.spend_limit, spend_limit_left: funds.spend_limit_left, unpaid_bill: funds.unpaid_bill,
        avg_daily_spend_last_7d: funds.avg_daily_spend_last_7d, days_left: funds.days_left_at_current_pace.soonest, low_funds: funds.low_funds,
        note: "Live balance (not the period above). unpaid_bill = Meta's 'balance' (amount owed), not money left. get_account_funds has the full detail." } } : {}),
      totals: rows };
  }
  if (name === "get_account_funds") return accountFunds(c, a);
  if (name === "get_ad_performance") {
    const level = ["ad", "adset", "campaign"].includes(a.level) ? a.level : "ad";
    const limit = Math.min(Math.max(parseInt(a.limit || 25, 10), 1), 500);
    const tp = timeParams(a);
    const sortBy = a.sort_by && SORTS[a.sort_by] ? a.sort_by : (a.daily ? null : "spend");
    // Pages line up exactly with the limit, so no row is ever skipped or repeated between pages.
    const pages = Math.ceil(limit / 500), pageSize = Math.ceil(limit / pages);
    const p = { level, fields: insightFields(a, true), limit: pageSize, ...tp };
    if (sortBy) p.sort = [SORTS[sortBy]];
    if (a.daily) p.time_increment = 1;
    if (a.breakdown) p.breakdowns = a.breakdown === "platform_position" ? "publisher_platform,platform_position" : a.breakdown;
    if (a.name_contains) p.filtering = [{ field: `${level}.name`, operator: "CONTAIN", value: a.name_contains }];
    let after = a.next_cursor ? readCursor(c, a, a.next_cursor) : undefined;
    const [info, names] = await Promise.all([accountInfo(c), conversionNames(c)]);
    const raw = [];
    let hasNext = false;
    for (let i = 0; i < pages; i++) {
      let body;
      try { body = await graphOne(c, `${acct}/insights`, { ...p, after }); }
      catch (e) {
        if (!/catalog_segment/i.test(e.message)) throw e;
        p.fields = insightFields(a, false);
        body = await graphOne(c, `${acct}/insights`, { ...p, after });
      }
      raw.push(...(body.data || []));
      hasNext = !!(body.paging && body.paging.next && body.paging.cursors && body.paging.cursors.after);
      after = hasNext ? body.paging.cursors.after : undefined;
      if (!hasNext) break;
    }
    const rows = raw.map(r => tidyFor(c, r, names, a.detail === "full", !!a.breakdown));
    const wantCreatives = level === "ad" && a.include_creatives !== false;
    let creativeNote;
    if (wantCreatives && rows.length) {
      const max = 50;
      const ids = [...new Set(rows.map(r => r.ad_id).filter(Boolean))].slice(0, max);
      try {
        const ads = await adsWithCreatives(c, ids);
        const vids = Object.values(ads).map(x => x && x.creative && (x.creative.video_id || ((x.creative.object_story_spec || {}).video_data || {}).video_id));
        const files = await videoFiles(c, vids);
        for (const r of rows) if (ads[r.ad_id]) r.creative = creativeLinks(ads[r.ad_id], files, a.detail === "full");
        creativeNote = LINK_NOTE + (rows.length > max ? ` Links added for the first ${max} distinct ads only.` : "");
      } catch (e) { creativeNote = `Creative links could not be loaded: ${String(e.message || e)}`; }
    }
    const attrs = [...new Set(raw.map(r => r.attribution_setting).filter(Boolean))];
    return {
      context: {
        account_id: info.account_id || acct.replace(/^act_/, ""), account_name: info.name, currency: info.currency, timezone: info.timezone_name,
        level, requested: tp.time_range ? { since: a.since, until: a.until } : { date_preset: tp.date_preset },
        date_start: raw.length ? raw.map(r => r.date_start).sort()[0] : null,
        date_stop: raw.length ? raw.map(r => r.date_stop).sort().slice(-1)[0] : null,
        sorted_by: sortBy ? `${sortBy} (highest first)` : "date", filter: a.name_contains || null, breakdown: a.breakdown || null,
        attribution_setting: attrs.length === 0 ? "not reported" : attrs.length === 1 ? attrs[0] : `mixed: ${attrs.join(", ")} — compare results only between rows with the same setting`,
      },
      returned: rows.length, limit, has_more: hasNext,
      ...(hasNext ? { next_cursor: makeCursor(c, a, after), note: `More rows exist. Call again with the same arguments plus next_cursor to get the next ${limit}. Sums across these rows are not account totals; use get_account_overview for totals.` } : {}),
      ...(c.tracking ? { tracking: trackingNote(c) + "tracked_result in each row as its result and cost per result." } : {}),
      ...(creativeNote ? { creative_links_note: creativeNote } : {}),
      rows,
    };
  }
  if (name === "list_ads") {
    const limit = Math.min(Math.max(parseInt(a.limit || 25, 10), 1), 500);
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
    const files = await videoFiles(c, ads.map(ad => ad.creative && (ad.creative.video_id || ((ad.creative.object_story_spec || {}).video_data || {}).video_id)));
    return {
      links_note: LINK_NOTE,
      ads: ads.map(ad => {
        const l = creativeLinks(ad, files, a.detail === "full");
        const row = { ad_id: ad.id, name: ad.name, status: ad.effective_status, created: ad.created_time, updated: ad.updated_time,
          campaign: ad.campaign && ad.campaign.name, adset: ad.adset && ad.adset.name, ...l };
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
    const info = await accountInfo(c);
    const tz = info.timezone_name || "Asia/Kolkata";
    const today = (() => { try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); } catch { return new Date().toISOString().slice(0, 10); } })();
    const since = a.since || `${today.slice(0, 8)}01`;
    const until = a.until || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error("since/until must be YYYY-MM-DD");
    if (since > until) throw new Error("since is after until");
    const off = ymd => { try { const n = (new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(new Date(ymd + "T12:00:00Z")).find(x => x.type === "timeZoneName") || {}).value || ""; const m = /GMT([+-]\d{2}):?(\d{2})?/.exec(n); return m ? `${m[1]}:${m[2] || "00"}` : "+00:00"; } catch { return "+00:00"; } };
    const nextDay = ymd => { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
    const start = Math.floor(new Date(`${since}T00:00:00${off(since)}`).getTime() / 1000);
    const end = Math.min(Math.floor(new Date(`${nextDay(until)}T00:00:00${off(nextDay(until))}`).getTime() / 1000) - 1, Math.floor(Date.now() / 1000));
    // Only this ad account's own pixels/datasets may be read.
    const own = await graphGet(c, `${acct}/adspixels`, { fields: "id,name", limit: 50 }, 200);
    let pixels = own;
    if (a.pixel_id) {
      const want = String(a.pixel_id).trim();
      if (!/^\d+$/.test(want)) throw new Error("pixel_id must be digits, from list_pixels.");
      pixels = own.filter(x => x.id === want);
      if (!pixels.length) throw new Error(`Pixel ${want} is not attached to the ${c.label} ad account. Use list_pixels to see this account's pixels.`);
    }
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
    const failed = out.filter(x => x.error).length;
    return { since, until, timezone: tz, pixels: out, complete: failed === 0,
      note: "Raw events received by each pixel/dataset (browser + Conversions API), including events not caused by ads." + (failed ? ` ${failed} pixel(s) could not be read, so totals are partial.` : "") };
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
        serverInfo: { name: `${c.key}-meta-ads`, version: "1.8.0" },
        instructions: `Read-only Meta Ads data for the ${c.label} ad account. For live/active ads use list_ads; for best/worst creatives use get_ad_performance at level=ad (rows include creative links). Never use web search or build Ads Library links from ad IDs.${c.idExample ? ` Ad names carry the creative ID (e.g. ${c.idExample}).` : ""}${c.tracking ? " " + trackingNote(c) + "tracked_result / tracked_results from the tools; ignore other conversion events unless the user asks for them by name." : ""}`,
      });
    }
    if (method === "ping") return rpcResult(id, {});
    if (method === "tools/list") return rpcResult(id, { tools: tools(c) });
    if (method === "tools/call") {
      try {
        const out = await callTool(c, params && params.name, (params && params.arguments) || {});
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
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

module.exports = { serve, client, tools, handleMessage, callTool, tidy, trackingFor, accountInfo, safeEqual, readBody, rpcResult, rpcError, PROTOCOL_VERSIONS };
