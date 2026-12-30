// pozi-local-stores.js
//
// Nearest building-supply stores to a point, from POZi's own copy of
// OpenStreetMap data in Supabase.
//
// This replaces the DataForSEO local pass. There is no upstream search engine
// here: one indexed read against pozi_stores, sorted in memory. Nothing to time
// out, nothing to retry, nothing that returns 40101, and no per-search cost.
//
// Request (GET query string or POST JSON body):
//   lat       required   -34.6 .. 71      e.g. 39.2191
//   lon       required  -180   .. 180     e.g. -121.0611
//   q         optional   the item being sourced; drives the per-store search links
//   radius    optional   miles, default 35, max 150
//   limit     optional   stores returned, default 8, max 40
//
// Response 200:
//   { ok: true, count, radius_mi, stores: [...], web_search_url, attribution }
//
// Every store carries a search_url. For a chain that is the retailer's own
// search results for q. For an independent with a website it is a site-scoped
// web search. For a store with neither it is a plain web search naming the
// store and town. The caller never has to know which case it got.
//
// ODbL REQUIRES ATTRIBUTION. The attribution field is not decoration: display it
// wherever these results are shown. See https://osmfoundation.org/wiki/Attribution
//
// Env: SUPABASE_URL, and SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY.

"use strict";

const TABLE = "pozi_stores";

const DEFAULT_RADIUS_MI = 35;
const MAX_RADIUS_MI = 150;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 40;

// Netlify's synchronous functions are killed at 10s. This is a single indexed
// read that normally answers in well under a second, so a 6s ceiling leaves
// room to return a real error rather than having the platform kill us silently.
const SUPABASE_TIMEOUT_MS = 6000;

// Rows pulled from the box before distance sorting. A dense metro inside 35
// miles can hold a few hundred stores; this caps the payload without ever
// truncating a realistic result set.
const MAX_ROWS = 400;

const ATTRIBUTION = {
  text: "© OpenStreetMap contributors",
  url: "https://www.openstreetmap.org/copyright"
};

const SELECT_COLUMNS = [
  "osm_id", "name", "lat", "lon", "shop_type", "brand",
  "street", "city", "state", "postcode", "phone", "website", "opening_hours",
  "search_path"
].join(",");

// ---------------------------------------------------------------------------
// Retailer search URLs -- VERIFIED ONLY
//
// Keyed on the OSM brand tag, which is far more consistent than name: the same
// chain appears as "Ace Hardware", "Foothill Ace Hardware" and "ACE True Value"
// but all three carry brand="Ace Hardware".
//
// Each entry builds that retailer's own search results page for the item. These
// are plain public search URLs, not an API, so there is no key and no quota.
//
// THE RULE: a pattern goes in this map only after it has been opened in a
// browser and seen to return results. Never from recollection.
//
// A wrong pattern does not 404. These sites silently redirect an unrecognised
// search URL to their homepage, so the link looks fine, the request succeeds,
// and the user lands nowhere useful. Nothing in a test suite catches that --
// only tapping it does. An unknown chain falling through to a site: search
// costs one extra click and always works, which beats a confident dead end.
//
// To add a chain: open its site, search for anything, copy the URL out of the
// address bar, and date it here.
//
//   verified 2026-12-29   acehardware.com     /search?query=      (30 results)
//   verified 2026-12-29   harborfreight.com   /search?q=          (11 items)
//   verified 2026-12-29   homedepot.com       /s/                 (341 results)
//   verified 2026-12-29   lowes.com           /search?searchTerm= (544 results)
//
// REMOVED 2026-12-29 -- written from memory, never checked. Each now falls
// through to a site: search, which works. Restore one only after opening it:
//   True Value, Tractor Supply, Menards, Sherwin-Williams, 84 Lumber
//
// True Value's /search?q= was confirmed broken: it redirects to the homepage.
// True Value and Ace are co-ops -- each store is independently owned with its
// own stock -- so even a correct search URL reports the national site's default
// store, not the one in the row. Home Depot geolocated to the right store
// (Auburn 95603) unprompted; Lowe's defaulted to E. San Jose. Pinning a store
// per row needs the OSM `ref` (store number), which pozi_stores does not carry
// yet. Until it does, treat a chain link as "this chain stocks it", not "this
// branch has it".
// ---------------------------------------------------------------------------
const RETAILER_SEARCH = {
  "ace hardware":          (q) => `https://www.acehardware.com/search?query=${encodeURIComponent(q)}`,
  "harbor freight tools":  (q) => `https://www.harborfreight.com/search?q=${encodeURIComponent(q)}`,
  "harbor freight":        (q) => `https://www.harborfreight.com/search?q=${encodeURIComponent(q)}`,
  "the home depot":        (q) => `https://www.homedepot.com/s/${encodeURIComponent(q)}`,
  "home depot":            (q) => `https://www.homedepot.com/s/${encodeURIComponent(q)}`,
  "lowe's":                (q) => `https://www.lowes.com/search?searchTerm=${encodeURIComponent(q)}`,
  "lowes":                 (q) => `https://www.lowes.com/search?searchTerm=${encodeURIComponent(q)}`
};

