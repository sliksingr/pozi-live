// netlify/functions/pozi-search.js
// Secure POZi → DataForSEO proxy.
// Retail-only filtered search for POZi sourcing results.
//
// METHOD CHOICE — this stays on DataForSEO's LIVE endpoint, deliberately.
// DataForSEO's task-based Standard queue is NOT a viable alternative here: normal
// priority runs in minutes and even high priority averages ~1 minute, which is far
// beyond anything a user waiting on quick links will tolerate. Live is the correct
// method for an interactive, user-facing search.
//
// THE FUNCTION TIMEOUT IS 10 SECONDS. netlify.toml DOES NOT CHANGE IT.
// Checked on 2026-12-20: netlify.toml's [functions] block sets `directory` and nothing
// else — there is no timeout key anywhere in the file. So every function here runs on
// Netlify's default synchronous limit of 10 seconds.

// Comments in this repo claimed netlify.toml set 26s. It never did. Acting on that on
// 2026-12-19 produced "Load failed" in the browser: Netlify killed the function with no
// response at all, so the AbortController below never fired and the user got a dead
// socket instead of a message.

// This cap must stay UNDER 10s so our own abort fires first and returns a readable
// error. Raising it does not buy time — it only removes the clean failure. If the
// platform limit is ever genuinely raised, raise this with the env var below, and
// confirm the new limit from Netlify rather than from a comment.
//
// Product cards are a different story — that Shopping task genuinely runs long, which
// is why pozi-product-search.js uses the start/poll split.

const DATAFORSEO_ENDPOINT =
  "https://api.dataforseo.com/v3/serp/google/organic/live/regular";


// SINGLE SOURCE OF TRUTH for approved retailers across the whole backend.
// pozi-product-search.js mirrors this exact list — if you add or remove a store
// here, make the same change there so organic and product stay in lockstep.
const RETAIL_ALLOW_DOMAINS = [
  "homedepot.com",
  "lowes.com",
  "acehardware.com",
  "walmart.com",
  "target.com",
  "bestbuy.com",
  "tractorsupply.com",
  "truevalue.com",
  "harborfreight.com",
  "flooranddecor.com",
  "menards.com",
  "grainger.com",
  "fastenal.com",
  "ferguson.com",
  "sherwin-williams.com",
  "autozone.com",
  "oreillyauto.com",
  "napaonline.com",
  "costco.com",
  "samsclub.com",
  "staples.com",
  "officedepot.com"
];

const INFO_BLOCK_DOMAINS = [
  "wikipedia.org",
  "wiktionary.org",
  "britannica.com",
  "mayoclinic.org",
  "clevelandclinic.org",
  "webmd.com",
  "healthline.com",
  "nih.gov",
  "ncbi.nlm.nih.gov",
  "cdc.gov",
  "epa.gov",
  "pubmed.ncbi.nlm.nih.gov",
  "sciencedirect.com",
  "springer.com",
  "researchgate.net",
  "journal",
  "vinylinfo.org",
  "ecocenter.org"
];

const INFO_BLOCK_KEYWORDS = [
  "wikipedia",
  "definition",
  "meaning",
  "symptoms",
  "disease",
  "medical",
  "health",
  "risks",
  "risk",
  "toxic",
  "toxicity",
  "environmental",
  "study",
  "research",
  "properties",
  "benefits",
  "uses",
  "what is",
  "history of",
  "cited by",
  "abstract"
];

// Strong, shopping-specific signals. A non-approved domain needs only ONE of
// these — they almost never appear outside a real store or product page, and
// they include the local-store cues (near me, store locator, in-store pickup)
// that POZi wants to surface.
const STRONG_RETAIL_SIGNALS = [
  "add to cart",
  "add to bag",
  "in stock",
  "out of stock",
  "in-store",
  "store pickup",
  "pick up in store",
  "buy online pick up",
  "free shipping",
  "buy now",
  "checkout",
  "store locator",
  "find a store",
  "near me",
  "aisle",
  "sku",
  "$"
];

// Weak signals: generic retail words that also show up in articles and blog
// posts. One alone is NOT enough (an article about a "pipe" or a "tool" must not
// qualify) — a non-approved domain must show at least TWO of these.
const WEAK_RETAIL_SIGNALS = [
  "buy",
  "shop",
  "shopping",
  "price",
  "prices",
  "pickup",
  "delivery",
  "store",
  "stores",
  "department",
  "product",
  "products",
  "supply",
  "supplies",
  "hardware",
  "lumber",
  "tool",
  "tools"
];

