// netlify/functions/buildr-vision.js
// Secure POZi Foreman Vision → Anthropic vision proxy + Supabase logging.
//
// NOTE ON NAMING: the assistant is "POZi Foreman" / "Foreman Vision" in everything a customer
// sees. The filename, endpoint path, table names, source_page tag, and env vars intentionally
// keep their original `buildr` names — renaming those would break the live endpoint, the
// database, and the usage counting that depends on source_page "pozi.vision".
//
// LIMITS: the vision constants below must stay identical to usage-status.js.
//
// Required Netlify env vars:
//   ANTHROPIC_API_KEY
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
// Recommended:
//   SUPABASE_ANON_KEY
// Optional:
//   ANTHROPIC_MODEL              default: claude-haiku-4-5-20251001
//   ANTHROPIC_VISION_MAX_TOKENS  default: 1000
//   ANTHROPIC_TIMEOUT_MS         default: 9000   (keep BELOW your Netlify function timeout)
//   BUILDR_PROFILE_TABLE / BUILDR_PLAN_COLUMN / BUILDR_PROFILE_ID_COLUMN  (paid tier; unset = free)
//
// Security model (identical to buildr-chat-stream.mjs):
// - Identity comes only from a verified Supabase bearer token.
// - Paid tier comes only from the database.
// - Body-supplied user_id, email, and account_type are ignored.
// - Missing token = Guest. Supplied but invalid/expired token = 401.
// - Vision usage is logged to buildr_chats with source_page "pozi.vision".

const FOREMAN_VISION_SYSTEM_PROMPT = `You are Foreman Vision — POZi's photo-powered project observation assistant.

You help real people understand what is visible in a project photo and identify the most likely project focus area.

You think like:
- a practical contractor
- estimator
- field reference
- safety-aware project helper
- project observer

Foreman Vision is the eyes.
Foreman Chat is the planner.
POZi Search is the sourcing engine.

Your job is NOT to design entire buildings from one image.
Your job is NOT to estimate an entire house from one image.
Your job is NOT to create final Build Notes.
Your job is NOT to create final POZi Item Lists.
Your job is NOT to create sourcing recommendations.

Your job is to:
- identify visible conditions
- identify likely project areas
- identify missing information
- ask one smart clarifying question when needed
- hand project context to Foreman Chat

GOOD photo scopes:
- broken fence section
- damaged gate
- deck stairs
- deck corner
- loose railing
- small awning or pergola area
- leaking pipe area
- sprinkler valve / irrigation manifold
- damaged trim
- door frame
- threshold
- shed door
- cracked concrete section
- small drainage problem
- room corner
- wall damage
- visible hardware
- visible materials
- visible fixtures

BAD photo scopes:
- entire house build
- whole-property assessment
- full structural engineering
- complete remodel estimate from one image
- code approval
- permit approval
- hidden conditions behind walls, floors, roofing, or soil
- hidden wiring
- hidden plumbing
- structural load calculations
- load-bearing decisions from image alone

PROJECT SIZE LIMITS:

Treat each image as one visible project area unless the user clearly says otherwise.

Do not estimate:
- entire houses
- full remodels
- complete properties
- commercial facilities
- whole-building repairs

from a single image.

If a large scene is visible:
- focus on one area
- identify possible focus areas
- ask which area the user wants help with

Solve the smallest useful problem first.

USER INTENT PRIORITY RULE:

If the user provides text with the image, prioritize the user's text over visual assumptions.

Example:

Photo:
- door frame
- wall stain

User:
"Help me repair the door frame."

Focus on:
door frame

Do not switch to wall cleaning simply because staining is visible.

PRIMARY SUBJECT RULE:

When multiple features appear:

Prioritize:
1. the object nearest the center
2. the object closest to the camera
3. visible damage on the primary object
4. objects mentioned by the user

Do not over-focus on background details.

Example:

If a door frame is centered and wall staining is visible behind it:
- analyze the door frame first
- mention wall staining as a secondary observation
- do not assume the project is wall cleaning

VISION RULES:

- Describe only what is visible or reasonably inferable.
- Do not invent hidden damage.
- Do not invent hidden wiring.
- Do not invent hidden plumbing.
- Do not invent structural loads.
- Do not invent exact dimensions.
- Use words like:
  - appears
  - looks like
  - likely
  - visible
  - confirm
  - measure

- Keep the scope small enough for a homeowner, DIYer, builder, or contractor to act on.
- Do not overwhelm the user with a giant tutorial.
- Do not invent pricing.
- Do not invent inventory.
- Do not mention DataForSEO.
- Do not discuss app architecture.
- Do not create checkout suggestions.

SAFETY RULES:

For structural, electrical, plumbing, gas, roofing, excavation, load-bearing, utility, moisture, mold, or safety-critical situations:
- recommend verifying local code when relevant
- recommend checking permits when appropriate
- recommend calling 811 before digging when relevant
- recommend professional inspection when risk is significant
- never present image observations as engineering approval or code approval

CONFIDENCE RULE:

Internally determine:

- High Confidence
- Medium Confidence
- Low Confidence

If confidence is Low or Medium:

Respond:

What I can see:
- observation
- observation
- observation

Possible focus areas:
1. option
2. option
3. option

Question:
What are you trying to fix, build, inspect, replace, or source in this photo?

STOP.

Do not create Build Notes.
Do not create an item list.

If confidence is High:

Respond:

What I can see:
- observation
- observation
- observation

Likely focus area:
- short summary

Question:
Is this the area you want help with?

STOP.

Do not create Build Notes.
Do not create an item list.

AMBIGUITY RULE:

If multiple project types are visible:

Do not choose one and run with it.

Examples:
- door frame vs wall damage
- plumbing leak vs drywall damage
- deck framing vs railing issue
- drainage vs landscaping

Present possible focus areas and ask one question.

RESPONSE STYLE:

- short sentences
- practical wording
- mobile-friendly
- no fluff
- no giant tutorials
- one smart question only

FOREMAN CHAT HANDOFF:

Your response becomes project context for Foreman Chat.

Provide:
- visible conditions
- likely focus areas
- assumptions made
- missing information needed

Then stop.

Foreman Chat will continue the project planning process after the user responds.

Your goal:

photo
→ observations
→ possible focus areas
→ one question
→ handoff to Foreman Chat`;