// ---------------------------------------------------------------------------
// Independent stores: search_path
//
// A chain's search URL we know. An independent's we do not, and guessing wrong
// gives a 404, which is worse than an extra click -- so an unknown store falls
// back to a site: search on the web, which always works.
//
// The pozi_stores.search_path column closes that gap one store at a time. It
// holds EITHER a platform name, which is the usual case, OR a literal template
// with {q} where the query goes.
//
// Platform rather than path on purpose: most independent retailers run one of
// four systems, so "shopify" covers thousands of stores, and if Shopify ever
// changes its URL this is the one line that fixes all of them.
//
//   search_path = 'shopify'              -> /search?q=...
//   search_path = '/catalog?find={q}'    -> that exact path
//   search_path = null                   -> site: search on the web
// ---------------------------------------------------------------------------
const PLATFORM_SEARCH = {
  shopify:      "/search?q={q}",
  squarespace:  "/search?q={q}",
  woocommerce:  "/?s={q}&post_type=product",
  woo:          "/?s={q}&post_type=product",
  wordpress:    "/?s={q}",
  bigcommerce:  "/search.php?search_query={q}",
  magento:      "/catalogsearch/result/?q={q}",
  opencart:     "/index.php?route=product/search&search={q}",
  prestashop:   "/search?controller=search&s={q}"
};

function webSearch(terms) {
  return "https://www.google.com/search?q=" + encodeURIComponent(terms.filter(Boolean).join(" "));
}

/* Build a store's own search URL from search_path. Returns "" when it cannot
   be done safely -- a bad URL is worse than the fallback. */
