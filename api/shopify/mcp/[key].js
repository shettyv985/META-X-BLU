// Blusteak Shopify read-only MCP server.
// Endpoint: https://<project>.vercel.app/api/shopify/mcp/<MCP_PATH_KEY>
// Every Shopify call is a read query; there are no mutations anywhere in this file.
const { storeKeys, store, safeEqual, gql, isInstalled } = require("../../../lib/shopify");

const SERVER_INFO = { name: "blu-shopify", version: "1.1.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const STORE_PROP = { store: { type: "string", description: "Store key from list_stores, e.g. 'kendamil'." } };
const DATE_PROPS = {
  since: { type: "string", description: "YYYY-MM-DD (store time). Default: 30 days ago." },
  until: { type: "string", description: "YYYY-MM-DD inclusive. Default: today." },
};

const TOOLS = [
  { name: "list_stores", description: "Stores this connector can read, and whether each is installed.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  {
    name: "get_sales_summary",
    description: "Orders and sales for a period, using Shopify's own Analytics definitions (the same numbers as the store's Sales report): orders, gross sales, discounts, returns, net sales, shipping, taxes, total sales and average order value, plus sales by day and by sales channel, in the store's currency and time zone. Optional threshold = share of orders at or over an order subtotal (e.g. QAR 450 free delivery), and by_utm_source = orders by last-visit UTM source; those two come from reading individual orders and say how many orders they cover.",
    inputSchema: { type: "object", properties: { ...STORE_PROP, ...DATE_PROPS, threshold: { type: "number", description: "Order subtotal threshold to count, e.g. 450." }, include_utm_sources: { type: "boolean", description: "Split orders by last-visit UTM source. Default: on when the period has at most 2,500 orders." } }, required: ["store"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_product_sales",
    description: "Sales per product variant for a period, using Shopify Analytics definitions: net items sold, gross sales, discounts, returns, net sales, total sales and orders, best sellers (by total sales) first. Includes product/variant IDs and SKU.",
    inputSchema: { type: "object", properties: { ...STORE_PROP, ...DATE_PROPS, limit: { type: "integer", description: "Max rows, default 25 (best sellers first)." } }, required: ["store"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_products",
    description: "Products with status, variants, prices and stock on hand.",
    inputSchema: { type: "object", properties: { ...STORE_PROP, search: { type: "string", description: "Optional Shopify product search, e.g. 'title:*goat*' or 'status:active'." }, limit: { type: "integer", description: "Default 25, max 250. Use search to find specific products." } }, required: ["store"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "run_shopifyql",
    description: "Run a read-only ShopifyQL analytics query (the language behind Shopify's Analytics reports), e.g. \"FROM sales SHOW total_sales, orders GROUP BY day SINCE -30d\". Returns the table. A query Shopify cannot run returns an error, never an empty result.",
    inputSchema: { type: "object", properties: { ...STORE_PROP, query: { type: "string" } }, required: ["store", "query"] },
    annotations: { readOnlyHint: true },
  },
];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Shop currency and time zone (cached per instance).
const shopCache = {};
async function shopInfo(st) {
  if (shopCache[st.key] && shopCache[st.key].at > Date.now() - 6 * 3600 * 1000) return shopCache[st.key].v;
  const d = await gql(st, `{ shop { currencyCode ianaTimezone } }`, {});
  const v = { currency: d.shop.currencyCode, timezone: d.shop.ianaTimezone || "UTC" };
  shopCache[st.key] = { at: Date.now(), v };
  return v;
}

function todayIn(tz) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
  catch { return new Date().toISOString().slice(0, 10); }
}
function addDays(ymd, n) { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
// Offset like "+05:30" for a time zone at a given local date (handles DST).
function tzOffset(tz, ymd) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(new Date(ymd + "T12:00:00Z"));
    const name = (parts.find(p => p.type === "timeZoneName") || {}).value || "GMT";
    const m = /GMT([+-]\d{2}):?(\d{2})?/.exec(name);
    return m ? `${m[1]}:${m[2] || "00"}` : "+00:00";
  } catch { return "+00:00"; }
}

// since/until in the STORE's time zone. Invalid dates are rejected instead of silently replaced.
function dateRange(a, tz) {
  for (const k of ["since", "until"]) if (a[k] !== undefined && a[k] !== null && a[k] !== "" && !DAY_RE.test(String(a[k]))) throw new Error(`${k} must be YYYY-MM-DD`);
  const until = a.until || todayIn(tz);
  const since = a.since || addDays(until, -29);
  if (since > until) throw new Error("since is after until");
  return { since, until };
}

// Run ShopifyQL and return rows; Shopify parse errors become real errors (never an empty table).
async function sql(st, query) {
  const d = await gql(st, `query($q:String!){ shopifyqlQuery(query:$q){ tableData{ columns{ name dataType displayName } rows } parseErrors } }`, { q: query });
  const r = d.shopifyqlQuery || {};
  if (r.parseErrors && r.parseErrors.length) { const e = new Error(`ShopifyQL: ${r.parseErrors.join("; ")}`); e.parseErrors = r.parseErrors; throw e; }
  if (!r.tableData) throw new Error("ShopifyQL returned no table.");
  return { columns: r.tableData.columns || [], rows: r.tableData.rows || [] };
}
// Shopify is renaming "returns" to "sales_reversals"; use whichever this store/API version supports.
async function sqlWithReturns(st, build) {
  try { return await sql(st, build("returns")); }
  catch (e) {
    if (!/Column Not Found.*returns/i.test(String(e.message))) throw e;
    const res = await sql(st, build("sales_reversals"));
    res.rows = res.rows.map(r => { const o = { ...r, returns: r.sales_reversals }; delete o.sales_reversals; return o; });
    return res;
  }
}
const n = v => (v === null || v === undefined || v === "" ? null : Number(v));

const ORDERS_Q = `query($q:String!,$after:String){ orders(first:100, after:$after, query:$q, sortKey:CREATED_AT){
  pageInfo{ hasNextPage endCursor }
  nodes{ createdAt test cancelledAt sourceName
    customerJourneySummary{ lastVisit{ source utmParameters{ source } } }
    subtotalPriceSet{ shopMoney{ amount } }
    totalPriceSet{ shopMoney{ amount } }
  } } }`;

// Individual orders, only for the threshold and UTM-source extras. Reports exactly how far it got.
async function scanOrders(st, since, until, tz, max = 2500) {
  const q = `created_at:>='${since}T00:00:00${tzOffset(tz, since)}' created_at:<'${addDays(until, 1)}T00:00:00${tzOffset(tz, addDays(until, 1))}' -status:cancelled -test:true`;
  const out = [];
  let after = null, complete = false;
  while (true) {
    const d = await gql(st, ORDERS_Q, { q, after });
    out.push(...d.orders.nodes.filter(o => !o.test && !o.cancelledAt));
    if (!d.orders.pageInfo.hasNextPage) { complete = true; break; }
    if (out.length >= max) break;
    after = d.orders.pageInfo.endCursor;
  }
  return { orders: out, complete };
}

const money = x => Number((x && x.shopMoney && x.shopMoney.amount) || 0);

// locked = store key when the URL is /api/shopify/mcp/<store>/<key>: only that store can be read.
function lockedTools(st) {
  return TOOLS.filter(t => t.name !== "list_stores").map(t => {
    const props = { ...t.inputSchema.properties }; delete props.store;
    const req = (t.inputSchema.required || []).filter(r => r !== "store");
    const schema = { type: "object", properties: props }; if (req.length) schema.required = req;
    return { ...t, description: `${st.label}: ${t.description}`, inputSchema: schema };
  });
}

async function callTool(name, a = {}, locked) {
  if (locked) a = { ...a, store: locked };
  if (name === "list_stores") {
    const keys = locked ? [locked] : storeKeys();
    return { stores: await Promise.all(keys.map(async k => { const s = store(k); return { store: s.key, label: s.label, shop: s.shop, installed: await isInstalled(s) }; })) };
  }
  const st = store(a.store);
  if (name === "get_sales_summary") {
    const info = await shopInfo(st);
    const { since, until } = dateRange(a, info.timezone);
    const span = `SINCE ${since} UNTIL ${until}`;
    const [tot, days, chans] = await Promise.all([
      sqlWithReturns(st, ret => `FROM sales SHOW orders, gross_sales, discounts, ${ret}, net_sales, shipping_charges, taxes, total_sales, average_order_value ${span}`),
      sql(st, `FROM sales SHOW orders, net_sales, total_sales GROUP BY day ${span} ORDER BY day ASC LIMIT 400`),
      sql(st, `FROM sales SHOW orders, net_sales, total_sales GROUP BY sales_channel ${span} ORDER BY total_sales DESC LIMIT 100`),
    ]);
    const t = tot.rows[0] || {};
    const out = {
      store: st.label, since, until, currency: info.currency, timezone: info.timezone,
      source: "Shopify Analytics (ShopifyQL), same definitions as the store's Sales report",
      orders: n(t.orders) || 0,
      gross_sales: n(t.gross_sales) || 0, discounts: n(t.discounts) || 0, returns: n(t.returns) || 0,
      net_sales: n(t.net_sales) || 0, shipping: n(t.shipping_charges) || 0, taxes: n(t.taxes) || 0,
      total_sales: n(t.total_sales) || 0, average_order_value: n(t.average_order_value) || 0,
      definitions: "gross = product sales before discounts; discounts and returns are negative; net = gross + discounts + returns; total = net + shipping + taxes (+ duties/fees where applicable). Returns are counted on the day they happen.",
      by_day: days.rows.map(r => ({ day: r.day, orders: n(r.orders), net_sales: n(r.net_sales), total_sales: n(r.total_sales) })),
      by_sales_channel: chans.rows.map(r => ({ channel: r.sales_channel, orders: n(r.orders), net_sales: n(r.net_sales), total_sales: n(r.total_sales) })),
    };
    // Order-level extras (threshold share, last-visit UTM source). Skipped when not asked for
    // and the period is too big to read every order; always labelled with how many orders they cover.
    const wantThreshold = a.threshold !== undefined && a.threshold !== null && a.threshold !== "";
    const wantUtm = a.include_utm_sources !== false && (wantThreshold || out.orders <= 2500);
    if (wantThreshold || wantUtm) {
      const { orders, complete } = await scanOrders(st, since, until, info.timezone);
      const cover = { orders_read: orders.length, of_orders_in_period: out.orders, complete,
        note: complete ? "Covers every non-cancelled order placed in the period (by order date)." : `Only the first ${orders.length} orders of the period (oldest first) were read; shares below describe those orders only, not the whole period.` };
      if (wantThreshold) {
        const th = Number(a.threshold);
        const over = orders.filter(o => Number(o.subtotalPriceSet.shopMoney.amount) >= th).length;
        out.threshold = { value: th, basis: "order subtotal (after discounts, before shipping and tax)", orders_at_or_over: over, share_pct: orders.length ? Math.round(10000 * over / orders.length) / 100 : 0, coverage: cover };
      }
      if (wantUtm) {
        const m = new Map();
        for (const o of orders) {
          const v = o.customerJourneySummary && o.customerJourneySummary.lastVisit;
          const src = (v && v.utmParameters && v.utmParameters.source) || (v && v.source) || "unknown";
          const x = m.get(src) || { orders: 0, order_total: 0 }; x.orders++; x.order_total += Number(o.totalPriceSet.shopMoney.amount); m.set(src, x);
        }
        out.by_utm_source = { basis: "last-visit UTM source (or visit source) of each order; order_total = order value at the time of ordering", coverage: cover,
          rows: [...m.entries()].map(([source, x]) => ({ source, orders: x.orders, order_total: Math.round(x.order_total * 100) / 100 })).sort((p, q) => q.order_total - p.order_total) };
      }
    } else {
      out.by_utm_source_note = "UTM-source split skipped: more than 2,500 orders in this period. Ask with include_utm_sources:true for a partial split, or use run_shopifyql.";
    }
    return out;
  }
  if (name === "get_product_sales") {
    const info = await shopInfo(st);
    const { since, until } = dateRange(a, info.timezone);
    const limit = Math.min(Math.max(parseInt(a.limit || 25, 10), 1), 500);
    const res = await sqlWithReturns(st, ret => `FROM sales SHOW net_items_sold, gross_sales, discounts, ${ret}, net_sales, total_sales, orders GROUP BY product_id, product_title, product_variant_id, product_variant_title, product_variant_sku SINCE ${since} UNTIL ${until} ORDER BY total_sales DESC LIMIT ${limit}`);
    return {
      store: st.label, since, until, currency: info.currency, timezone: info.timezone,
      source: "Shopify Analytics (ShopifyQL)",
      definitions: "units = net items sold (after returns); revenue = net sales (after discounts and returns, before tax and shipping); total_sales includes tax.",
      products: res.rows.map(r => ({
        product: r.product_title, variant: r.product_variant_title, sku: r.product_variant_sku || null,
        product_id: r.product_id || null, variant_id: r.product_variant_id || null,
        units: n(r.net_items_sold), revenue: n(r.net_sales), gross_sales: n(r.gross_sales), discounts: n(r.discounts), returns: n(r.returns),
        net_sales: n(r.net_sales), total_sales: n(r.total_sales), orders: n(r.orders),
      })),
      shown: res.rows.length, limit,
    };
  }
  if (name === "list_products") {
    const limit = Math.min(Math.max(parseInt(a.limit || 25, 10), 1), 250);
    const d = await gql(st, `query($q:String,$n:Int!){ products(first:$n, query:$q){ nodes{ id title status productType vendor totalInventory
      variants(first:20){ nodes{ title sku price inventoryQuantity } } } } }`, { q: a.search || null, n: limit });
    return { store: st.label, products: d.products.nodes };
  }
  if (name === "run_shopifyql") {
    const query = String(a.query || "");
    if (!/^\s*FROM\s/i.test(query)) throw new Error("ShopifyQL queries start with FROM.");
    const res = await sql(st, query);
    return { store: st.label, result: { tableData: res, parseErrors: [] } };
  }
  throw new Error(`Unknown tool: ${name}`);
}

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const err = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMessage(m, locked) {
  const { id, method, params } = m || {};
  if (id === undefined || id === null) return null;
  const st = locked ? store(locked) : null;
  if (method === "initialize") {
    const v = params && params.protocolVersion;
    return ok(id, { protocolVersion: PROTOCOL_VERSIONS.includes(v) ? v : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false } },
      serverInfo: st ? { name: `${st.key}-shopify`, version: SERVER_INFO.version } : SERVER_INFO,
      instructions: st ? `Read-only Shopify data for ${st.label} (${st.shop}) only.` : "Read-only Shopify data for Blusteak's client stores. Call list_stores first, then pass store to the other tools." });
  }
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") return ok(id, { tools: st ? lockedTools(st) : TOOLS });
  if (method === "resources/list") return ok(id, { resources: [] });
  if (method === "prompts/list") return ok(id, { prompts: [] });
  if (method === "tools/call") {
    try {
      const out = await callTool(params && params.name, (params && params.arguments) || {}, locked);
      return ok(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
    } catch (e) { return ok(id, { content: [{ type: "text", text: String(e.message || e) }], isError: true }); }
  }
  return err(id, -32601, `Method not found: ${method}`);
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) return typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  const chunks = []; for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

async function serve(req, res, locked) {
  const expected = process.env.MCP_PATH_KEY;
  if (!expected || !safeEqual((req.query && req.query.key) || "", expected)) { res.statusCode = 404; return res.end("Not found"); }
  if (locked) {
    try { locked = store(locked).key; } catch { res.statusCode = 404; return res.end("Not found"); }
  }
  if (req.method === "DELETE") { res.statusCode = 200; return res.end(); }
  if (req.method !== "POST") { res.statusCode = 405; res.setHeader("Allow", "POST"); return res.end(); }
  let body;
  try { body = await readBody(req); } catch { res.statusCode = 400; return res.end(JSON.stringify(err(null, -32700, "Parse error"))); }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map(m => handleMessage(m, locked)))).filter(Boolean);
  if (!replies.length) { res.statusCode = 202; return res.end(); }
  res.statusCode = 200; res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(batch ? replies : replies[0]));
}

// All stores: /api/shopify/mcp/<MCP_PATH_KEY>
module.exports = function handler(req, res) { return serve(req, res, null); };
module.exports.serve = serve;
module.exports._internal = { handleMessage, callTool };