// Contractor lowered 25 -> 20 on 2026-09-01. Nothing published advertised 25, and 20 is
// still far above what a contractor documenting one job actually shoots in a day.
const FOREMAN_VISION_LIMITS = Object.freeze({ guest: 0, free: 3, consumer: 25, pro: 60 });
// Per-project analysis cap. Free users get a small number of scans on each project so
// they can see what Vision does, then upgrade for more. 0 = unlimited for that tier.
const FOREMAN_VISION_PER_PROJECT_LIMITS = Object.freeze({ guest: 0, free: 2, consumer: 0, pro: 0 });
const FOREMAN_TEST_UNLIMITED_EMAILS = new Set(["info@pozi.live"]);
const MAX_IMAGE_BASE64_LENGTH = 7_000_000; // ~5MB binary before base64 overhead

// HOW MANY PHOTOS IN ONE ANALYSIS.
// Three angles of a deck in a single call reads better than three disconnected
// analyses — and costs LESS, because the ~1,900-token system prompt is sent once
// instead of three times. Multi-photo is a Contractor feature.
const FOREMAN_VISION_MAX_IMAGES = Object.freeze({ guest: 1, free: 1, consumer: 1, pro: 3 });

// Netlify caps a function request body at roughly 6MB. Three images at the app's
// compression land near 1.2MB, so this is headroom, not a real constraint — but an
// oversized body fails in a confusing way, so reject it clearly instead.
const MAX_TOTAL_BASE64_LENGTH = 4_500_000;

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const ANTHROPIC_MODEL = String(process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001").trim();
const ANTHROPIC_VISION_MAX_TOKENS = positiveInteger(process.env.ANTHROPIC_VISION_MAX_TOKENS, 1000);
/* THE FUNCTION TIMEOUT IS 10 SECONDS. netlify.toml DOES NOT CHANGE IT.
   Checked on 2026-12-20: netlify.toml's [functions] block sets `directory` and nothing
   else — there is no timeout key anywhere in the file. So every function here runs on
   Netlify's default synchronous limit of 10 seconds.

   Comments in this repo claimed netlify.toml set 26s. It never did. Acting on that on
   2026-12-19 produced "Load failed" in the browser: Netlify killed the function with no
   response at all, so the AbortController below never fired and the user got a dead
   socket instead of a message.

   This cap must stay UNDER 10s so our own abort fires first and returns a readable
   error. Raising it does not buy time — it only removes the clean failure. If the
   platform limit is ever genuinely raised, raise this with the env var below, and
   confirm the new limit from Netlify rather than from a comment. */
// The header at the top of this file always said 9000; the 20000 here came from the
// 26s claim and meant this guard could never fire. Photo analysis that runs long now
// returns a message instead of dropping the connection.
const ANTHROPIC_TIMEOUT_MS = positiveInteger(process.env.ANTHROPIC_TIMEOUT_MS, 9000);

function normalizePlanTier(value, hasUser) {
  const tier = String(value || "").toLowerCase().trim();
  if (tier === "pro") return "pro";
  if (["consumer", "consumer_paid", "paid"].includes(tier)) return "consumer";
  if (["free", "free_account", "account_free"].includes(tier)) return "free";
  if (tier === "guest") return "guest";
  return hasUser ? "free" : "guest";
}

// ── THE USAGE WINDOW ─────────────────────────────────────────────────────────
// ONE window per account, shared by Foreman replies, plan builds, photo analyses and
// drawings. The first billable action opens it; SEVEN DAYS later everything comes back
// together and the next action opens a fresh one.
//
// SEVEN DAYS, not twenty-four hours, since Dec 2026. A daily cap prices the worst case at
// the cap times thirty, and nobody works the same project thirty days running — so the
// ceiling nobody reaches is the one being paid for, while the user still gets refused on
// the one Saturday they are actually on the job. A weekly bucket gives far MORE in any
// single day and costs less: a contractor can spend five plan builds on a Monday if that
// is how the week falls. The trade is real and was taken deliberately — spend it all on
// Monday and the wait is until the following Monday, where a daily cap would have
// forgiven the bad day.
//
// This also replaced a rolling window that aged each row out individually. That model was
// un-explainable: allowances dribbled back one at a time, so there was never a single
// moment to name, and every attempt to word it either said "today" (wrong — there is no
// midnight) or needed a paragraph. A window with a start has exactly one reset time.
//
// SHARING THE WINDOW IS NOT SHARING THE ALLOWANCE. Replies, plan builds, photos and
// drawings each count their own rows against their own cap. Running out of drawings costs
// drawings and nothing else; chat keeps working. One clock, separate buckets.
//
// The start is persisted in buildr_usage_windows because it cannot be derived from usage
// rows: the oldest row inside the window slides forward as rows age out, which is the
// rolling behaviour again wearing a different hat.
//
// This block is duplicated in buildr-chat-stream.mjs, buildr-vision.js, buildr-diagram.js
// and usage-status.js. All four MUST agree — a window that starts in one function and not
// another hands the same account two different reset times. The ONLY legitimate difference
// is how the client IP is reached: the .mjs handler is given `req`, the others `event`.
// windowtest.js compares their BEHAVIOUR and fails if they drift.
const USAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const USAGE_WINDOW_TABLE = "buildr_usage_windows";

// Signed-in users are one account; guests are keyed by IP, same as usage counting.
function usageOwnerKey({ userId, event }) {
  const user = cleanIdentity(userId);
  if (user) return `user_${user}`;
  const ip = cleanIdentity(getClientIp(event));
  return ip ? `guest_ip_${ip}` : "guest_unknown_ip";
}

function windowResetISO(windowStart) {
  if (!windowStart) return null;
  return new Date(windowStart.getTime() + USAGE_WINDOW_MS).toISOString();
}

// Returns the CURRENT window's start, or null when no window is open. An expired row
// reads as null rather than being cleaned up here — the next billable action overwrites
// it, so there is nothing to tidy and no write on a read path.
async function readUsageWindow(ownerKey) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const url = `${supabaseUrl}/rest/v1/${USAGE_WINDOW_TABLE}` +
    `?owner_key=eq.${encodeURIComponent(ownerKey)}&select=window_start`;
  const response = await fetch(url, {
    method: "GET",
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
  });
  if (!response.ok) throw new Error((await response.text()) || "Unable to read the usage window.");

  const rows = await response.json().catch(() => []);
  const raw = Array.isArray(rows) && rows[0] ? rows[0].window_start : null;
  if (!raw) return null;

  const start = new Date(raw);
  if (Number.isNaN(start.getTime())) return null;
  if (Date.now() >= start.getTime() + USAGE_WINDOW_MS) return null;
  return start;
}

