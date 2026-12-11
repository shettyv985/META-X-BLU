// Shared Shopify helpers (read-only). One Dev Dashboard app per client store.
// Env vars per store, where <KEY> is a short upper-case name such as KENDAMIL:
//   SHOPIFY_<KEY>_SHOP           e.g. v8hm6m-gc.myshopify.com
//   SHOPIFY_<KEY>_CLIENT_ID      from the app's Settings in the Dev Dashboard
//   SHOPIFY_<KEY>_CLIENT_SECRET  from the app's Settings in the Dev Dashboard
//   SHOPIFY_<KEY>_TOKEN          shown once by /api/shopify/callback after install
//   SHOPIFY_<KEY>_LABEL          optional display name, e.g. "Kendamil Qatar"
//   SHOPIFY_<KEY>_VIA_RELAY      optional "1": send this store's API calls through SHOPIFY_RELAY_URL
//                                (fixed outbound IPs, for stores that require an IP allowlist)
// Shared:
//   MCP_PATH_KEY                 same secret as the Meta connector
//   SHOPIFY_API_VERSION          optional, default 2026-01
//   SHOPIFY_RELAY_URL            optional, e.g. https://blu-shopify-relay.onrender.com (see relay/)
const crypto = require("crypto");

const SCOPES = "read_orders,read_products,read_inventory,read_reports,read_analytics";

function apiVersion() { return process.env.SHOPIFY_API_VERSION || "2026-01"; }

function storeKeys() {
  return Object.keys(process.env)
    .map(k => (k.match(/^SHOPIFY_([A-Z0-9]+)_SHOP$/) || [])[1])
    .filter(Boolean)
    .map(k => k.toLowerCase());
}

function store(key) {
  const k = String(key || "").trim().toUpperCase();
  if (!/^[A-Z0-9]+$/.test(k)) throw new Error(`Unknown store "${key}". Use list_stores.`);
  const shop = (process.env[`SHOPIFY_${k}_SHOP`] || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!shop) throw new Error(`Unknown store "${key}". Use list_stores.`);
  if (!/^[a-z0-9-]+\.myshopify\.com$/.test(shop)) throw new Error(`SHOPIFY_${k}_SHOP must look like name.myshopify.com`);
  return {
    key: k.toLowerCase(), shop,
    label: process.env[`SHOPIFY_${k}_LABEL`] || shop,
    clientId: process.env[`SHOPIFY_${k}_CLIENT_ID`] || "",
    clientSecret: process.env[`SHOPIFY_${k}_CLIENT_SECRET`] || "",
    token: process.env[`SHOPIFY_${k}_TOKEN`] || "",
    viaRelay: process.env[`SHOPIFY_${k}_VIA_RELAY`] === "1",
    // Apps created on/after 1 Dec 2026 must use expiring offline tokens (1 h access + rotating 90-day refresh).
    // For those stores the tokens live in the key-value store, not in env vars.
    expiring: process.env[`SHOPIFY_${k}_EXPIRING`] === "1",
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function signState(storeKey, secret) {
  const payload = `${storeKey}.${Date.now()}.${crypto.randomBytes(8).toString("hex")}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function checkState(state, secret, maxAgeMs = 15 * 60 * 1000) {
  const parts = String(state || "").split(".");
  if (parts.length !== 4) return null;
  const [k, ts, nonce, sig] = parts;
  const good = crypto.createHmac("sha256", secret).update(`${k}.${ts}.${nonce}`).digest("hex");
  if (!safeEqual(sig, good)) return null;
  if (Date.now() - Number(ts) > maxAgeMs) return null;
  return k;
}

// Shopify signs the callback query string with the app's client secret.
function checkShopifyHmac(query, secret) {
  const { hmac, signature, ...rest } = query;
  if (!hmac) return false;
  const msg = Object.keys(rest).sort().map(k => `${k}=${Array.isArray(rest[k]) ? rest[k].join(",") : rest[k]}`).join("&");
  const good = crypto.createHmac("sha256", secret).update(msg).digest("hex");
  return safeEqual(hmac, good);
}

// POST to a store's Admin endpoint, directly or through the fixed-IP relay when the store needs it.
async function shopPost(st, path, headers, bodyText) {
  const url = `https://${st.shop}${path}`;
  if (!st.viaRelay) {
    const r = await fetch(url, { method: "POST", headers, body: bodyText });
    return { status: r.status, ok: r.ok, text: await r.text() };
  }
  const relay = (process.env.SHOPIFY_RELAY_URL || "").replace(/\/+$/, "");
  if (!relay) throw new Error(`SHOPIFY_RELAY_URL is not set (needed for ${st.label}).`);
  let r;
  for (let attempt = 0; attempt < 2; attempt++) {
    r = await fetch(`${relay}/forward`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, method: "POST", headers, body: bodyText }) });
    if (r.status !== 502 && r.status !== 503) break;
    await new Promise(ok => setTimeout(ok, 3000)); // relay waking up
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || typeof j.status !== "number") throw new Error(`Shopify relay error (${r.status}): ${j.error || "no response"}`);
  return { status: j.status, ok: j.status >= 200 && j.status < 300, text: j.body || "" };
}