/* GOOGLE'S goto LINKS BROKE DOMAIN MATCHING.
   At the end of August 2026 Google started returning organic results as
   https://google.com/goto?url=... wrappers. DataForSEO resolves these automatically in
   the Standard queue, but NOT in Live mode, which is what this function uses — their
   resolve_goto_urls parameter is opt-in for Live and adds up to 40 seconds, which does
   not fit in a Netlify function.

   So every result now arrives with domain "google.com". This file's whole filter was
   domain-based, so it discarded all of them and the search returned nothing while
   reporting success. The fix is to stop trusting `domain` alone:
     1. If the goto link still carries the destination in a url= parameter, decode it.
     2. Otherwise match the retailer by NAME against the breadcrumb, title and url —
        "The Home Depot" and "www.homedepot.com > ..." survive the wrapper even when
        the href does not.

   Tokens are the allow-list domains minus their TLD, punctuation stripped, so
   "homedepot.com" -> "homedepot" and matches "The Home Depot" once spaces are removed. */
const RETAIL_ALLOW_TOKENS = RETAIL_ALLOW_DOMAINS.map((d) =>
  d.split(".")[0].replace(/[^a-z0-9]/g, "")
).filter((t) => t.length >= 4);

// Pull the real destination out of a Google goto link when it carries one. Some are
// opaque tokens with nothing to recover — those return "" and we fall back to names.
function gotoDestination(rawUrl) {
  const u = String(rawUrl || "");
  if (!/google\.[a-z.]+\/goto/i.test(u)) return "";
  const m = u.match(/[?&]url=([^&]+)/i);
  if (!m) return "";
  try {
    const decoded = decodeURIComponent(m[1]);
    return /^https?:\/\//i.test(decoded) ? decoded : "";
  } catch { return ""; }
}

/* The breadcrumb survives the wrapper and names the real site. A live example:
     url:        https://google.com/goto?url=CAESmgEBxCJF10jB0D2zIklJsABDWL45...
     domain:     google.com
     breadcrumb: https://www.amazon.com > Broadfashion-Towallmark-L...
   The href is an opaque token, but the breadcrumb says amazon.com outright. */
function breadcrumbDomain(item) {
  const b = String(item.breadcrumb || "");
  const m = b.match(/https?:\/\/([^\s/\u203a>]+)/i) ||
            b.match(/^\s*([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i);
  return m ? normalizeDomain(m[1]) : "";
}

/* The domain to judge a result by, in order of how much we trust it:
     1. the destination decoded out of the goto link, when it carries one
     2. the breadcrumb, which Google leaves alone
     3. the stated domain — unless it is google.com, which is the wrapper talking,
        not the publisher, and must never be allowed to masquerade as one. */
function effectiveDomain(item) {
  const dest = gotoDestination(item.url);
  if (dest) return normalizeDomain(dest);
  const crumb = breadcrumbDomain(item);
  if (crumb) return crumb;
  const stated = normalizeDomain(item.domain || item.url);
  return /^(www\.)?google\.[a-z.]+$/i.test(stated) ? "" : stated;
}

// Does any approved retailer's NAME appear in the parts of the result Google does not
// wrap? Spaces and punctuation are stripped so "The Home Depot" matches "homedepot".
function retailerNamed(item) {
  const compact = [item.breadcrumb, item.title, item.url, item.domain]
    .map((v) => String(v || "").toLowerCase())
    .join(" ")
    .replace(/[^a-z0-9]/g, "");
  return RETAIL_ALLOW_TOKENS.some((t) => compact.includes(t));
}

function clampInteger(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

// 9s — under the platform's 10s. See the note at the top of this file.
const DEFAULT_LIVE_TIMEOUT_MS = 9000;

// POZI_SEARCH_REQUEST_TIMEOUT_MS previously existed here but was never read by
// anything — setting it had no effect. It now drives the one cap in this file.
const LIVE_TIMEOUT_MS = clampInteger(
  process.env.POZI_SEARCH_REQUEST_TIMEOUT_MS,
  3000,
  25000,
  DEFAULT_LIVE_TIMEOUT_MS
);

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS"
    },
    body: JSON.stringify(body)
  };
}

function normalizeDomain(domainOrUrl) {
  return String(domainOrUrl || "")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .trim();
}

function domainMatches(domain, list) {
  const d = normalizeDomain(domain);
  return list.some((allowed) => {
    const a = normalizeDomain(allowed);
    // Exact match or true subdomain only. The old `d.includes(a)` check let
    // lookalike/typosquat domains (e.g. "target.com.example.net") pass.
    return d === a || d.endsWith("." + a);
  });
}

/* WHOLE WORDS ONLY.
   This used to be a plain `includes`, which matches inside words: "houses" contains
   "uses", "brisket" contains "risk", "healthcare" contains "health". Since the
   INFO_BLOCK check runs BEFORE the approved-retailer check, a Lowe's or Home Depot
   page whose description happened to say "houses" was discarded outright. Multi-word
   entries ("what is", "history of") still work — \b anchors each end of the phrase. */