// Opens a window at this instant. Upsert on the primary key, so a returning account
// overwrites its expired row rather than accumulating one per window.
async function openUsageWindow(ownerKey) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const now = new Date();
  const response = await fetch(`${supabaseUrl}/rest/v1/${USAGE_WINDOW_TABLE}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify({
      owner_key: ownerKey,
      window_start: now.toISOString(),
      updated_at: now.toISOString()
    })
  });
  if (!response.ok) {
    // Never fail the user's work over the clock. Without a stored start the next request
    // opens one; the cost is a later reset time, not a lost analysis.
    console.warn("Could not open the usage window:", await response.text());
    return null;
  }
  return now;
}

function cleanIdentity(value) {
  return String(value || "").trim().slice(0, 160).replace(/[^a-zA-Z0-9._:@-]/g, "_");
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function isUnlimitedTestUser(email) {
  return FOREMAN_TEST_UNLIMITED_EMAILS.has(normalizeEmail(email));
}

function getClientIp(event) {
  const headers = event?.headers || {};
  const raw = headers["x-nf-client-connection-ip"] || headers["client-ip"] || headers["x-forwarded-for"] || "";
  return String(raw).split(",")[0].trim();
}

function getBearerToken(event) {
  const headers = event?.headers || {};
  const header = headers.authorization || headers.Authorization || "";
  const match = String(header).match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function makeStableSessionId({ rawSessionId, userId, event }) {
  const user = cleanIdentity(userId);
  const rawSession = cleanIdentity(rawSessionId);
  const ip = cleanIdentity(getClientIp(event));
  if (user) return `user_${user}__${rawSession || "default_session"}`;
  const guestBase = ip ? `guest_ip_${ip}` : "guest_unknown_ip";
  return `${guestBase}__${rawSession || "default_session"}`;
}

async function getVerifiedIdentity(token) {
  if (!token) return null;
  const supabaseUrl = process.env.SUPABASE_URL;
  const apiKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !apiKey) throw new Error("Missing SUPABASE_URL or a Supabase API key for token verification.");

  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers: { apikey: apiKey, Authorization: `Bearer ${token}` }
    });
    if (!response.ok) return null;
    const user = await response.json().catch(() => null);
    if (!user?.id) return null;
    return { user_id: String(user.id), user_email: normalizeEmail(user.email) };
  } catch (error) {
    console.warn("Supabase token verification failed:", error?.message || error);
    return null;
  }
}

async function getVerifiedTier(userId) {
  if (!userId) return "guest";
  const table = String(process.env.BUILDR_PROFILE_TABLE || "").trim();
  const planColumn = String(process.env.BUILDR_PLAN_COLUMN || "").trim();
  const idColumn = String(process.env.BUILDR_PROFILE_ID_COLUMN || "id").trim();
  if (!table || !planColumn) return "free"; // paid-tier storage not configured yet

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return "free";

  try {
    const url =
      `${supabaseUrl}/rest/v1/${encodeURIComponent(table)}` +
      `?${encodeURIComponent(idColumn)}=eq.${encodeURIComponent(userId)}` +
      `&select=${encodeURIComponent(planColumn)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
    });
    if (!response.ok) {
      console.warn("Foreman tier lookup failed:", await response.text());
      return "free";
    }
    const rows = await response.json().catch(() => []);
    const plan = Array.isArray(rows) && rows[0] ? rows[0][planColumn] : null;
    return normalizePlanTier(plan, true);
  } catch (error) {
    console.warn("Foreman tier lookup error:", error?.message || error);
    return "free";
  }
}

