// netlify/functions/pozi-product-search.js
// POZi rich-pass product search using DataForSEO Google Shopping / Merchant API.
//
// Retailer policy is CLOSED: only approved retailers pass (allow-list), matching
// pozi-search.js and the frontend. The backend is the single source of truth.
//
// SPLIT START/POLL (Netlify kills a synchronous function at 10s; DataForSEO can
// take longer than that to finish a task, so no single request may wait on it):
//   mode:"start" - POST creates the DataForSEO Shopping task and returns
//                  { ok, task_id } immediately. No polling. ~1s.
//   mode:"poll"  - POST with task_id checks the task ONCE and returns either
//                  { ok, pending:true } or { ok, pending:false, results:[...] }.
//                  ~1s. The frontend calls this every ~2.5s for up to ~40s.
//
// Same filename and endpoint (/.netlify/functions/pozi-product-search) as
// before the split — the two call shapes are distinguished purely by the
// "mode" field in the POST body.

const DATAFORSEO_TASK_POST =
  "https://api.dataforseo.com/v3/merchant/google/products/task_post";

const DATAFORSEO_TASK_GET =
  "https://api.dataforseo.com/v3/merchant/google/products/task_get/advanced";

// DataForSEO processing states, not terminal failures. Keep polling on these.
const PENDING_TASK_STATUSES = new Set([40601, 40602]);

// Approved-retailer policy. SINGLE SOURCE OF TRUTH is pozi-search.js — keep this
// list identical to RETAIL_ALLOW_DOMAINS there. Product cards are held to the
// same standard as organic results: approved retailers only, nothing online-only.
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

// Retailer name tokens derived from the allow list (domain minus its TLD, with
// punctuation stripped). Google Shopping exposes the seller as a spaced NAME or a
// redirect URL more often than a clean domain, so these are matched against a
// space/punctuation-stripped haystack ("The Home Depot" -> "thehomedepot").
const RETAIL_ALLOW_TOKENS = RETAIL_ALLOW_DOMAINS.map((d) =>
  d.split(".")[0].replace(/[^a-z0-9]/g, "")
);

function clampInteger(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

const REQUEST_TIMEOUT_MS = clampInteger(
  process.env.POZI_PRODUCT_REQUEST_TIMEOUT_MS,
  3000,
  30000,
  12000
);

// priority 2 = high-priority (faster) but carries an extra DataForSEO charge.
// Set DATAFORSEO_PRIORITY=1 in Netlify to use standard priority and save cost.
const TASK_PRIORITY = clampInteger(process.env.DATAFORSEO_PRIORITY, 1, 2, 2);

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

// Returns the first usable scalar. Rejects objects/arrays so nested shapes can
// never leak into a card field as "[object Object]".
function firstScalar(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return "";
}

function normalizeDomain(domainOrUrl) {
  const text = String(domainOrUrl || "").trim().toLowerCase();
  if (!text) return "";

  try {
    const candidate = /^https?:\/\//i.test(text) ? text : `https://${text}`;
    return new URL(candidate).hostname.replace(/^www\./, "");
  } catch {
    return text
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0]
      .trim();
  }
}

function getStore(item) {
  return firstScalar(
    item.seller,
    item.shop_name,
    item.merchant,
    item.source,
    item.domain,
    item.website,
    "Retail result"
  );
}

function isApprovedRetailer(row) {
  // Exact or true-subdomain match when DataForSEO gives a real merchant domain.
  const domain = normalizeDomain(row.domain || row.url);
  if (
    domain &&
    RETAIL_ALLOW_DOMAINS.some((a) => domain === a || domain.endsWith("." + a))
  ) {
    return true;
  }

  // Fallback: match a retailer name token against the seller / domain / url with
  // spaces and punctuation stripped out. The product title is deliberately
  // excluded — it is just the item name, not the seller.
  const compact = [row.store, row.domain, row.url]
    .map((v) => String(v || "").toLowerCase())
    .join(" ")
    .replace(/[^a-z0-9]/g, "");

  return RETAIL_ALLOW_TOKENS.some(
    (token) => token.length >= 4 && compact.includes(token)
  );
}

function getImageUrl(item) {
  const direct = [
    item.image_url,
    item.image,
    item.thumbnail,
    item.thumbnail_url,
    item.product_image,
    item.product_image_url,
    item.main_image,
    item.main_image_url
  ];

  for (const candidate of direct) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
    if (candidate && typeof candidate === "object") {
      const nested = firstScalar(candidate.url, candidate.image_url, candidate.src);
      if (nested) return nested;
    }
  }

  for (const list of [item.images, item.product_images]) {
    if (!Array.isArray(list) || !list.length) continue;
    const first = list[0];
    if (typeof first === "string" && first.trim()) {
      return first.trim();
    }
    if (first && typeof first === "object") {
      const nested = firstScalar(first.url, first.image_url, first.src);
      if (nested) return nested;
    }
  }

  return "";
}