const WORD_RE_CACHE = new Map();
function wordRegex(word) {
  const key = String(word).toLowerCase();
  let re = WORD_RE_CACHE.get(key);
  if (!re) {
    re = new RegExp("\\b" + key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i");
    WORD_RE_CACHE.set(key, re);
  }
  return re;
}

function textContainsAny(text, list) {
  const t = String(text || "");
  return list.some((word) => wordRegex(word).test(t));
}

// Same whole-word rule for the retail signals, so "tool" no longer scores on
// "toolbar" and "buy" no longer scores on "buyer's guide". "$" has no word boundary,
// so it keeps the substring test.
function countMatches(text, list) {
  const t = String(text || "");
  return list.reduce((count, word) => {
    const w = String(word);
    const hit = /^[a-z0-9]/i.test(w) ? wordRegex(w).test(t) : t.includes(w);
    return count + (hit ? 1 : 0);
  }, 0);
}

function looksRetail(item) {
  const domain = effectiveDomain(item);
  const text = [
    item.title || "",
    item.description || "",
    item.url || "",
    item.breadcrumb || "",
    domain
  ].join(" ").toLowerCase();

  if (domainMatches(domain, INFO_BLOCK_DOMAINS)) return false;
  if (textContainsAny(text, INFO_BLOCK_KEYWORDS)) return false;

  // Approved retailer, by resolved domain or by name. The name check is what carries
  // results through a goto wrapper, where the domain is google.com and tells us nothing.
  if (domain && domainMatches(domain, RETAIL_ALLOW_DOMAINS)) return true;
  if (retailerNamed(item)) return true;

  // No domain to judge and no retailer named — nothing left to go on.
  if (!domain) return false;

  // Any other domain must look like an actual store/product page: either one
  // strong buying signal, or at least two weaker retail signals. A single
  // generic keyword ("pipe", "tool", "product") no longer qualifies a page.
  const strong = countMatches(text, STRONG_RETAIL_SIGNALS);
  const weak = countMatches(text, WEAK_RETAIL_SIGNALS);

  return strong >= 1 || weak >= 2;
}

function retailScore(item) {
  const domain = effectiveDomain(item);
  const text = [
    item.title || "",
    item.description || "",
    item.url || "",
    item.breadcrumb || "",
    domain
  ].join(" ").toLowerCase();

  let score = 0;

  if ((domain && domainMatches(domain, RETAIL_ALLOW_DOMAINS)) || retailerNamed(item)) score += 100;
  if (text.includes("in stock")) score += 20;
  if (text.includes("pickup")) score += 18;
  if (text.includes("delivery")) score += 12;
  if (text.includes("buy")) score += 10;
  if (text.includes("shop")) score += 10;
  if (text.includes("price")) score += 8;
  if (text.includes("near me")) score += 8;
  if (text.includes("store")) score += 6;
  if (text.includes("products")) score += 6;
  if (item.rank_absolute) score += Math.max(0, 20 - Number(item.rank_absolute));

  return score;
}

function simplifyOrganicResults(data) {
  const tasks = data?.tasks || [];
  const firstResult = tasks[0]?.result?.[0];
  const items = firstResult?.items || [];

  const organic = items
    .filter((item) => item.type === "organic" && item.url)
    .map((item) => ({
      title: item.title || "",
      // Prefer the recovered destination over the goto wrapper so the link is clickable.
      url: gotoDestination(item.url) || item.url || "",
      domain: effectiveDomain(item) || normalizeDomain(item.domain || item.url),
      description: item.description || "",
      rank: item.rank_absolute || item.rank_group || null,
      breadcrumb: item.breadcrumb || ""
    }));

  const retailOnly = organic
    .filter(looksRetail)
    .sort((a, b) => retailScore(b) - retailScore(a))
    .slice(0, 12);

  /* Say what happened to the results, not just how many came out. "0 results" could be
     Google returning nothing or our own filter eating everything, and those need
     opposite fixes — we lost a day to exactly that ambiguity elsewhere. */
  const sample = items.find((it) => it.type === "organic" && it.url) || {};
  console.log("POZi filter:", JSON.stringify({
    items_total: items.length,
    organic_in: organic.length,
    passed_filter: retailOnly.length,
    sample_domain: sample.domain || null,
    sample_url: String(sample.url || "").slice(0, 110),
    sample_breadcrumb: String(sample.breadcrumb || "").slice(0, 80),
    goto_wrapped: organic.filter((o) => /google\.[a-z.]+\/goto/i.test(o.url)).length
  }));

  return retailOnly;
}

function makeRetailKeyword(query, location) {
  const cleanQuery = String(query || "").trim();
  const cleanLocation = String(location || "").trim();

  let keyword = cleanQuery;

  const alreadyRetail =
    /\b(buy|shop|price|store|stores|near me|pickup|delivery|in stock)\b/i.test(
      keyword
    );

  if (!alreadyRetail) {
    keyword = `${keyword} buy in store pickup`;
  }

  if (
    cleanLocation &&
    cleanLocation.toLowerCase() !== "united states" &&
    !keyword.toLowerCase().includes(cleanLocation.toLowerCase())
  ) {
    keyword = `${keyword} near ${cleanLocation}`;
  }

  return keyword;
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return jsonResponse(200, { ok: true });
  }

  if (event.httpMethod !== "POST") {
    return jsonResponse(405, {
      ok: false,
      error: "Method not allowed. Use POST."
    });
  }

  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;

  if (!login || !password) {
    return jsonResponse(500, {
      ok: false,
      error:
        "Missing DataForSEO credentials. Add DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in Netlify environment variables."
    });
  }

  let payload;

  try {
    payload = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, {
      ok: false,
      error: "Invalid JSON body."
    });
  }

  const query = String(payload.query || "").trim();
  const location = String(payload.location || "United States").trim();
  const language = String(payload.language || "English").trim();

  if (!query) {
    return jsonResponse(400, {
      ok: false,
      error: "Missing search query."
    });
  }

  const depth = Number(payload.depth || 30);
  const retailKeyword = makeRetailKeyword(query, location);

  // Real geo-targeting when the app resolved coordinates ("lat,lng,radius_km").
  // DataForSEO rejects location_name and location_coordinate together, so it's
  // one or the other — coordinates win, national name is the fallback.
  const locationCoordinate = String(payload.location_coordinate || "").trim();
  const validCoordinate = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?(,\d+)?$/.test(locationCoordinate);

  const task = {
    keyword: retailKeyword,
    language_name: language,
    device: "desktop",
    os: "windows",
    depth
  };
  if (validCoordinate) task.location_coordinate = locationCoordinate;
  else task.location_name = location;

  const dataForSeoBody = [task];

  const auth = Buffer.from(`${login}:${password}`).toString("base64");

  // Hard-cap the upstream call so we never get killed mid-fetch by Netlify.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIVE_TIMEOUT_MS);

  try {
    console.log("Sending retail-filtered request to DataForSEO:", {
      original_query: query,
      retail_keyword: retailKeyword,
      location,
      language,
      depth
    });

    const startedAt = Date.now();

    const response = await fetch(DATAFORSEO_ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(dataForSeoBody)
    });

    const upstreamMs = Date.now() - startedAt;
    console.log("DataForSEO responded in " + upstreamMs + "ms (cap " + LIVE_TIMEOUT_MS + "ms)");

    const raw = await response.json();

    console.log(
      "DataForSEO raw response:",
      JSON.stringify(raw).slice(0, 1200)
    );

    if (!response.ok) {
      console.error("DataForSEO HTTP error:", {
        status: response.status,
        statusText: response.statusText,
        raw
      });

      return jsonResponse(response.status, {
        ok: false,
        error:
          raw?.status_message ||
          raw?.tasks?.[0]?.status_message ||
          raw?.message ||
          "DataForSEO request failed.",
        dataforseo_status: raw?.status_code || null,
        dataforseo_message: raw?.status_message || null,
        dataforseo: raw
      });
    }

    const results = simplifyOrganicResults(raw);

    return jsonResponse(200, {
      ok: true,
      query,
      retail_keyword: retailKeyword,
      location,
      source: "dataforseo_google_organic_retail_filtered",
      count: results.length,
      upstream_ms: upstreamMs,
      results
    });
  } catch (error) {
    // AbortError = DataForSEO ran past our 9s cap. Return a clean, retryable
    // error instead of letting Netlify kill the function with no response.
    const timedOut = error?.name === "AbortError";

    // Say the cap out loud. The previous version logged a bare AbortError, which reads
    // like DataForSEO failing when it is actually this function giving up on them.
    if (timedOut) {
      console.error(
        "POZi Search aborted: DataForSEO did not respond within the " +
        LIVE_TIMEOUT_MS + "ms cap (POZI_SEARCH_REQUEST_TIMEOUT_MS)."
      );
    } else {
      console.error("POZi Search server error:", error);
    }

    return jsonResponse(timedOut ? 504 : 500, {
      ok: false,
      retryable: timedOut,
      error: timedOut
        ? "POZi search timed out upstream. Try again."
        : error.message || "Unknown server error."
    });
  } finally {
    clearTimeout(timer);
  }
};