function storeOwnSearch(store, q) {
  const raw = String(store.search_path || "").trim();
  if (!raw) return "";

  const site = String(store.website || "").trim();
  if (!/^https?:\/\//i.test(site)) return "";

  const template = PLATFORM_SEARCH[raw.toLowerCase()] || (raw.indexOf("{q}") > -1 ? raw : "");
  if (!template) return "";

  // Origin only: a stored website often points at a page deep in the site, and
  // a search path has to hang off the root.
  const m = site.match(/^(https?:\/\/[^/?#]+)/i);
  if (!m) return "";

  return m[1] + template.replace(/\{q\}/g, encodeURIComponent(q));
}

// Bare host, no scheme, no www., no trailing path — the form a site: operator wants.
function hostOf(url) {
  const m = String(url || "").match(/^https?:\/\/([^/?#]+)/i);
  if (!m) return "";
  return m[1].replace(/^www\./i, "").toLowerCase();
}

/* Most specific wins. Each step is a real improvement on the one below it, and
   every step is checked rather than assumed, so a bad value falls through to
   something that works instead of producing a dead link.

   Returns { url, kind }. `kind` says which rung it landed on, which is how you
   see at a glance which stores would benefit from a search_path:
     store  — straight into that shop's own search results
     chain  — a retailer we know by name
     web    — a site: search; works always, costs one extra click
     name   — no website at all; a search for the shop and the item */
function searchUrlFor(store, q) {
  if (!q) {
    return { url: store.website || webSearch([store.name, store.city]), kind: "web" };
  }

  const own = storeOwnSearch(store, q);
  if (own) return { url: own, kind: "store" };

  const brandKey = String(store.brand || "").trim().toLowerCase();
  if (RETAILER_SEARCH[brandKey]) return { url: RETAILER_SEARCH[brandKey](q), kind: "chain" };

  // Some stores carry no brand tag but a name that is the brand.
  const nameKey = String(store.name || "").trim().toLowerCase();
  if (RETAILER_SEARCH[nameKey]) return { url: RETAILER_SEARCH[nameKey](q), kind: "chain" };

  const host = hostOf(store.website);
  if (host) return { url: webSearch([`site:${host}`, q]), kind: "web" };

  return { url: webSearch([store.name, store.city, store.state, q]), kind: "name" };
}

// ---------------------------------------------------------------------------
// Relevance
//
// OSM tags say what KIND of business something is, never what it stocks. So the
// ranking cannot filter -- nothing is ever hidden -- it reorders.
//
// Two facts drive it:
//
//   A specialist is the right answer for its own trade and a poor one otherwise.
//   A nursery for a Japanese maple, yes; for 16d nails, no.
//
//   shop=doityourself is a grab-bag. Home Depot carries it, and so does a
//   hearth-and-furniture showroom that stocks no nails at all. A brand tag is
//   the only evidence in the data that it is a real general store, so an
//   unbranded doityourself is treated as an unknown.
//
// Relevance is then spent as a DETOUR rather than a hard tier: the right kind of
// shop is worth 8 extra miles, an unknown costs 25. That keeps a nearby general
// store ahead of a distant specialist -- nobody drives 31 miles for primer when
// the lumber yard 0.7 miles away sells it -- while a nearby specialist still wins
// outright.
// ---------------------------------------------------------------------------
const GARDEN_WORDS = new Set(["plant","plants","tree","trees","shrub","shrubs","maple","japanese",
  "soil","mulch","compost","fertilizer","fertiliser","seed","seeds","sod","turf","bulb","bulbs",
  "flower","flowers","rose","roses","landscape","landscaping","garden","nursery","bark","topsoil",
  "perennial","succulent","vegetable","herb","potting","pruner","pruning","irrigation","drip",
  "sprinkler","hedge","lawn","grass","manure","peat","planter"]);

const PAINT_WORDS = new Set(["paint","paints","primer","stain","varnish","lacquer","brush","brushes",
  "roller","rollers","caulk","sealant","sealer","spackle","sandpaper","enamel","topcoat","thinner",
  "putty","drywall","joint","wallpaper"]);

const ELEC_WORDS = new Set(["wire","wiring","conduit","breaker","breakers","outlet","outlets",
  "receptacle","romex","gfci","junction","electrical","switch","switches","fixture","ballast",
  "amp","amps","volt","volts","voltage","panel","subpanel","transformer","wirenut"]);

// shop= values that are specialists, mapped to the item category they answer.
const SPECIALIST_OF = {
  garden_centre: "garden",
  agrarian: "garden",
  paint: "paint",
  electrical: "electrical"
};

const GENERAL = "general";

// Miles of detour a shopper would accept for a given relevance score.
const PENALTY_MI = { 3: 0, 2: 8, 1: 25, 0: 60 };

function itemCategory(q) {
  const words = new Set(String(q || "").toLowerCase().match(/[a-z]+/g) || []);
  for (const w of words) {
    if (GARDEN_WORDS.has(w)) return "garden";
    if (PAINT_WORDS.has(w)) return "paint";
    if (ELEC_WORDS.has(w)) return "electrical";
  }
  return GENERAL;
}

function relevanceScore(row, itemCat) {
  const shop = String(row.shop_type || "");
  const branded = Boolean(String(row.brand || "").trim());
  const specialist = SPECIALIST_OF[shop];

  if (specialist) return specialist === itemCat ? 3 : 0;

  if (itemCat === GENERAL) {
    if (shop === "hardware" || shop === "trade") return 3;
    if (shop === "doityourself") return branded ? 3 : 1;
    return 1;
  }

  // A specialist item at a general store: plausible, never the best answer.
  if (shop === "hardware" || shop === "trade") return 2;
  if (shop === "doityourself") return branded ? 2 : 1;
  return 1;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------
const EARTH_RADIUS_MI = 3958.8;
const MI_PER_DEG_LAT = 69.0;

function haversineMiles(aLat, aLon, bLat, bLon) {
  const p1 = (aLat * Math.PI) / 180;
  const p2 = (bLat * Math.PI) / 180;
  const dPhi = p2 - p1;
  const dLam = ((bLon - aLon) * Math.PI) / 180;
  const h = Math.sin(dPhi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dLam / 2) ** 2;
  return 2 * EARTH_RADIUS_MI * Math.asin(Math.sqrt(h));
}

// A box that certainly contains the circle. Longitude degrees shrink towards the
// poles, so the longitude span is divided by cos(latitude); clamped because that
// cosine goes to zero at the poles and would produce an infinite span.
function boundingBox(lat, lon, radiusMi) {
  const dLat = radiusMi / MI_PER_DEG_LAT;
  const cos = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const dLon = radiusMi / (MI_PER_DEG_LAT * cos);
  return {
    minLat: lat - dLat,
    maxLat: lat + dLat,
    minLon: Math.max(lon - dLon, -180),
    maxLon: Math.min(lon + dLon, 180)
  };
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------
function readParams(event) {
  const qs = (event && event.queryStringParameters) || {};
  let body = {};
  if (event && event.body) {
    try { body = JSON.parse(event.body) || {}; } catch (_) { body = {}; }
  }
  const pick = (key) => (body[key] !== undefined ? body[key] : qs[key]);

  const lat = Number(pick("lat"));
  const lon = Number(pick("lon"));

  let radius = Number(pick("radius"));
  if (!Number.isFinite(radius) || radius <= 0) radius = DEFAULT_RADIUS_MI;
  radius = Math.min(radius, MAX_RADIUS_MI);

  let limit = Number(pick("limit"));
  if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
  limit = Math.min(Math.round(limit), MAX_LIMIT);

  const q = String(pick("q") || "").trim().slice(0, 200);
  const zip = String(pick("zip") || "").trim().slice(0, 10);

  return { lat, lon, radius, limit, q, zip };
}

/* CORS IS NOT OPTIONAL HERE, AND ITS ABSENCE IS INVISIBLE ON THE WEBSITE.
 *
 * pozi.live calls this at /.netlify/functions/..., which is same-origin: the
 * browser sends no preflight and never looks for these headers. The native app
 * runs from capacitor://localhost and calls https://pozi.live, which is
 * cross-origin: the browser sends an OPTIONS preflight first, and without a
 * matching Access-Control-Allow-Origin it blocks the real request before it is
 * ever made. fetch() rejects, renderLocalStores catches it, and the panel stays
 * blank with nothing but a console line to say why.
 *
 * So this function tested perfectly on the website and did nothing at all in
 * the app. Every other POZi function the app calls already sets these --
 * buildr-vision, buildr-chat-stream, copy-project. This one was written against
 * the website and shipped without them.
 *
 * No Authorization header is sent by this endpoint's callers (the store
 * directory is public data), but it is allowed here to match the others so a
 * later change cannot reintroduce the same silent failure.
 */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-pozi-session-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function reply(statusCode, payload) {
  return {
    statusCode,
    headers: Object.assign({
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=86400"
    }, CORS),
    body: JSON.stringify(payload)
  };
}

// ---------------------------------------------------------------------------
// Supabase
//
// PostgREST answers a failed query with a JSON error object and a non-2xx
// status rather than throwing, so both are checked explicitly. Assuming a
// rejected promise on failure is what hid three separate bugs in this codebase.
// ---------------------------------------------------------------------------
async function fetchStoresInBox(box) {
  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !key) {
    throw new Error("Missing SUPABASE_URL, or SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY.");
  }

  const params = new URLSearchParams();
  params.set("select", SELECT_COLUMNS);
  params.append("lat", `gte.${box.minLat}`);
  params.append("lat", `lte.${box.maxLat}`);
  params.append("lon", `gte.${box.minLon}`);
  params.append("lon", `lte.${box.maxLon}`);
  params.set("limit", String(MAX_ROWS));

  const url = `${supabaseUrl}/rest/v1/${TABLE}?${params.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === "AbortError") {
      throw new Error(`Supabase did not answer within ${SUPABASE_TIMEOUT_MS}ms.`);
    }
    throw err;
  }
  clearTimeout(timer);

  const text = await response.text();

  if (!response.ok) {
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      detail = parsed.message || parsed.hint || parsed.details || text;
    } catch (_) { /* keep the raw body */ }
    throw new Error(`Supabase ${response.status}: ${String(detail).slice(0, 200)}`);
  }

  let rows;
  try {
    rows = JSON.parse(text);
  } catch (_) {
    throw new Error("Supabase returned a body that is not JSON.");
  }

  // A PostgREST error object can arrive with a 200 in some proxy configurations.
  if (rows && !Array.isArray(rows) && rows.message) {
    throw new Error(`Supabase: ${String(rows.message).slice(0, 200)}`);
  }

  return Array.isArray(rows) ? rows : [];
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = async (event) => {
  // The preflight. It must answer before any work is done and before any
  // parameter is read -- an OPTIONS request carries no body, so readParams
  // would find no coordinates and return a 400 that the browser reads as a
  // failed preflight, blocking the real request just as surely as no CORS
  // headers at all.
  if (event && event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS, body: "" };
  }

  const startedAt = Date.now();
  const { lat, lon, radius, limit, q, zip } = readParams(event);

  if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
      lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return reply(400, {
      ok: false,
      error: "A valid lat and lon are required.",
      stores: []
    });
  }

  let rows;
  try {
    rows = await fetchStoresInBox(boundingBox(lat, lon, radius));
  } catch (err) {
    const message = (err && err.message) || "Store lookup failed.";
    console.error("POZi local stores FAILED:", message);
    return reply(502, { ok: false, error: message, stores: [] });
  }

  const itemCat = itemCategory(q);

  // The box is square and the radius is a circle, so corners are trimmed here.
  // Ranking is by EFFECTIVE distance -- real miles plus the relevance detour --
  // so a nearby nursery wins a plant search outright, while a nearby lumber yard
  // still beats a paint store half an hour away.
  const stores = rows
    .map((row) => {
      const distance = haversineMiles(lat, lon, Number(row.lat), Number(row.lon));
      const score = relevanceScore(row, itemCat);
      const link = searchUrlFor(row, q);
      return {
        osm_id: row.osm_id,
        name: row.name,
        distance_mi: Math.round(distance * 10) / 10,
        shop_type: row.shop_type || "",
        brand: row.brand || "",
        address: [row.street, row.city, row.state].filter(Boolean).join(", "),
        postcode: row.postcode || "",
        phone: row.phone || "",
        website: row.website || "",
        opening_hours: row.opening_hours || "",
        search_url: link.url,
        link_kind: link.kind,
        _d: distance,
        _eff: distance + (PENALTY_MI[score] === undefined ? 60 : PENALTY_MI[score])
      };
    })
    .filter((s) => s._d <= radius)
    .sort((a, b) => a._eff - b._eff || a._d - b._d)
    .slice(0, limit)
    .map((s) => { delete s._d; delete s._eff; return s; });

  console.log("POZi local stores:", JSON.stringify({
    lat, lon, radius_mi: radius,
    item_category: itemCat,
    rows_in_box: rows.length,
    returned: stores.length,
    top: stores.length ? stores[0].name : "",
    has_query: Boolean(q),
    // How many landed on each rung. A high "web" count is the backlog of
    // stores still waiting for a search_path.
    links: stores.reduce(function (acc, s) {
      acc[s.link_kind] = (acc[s.link_kind] || 0) + 1; return acc;
    }, {}),
    ms: Date.now() - startedAt
  }));

  return reply(200, {
    ok: true,
    count: stores.length,
    radius_mi: radius,
    query: q,
    item_category: itemCat,
    stores,
    // Shown under the list: the escape hatch when none of the nearby stores fit.
    // The ZIP belongs here and nowhere else — a per-store link is already
    // location-specific, so adding a ZIP to it only confuses the retailer's search.
    web_search_url: q ? webSearch([q, zip]) : "",
    attribution: ATTRIBUTION
  });
};
