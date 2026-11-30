// Tiny HTTPS relay for Shopify Admin API calls, so they leave from a fixed IP range
// (Shopify requires an IP allowlist for new custom-app installs on stores outside your organization).
// It forwards ONLY to the shops listed in ALLOWED_SHOPS and ONLY to /admin/ paths. It stores nothing
// and holds no secrets: every forwarded request must already carry that store's own Shopify credentials.
//
// Env: ALLOWED_SHOPS  comma-separated, e.g. "recode-studio.myshopify.com"
//      PORT           set by Render
const http = require("http");

const ALLOWED = new Set(String(process.env.ALLOWED_SHOPS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
const MAX_BODY = 1024 * 1024;

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && (req.url === "/" || req.url === "/health")) return send(res, 200, { ok: true });
    if (req.method !== "POST" || req.url !== "/forward") return send(res, 404, { error: "not found" });
    let size = 0; const chunks = [];
    for await (const ch of req) { size += ch.length; if (size > MAX_BODY) return send(res, 413, { error: "too large" }); chunks.push(ch); }
    let msg;
    try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: "bad json" }); }
    let u;
    try { u = new URL(String(msg.url || "")); } catch { return send(res, 400, { error: "bad url" }); }
    if (u.protocol !== "https:" || !ALLOWED.has(u.hostname.toLowerCase()) || !u.pathname.startsWith("/admin/")) return send(res, 403, { error: "destination not allowed" });
    const method = msg.method === "GET" ? "GET" : "POST";
    const headers = {};
    for (const k of ["content-type", "accept", "x-shopify-access-token"]) {
      const v = msg.headers && (msg.headers[k] || msg.headers[k.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())]);
      if (v) headers[k] = String(v);
    }
    const r = await fetch(u, { method, headers, body: method === "POST" ? String(msg.body || "") : undefined, redirect: "manual" });
    const text = await r.text();
    return send(res, 200, { status: r.status, body: text });
  } catch (e) {
    return send(res, 502, { error: "relay error" });
  }
});

server.listen(process.env.PORT || 10000, () => console.log("relay up"));
