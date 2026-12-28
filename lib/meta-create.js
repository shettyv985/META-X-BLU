// Ad creation tools for the Meta ADMIN connector (opt-in per client).
//
// Switched on when META_<KEY>_ADMIN_CREATE=1, or for clients in META_ADMIN_CLIENTS (unless =0).
// Adds three tools:
//   list_identities  Facebook Pages / Instagram accounts this account can run ads as
//   upload_media     upload an image or video from a link (Google Drive, Dropbox, any public URL)
//   create_ad        make a new ad inside an existing ad set (copying page, Instagram, link,
//                    button and lead form from a "template" ad if given), PAUSED unless go_live
//
// Safety:
// - The ad set must belong to this client's ad account (checked first).
// - New ads are created PAUSED unless go_live: true is passed (the assistant must show the user
//   a summary and get a clear yes first).
// - No deleting, no new campaigns / ad sets, no billing.
// - Every creation is written to the Vercel log as an [meta-admin] line.

const API = () => `https://graph.facebook.com/${process.env.META_API_VERSION || "v23.0"}`;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

const CTAS = ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "BOOK_TRAVEL", "BOOK_NOW", "CONTACT_US", "GET_QUOTE", "APPLY_NOW",
  "DOWNLOAD", "ORDER_NOW", "SUBSCRIBE", "GET_OFFER", "SEE_MORE", "WATCH_MORE", "CALL_NOW", "MESSAGE_PAGE",
  "WHATSAPP_MESSAGE", "SEND_UPDATES", "GET_DIRECTIONS", "BUY_NOW", "INQUIRE_NOW", "REQUEST_TIME", "SHOP_ON_RETAILER", "NO_BUTTON"];

function createEnabled(c) {
  const flag = process.env[`META_${c.key.toUpperCase()}_ADMIN_CREATE`];
  if (flag === "0") return false;
  if (flag === "1") return true;
  // Master-admin clients can create ads unless switched off with META_<KEY>_ADMIN_CREATE=0.
  return String(process.env.META_ADMIN_CLIENTS || "").toLowerCase().split(/[\s,]+/).includes(c.key);
}