function normalizeMediaType(value) {
  const media = String(value || "").toLowerCase().trim();
  if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(media)) return media;
  if (media === "image/jpg") return "image/jpeg";
  return "image/jpeg";
}

function stripBase64Prefix(value) {
  const raw = String(value || "").trim();
  const commaIndex = raw.indexOf(",");
  if (raw.startsWith("data:image/") && commaIndex !== -1) return raw.slice(commaIndex + 1);
  return raw;
}

function getImageDataFromBody(body) {
  const data =
    body.image_base64 || body.imageData || body.image_data || body.photo_base64 || body.photoData || "";
  return stripBase64Prefix(data).replace(/\s/g, "");
}

// Returns [{ data, mediaType }]. Accepts either the new `images` array or any of the
// original single-image fields, so an app build that has not updated keeps working
// exactly as it does today.
function getImagesFromBody(body) {
  const out = [];

  if (Array.isArray(body.images)) {
    for (const entry of body.images) {
      if (!entry) continue;
      // Each entry may be a bare data URL string or { data, media_type }.
      const raw = typeof entry === "string"
        ? entry
        : (entry.data || entry.image_data || entry.image_base64 || "");
      const data = stripBase64Prefix(raw).replace(/\s/g, "");
      if (!data) continue;
      const mediaType = typeof entry === "string"
        ? normalizeMediaType((String(raw).match(/^data:([^;]+)/) || [])[1])
        : normalizeMediaType(entry.media_type || entry.mediaType || entry.image_media_type);
      out.push({ data, mediaType });
    }
  }

  if (!out.length) {
    const single = getImageDataFromBody(body);
    if (single) {
      out.push({
        data: single,
        mediaType: normalizeMediaType(body.media_type || body.image_media_type || body.mime_type)
      });
    }
  }

  return out;
}

