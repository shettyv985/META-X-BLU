# Kendamil Qatar – Meta Ads connector for Claude (read-only)

A tiny server that lets Claude read the Kendamil Qatar ad results from Meta. It can only READ. It cannot create, edit, pause or spend anything. No packages to install.

Tools Claude gets:
- get_account_overview: account name, currency and totals for a period
- get_ad_performance: spend, impressions, reach, clicks, link clicks, CTR, CPC, CPM, add to cart, purchases, purchase value and ROAS, per ad / ad set / campaign, by day or by age, gender, platform, placement, region or device; filter by name (e.g. "KQ-016")
- list_ads: every ad with its status, headline, primary text and image

## 1. Make the Meta token (Meta Business Settings)
1. business.facebook.com → Business Settings → Users → System users → Add (name: claude-reader, role: Employee).
2. Click it → Assign assets → Ad accounts → Kendamil Qatar → turn on only "View performance".
3. Generate new token → choose your Meta app → tick ONLY `ads_read` → Generate. Copy it (it is shown once).
4. Note the ad account ID (Ads Manager URL shows `act=1234567890`).

## 2. Put the code on GitHub
1. github.com/new → name `kendamil-meta-ads-mcp` → Private → Create repository.
2. On the empty repo page click "uploading an existing file", drag in the CONTENTS of this folder (`api` folder, `package.json`, `README.md`), then Commit changes.
   (The file must end up at `api/mcp/[key].js`, brackets included.)

## 3. Deploy on Vercel
1. vercel.com → Add New → Project → Import `kendamil-meta-ads-mcp`. Framework preset: Other. No build settings needed.
2. Before clicking Deploy, open Environment Variables and add:
   - `META_ACCESS_TOKEN` = the token from step 1
   - `META_AD_ACCOUNT_ID` = act_1234567890 (your account ID)
   - `MCP_PATH_KEY` = a long random secret, e.g. from https://www.uuidgenerator.net (use 2 joined together). Anyone with the full URL can read ad results, so keep it private.
   - (optional) `META_API_VERSION` = v23.0 (or the current Graph API version)
3. Deploy. Your connector URL is:
   `https://<your-project>.vercel.app/api/mcp/<MCP_PATH_KEY>`

## 4. Add it to Claude
claude.ai → Settings → Connectors → Add custom connector → Name: "Kendamil Meta Ads" → URL: the URL above → Add. (On a Team plan an organization owner may need to do this.) Leave OAuth fields empty.

Then tell Claude "connector added". Claude will test it and add it to the daily Kendamil scheduled task.