function formatPriceValue(value, currency = "") {
  if (value === undefined || value === null || value === "") return "";

  if (typeof value === "number" && Number.isFinite(value)) {
    const prefix =
      currency === "USD" || currency === "$" ? "$" : currency ? `${currency} ` : "$";
    return `${prefix}${value.toFixed(2)}`;
  }

  const text = String(value).trim();
  if (!text || text === "[object Object]") return "";
  if (text.includes("$")) return text;

  const numeric = Number(text.replace(/[^0-9.-]/g, ""));
  if (Number.isFinite(numeric) && /\d/.test(text)) {
    const prefix =
      currency === "USD" || currency === "$" ? "$" : currency ? `${currency} ` : "$";
    return `${prefix}${numeric.toFixed(2)}`;
  }

  return text;
}

function normalizePrice(item) {
  const currency = firstScalar(
    item.currency,
    item.price_currency,
    item.currency_code,
    item.price?.currency
  );

  if (typeof item.price === "number" || typeof item.price === "string") {
    return formatPriceValue(item.price, currency);
  }

  if (item.price && typeof item.price === "object") {
    const nested = firstScalar(
      item.price.current,
      item.price.value,
      item.price.amount,
      item.price.sale,
      item.price.regular,
      item.price.base,
      item.price.displayed,
      item.price.displayed_price
    );
    if (nested !== "") return formatPriceValue(nested, currency);
  }

  const fallback = firstScalar(
    item.price_value,
    item.price_amount,
    item.price_displayed,
    item.price_text,
    item.sale_price,
    item.current_price,
    item.offer_price,
    item.base_price,
    item.total_price,
    item.price_from,
    item.extracted_price,
    item.extracted_price_value
  );

  return formatPriceValue(fallback, currency);
}

function normalizeRating(item) {
  if (typeof item.rating === "number" || typeof item.rating === "string") {
    return item.rating;
  }
  if (item.rating && typeof item.rating === "object") {
    return firstScalar(item.rating.value, item.rating.rating, item.rating.score);
  }
  if (item.product_rating && typeof item.product_rating === "object") {
    return firstScalar(
      item.product_rating.value,
      item.product_rating.rating,
      item.product_rating.score
    );
  }
  return firstScalar(item.product_rating, item.shop_rating?.value);
}

function normalizeReviewCount(item) {
  return firstScalar(
    item.reviews_count,
    item.review_count,
    item.product_rating?.votes_count,
    item.shop_rating?.votes_count
  );
}

function normalizeDescription(item) {
  const direct = firstScalar(
    item.description,
    item.snippet,
    item.product_description,
    item.details
  );
  if (direct) return direct;

  if (item.delivery_info && typeof item.delivery_info === "object") {
    return firstScalar(
      item.delivery_info.delivery_message,
      item.delivery_info.message,
      item.delivery_info.displayed_text
    );
  }

  return firstScalar(item.delivery_info, item.shipping, item.condition);
}

function getProductUrl(item) {
  // Prefer the supported Shopping URL. Older direct URL fields are fallbacks.
  return firstScalar(
    item.shopping_url,
    item.product_url,
    item.merchant_url,
    item.link,
    item.url,
    item.special_offer_info?.url
  );
}

function looksLikeProduct(item) {
  const title = firstScalar(item?.title, item?.product_title, item?.name);
  if (!title) return false;

  return Boolean(
    firstScalar(item?.seller, item?.shop_name, item?.merchant) ||
      item?.price !== undefined ||
      item?.product_id ||
      item?.gid ||
      item?.data_docid ||
      getImageUrl(item) ||
      getProductUrl(item)
  );
}

// Recursively pull products out of nested Shopping groups / carousels.
function flattenShoppingItems(items, output = []) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    if (looksLikeProduct(item)) output.push(item);
    if (Array.isArray(item.items)) flattenShoppingItems(item.items, output);
  }
  return output;
}

function collectShoppingItems(raw) {
  const resultBlocks = raw?.tasks?.[0]?.result || [];
  const topLevelItems = resultBlocks.flatMap((block) =>
    Array.isArray(block?.items) ? block.items : []
  );
  return flattenShoppingItems(topLevelItems);
}