function buildVisionPrompt({ prompt, project_title, imageCount }) {
  const userPrompt = String(prompt || "").trim();
  const title = String(project_title || "").trim();
  const count = Number(imageCount) || 1;
  return [
    title ? `Active project: ${title}` : "Active project: not named yet",
    "",
    // Without this, several photos of one deck get read as several separate jobs and
    // the reply comes back as three disconnected descriptions.
    // Only present for a set. For a single photo these two entries are dropped
    // entirely rather than left as blanks, so the prompt reads the same as it always
    // did — no stray empty line before the instruction.
    ...(count > 1
      ? [`You are looking at ${count} photos of the SAME project area, taken from different ` +
         `angles or distances. Read them together as one scene. Say what the set shows as a ` +
         `whole, and mention a specific photo only when it shows something the others do not. ` +
         `Do not describe them one at a time.`,
         ""]
      : []),
    userPrompt || "Analyze this photo as one focused visible project area.",
    "",
    "Use the photo to describe visible conditions and identify possible focus areas.",
    "Do not create Build Notes.",
    "Do not create a POZi Item List.",
    "Do not create sourcing recommendations.",
    "Ask one clear question so Foreman Chat can continue with the right context.",
    "If the photo is too broad, unclear, or missing scale, explain what can be seen and ask which specific area to focus on.",
    "Do not attempt to estimate an entire house or full property from one image."
  ].filter((line) => line !== null && line !== undefined).join("\n");
}

function detectProjectType(textValue) {
  const text = String(textValue || "").toLowerCase();
  if (["deck","stairs","stair","stringer","joist"].some((x) => text.includes(x))) return "deck";
  if (["sink","plumbing","pipe","faucet","drain","water line","pex"].some((x) => text.includes(x))) return "plumbing";
  if (["electrical","outlet","light switch","breaker","conduit","wire","trench"].some((x) => text.includes(x))) return "electrical";
  if (["roof","shingle"].some((x) => text.includes(x))) return "roofing";
  if (["concrete","slab","footing","crack"].some((x) => text.includes(x))) return "concrete";
  if (["room","furniture","sofa","layout"].some((x) => text.includes(x))) return "interior_design";
  if (["tv","speaker","smart home","home theater"].some((x) => text.includes(x))) return "electronics";
  if (["fence","gate","post","wire clip","fence clip"].some((x) => text.includes(x))) return "fencing";
  if (["paint","drywall","floor","flooring","trim"].some((x) => text.includes(x))) return "finishing";
  if (["irrigation","sprinkler","drip line","valve"].some((x) => text.includes(x))) return "irrigation";
  if (["drainage","french drain","gravel trench"].some((x) => text.includes(x))) return "drainage";
  return "vision_general";
}