## 5. More clients (Halwa Haweli, Mother's Foods, …) — same project, no new deploy
All Meta logic lives in `lib/meta.js`. Each client is one set of Vercel env vars plus its own connector URL.
1. Meta Business Settings → System users → `claude-reader` → Assign assets → the client's ad account → "View performance" only.
   (If the ad account is in the client's own Business Manager, they first add Blusteak as a partner on it.) The same token then reads it.
2. Vercel env vars (key = short upper-case client name, e.g. HALWA), then redeploy:
   - `META_HALWA_AD_ACCOUNT_ID` = act_…
   - `META_HALWA_LABEL` = Halwa Haweli (optional)
   - `META_HALWA_ID_EXAMPLE` = HH-012 (optional; the creative ID used in ad names)
3. Connector URL: `https://<project>.vercel.app/api/meta/halwa/<MCP_PATH_KEY>` → add in Claude as "Halwa Meta Ads".

Kendamil works on both `/api/mcp/<MCP_PATH_KEY>` (the original URL) and `/api/meta/kendamil/<MCP_PATH_KEY>`, using the original `META_AD_ACCOUNT_ID`.
In ChatGPT: Settings → Apps/Connectors → Create → paste the same URL, Authentication "No authentication" (the secret key in the URL is the protection).

## Notes
- If you rotate the token, update `META_ACCESS_TOKEN` in Vercel and redeploy.
- To revoke access at any time: delete the system user token in Meta, or delete the Vercel project.
- Name every Meta ad with its KQ ID first, e.g. `KQ-016 · EN · Range · Proof`, so results match the creative plan.

---

# Shopify connector (read-only, one app per client store)

Endpoint for Claude: `https://<project>.vercel.app/api/shopify/mcp/<MCP_PATH_KEY>` (same key as Meta).
Tools: list_stores, get_sales_summary (orders, sales, AOV, share over a threshold such as QAR 450, by day and by traffic source), get_product_sales, list_products (prices and stock), run_shopifyql. No write actions exist in the code.

Shopify has not allowed new store-admin "custom apps" since 1 Jan 2026, and client stores sit in the client's own Shopify organisation, so each client store gets its own app in Blusteak's Dev Dashboard, installed once with OAuth. The install gives an offline token that lasts until the app is uninstalled.

## Per store (example: Kendamil, key KENDAMIL)
1. Dev Dashboard (Blusteak) → Create app "Blu Reports – Kendamil (read-only)".
   - Version: App URL `https://shopify.dev/apps/default-app-home`, embedded off;
     scopes `read_orders,read_products,read_inventory,read_reports,read_analytics`;
     redirect URL `https://<project>.vercel.app/api/shopify/callback`. Release it.
   - Distribution: Custom distribution → the store's myshopify domain.
2. Vercel env vars, then redeploy:
   - `SHOPIFY_KENDAMIL_SHOP` = v8hm6m-gc.myshopify.com
   - `SHOPIFY_KENDAMIL_CLIENT_ID` and `SHOPIFY_KENDAMIL_CLIENT_SECRET` (app → Settings)
   - `SHOPIFY_KENDAMIL_LABEL` = Kendamil Qatar (optional)
3. Open `https://<project>.vercel.app/api/shopify/install?store=kendamil&key=<MCP_PATH_KEY>` while logged in to the store admin → approve the read-only access.
4. The callback page shows the token once → add it as `SHOPIFY_KENDAMIL_TOKEN` in Vercel → redeploy. Close the page.
5. claude.ai → Settings → Connectors → Add custom connector → "Blu Shopify" → the endpoint URL above.

Next store: same steps with a new key, e.g. HALWA or MOTHERS.

One-store connector (can only read that store, e.g. for a client's own daily task):
`https://<project>.vercel.app/api/shopify/store/<store>/<MCP_PATH_KEY>`, e.g. `/api/shopify/store/halwa/<key>`.
Its tools have no `store` argument and list_stores shows only that store. The all-stores URL above is unchanged.
Revoke: uninstall the app from the store admin (Settings → Apps).


## Google Analytics 4 (read-only)

URL: `https://blu-x-data.vercel.app/api/ga/<client>/<MCP_PATH_KEY>`

Shared env: `GA_SA_KEY_JSON` = the JSON key of service account `blu-ga-reader@blu-x-data.iam.gserviceaccount.com` (Google Cloud project `blu-x-data`, owned by analytics@blusteak.com).

Per client: `GA_<KEY>_PROPERTY_ID` (numeric GA4 property ID) and optional `GA_<KEY>_LABEL`.

To add a client: in GA4 → Admin → Property access management, add the service account email as **Viewer**, then add the two env vars and redeploy.

Tools: get_overview, get_breakdown (channel, source_medium, campaign, page, landing_page, country, city, device, new_vs_returning, event, product, date), get_realtime, run_report.

## Results by campaign type (Manorama)
`TRACKING` in `lib/meta.js` sets which event counts as the result for a client's campaign types, matched on the campaign name:
- E-paper: custom conversion "Mkart e-paper" (`1180979471556606`)
- App install / app promotion: Mobile app install
- Techspectations: Website purchase

Each `get_ad_performance` row gets `tracked_result`, and `get_account_overview` gets `tracked_results`. Other custom conversions show only with `detail=full`. Clients without a `TRACKING` entry are unchanged.