function simplifyShoppingResults(raw) {
  const items = collectShoppingItems(raw);
  const seen = new Set();

  return items
    .map((item, index) => {
      const title = firstScalar(item.title, item.product_title, item.name, "POZi product");
      const url = getProductUrl(item);
      const store = getStore(item);
      const domain = firstScalar(item.domain, item.website, normalizeDomain(url));

      const row = {
        title,
        url,
        image_url: getImageUrl(item),
        price: normalizePrice(item),
        store,
        domain,
        description: normalizeDescription(item),
        rating: normalizeRating(item),
        reviews_count: normalizeReviewCount(item),
        product_id: firstScalar(item.product_id, item.gid, item.data_docid),
        rank: firstScalar(item.rank_group, item.rank_absolute, item.rank, index + 1),
        source: "dataforseo_google_shopping"
      };

      return { item, row };
    })
    // Must have a title and a usable link (no dead href="#" cards).
    .filter(({ row }) => row.title && row.url)
    // Approved retailers only — same closed policy as organic search.
    .filter(({ row }) => isApprovedRetailer(row))
    // Drop duplicate products.
    .filter(({ row }) => {
      const key = String(
        row.product_id || `${row.store}|${row.title}|${row.url}`
      ).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ row }) => row)
    .slice(0, 16);
}