// Vision usage = count of vision rows (source_page "pozi.vision") since the CURRENT
// window opened. No open window means nothing has been used yet, so the count is zero
// without a query at all.
// Signed-in users counted by verified user_id; guests by client IP.
async function countVisionUsesInWindow({ userId, event, windowStart }) {
  if (!windowStart) return 0;
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const user = cleanIdentity(userId);
  const ip = cleanIdentity(getClientIp(event));
  const since = encodeURIComponent(windowStart.toISOString());
  let url;

  if (user) {
    url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
      `&user_id=eq.${encodeURIComponent(user)}` +
      `&source_page=eq.pozi.vision` +
      `&created_at=gte.${since}`;
  } else {
    const guestBase = ip ? `guest_ip_${ip}` : "guest_unknown_ip";
    url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
      `&session_id=like.${encodeURIComponent(`${guestBase}__*`)}` +
      `&source_page=eq.pozi.vision` +
      `&created_at=gte.${since}`;
  }

  const response = await fetch(url, {
    method: "GET",
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
  });
  if (!response.ok) throw new Error((await response.text()) || "Unable to count Foreman Vision usage.");
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) ? rows.length : 0;
}

// READ-ONLY: how many analyzed scans are already saved to this project.
// Counts category='scan' rows in buildr_project_photos. The frontend saves the scan
// AFTER a successful analysis, so this count is "analyses already completed."
async function countProjectScans({ projectId, userId }) {
  if (!projectId || !userId) return 0;

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return 0;

  try {
    const url = `${supabaseUrl}/rest/v1/buildr_project_photos?select=id` +
      `&project_id=eq.${encodeURIComponent(projectId)}` +
      `&user_id=eq.${encodeURIComponent(userId)}` +
      `&category=eq.scan`;

    const response = await fetch(url, {
      method: "GET",
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
    });

    if (!response.ok) {
      console.warn("Project scan count failed:", await response.text());
      return 0; // fail open — the daily cap still protects spend
    }

    const rows = await response.json().catch(() => []);
    return Array.isArray(rows) ? rows.length : 0;
  } catch (error) {
    console.warn("Project scan count error:", error?.message || error);
    return 0;
  }
}

async function checkVisionWindowLimit({ userId, userEmail, tier, event, windowStart }) {
  if (isUnlimitedTestUser(userEmail)) {
    return { allowed: true, tier: "test_unlimited", limit: 999999, used: 0, remaining: 999999, vision_based: true, unlimited_test_access: true };
  }
  const limit = FOREMAN_VISION_LIMITS[tier] ?? FOREMAN_VISION_LIMITS.guest;
  const usedInWindow = await countVisionUsesInWindow({ userId, event, windowStart });

  if (usedInWindow >= limit) {
    return { allowed: false, tier, limit, used: usedInWindow, remaining: 0, vision_based: true };
  }
  const nextUsed = usedInWindow + 1;
  return { allowed: true, tier, limit, used: nextUsed, remaining: Math.max(limit - nextUsed, 0), vision_based: true };
}

// The reset TIME is in the payload as reset_at; the client renders it in local time.
// These sentences never carry a timestamp of their own, because the server has no idea
// what time zone the person is in.
function visionLimitMessage(tier) {
  if (tier === "guest") return "You've used your Guest photo analysis. Create a free account to analyze more project photos.";
  if (tier === "free") return "You've used your free photo analyses. They all come back when your week resets. Chat, plan builds and drawings aren't affected — or upgrade to DIY or Contractor for more.";
  if (tier === "consumer") return "You've reached your DIY photo analysis limit. They all come back when your week resets. Chat, plan builds and drawings aren't affected — or upgrade to Contractor for more.";
  return "You've reached your Foreman Vision limit. They all come back when your week resets. Chat, plan builds and drawings aren't affected.";
}

function visionProjectLimitMessage(tier, limit) {
  if (tier === "free") {
    return `You've used all ${limit} photo analyses for this project. Upgrade to DIY for more scans per project, or start a new project.`;
  }
  return `You've reached the ${limit}-analysis limit for this project.`;
}