async function gget(c, path, params = {}) {
  const u = new URL(`${API()}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
  u.searchParams.set("access_token", c.writeToken);
  const b = await (await fetch(u)).json().catch(() => ({}));
  if (b.error) throw new Error(`Meta API: ${b.error.error_user_msg || b.error.message} (code ${b.error.code})`);
  return b;
}

async function gpost(c, path, params, opts = {}) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
  if (opts.validateOnly) body.set("execution_options", JSON.stringify(["validate_only"]));
  body.set("access_token", c.writeToken);
  const r = await fetch(`${API()}/${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const b = await r.json().catch(() => ({}));
  if (b.error) {
    const e = b.error;
    const err = new Error(`Meta API refused it: ${e.error_user_title ? e.error_user_title + " – " : ""}${e.error_user_msg || e.message} (code ${e.code}${e.error_subcode ? "/" + e.error_subcode : ""})`);
    err.meta = e;
    if (e.code === 17 || e.code === 80004 || e.code === 613 || e.error_subcode === 2446079) err.rateLimited = true;
    throw err;
  }
  return b;
}

// Turn share links into direct-download links.
function directUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { throw new Error("media_url must be a full link starting with https://"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("media_url must be an http(s) link.");
  if (u.hostname === "drive.google.com") {
    const m = u.pathname.match(/\/file\/d\/([^/]+)/) || [null, u.searchParams.get("id")];
    if (m[1]) return `https://drive.usercontent.google.com/download?id=${m[1]}&export=download&confirm=t`;
  }
  if (/(^|\.)dropbox\.com$/.test(u.hostname)) { u.searchParams.delete("dl"); u.searchParams.set("raw", "1"); return u.toString(); }
  return u.toString();
}

function looksLikeVideo(url, contentType) {
  if (contentType && /^video\//i.test(contentType)) return true;
  if (contentType && /^image\//i.test(contentType)) return false;
  return /\.(mp4|mov|m4v|avi|webm|mkv)(\?|$)/i.test(url);
}

async function uploadMedia(c, a) {
  const url = directUrl(a.media_url);
  let kind = a.media_type;
  let resp, ctype = "";
  if (kind !== "video") {
    resp = await fetch(url, { redirect: "follow" });
    if (!resp.ok) throw new Error(`Couldn't download the file (HTTP ${resp.status}). Make sure the link is public ("Anyone with the link").`);
    ctype = resp.headers.get("content-type") || "";
    if (/text\/html/i.test(ctype)) throw new Error("That link opens a web page, not the file. For Google Drive, set sharing to \"Anyone with the link\" and use the file's share link.");
    if (!kind) kind = looksLikeVideo(url, ctype) ? "video" : "image";
  }
  if (kind === "image") {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) throw new Error("Image is over 30 MB; Meta won't accept it.");
    const out = await gpost(c, `${c.acct}/adimages`, { bytes: buf.toString("base64"), name: a.name || "upload" });
    const img = Object.values(out.images || {})[0] || {};
    if (!img.hash) throw new Error("Meta didn't return an image hash.");
    return { media_type: "image", image_hash: img.hash, image_url: img.url, note: "Pass image_hash to create_ad." };
  }
  // Video: Meta downloads it itself.
  try { if (resp && resp.body) resp.body.cancel(); } catch {}
  const v = await gpost(c, `${c.acct}/advideos`, { file_url: url, name: a.name || "upload" });
  const status = await waitVideo(c, v.id, 50000);
  return { media_type: "video", video_id: v.id, processing: status, note: status === "ready" ? "Pass video_id to create_ad." : "Meta is still processing the video; create_ad will wait for it, or try again in a minute." };
}

async function waitVideo(c, id, ms) {
  const end = Date.now() + ms;
  while (true) {
    const s = await gget(c, id, { fields: "status" });
    const st = s.status && s.status.video_status;
    if (st === "ready") return "ready";
    if (st === "error") throw new Error("Meta couldn't process this video (bad file or format).");
    if (Date.now() > end) return st || "processing";
    await new Promise(r => setTimeout(r, 4000));
  }
}

async function videoThumb(c, id) {
  try {
    const t = await gget(c, `${id}/thumbnails`, { fields: "uri,is_preferred" });
    const list = t.data || [];
    return ((list.find(x => x.is_preferred) || list[0]) || {}).uri;
  } catch { return undefined; }
}

async function listIdentities(c) {
  const out = { pages: [], instagram_accounts: [] };
  try {
    const p = await gget(c, `${c.acct}/promote_pages`, { fields: "id,name", limit: "100" });
    out.pages = (p.data || []).map(x => ({ page_id: x.id, name: x.name }));
  } catch (e) { out.pages_error = e.message; }
  try {
    const ig = await gget(c, `${c.acct}/instagram_accounts`, { fields: "id,username", limit: "100" });
    out.instagram_accounts = (ig.data || []).map(x => ({ instagram_user_id: x.id, username: x.username }));
  } catch (e) { out.instagram_error = e.message; }
  // Pages used by recent ads, with their Instagram account and lead form (handy defaults).
  try {
    const ads = await gget(c, `${c.acct}/ads`, { fields: "id,name,creative{object_story_spec}", limit: "25" });
    const seen = {};
    for (const ad of ads.data || []) {
      const s = (ad.creative && ad.creative.object_story_spec) || {};
      const d = s.link_data || s.video_data || {};
      const form = d.call_to_action && d.call_to_action.value && d.call_to_action.value.lead_gen_form_id;
      const k = `${s.page_id}|${s.instagram_user_id || s.instagram_actor_id || ""}|${form || ""}`;
      if (!s.page_id || seen[k]) continue;
      seen[k] = 1;
      (out.used_in_recent_ads = out.used_in_recent_ads || []).push({ example_ad_id: ad.id, example_ad: ad.name, page_id: s.page_id, instagram_user_id: s.instagram_user_id || s.instagram_actor_id, lead_gen_form_id: form });
    }
  } catch {}
  out.note = "Easiest: pass template_ad_id (an existing ad) to create_ad and it reuses that ad's page, Instagram account, link, button and lead form.";
  return out;
}

async function templateSpec(c, adId) {
  const ad = await gget(c, adId, { fields: "id,name,account_id,adset_id,tracking_specs,creative{object_story_spec,asset_feed_spec,url_tags}" });
  if (String(ad.account_id) !== c.acct.replace(/^act_/, "")) throw new Error(`template_ad_id ${adId} isn't in the ${c.label} ad account.`);
  const cr = ad.creative || {};
  const s = cr.object_story_spec || {};
  const d = s.link_data || s.video_data || {};
  const cta = d.call_to_action || {};
  let link = (cta.value && cta.value.link) || d.link;
  let headline = d.name || d.title, text = d.message, description = d.description || d.link_description;
  const af = cr.asset_feed_spec;
  if (af) {
    link = link || (af.link_urls && af.link_urls[0] && af.link_urls[0].website_url);
    headline = headline || (af.titles && af.titles[0] && af.titles[0].text);
    text = text || (af.bodies && af.bodies[0] && af.bodies[0].text);
    description = description || (af.descriptions && af.descriptions[0] && af.descriptions[0].text);
  }
  return {
    from_ad: { id: ad.id, name: ad.name, adset_id: ad.adset_id },
    page_id: s.page_id,
    instagram_user_id: s.instagram_user_id || s.instagram_actor_id,
    link, headline, text, description,
    cta_type: cta.type || (af && af.call_to_action_types && af.call_to_action_types[0]),
    lead_gen_form_id: cta.value && cta.value.lead_gen_form_id,
    app_destination: cta.value && cta.value.app_destination,
    url_tags: cr.url_tags,
    tracking_specs: ad.tracking_specs,
  };
}


// Every Meta AI / Advantage+ creative feature we know of, forced OFF on every ad we create
// (no related media, enhancements, music, text variations, overlays, catalog items...).
// Meta adds and retires these names over time: any name Meta rejects is dropped and the
// creative is retried, so the rest still get switched off.
const AI_FEATURES = [
  // Meta's accepted creative_features_spec keys (Graph API v23, Dec 2026) – all switched OFF.
  "image_animation", "ig_video_native_subtitle", "product_browsing", "product_metadata_automation",
  "profile_card", "standard_enhancements_catalog", "text_overlay_translation",
];
// If Meta's error lists the keys it accepts ("must be one of {...}"), we switch off exactly those.
let ACCEPTED_FROM_META = null;
function acceptedList(err) {
  const m = (JSON.stringify(err.meta || {}) + " " + err.message).match(/must be one of \{([^}]+)\}/i);
  return m ? m[1].split(",").map(x => x.trim().toLowerCase()).filter(Boolean) : null;
}

// Names Meta has told us it doesn't accept (kept while this server instance is warm,
// so later ads don't waste requests re-learning them).
const REJECTED_FEATURES = new Set(["standard_enhancements", "advantage_plus_creative"]);

function featureSpec(list) {
  const spec = {};
  for (const f of list) spec[f] = { enroll_status: "OPT_OUT" };
  return { creative_features_spec: spec };
}

// Which of our feature names does a Meta error point at? Looks at every text in the error
// (message, user message, title, error_data), ignoring case and spaces vs underscores.
function featuresNamed(err, list) {
  const raw = JSON.stringify(err.meta || {}) + " " + err.message;
  const norm = raw.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return list.filter(f => norm.includes(f));
}

function looksLikeFeatureError(err) {
  const m = err.meta || {};
  const t = (JSON.stringify(m) + err.message).toLowerCase();
  return m.error_subcode === 3858504 || /enhancement|creative_features|creative feature|degrees_of_freedom/.test(t);
}

// Find the names Meta won't take by asking it to validate halves of the list (validate-only
// requests create nothing). Capped so it can't burn the rate limit: parts it couldn't check
// in time are left out (reported as unverified) rather than blocking the ad.
async function findRejected(c, base, list, budget) {
  const bad = [], unverified = [];
  async function check(part) {
    if (!part.length) return;
    if (budget.left <= 0) { unverified.push(...part); return; }
    budget.left--;
    try { await gpost(c, `${c.acct}/adcreatives`, { ...base, degrees_of_freedom_spec: featureSpec(part) }, { validateOnly: true }); }
    catch (e) {
      if (e.rateLimited) throw e;
      if (part.length === 1) { bad.push(part[0]); return; }
      const named = featuresNamed(e, part);
      if (named.length) { bad.push(...named); return check(part.filter(f => !named.includes(f))); }
      const mid = Math.ceil(part.length / 2);
      await check(part.slice(0, mid)); await check(part.slice(mid));
    }
  }
  await check(list);
  return { bad, unverified };
}

async function postCreativeAiOff(c, params, opts = {}) {
  let feats = (ACCEPTED_FROM_META || AI_FEATURES).filter(f => !REJECTED_FEATURES.has(f));
  const dropped = [...REJECTED_FEATURES].filter(f => AI_FEATURES.includes(f));
  const budget = { left: 12 };
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const out = await gpost(c, `${c.acct}/adcreatives`, { ...params, degrees_of_freedom_spec: featureSpec(feats) }, opts);
      return { id: out.id, validated: !!opts.validateOnly, ai_features_off: feats, not_supported_by_meta: dropped };
    } catch (e) {
      lastErr = e;
      if (e.rateLimited) throw new Error("Meta's request limit for this ad account was reached. Wait about 15–60 minutes and try again; nothing was created.");
      const accepted = acceptedList(e);
      if (accepted) { ACCEPTED_FROM_META = accepted; feats = accepted.filter(f => !REJECTED_FEATURES.has(f)); continue; }
      let bad = featuresNamed(e, feats), unverified = [];
      if (!bad.length && looksLikeFeatureError(e)) ({ bad, unverified } = await findRejected(c, params, feats, budget));
      if (!bad.length && !unverified.length) throw e;
      bad.forEach(f => REJECTED_FEATURES.add(f));
      feats = feats.filter(f => !bad.includes(f) && !unverified.includes(f));
      dropped.push(...bad, ...unverified);
    }
  }
  throw new Error(`Couldn't create the creative with AI features switched off. Nothing was created. Meta said: ${lastErr ? lastErr.message + " " + JSON.stringify(lastErr.meta && (lastErr.meta.error_data || lastErr.meta.error_user_msg) || "") : "?"} | left out so far: ${dropped.join(", ")}`);
}

function trackingSpecs(a) {
  const specs = [];
  const ds = String(a.website_dataset_id || "").trim();
  if (ds && ds.toLowerCase() !== "none") {
    if (!/^\d+$/.test(ds)) throw new Error("website_dataset_id must be a dataset/pixel ID (digits) from ad_setup_options, or \"none\".");
    specs.push({ "action.type": ["offsite_conversion"], fb_pixel: [ds] });
  }
  if (a.app_id && String(a.app_id).trim().toLowerCase() !== "none") {
    if (!/^\d+$/.test(String(a.app_id).trim())) throw new Error("app_id must be the app's ID (digits) from ad_setup_options, or \"none\".");
    specs.push({ "action.type": ["app_custom_event"], application: [String(a.app_id).trim()] });
    specs.push({ "action.type": ["mobile_app_install"], application: [String(a.app_id).trim()] });
  }
  if (a.offline_dataset_id) {
    if (!/^\d+$/.test(String(a.offline_dataset_id))) throw new Error("offline_dataset_id must be digits.");
    specs.push({ "action.type": ["offline_conversion"], dataset: [String(a.offline_dataset_id)] });
  }
  return specs;
}

async function adSetupOptions(c, a, owned) {
  const out = {};
  if (a.adset_id) {
    const set = await owned(c, a.adset_id);
    const d = await gget(c, set.id, { fields: "name,optimization_goal,promoted_object,destination_type" }).catch(() => ({}));
    out.adset = { id: set.id, name: d.name || set.name, optimization_goal: d.optimization_goal, conversion_event: d.promoted_object && d.promoted_object.custom_event_type, dataset_used_by_adset: d.promoted_object && (d.promoted_object.pixel_id || d.promoted_object.dataset_id), app_used_by_adset: d.promoted_object && d.promoted_object.application_id, destination_type: d.destination_type };
  }
  try {
    const px = await gget(c, `${c.acct}/adspixels`, { fields: "id,name,last_fired_time", limit: "50" });
    out.website_datasets = (px.data || []).map(x => ({ id: x.id, name: x.name, last_event: x.last_fired_time }));
  } catch (e) { out.website_datasets_error = e.message; }
  let templateApps = [];
  if (a.template_ad_id) {
    const t = await templateSpec(c, a.template_ad_id);
    out.template_ad = { id: t.from_ad.id, name: t.from_ad.name, url_tags: t.url_tags || "(none)", tracking_specs: t.tracking_specs || [] };
    templateApps = (t.tracking_specs || []).flatMap(x => x.application || []).map(String);
    const tPixels = (t.tracking_specs || []).flatMap(x => x.fb_pixel || []).map(String);
    out.template_ad.website_dataset = tPixels[0] || "none";
    out.template_ad.app_events_app = templateApps[0] || "none";
  }
  // Apps for "App events" tracking.
  const appIds = new Set(templateApps);
  if (out.adset && out.adset.app_used_by_adset) appIds.add(String(out.adset.app_used_by_adset));
  try {
    const ap = await gget(c, `${c.acct}/advertisable_applications`, { fields: "id,name", limit: "50" });
    for (const x of ap.data || []) appIds.add(String(x.id));
  } catch {}
  // Our own reporting apps are never a client's app: leave them out.
  const internal = new Set(String(process.env.META_INTERNAL_APP_IDS || "1862522411958637,2340030873453068,1888685542473684,2249748932621550,30055344274061958").split(/[\s,]+/));
  out.app_events_apps = [];
  for (const id of appIds) {
    if (internal.has(id)) continue;
    let name;
    try { name = (await gget(c, id, { fields: "name" })).name; } catch {}
    out.app_events_apps.push({ id, name: name || "(name not visible)", used_by_template: templateApps.includes(id) });
  }
  out.ask_the_user = "Before create_ad, ask (one question at a time): 1) Website events – which dataset/pixel (offer website_datasets; suggest the template's) or none; 2) App events – which app (offer app_events_apps; suggest the client's own app / the template's) or none; 3) UTM parameters (url_tags), suggesting the template's. Never pick for them.";
  return out;
}

async function createAd(c, a, owned) {
  if (!a.adset_id) throw new Error("adset_id is required (find it with list_structure).");
  const set = await owned(c, a.adset_id);
  if (set.type !== "adset") throw new Error(`${a.adset_id} is a ${set.type}, not an ad set. Use list_structure to get the ad set ID.`);
  const name = String(a.name || "").trim();
  if (!name) throw new Error("name is required.");
  if (a.website_dataset_id === undefined || a.website_dataset_id === null || String(a.website_dataset_id).trim() === "") {
    throw new Error("Tracking not chosen. Call ad_setup_options, then ASK the user which website dataset/pixel to track (or \"none\") and pass it as website_dataset_id. Don't choose it yourself.");
  }
  if (a.url_tags === undefined || a.url_tags === null || String(a.url_tags).trim() === "") {
    throw new Error("UTM parameters not chosen. ASK the user which UTM parameters to use (suggest the template ad's from ad_setup_options) and pass them as url_tags, or \"none\". Don't choose them yourself.");
  }
  if (a.app_id === undefined || a.app_id === null || String(a.app_id).trim() === "") {
    throw new Error("App events tracking not chosen. Call ad_setup_options and ASK the user which app to tick under Tracking → App events (suggest the client's own app, e.g. the template's), or \"none\". Pass it as app_id. Don't choose it yourself.");
  }
  const urlTags = String(a.url_tags).trim().toLowerCase() === "none" ? undefined : String(a.url_tags).trim().replace(/^\?/, "");
  const tracking = trackingSpecs(a);

  const t = a.template_ad_id ? await templateSpec(c, a.template_ad_id) : {};
  const page_id = a.page_id || t.page_id;
  if (!page_id) throw new Error("page_id is required (use list_identities), or pass template_ad_id to copy it from an existing ad.");
  const instagram_user_id = a.instagram_user_id || t.instagram_user_id;
  const text = a.primary_text ?? t.text;
  const headline = a.headline ?? t.headline;
  const description = a.description ?? t.description;
  const link = a.link || t.link;
  const ctaType = String(a.call_to_action || t.cta_type || "LEARN_MORE").toUpperCase();
  if (!CTAS.includes(ctaType)) throw new Error(`call_to_action must be one of: ${CTAS.join(", ")}`);
  const form = a.lead_gen_form_id || t.lead_gen_form_id;

  const isCarousel = Array.isArray(a.cards) && a.cards.length > 0;
  if (isCarousel && (a.cards.length < 2 || a.cards.length > 10)) throw new Error("A carousel needs 2 to 10 cards.");

  // Media: upload from a link if needed.
  let image_hash = a.image_hash, video_id = a.video_id, uploaded;
  if (!isCarousel && !image_hash && !video_id) {
    if (!a.media_url) throw new Error("Give media_url (a public link to the image/video), or image_hash / video_id from upload_media.");
    uploaded = await uploadMedia(c, { media_url: a.media_url, media_type: a.media_type, name });
    image_hash = uploaded.image_hash; video_id = uploaded.video_id;
  }
  if (!link && !form && ctaType !== "MESSAGE_PAGE" && ctaType !== "WHATSAPP_MESSAGE" && ctaType !== "CALL_NOW") {
    throw new Error("link is required (the website the ad opens), unless the ad uses a lead form or a message button. Or pass template_ad_id to copy it.");
  }

  const ctaValue = {};
  if (link) ctaValue.link = link;
  if (form) ctaValue.lead_gen_form_id = form;
  if (t.app_destination && (ctaType === "WHATSAPP_MESSAGE" || ctaType === "MESSAGE_PAGE")) ctaValue.app_destination = t.app_destination;
  const cta = ctaType === "NO_BUTTON" ? undefined : { type: ctaType, value: Object.keys(ctaValue).length ? ctaValue : undefined };

  const spec = { page_id };
  if (instagram_user_id) spec.instagram_user_id = instagram_user_id;
  let cardsUsed;
  if (isCarousel) {
    // Each card: its own image/video, headline, description and link (defaults: the ad's link).
    const children = [];
    cardsUsed = [];
    for (let i = 0; i < a.cards.length; i++) {
      const k = a.cards[i] || {};
      let ih = k.image_hash, vid = k.video_id;
      if (!ih && !vid) {
        if (!k.media_url) throw new Error(`Card ${i + 1}: give media_url (public link) or image_hash / video_id.`);
        const up = await uploadMedia(c, { media_url: k.media_url, media_type: k.media_type, name: `${name} – card ${i + 1}` });
        ih = up.image_hash; vid = up.video_id;
      }
      const cardLink = k.link || link || (form ? "http://fb.me/" : undefined);
      if (!cardLink) throw new Error(`Card ${i + 1}: link is required (or give the ad's link).`);
      const child = { link: cardLink, name: k.headline, description: k.description };
      if (vid) {
        const st = await waitVideo(c, vid, 60000);
        if (st !== "ready") throw new Error(`Card ${i + 1}: video ${vid} is still processing at Meta (${st}). Try again in a minute.`);
        child.video_id = vid;
        child.picture = k.thumbnail_url || await videoThumb(c, vid);
      } else child.image_hash = ih;
      if (cta) child.call_to_action = { type: cta.type, value: { ...(cta.value || {}), ...(k.link ? { link: k.link } : {}) } };
      Object.keys(child).forEach(x => (child[x] === undefined || child[x] === "") && delete child[x]);
      children.push(child);
      cardsUsed.push({ card: i + 1, media: vid ? { video_id: vid } : { image_hash: ih }, headline: k.headline, description: k.description, link: cardLink });
    }
    spec.link_data = {
      message: text, link: link || (form ? "http://fb.me/" : children[0].link), call_to_action: cta,
      child_attachments: children,
      multi_share_optimized: a.carousel_auto_order === true,   // false = cards stay in the order given
      multi_share_end_card: a.carousel_end_card === true,      // false = no extra profile end card
    };
  } else if (video_id) {
    const st = await waitVideo(c, video_id, 60000);
    if (st !== "ready") throw new Error(`Video ${video_id} is still processing at Meta (${st}). Try create_ad again in a minute with video_id: "${video_id}".`);
    const thumb = a.thumbnail_url || await videoThumb(c, video_id);
    spec.video_data = { video_id, message: text, title: headline, link_description: description, call_to_action: cta, image_url: thumb };
  } else {
    spec.link_data = { image_hash, message: text, name: headline, description, link: link || (form ? "http://fb.me/" : undefined), call_to_action: cta };
  }
  for (const d of [spec.video_data, spec.link_data]) if (d) Object.keys(d).forEach(k => (d[k] === undefined || d[k] === "") && delete d[k]);

  const creativeParams = { name: `${name} – creative`, object_story_spec: spec, url_tags: urlTags };
  if (a.dry_run === true) {
    const v = await postCreativeAiOff(c, creativeParams, { validateOnly: true });
    return {
      dry_run: true, would_create: true, nothing_created: true,
      ad: { name, adset: { id: set.id, name: set.name }, status_if_created: a.go_live === true ? "ACTIVE" : "PAUSED" },
      used: { page_id, instagram_user_id, link, headline, primary_text: text && text.slice(0, 160), call_to_action: ctaType, lead_gen_form_id: form, media: isCarousel ? { carousel: cardsUsed, order: a.carousel_auto_order === true ? "auto (Meta picks)" : "fixed", end_card: a.carousel_end_card === true } : (video_id ? { video_id } : { image_hash }), url_tags: urlTags || "none", tracking: tracking.length ? tracking : "none" },
      ai_creative_features: { all_off: true, switched_off: v.ai_features_off.length, not_supported_by_meta: v.not_supported_by_meta },
      note: "Meta accepted these settings. Call create_ad again without dry_run to create it.",
    };
  }
  const creative = await postCreativeAiOff(c, creativeParams);
  const status = a.go_live === true ? "ACTIVE" : "PAUSED";
  const ad = await gpost(c, `${c.acct}/ads`, { name, adset_id: set.id, creative: { creative_id: creative.id }, status, tracking_specs: tracking.length ? tracking : undefined });
  const info = await gget(c, ad.id, { fields: "id,name,status,effective_status,preview_shareable_link" }).catch(() => ({}));
  console.log("[meta-admin]", JSON.stringify({ at: new Date().toISOString(), client: c.key, action: "create_ad", after: { ad_id: ad.id, name, adset: set.name, status, template: a.template_ad_id, url_tags: urlTags || "none", tracking } }));
  return {
    created: true, ad_id: ad.id, name, adset: { id: set.id, name: set.name, status: set.status }, creative_id: creative.id,
    status: info.status || status, delivery: info.effective_status, preview_link: info.preview_shareable_link,
    used: { page_id, instagram_user_id, link, headline, primary_text: text && text.slice(0, 160), call_to_action: ctaType, lead_gen_form_id: form, media: isCarousel ? { carousel: cardsUsed, order: a.carousel_auto_order === true ? "auto (Meta picks)" : "fixed", end_card: a.carousel_end_card === true } : (video_id ? { video_id } : { image_hash }), url_tags: urlTags || "none", tracking: tracking.length ? tracking : "none" },
    ai_creative_features: { all_off: true, switched_off: creative.ai_features_off.length, not_supported_by_meta: creative.not_supported_by_meta },
    note: status === "PAUSED"
      ? "Created switched OFF. Show the user the preview_link; to publish, call set_status with this ad_id and ACTIVE."
      : `Published. It only delivers if the ad set${set.status !== "ACTIVE" ? " (currently " + set.status + ")" : ""} and campaign are on; Meta reviews new ads first (usually minutes).`,
  };
}

function createTools(c) {
  return [
    {
      name: "list_identities",
      description: `${c.label}: the Facebook Pages and Instagram accounts this ad account can run ads as, plus the page / Instagram / lead form used by recent ads. Use before create_ad if you don't use template_ad_id.`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: "upload_media",
      description: `${c.label}: upload an image or video to the ad account's media library from a link (Google Drive "Anyone with the link", Dropbox, or any public URL). Returns image_hash or video_id for create_ad. Files attached in chat can't be sent directly – ask the user for a share link. create_ad can also take media_url and upload it itself.`,
      inputSchema: { type: "object", required: ["media_url"], properties: {
        media_url: { type: "string", description: "Public link to the image or video file." },
        media_type: { type: "string", enum: ["image", "video"], description: "Optional; detected from the file if left out." },
        name: { type: "string", description: "Optional name for the file in the media library." },
      } },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "ad_setup_options",
      description: `${c.label}: tracking choices for a new ad – the ad set's conversion event and dataset, every website dataset/pixel on the account, and the template ad's UTM parameters and tracking. Also lists the apps for App events tracking. Call before create_ad and use it to ASK the user (one question at a time) which website events, app events and UTM parameters to use.`,
      inputSchema: { type: "object", properties: {
        adset_id: { type: "string", description: "Ad set the new ad will go into." },
        template_ad_id: { type: "string", description: "Existing ad being copied, to show its UTM parameters and tracking." },
      } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "create_ad",
      description: `${c.label}: create a NEW ad inside an existing ad set: a single image/video ad, or a CAROUSEL (pass cards, 2–10). All Meta AI / Advantage+ creative features (related media, enhancements, music, text variations, overlays, catalog items…) are always switched OFF. BEFORE calling, ask the user ONE QUESTION AT A TIME (never decide for them, even if earlier chats in this project used something – offer that as the suggestion): 1) which ad set; 2) which existing ad to copy (template_ad_id); 3) the ad name shown in Ads Manager (suggest one in the account's naming style, e.g. 'Bs - <product> <offer>'); 4) format – single image/video or carousel (for a carousel: the card order, each card's media + headline + description + link, fixed or auto order, end card on/off); 5) the link; 6) primary text; 7) headline, description (optional line under the headline) + button; 8) tracking – call ad_setup_options and ask a) Website events: which dataset/pixel (or none), b) App events: which app – suggest the client's own app (or none), c) offline events only if relevant; 9) UTM parameters (url_tags) – suggest the template's; 10) publish live now or create OFF for review. Then show a full summary and get a clear yes. Afterwards share the preview_link.`,
      inputSchema: { type: "object", required: ["adset_id", "name", "website_dataset_id", "app_id", "url_tags"], properties: {
        adset_id: { type: "string", description: "Ad set to add the ad to (from list_structure)." },
        name: { type: "string", description: "Ad name shown in Ads Manager – ASK the user (suggest one in the account's naming style, e.g. 'Bs - Rossmax Nebulizer QAR 149.25')." },
        template_ad_id: { type: "string", description: "Existing ad to copy page, Instagram, link, button, lead form and (unless given) text from. Recommended." },
        media_url: { type: "string", description: "Public link to the image or video (Drive / Dropbox / URL). Uploaded automatically." },
        media_type: { type: "string", enum: ["image", "video"] },
        image_hash: { type: "string", description: "From upload_media (instead of media_url)." },
        video_id: { type: "string", description: "From upload_media (instead of media_url)." },
        thumbnail_url: { type: "string", description: "Optional video thumbnail; Meta's own is used if left out." },
        primary_text: { type: "string", description: "Main ad text above the image/video." },
        headline: { type: "string", description: "Bold line under the image/video – ask the user." },
        description: { type: "string", description: "Optional smaller line under the headline – ask the user (or leave out)." },
        link: { type: "string", description: "Website the ad opens (not needed for lead-form or message ads)." },
        call_to_action: { type: "string", enum: CTAS, description: "Button. Default: the template's, else LEARN_MORE." },
        lead_gen_form_id: { type: "string", description: "Instant form ID for lead ads (copied from the template if left out)." },
        page_id: { type: "string" },
        instagram_user_id: { type: "string" },
        url_tags: { type: "string", description: "REQUIRED – ask the user. UTM parameters added to the link, e.g. utm_source=meta&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}, or \"none\"." },
        website_dataset_id: { type: "string", description: "REQUIRED – ask the user. Website events tracking: the dataset/pixel ID from ad_setup_options, or \"none\"." },
        app_id: { type: "string", description: "REQUIRED – ask the user. Tracking → App events: the client's app ID from ad_setup_options (e.g. Care n Cure Pharmacy's app), or \"none\"." },
        offline_dataset_id: { type: "string", description: "Optional – Offline events tracking dataset ID, only if the user asks for it." },
        go_live: { type: "boolean", description: "true = publish immediately (ACTIVE). Default false (created OFF). Only after the user clearly says to publish." },
        cards: { type: "array", minItems: 2, maxItems: 10, description: "CAROUSEL only: 2–10 cards in display order. Each card: media_url (public link) or image_hash / video_id, headline, description, link (defaults to the ad's link). Leave out for a single image/video ad.",
          items: { type: "object", properties: {
            media_url: { type: "string" }, media_type: { type: "string", enum: ["image", "video"] }, image_hash: { type: "string" }, video_id: { type: "string" },
            thumbnail_url: { type: "string" }, headline: { type: "string" }, description: { type: "string" }, link: { type: "string" } } } },
        carousel_auto_order: { type: "boolean", description: "CAROUSEL: true = let Meta reorder cards by performance; default false = fixed order as given. Ask the user." },
        carousel_end_card: { type: "boolean", description: "CAROUSEL: true = add Meta's profile end card; default false. Ask the user." },
        dry_run: { type: "boolean", description: "true = ask Meta to check every setting without creating anything (the media is still uploaded to the library). Use it if the user wants a check first." },
      } },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
  ];
}

async function createCall(c, name, a, owned) {
  if (name === "list_identities") return listIdentities(c);
  if (name === "upload_media") return uploadMedia(c, a);
  if (name === "create_ad") return createAd(c, a, owned);
  if (name === "ad_setup_options") return adSetupOptions(c, a, owned);
  return undefined;
}

module.exports = { createEnabled, createTools, createCall, directUrl, templateSpec };