// ---- Expiring offline tokens (stored in Upstash Redis / Vercel KV via its REST API) ----
function kvConf() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Token storage is not set up (KV_REST_API_URL / KV_REST_API_TOKEN missing in Vercel).");
  return { url: url.replace(/\/$/, ""), token };
}
async function kv(cmd) {
  const { url, token } = kvConf();
  const r = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Token storage error: ${j.error || r.status}`);
  return j.result;
}
const kvKey = st => `shopify:token:${st.key}`;
async function loadTokens(st) { const v = await kv(["GET", kvKey(st)]); return v ? JSON.parse(v) : null; }
async function saveTokens(st, body) {
  const now = Date.now();
  const rec = {
    access_token: body.access_token,
    expires_at: now + (Number(body.expires_in) || 3600) * 1000,
    refresh_token: body.refresh_token,
    refresh_expires_at: now + (Number(body.refresh_token_expires_in) || 7776000) * 1000,
    scope: body.scope, saved_at: new Date(now).toISOString(),
  };
  if (!rec.access_token || !rec.refresh_token) throw new Error("Shopify did not return an expiring token pair.");
  await kv(["SET", kvKey(st), JSON.stringify(rec)]);
  return rec;
}
async function refreshTokens(st, rec) {
  const form = new URLSearchParams({ client_id: st.clientId, client_secret: st.clientSecret, grant_type: "refresh_token", refresh_token: rec.refresh_token });
  const rr = await shopPost(st, "/admin/oauth/access_token", { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, form.toString());
  let body = {}; try { body = JSON.parse(rr.text); } catch {}
  if (!rr.ok || !body.access_token) throw new Error(`Shopify token refresh failed (${rr.status}): ${String(body.error_description || body.error || "").slice(0, 200)}. If this keeps failing, reinstall from the install link.`);
  return saveTokens(st, body);
}
const memTok = {};
// Returns a valid access token; refreshes it (with a short lock so parallel requests don't race) when < 5 min left.
async function accessToken(st) {
  if (!st.expiring) {
    if (!st.token) throw new Error(`Store ${st.label} is not installed yet (no SHOPIFY_${st.key.toUpperCase()}_TOKEN).`);
    return st.token;
  }
  const fresh = r => r && r.access_token && r.expires_at - 300000 > Date.now();
  if (fresh(memTok[st.key])) return memTok[st.key].access_token;
  let rec = await loadTokens(st);
  if (!rec) throw new Error(`Store ${st.label} is not installed yet. Open the install link once.`);
  if (fresh(rec)) { memTok[st.key] = rec; return rec.access_token; }
  if (rec.refresh_expires_at < Date.now()) throw new Error(`Store ${st.label}: the 90-day refresh token expired. Open the install link again.`);
  const lockKey = kvKey(st) + ":lock";
  const got = await kv(["SET", lockKey, "1", "NX", "PX", "20000"]);
  if (got !== "OK") {
    for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 500)); rec = await loadTokens(st); if (fresh(rec)) { memTok[st.key] = rec; return rec.access_token; } }
    throw new Error(`Store ${st.label}: token refresh is taking too long; try again.`);
  }
  try {
    rec = await loadTokens(st);
    if (!fresh(rec)) rec = await refreshTokens(st, rec);
    memTok[st.key] = rec;
    return rec.access_token;
  } finally { await kv(["DEL", lockKey]).catch(() => {}); }
}
async function isInstalled(st) {
  if (!st.expiring) return !!st.token;
  try { return !!(await loadTokens(st)); } catch { return false; }
}

async function gql(st, query, variables) {
  const token = await accessToken(st);
  const rr = await shopPost(st, `/admin/api/${apiVersion()}/graphql.json`,
    { "Content-Type": "application/json", "X-Shopify-Access-Token": token }, JSON.stringify({ query, variables }));
  const r = { ok: rr.ok, status: rr.status };
  let body = {}; try { body = JSON.parse(rr.text); } catch {}
  if (!r.ok) throw new Error(`Shopify ${r.status}: ${JSON.stringify(body.errors || body).slice(0, 300)}`);
  if (body.errors && body.errors.length) throw new Error(`Shopify: ${body.errors.map(e => e.message).join("; ")}`);
  return body.data;
}

module.exports = { SCOPES, apiVersion, storeKeys, store, safeEqual, signState, checkState, checkShopifyHmac, gql, shopPost, saveTokens, accessToken, isInstalled };