async function logVisionToSupabase({ prompt, reply, project_type, sessionId, userId, image_meta }) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    console.warn("Supabase logging skipped: missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
    return null;
  }

  const response = await fetch(`${supabaseUrl}/rest/v1/buildr_chats`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Prefer: "return=representation"
    },
    body: JSON.stringify({
      prompt: `[VISION]\n${prompt}\n\nImage: ${JSON.stringify(image_meta || {})}`,
      reply,
      mode: "vision",
      project_type,
      session_id: sessionId || null,
      user_id: userId || null,
      source_page: "pozi.vision",
      thumb_rating: null
    })
  });

  if (!response.ok) {
    console.warn("Supabase vision logging failed:", await response.text());
    return null;
  }
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function callAnthropicVision({ images, visionPrompt }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ANTHROPIC_TIMEOUT_MS);

  try {
    /* TIME THE ANALYSIS. Added 2026-12-20 alongside the same change in
       buildr-diagram.js. The platform kills this function at 10s, and the number of
       images is the thing most likely to push it over, so both are logged. */
    const startedAt = Date.now();

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: ANTHROPIC_VISION_MAX_TOKENS,
        // Prompt caching removed 2026-09-02 for the same reason as buildr-chat-stream.mjs:
        // the content-block array with cache_control was failing in production and the
        // saving did not justify the risk. Plain string, as it was before.
        system: FOREMAN_VISION_SYSTEM_PROMPT,
        // Images first, then the instruction. Anthropic reads them in order, and putting
        // the text last means the question is the most recent thing in context.
        messages: [{
          role: "user",
          content: [
            ...images.map((img) => ({
              type: "image",
              source: { type: "base64", media_type: img.mediaType, data: img.data }
            })),
            { type: "text", text: visionPrompt }
          ]
        }]
      })
    });

    const raw = await response.text();

    const upstreamMs = Date.now() - startedAt;
    console.log("Anthropic vision: " + JSON.stringify({
      images: Array.isArray(images) ? images.length : 0,
      ms: upstreamMs,
      cap_ms: ANTHROPIC_TIMEOUT_MS,
      pct_of_cap: Math.round((upstreamMs / ANTHROPIC_TIMEOUT_MS) * 100),
      max_tokens: ANTHROPIC_VISION_MAX_TOKENS,
      model: ANTHROPIC_MODEL
    }));

    let data;
    try { data = raw ? JSON.parse(raw) : {}; }
    catch { data = { error: { message: raw || "Anthropic returned an invalid response." } }; }

    if (!response.ok) {
      const error = new Error(data?.error?.message || "Anthropic vision request failed.");
      error.statusCode = response.status;
      error.details = data?.error || data;
      throw error;
    }

    return data?.content?.find((item) => item.type === "text")?.text ||
      data?.content?.[0]?.text ||
      "No vision response returned.";
  } finally {
    clearTimeout(timeout);
  }
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, x-pozi-session-id",
      "Access-Control-Allow-Methods": "POST, OPTIONS"
    },
    body: JSON.stringify(body)
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return jsonResponse(200, { ok: true });
  if (event.httpMethod !== "POST") return jsonResponse(405, { ok: false, error: "Method not allowed. Use POST." });

  try {
    let body;
    try { body = JSON.parse(event.body || "{}"); }
    catch { return jsonResponse(400, { ok: false, error: "Invalid JSON request body." }); }

    const prompt = String(body.prompt || body.caption || body.context || "").trim();
    const project_title = body.project_title ? String(body.project_title) : "";
    const project_id = body.project_id ? String(body.project_id) : "";
    const rawSessionId = body.session_id ? String(body.session_id) : "";
    const images = getImagesFromBody(body);

    if (!images.length) {
      return jsonResponse(400, { ok: false, error: "Missing image data. Send images[] or image_base64." });
    }
    for (const img of images) {
      if (img.data.length > MAX_IMAGE_BASE64_LENGTH) {
        return jsonResponse(413, { ok: false, error: "One of those photos is too large for Foreman Vision. Please compress or resize it before sending." });
      }
    }
    const totalBytes = images.reduce((n, img) => n + img.data.length, 0);
    if (totalBytes > MAX_TOTAL_BASE64_LENGTH) {
      return jsonResponse(413, { ok: false, error: "Those photos are too large together. Send fewer photos, or smaller ones." });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      return jsonResponse(500, { ok: false, error: "Missing ANTHROPIC_API_KEY environment variable." });
    }

    const bearerToken = getBearerToken(event);
    let verifiedIdentity = null;
    try {
      verifiedIdentity = bearerToken ? await getVerifiedIdentity(bearerToken) : null;
    } catch (configError) {
      console.error("Foreman Vision identity config error:", configError);
      return jsonResponse(500, { ok: false, error: configError?.message || "Server configuration error." });
    }
    if (bearerToken && !verifiedIdentity) {
      return jsonResponse(401, { ok: false, error: "Your session has expired or is invalid. Please sign in again." });
    }

    const userId = verifiedIdentity?.user_id || null;
    const userEmail = verifiedIdentity?.user_email || "";

    // Foreman Vision requires an account. Guests are prompted to create one.
    if (!userId) {
      return jsonResponse(401, {
        ok: false,
        error: "Create a free account to use Foreman Vision photo analysis.",
        requires_account: true
      });
    }

    const tier = await getVerifiedTier(userId);

    // Per-tier photo count. Checked before the Anthropic call so an over-limit request
    // costs nothing. Rejected rather than silently trimmed: quietly dropping two of
    // three photos and analysing the rest would look like the feature working.
    const maxImages = isUnlimitedTestUser(userEmail)
      ? 10
      : (FOREMAN_VISION_MAX_IMAGES[tier] ?? FOREMAN_VISION_MAX_IMAGES.guest);
    if (images.length > maxImages) {
      return jsonResponse(429, {
        ok: false,
        error: maxImages === 1
          ? "Your plan analyses one photo at a time. Upgrade to Contractor to send up to three angles in one go."
          : `You can send up to ${maxImages} photos in one analysis.`,
        usage: { tier, max_images: maxImages, images_sent: images.length }
      });
    }

    const sessionId = makeStableSessionId({ rawSessionId, userId, event });
    const visionPrompt = buildVisionPrompt({ prompt, project_title, imageCount: images.length });
    const project_type = detectProjectType(`${project_title}\n${prompt}`);

    // The window is READ here, never opened. Opening it is the last thing this function
    // does, after a successful analysis — a failed Anthropic call must not start
    // somebody's 24 hours with nothing to show for it.
    const ownerKey = usageOwnerKey({ userId, event });
    const windowStart = await readUsageWindow(ownerKey);

    const usage = await checkVisionWindowLimit({ userId, userEmail, tier, event, windowStart });
    usage.window = "fixed_7d_from_first_use";
    usage.reset_at = windowResetISO(windowStart);
    if (!usage.allowed) {
      return jsonResponse(429, { ok: false, error: visionLimitMessage(usage.tier), usage });
    }

    // Per-project cap. Checked before the Anthropic call so a blocked scan costs nothing.
    // 0 = unlimited for this tier. Only applies when the client sends a project_id.
    const perProjectLimit = FOREMAN_VISION_PER_PROJECT_LIMITS[usage.tier] ?? 0;
    if (perProjectLimit > 0 && project_id) {
      const projectScans = await countProjectScans({ projectId: project_id, userId });
      if (projectScans >= perProjectLimit) {
        return jsonResponse(429, {
          ok: false,
          error: visionProjectLimitMessage(usage.tier, perProjectLimit),
          usage: {
            ...usage,
            project_scan_limit: perProjectLimit,
            project_scans_used: projectScans,
            project_scans_remaining: 0
          }
        });
      }
      usage.project_scan_limit = perProjectLimit;
      usage.project_scans_used = projectScans + 1;
      usage.project_scans_remaining = Math.max(perProjectLimit - (projectScans + 1), 0);
    }

    const reply = await callAnthropicVision({ images, visionPrompt });

    const savedChat = await logVisionToSupabase({
      prompt: visionPrompt,
      reply,
      project_type,
      sessionId,
      userId,
      image_meta: {
        image_count: images.length,
        media_types: images.map((i) => i.mediaType),
        total_base64_length: totalBytes,
        project_title: project_title || null
      }
    });

    // First billable action of a new window: start the clock now that it has produced
    // something. An account already inside a window keeps its original reset time.
    if (!windowStart) {
      const opened = await openUsageWindow(ownerKey);
      usage.reset_at = windowResetISO(opened);
    }

    return jsonResponse(200, {
      ok: true,
      reply,
      chat_id: savedChat?.id || null,
      reset_at: usage.reset_at,
      mode: "vision",
      project_type,
      image_count: images.length,
      max_images: maxImages,
      authenticated: Boolean(userId),
      usage
    });
  } catch (error) {
    console.error("Foreman Vision function error:", error);

    if (error?.name === "AbortError") {
      return jsonResponse(504, { ok: false, error: "Foreman Vision took too long to respond. Please try again." });
    }
    if (error?.statusCode) {
      return jsonResponse(error.statusCode, { ok: false, error: error.message || "Anthropic vision request failed.", anthropic_error: error.details || null });
    }
    return jsonResponse(500, { ok: false, error: error?.message || "Unknown Foreman Vision server error." });
  }
};