async function dataForSeoFetch(url, login, password, body = null) {
  const auth = Buffer.from(`${login}:${password}`).toString("base64");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const options = {
      method: body ? "POST" : "GET",
      signal: controller.signal,
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json"
      }
    };

    if (body) options.body = JSON.stringify(body);

    const response = await fetch(url, options);
    const rawText = await response.text();

    let data;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = {};
    }

    return { response, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

function getDataForSeoError(data, fallback) {
  return data?.tasks?.[0]?.status_message || data?.status_message || fallback;
}

// ── mode:"start" — create the task and return immediately, no polling ────────
async function handleStart(payload, login, password) {
  const query = String(payload.query || "").trim();
  const location = String(payload.location || "United States").trim();
  const language = String(payload.language || "English").trim();
  const depth = clampInteger(payload.depth, 1, 40, 10);

  if (!query) {
    return jsonResponse(400, { ok: false, error: "Missing product search query." });
  }

  if (query.length > 700) {
    return jsonResponse(413, { ok: false, error: "Product search query is too long." });
  }

  // Real geo-targeting when the app resolved coordinates ("lat,lng,radius_km").
  // DataForSEO rejects location_name and location_coordinate together, so it's
  // one or the other — coordinates win, national name is the fallback.
  const locationCoordinate = String(payload.location_coordinate || "").trim();
  const validCoordinate = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?(,\d+)?$/.test(locationCoordinate);

  const task = {
    keyword: query,
    language_name: language,
    depth,
    priority: TASK_PRIORITY
  };
  if (validCoordinate) task.location_coordinate = locationCoordinate;
  else task.location_name = location;

  const taskBody = [task];

  const startedAt = Date.now();

  try {
    const post = await dataForSeoFetch(DATAFORSEO_TASK_POST, login, password, taskBody);

    const postTopStatus = Number(post.data?.status_code || 0);
    const postTask = post.data?.tasks?.[0];
    const postTaskStatus = Number(postTask?.status_code || 0);

    if (!post.response.ok || postTopStatus >= 40000 || postTaskStatus >= 40000) {
      console.error("POZi product start FAILED: " + JSON.stringify({
        http: post.response.status,
        top_status: postTopStatus,
        task_status: postTaskStatus,
        message: getDataForSeoError(post.data, "no message"),
        ms: Date.now() - startedAt
      }));
      return jsonResponse(post.response.ok ? 502 : post.response.status, {
        ok: false,
        error: getDataForSeoError(post.data, "DataForSEO product task creation failed."),
        dataforseo_status: postTaskStatus || postTopStatus || null
      });
    }

    const taskId = postTask?.id;
    if (!taskId) {
      console.error("POZi product start: no task id", JSON.stringify({
        top_status: postTopStatus, task_status: postTaskStatus,
        message: getDataForSeoError(post.data, "")
      }));
      return jsonResponse(502, {
        ok: false,
        error: "DataForSEO did not return a product task ID."
      });
    }

    /* SAY THAT THE TASK WAS CREATED. Added 2026-12-20: this function only ever wrote to
       the log when something THREW, and DataForSEO reports problems by RETURNING an
       error, so a failing product search said nothing at all. The page showed six quick
       links, the cards never arrived, and there was nothing anywhere to explain it. */
    console.log("POZi product start: " + JSON.stringify({
      task_id: taskId, ms: Date.now() - startedAt, priority: TASK_PRIORITY, depth, query
    }));

    return jsonResponse(200, {
      ok: true,
      pending: true,
      task_id: taskId,
      query,
      location,
      source: "dataforseo_google_shopping"
    });
  } catch (error) {
    const timedOut = error?.name === "AbortError";
    console.error("POZi product search (start) error:", error);
    return jsonResponse(timedOut ? 504 : 500, {
      ok: false,
      error: timedOut
        ? "POZi product task creation timed out."
        : error?.message || "Unknown POZi product search server error."
    });
  }
}

// ── mode:"poll" — check the task exactly ONCE, no internal loop ──────────────
async function handlePoll(payload, login, password) {
  const taskId = String(payload.task_id || "").trim();

  if (!taskId) {
    return jsonResponse(400, { ok: false, error: "Missing task_id for product poll." });
  }

  try {
    const get = await dataForSeoFetch(
      `${DATAFORSEO_TASK_GET}/${encodeURIComponent(taskId)}`,
      login,
      password
    );

    if (!get.response.ok) {
      return jsonResponse(200, {
        ok: true,
        pending: true,
        task_id: taskId,
        message: getDataForSeoError(get.data, "DataForSEO product result request failed.")
      });
    }

    const topStatus = Number(get.data?.status_code || 0);
    const task = get.data?.tasks?.[0];
    const taskStatus = Number(task?.status_code || 0);
    const taskMessage = task?.status_message || get.data?.status_message || "";

    const rawItems = collectShoppingItems(get.data);

    if (rawItems.length > 0) {
      const results = simplifyShoppingResults(get.data);
      /* raw vs kept matters: "no cards" from DataForSEO and "no cards after our
         approved-retailer filter" need opposite fixes, and they look identical from
         the page. Same ambiguity that cost a day on the organic side. */
      console.log("POZi product poll: " + JSON.stringify({
        task_id: taskId, raw_items: rawItems.length, kept: results.length
      }));
      return jsonResponse(200, {
        ok: true,
        pending: false,
        task_id: taskId,
        source: "dataforseo_google_shopping",
        count: results.length,
        results
      });
    }

    // 40601 / 40602 are still processing — the frontend will poll again.
    if (PENDING_TASK_STATUSES.has(taskStatus)) {
      return jsonResponse(200, { ok: true, pending: true, task_id: taskId, dataforseo_status: taskStatus });
    }

    // Genuine terminal error — surface it (frontend treats a caught error same
    // as an empty result and keeps the organic links visible).
    if (topStatus >= 40000 || taskStatus >= 40000) {
      console.error("POZi product poll FAILED: " + JSON.stringify({
        task_id: taskId, top_status: topStatus, task_status: taskStatus,
        message: taskMessage || "no message"
      }));
      return jsonResponse(502, {
        ok: false,
        error: taskMessage || "DataForSEO product task returned an error.",
        dataforseo_status: taskStatus || topStatus || null,
        task_id: taskId
      });
    }

    // Task completed cleanly but with no Shopping products.
    if (taskStatus === 20000 && Array.isArray(task?.result)) {
      console.log("POZi product poll: task finished with NO shopping products " +
        JSON.stringify({ task_id: taskId, result_blocks: task.result.length }));
      return jsonResponse(200, {
        ok: true,
        pending: false,
        task_id: taskId,
        source: "dataforseo_google_shopping",
        count: 0,
        results: [],
        message: "No Google Shopping product results were returned."
      });
    }

    // Anything else unrecognized: treat as still-processing rather than fail —
    // the frontend's own ~40s budget is the real backstop.
    return jsonResponse(200, {
      ok: true,
      pending: true,
      task_id: taskId,
      dataforseo_status: taskStatus || topStatus || null
    });
  } catch (error) {
    const timedOut = error?.name === "AbortError";
    console.error("POZi product search (poll) error:", error);
    return jsonResponse(timedOut ? 504 : 500, {
      ok: false,
      error: timedOut
        ? "POZi product poll timed out."
        : error?.message || "Unknown POZi product search server error."
    });
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return jsonResponse(200, { ok: true });
  }

  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed. Use POST." });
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
    return jsonResponse(400, { ok: false, error: "Invalid JSON body." });
  }

  const mode = String(payload.mode || "").trim().toLowerCase();

  if (mode === "start") return handleStart(payload, login, password);
  if (mode === "poll") return handlePoll(payload, login, password);

  return jsonResponse(400, {
    ok: false,
    error: 'Missing or invalid "mode" — expected "start" or "poll".'
  });
};
 
