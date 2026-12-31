// netlify/functions/buildr-diagram.js
// MAKE A DIAGRAM FROM A PROJECT.
//
// Two actions behind one endpoint:
//   generate — read the project, work out the layout, draw it, store it, return it
//   list     — the project's diagrams, newest first
//
// ── WHY THE MODEL DOES NOT DRAW ───────────────────────────────────────────────
// The model is asked for FACTS as JSON — how big the area is, where each item sits, what
// hole to dig — and never for a picture. It is excellent at "lavender goes 24 inches on
// centre and the hole is twice the root ball" and genuinely bad at "put a circle at
// x=243, y=187". renderSvg() below turns those facts into the drawing with arithmetic,
// so a diagram is never crooked, never mislabelled, and always looks the same.
//
// ── WHY THE DRAWING HAPPENS HERE AND NOT IN THE APP ───────────────────────────
// One renderer, server-side, serves the website and the app. Put it in both surfaces and
// it drifts, which is the single most recurring problem in this codebase. It also means
// the drawing can be improved any day without an app release — and the app is the stable
// surface, released every month or two. A stored diagram can be redrawn later from its
// own saved `data`, so improvements reach old diagrams too.
//
// ── SCHEMATIC VERSUS TO SCALE ─────────────────────────────────────────────────
// Foreman knows what you are planting. It does not know your bed is 11 feet wide and
// bulges around the downspout unless you tell it. So a diagram drawn without
// measurements is labelled SCHEMATIC — NOT TO SCALE on its face, in the header, where
// somebody about to dig will see it. Pass `measurements` and it draws to scale with a
// scale bar and says so instead. A drawing that looks measured but was guessed is worse
// than no drawing at all.
//
// Required Netlify env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY
// Run project-diagrams-table.sql before deploying this.

/* THE GENERATOR. Expands a framing spec into members so the model does not have to.
   Required, not optional: if this file is missing the spec path simply never fires and
   every job goes the old way, which still works. It does no network I/O and holds no
   state, so requiring it costs nothing at cold start. */
const PoziFrame = (function () {
  try { return require("./pozi-frame.js"); } catch (e) {
    console.warn("pozi-frame.js not loaded; spec drawings disabled:", e && e.message);
    return null;
  }
})();

/* THE COORDINATE SYSTEM. One world, three axes, and y can go negative — which is how a
   footing, a planting hole or a slab base gets drawn below the ground line instead of
   being impossible to express. Sheets marked `schema: 2` are read through it; everything
   already saved is v1 and renders down the original path, untouched. */
const PoziSpace = (function () {
  try { return require("./pozi-space.js"); } catch (e) {
    console.warn("pozi-space.js not loaded; v2 sheets will not render:", e && e.message);
    return null;
  }
})();

const ANTHROPIC_PLAN_MODEL = String(process.env.ANTHROPIC_PLAN_MODEL || "claude-sonnet-4-6").trim();
/* 2600 was set when a drawing was one sheet. Measured against real JSON, five sheets at
   twelve items each comes to about 3,385 tokens — the reply was being cut off mid-object,
   the JSON would not parse, and the person got "Couldn't draw that" with no idea why.
   4500 clears the worst realistic set (five sheets, fourteen items: ~3,845) with room.
   This is a CEILING, not a charge: output is billed for what the model actually writes,
   so raising it costs nothing on the drawings that do not need it. */
/* 4500 was a number nobody had checked against the clock. The diagram runs on Sonnet,
   which writes 50-60 tokens a second, so 4500 tokens is 75 to 90 SECONDS of writing
   inside a 24-second budget: a ceiling the function can never actually receive.
   What that bought was the worst possible failure. On 2026-12-31 the model answered by
   listing all 84 members by hand instead of describing the job -- 1,589 tokens, about
   28 seconds -- and because 4500 let it keep going, it ran into the wall and returned
   NOTHING. No stop_reason, no out_tokens, no first-80-chars: the one line that would
   have named the problem never printed, and the error the person saw blamed the full
   set, which was innocent.
   1000 was sized from a spec I wrote by hand -- 143 tokens for a 12x40 deck -- and the
   model does not write like that. Measured on 2026-12-31: 1,000 tokens in 19,054ms (52
   tokens/sec) and still truncated, because it pretty-prints and fences. The prompt now
   demands minified output, which is the real fix; 1600 is headroom above a minified
   spec, not room to sprawl. At 52 tok/s it is 31s, so it only pays off with
   ANTHROPIC_DIAGRAM_TIMEOUT_MS raised above 25000. The
   point is what happens when it ISN'T a spec: the model hits the ceiling at ~18s,
   INSIDE the budget, and the response comes back with stop_reason "max_tokens" and the
   opening of what it wrote. A diagnosable failure beats a silent one. */
const DIAGRAM_MAX_TOKENS   = 1600;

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
/* THE BUDGET IS FOR THE WHOLE FUNCTION, NOT FOR THE MODEL CALL.
   Measured on 2026-12-30 from a real invocation: Duration 10562ms. The platform killed
   it, so the person got a dead socket instead of the readable 504 below.

   The cap used to be handed straight to the abort timer, which started when the model
   call started. But six sequential Supabase round trips run first — auth, ownership,
   usage window, daily cap, notes, chat turns — and those are not free:

       ~1.5s of preamble  +  9.0s for the model  =  10.5s        > the 10s limit

   Worse, the preamble grows with the project. An empty project loads almost nothing and
   left the full 9s intact; a project with twenty turns, notes and photos does not. That
   is why this feature worked in early December and then stopped, and why it failed on a
   twelve-plant planting plan as surely as on a ninety-six-member deck. It was never
   about how much there was to draw.

   So the number below is the deadline for EVERYTHING, measured from the first line of
   the handler. The model gets whatever is left when its turn comes. If the preamble has
   already eaten the budget the model gets the floor and aborts early, which still
   returns a sentence the person can read.

   It must stay under Netlify's 10s. Raising it does not buy time; it only trades a
   clean failure for a dead one. */
const FUNCTION_BUDGET_MS = (() => {
  const n = Number.parseInt(String(process.env.ANTHROPIC_DIAGRAM_TIMEOUT_MS || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : 9200;
})();

// Never give the model less than this. Below it there is no point starting the call --
// better to abort at once and say so than to burn the remaining second for nothing.
const MODEL_FLOOR_MS = 1500;

/* ── WHAT A DRAWING COSTS, AND WHO PAYS FOR IT ───────────────────────────────
   Measured, not guessed, at $3/M input and $15/M output on Sonnet:
     one view, short project ....... ~1.6c
     one view, full context ........ ~2.4c
     three-sheet set ............... ~3.8c
     five-sheet set, maxed ......... ~7.4c
   A set is ONE call, so it costs about twice a single view, not five times.

   The old guard was a flat 25 a day for everybody — the same ceiling for a free account
   as for Contractor, which at 25 sets a day is about $37 a month from one person on a
   $9.99 plan.

   ONE cap, across everything the person draws, counted from the diagrams table itself so
   there is no second meter to keep in step with anything. There was briefly a second,
   per-project cap as well; it came out because it saved nothing. Ten a week is ten a week
   whether they all go on one job or one each on ten — the account cap alone decides the
   bill, and a per-project limit on top could only tell somebody they may not spend their
   own allowance the way the work actually went.

   PER WINDOW, AND A WINDOW IS A WEEK. Daily caps priced the worst case at the cap times
   thirty, which nobody ever reaches, while still refusing the person on the one Saturday
   they were actually drawing. A contractor runs one or two active jobs: ten a week is
   both of them drawn and corrected several times over, spendable in an afternoon if that
   is how the week goes. DIY gets one job's worth with room to spare.

   These are business numbers, not engineering ones. They are meant to be edited. */
const DIAGRAMS_PER_WINDOW_BY_PLAN = {
  pro:      10,  // Contractor — a week's drawings, spent however the week falls
  consumer: 4,   // DIY — one job drawn and redrawn, with room to spare
  free:     1,   // enough to see what a drawing is
  guest:    0    // no account, no drawing
};

/* THE TEST ACCOUNT DRAWS WITHOUT LIMIT.
   buildr-chat-stream.mjs and buildr-vision.js have both carried this exemption for months;
   this function shipped without it, so the one account that exists to exercise the product
   was held to the free allowance of a single drawing. Testing elevations means drawing
   the same job over and over, and the third attempt came back as a cap notice sitting above
   yesterday's drawing — which reads exactly like the new drawing failing to change.
   Keep this list identical to the other two functions. */
/* A FREE ACCOUNT'S DRAWING IS A TRIAL, NOT AN ALLOWANCE — counted all time, not per
   window. Two drawings is what a free account ever gets — one for each of its two plan
   builds, so a trial can see its own job drawn rather than just read about it. The
   per-window cap of 1 paces them, same as the builds. A tier absent from this map has a
   windowed allowance and no lifetime ceiling. Keep it in step with FOREMAN_PLAN_TRIAL_TOTAL
   in buildr-chat-stream.mjs and the trial fields in usage-status.js. */
const DIAGRAM_TRIAL_TOTAL = { free: 2 };

const DIAGRAM_TEST_UNLIMITED_EMAILS = new Set(["info@pozi.live"]);
function isUnlimitedTestUser(email) {
  return DIAGRAM_TEST_UNLIMITED_EMAILS.has(String(email || "").trim().toLowerCase());
}

function cleanIdentity(value) {
  return String(value || "").trim().slice(0, 160).replace(/[^a-zA-Z0-9._:@-]/g, "_");
}

function getClientIp(event) {
  const headers = event?.headers || {};
  const raw = headers["x-nf-client-connection-ip"] || headers["client-ip"] || headers["x-forwarded-for"] || "";
  return String(raw).split(",")[0].trim();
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
async function readUsageWindow(url, key, ownerKey) {
  const response = await fetch(
    `${url}/rest/v1/${USAGE_WINDOW_TABLE}?owner_key=eq.${encodeURIComponent(ownerKey)}&select=window_start`,
    { headers: serviceHeaders(key) });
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
async function openUsageWindow(url, key, ownerKey) {
  const now = new Date();
  const response = await fetch(`${url}/rest/v1/${USAGE_WINDOW_TABLE}`, {
    method: "POST",
    headers: serviceHeaders(key, {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal"
    }),
    body: JSON.stringify({
      owner_key: ownerKey,
      window_start: now.toISOString(),
      updated_at: now.toISOString()
    })
  });
  if (!response.ok) {
    // Never fail the user's work over the clock. Without a stored start the next request
    // opens one; the cost is a later reset time, not a lost drawing.
    console.warn("Could not open the usage window:", await response.text());
    return null;
  }
  return now;
}

/* THE DRAWING CAP. Returns a 429 response to send, or null to carry on drawing.

   Drawings are counted from the START OF THE CURRENT WINDOW, not over a private rolling
   24 hours. No open window means nothing has been spent yet, so the count is zero without
   a query at all.

   This counter is the drawings' own. Sharing a clock with chat, plan builds and photos
   does not pool the allowance with them: running out of drawings costs you drawings, and
   nothing else stops working.

   The test account is skipped before the count runs, not after. There is nothing to learn
   from counting rows for somebody the answer cannot stop, and the count is a Supabase
   round trip inside the 10 seconds this function has to finish in. */
async function overDailyCap(url, key, user, windowStart) {
  if (isUnlimitedTestUser(user.email)) return null;

  const profile = await rest(url, key,
    `buildr_profiles?id=eq.${user.id}&select=plan&limit=1`,
    { headers: serviceHeaders(key) });
  const plan = String((profile[0] && profile[0].plan) || "free");
  // An unknown plan gets the free allowance. If a tier is added later and this map is not,
  // it has to fail closed — an unrecognised plan drawing without limit is the expensive
  // way round to find out.
  const allowed = DIAGRAMS_PER_WINDOW_BY_PLAN[plan] || DIAGRAMS_PER_WINDOW_BY_PLAN.free;

  /* A FREE ACCOUNT'S DRAWING IS A TRIAL, NOT AN ALLOWANCE.
     Counted ALL TIME rather than per window: one drawing is what a free account ever
     gets. On a weekly allowance the most expensive thing POZi does came back every week
     for nothing, which made free a product instead of a demo.

     Checked before the windowed count, and it returns its own wording — a spent trial
     must never be told it comes back, because it does not. */
  const trialTotal = DIAGRAM_TRIAL_TOTAL[plan];
  if (trialTotal != null) {
    const ever = await countDrawnEver(url, key, user);
    if (ever >= trialTotal) {
      return jsonResponse(429, {
        ok: false, capped: true, trial: true, allowed: trialTotal, drawn: ever, next_at: null,
        error: trialTotal === 1
          ? "That's the drawing on a free account. It's saved — open it any time — and " +
            "Foreman chat still works. DIY gives you 4 drawings a week."
          : `That's all ${trialTotal} drawings on a free account. They're saved, and ` +
            `Foreman chat still works. DIY gives you 4 a week.`
      });
    }
  }

  // No window open: nothing spent, nothing to count.
  const drawn = windowStart ? await countDrawnInWindow(url, key, user, windowStart) : 0;

  if (Number.isFinite(drawn) && drawn >= allowed) {
    /* WHEN DOES IT COME BACK?
       One instant, for the whole account, because the window has a start. There is no
       working out which drawing ages out first any more — they all come back together,
       along with chat, plan builds and photos. The server sends the INSTANT and never a
       clock time, because it has no idea what time zone the person is in; the client
       prints it locally. Same division of labour as the chat limits.

       LEAD WITH THE THING THAT WAS MISSED, and say what still works. The old wording
       opened with the count, so it read as advice and sat in the same quiet style as the
       help text above it — a tester asked for an elevation twice, got this both times, and
       took the UNCHANGED drawing underneath for the new one. The last clause matters just
       as much: running out of drawings costs you drawings, and somebody staring at a
       refusal has no way of knowing that unless it says so. */
    /* A LIMIT OF ZERO IS NOT A LIMIT REACHED — "you've used all 0" reads as a bug, and as
       something the person did. Defensive here rather than strictly needed: drawing
       already requires a signed-in account, so a plan of 0 would mean an unrecognised
       tier falling through. Still worth saying something true if it ever happens. */
    return jsonResponse(429, {
      ok: false, capped: true, allowed, drawn, next_at: windowResetISO(windowStart),
      error: allowed === 0
        ? "Drawings aren't included on your plan. Upgrade to DIY or Contractor to have " +
          "Foreman draw this job."
        : `No new drawing was made — you've used all ${allowed}. What you're looking at ` +
          `is the drawing you already had, and every earlier version is kept under it. ` +
          `Foreman chat and photo analysis aren't affected.`
    });
  }
  return null;
}

/* Drawings EVER, for tiers whose allowance is a trial. The same read as the windowed
   count with the date filter dropped — that one dropped filter is the whole difference
   between "one a week, for ever" and "one, ever". */
async function countDrawnEver(url, key, user) {
  const counted = await fetch(
    `${url}/rest/v1/buildr_project_diagrams?user_id=eq.${user.id}&select=id`,
    { headers: serviceHeaders(key, { Prefer: "count=exact", Range: "0-0" }) });
  const n = parseInt(String(counted.headers.get("content-range") || "").split("/")[1], 10);
  return Number.isFinite(n) ? n : 0;
}

/* Drawings spent since the window opened. Counted off the diagrams table rather than
   buildr_chats, because a drawing is a row in its own right — which is also why this
   counter cannot be confused with anybody else's. */
async function countDrawnInWindow(url, key, user, windowStart) {
  const counted = await fetch(
    `${url}/rest/v1/buildr_project_diagrams?user_id=eq.${user.id}` +
    `&created_at=gte.${encodeURIComponent(windowStart.toISOString())}&select=id`,
    { headers: serviceHeaders(key, { Prefer: "count=exact", Range: "0-0" }) });
  const n = parseInt(String(counted.headers.get("content-range") || "").split("/")[1], 10);
  return Number.isFinite(n) ? n : 0;
}

// How much of the conversation to send. The newest turns describe the job as it stands.
const MAX_TURNS   = 30;
const MAX_CONTEXT = 14000;

// ── RENDERING CONSTANTS ──────────────────────────────────────────────────────
// The model picks a colour ROLE (0-5), never a colour. Six roles that stay apart on a
// dark screen in daylight, and a drawing that always looks like POZi.
/* THE DRAWING NAMES ITS COLOURS INSTEAD OF BAKING THEM.
   Every colour below is a CSS custom property with the old hex as its fallback. The SVG is
   injected inline into the page, so page CSS reaches inside it and the surfaces define
   these per theme — one stored drawing renders dark or light with no redraw, no second
   copy, and no regeneration. A viewer who gets the project through Send a Copy sees it in
   THEIR theme for the same reason.

   The fallback is load-bearing, not decoration. Anywhere the variables are not defined —
   an older app build, the standalone rasterise the PNG export goes through, a diagram
   opened outside POZi — the hex wins and the drawing looks exactly as it does today.
   So the worst failure mode is "stayed dark", never "came out unreadable".

   Verified in Chromium that var() resolves in a bare presentation attribute (fill="var(…)"),
   not only in style="" or a class. */
const V = (name, fallback) => `var(--dg-${name}, ${fallback})`;
const ROLE_COLORS = [
  V("r0", "#00ff88"), V("r1", "#9b8cff"), V("r2", "#ffd166"),
  V("r3", "#ff6b6b"), V("r4", "#4dd4ff"), V("r5", "#ff9f4d")
];
const BG    = V("bg",   "#0f0f1a"), INK  = V("ink",  "#e9e9f2");
const MUTE  = V("mute", "#8a8aa6"), LINE = V("line", "#2a2a3e");
const GREEN = V("green","#00ff88"), BLUE = V("blue", "#4d94ff");
// --dg-grain is no longer read: the dot field it coloured is gone. The token is left
// defined on both surfaces, unused and harmless, rather than shipping two more versions.
const AMBER = V("amber","#ffd166"), SOLID = V("solid","#15151f");

/* 60 was the right number when every item was typed out by a language model: past that
   the output would not finish inside the function's budget anyway, so the cap never bit.
   The generator changed that. A 12x40 deck is 78 members and a long one is several
   hundred, all produced instantly — and at 60 the decking, the railing and the stairs
   were being dropped off the end of the sheet without a word, which is the same silent
   contradiction as a clamped dimension. The generator warns when a drawing would pass
   this, so a truncated sheet says so. */
const MAX_ITEMS = 400, MAX_RUNS = 12, MAX_DIMS = 14, MAX_FIXTURES = 12;


function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "POST, OPTIONS"
    },
    body: JSON.stringify(body)
  };
}

function env() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  return { url: String(url).replace(/\/+$/, ""), key };
}

function serviceHeaders(key, extra) {
  return Object.assign({
    "Content-Type": "application/json",
    apikey: key,
    Authorization: `Bearer ${key}`
  }, extra || {});
}

async function rest(url, key, path, init) {
  const res = await fetch(`${url}/rest/v1/${path}`, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${path} → ${res.status} ${text}`.trim());
  }
  if (res.status === 204) return [];
  return res.json().catch(() => []);
}

async function whoIsCalling(event) {
  const { url, key } = env();
  const raw = (event.headers && (event.headers.authorization || event.headers.Authorization)) || "";
  const token = String(raw).replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: key, Authorization: `Bearer ${token}` }
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  return user && user.id ? { id: user.id, email: String(user.email || "").toLowerCase() } : null;
}


// ═══════════════════════════════════════════════════════════════════════════════
// THE RENDERER
// Everything below draws. It never calls the model and never touches the network,
// so it is pure arithmetic over validated data and can be tested on its own.
// ═══════════════════════════════════════════════════════════════════════════════

// Every label the model produced lands inside an SVG text node, so it is escaped. A plant
// called `Rose <b>` must not become markup.
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const num = (v, min, max, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/* ARCHITECTURAL DIMENSIONS.
   What was here before could only draw a HORIZONTAL dimension: it took x from both ends
   and a single y, so a dimension from [0,0] to [0,4] — the short side of a building —
   came out as a zero-length line sitting on the same band as every other callout. On a
   4ft x 6ft pump house that printed "4ft - short si24in stud spaci6ft- long side" as one
   overlapping smear, and left the reader no way to tell which direction was which.

   So dimensions are now laid out the way a drafter stacks them, before the page is even
   sized, because the bands decide the margins:
     - each one is horizontal or vertical by its own longer axis;
     - horizontal dimensions band BELOW the drawing, vertical ones to the LEFT, outside
       the work rather than printed over it;
     - shortest spans take the inner band and longer ones move outward, so a 24in spacing
       sits nearest the work and the overall size runs outside everything;
     - two dimensions that share any part of a span can never land on the same band.
   The overall width AND height are always added here, so neither direction is ever left
   to inference and the model never has to spend a callout saying how big the thing is. */
/* SVG gives the server no way to measure rendered text, so every width on this page is
   estimated: Inter averages about 0.56em a character. The failure mode is a gap slightly
   too generous, never two things printed on each other. */
const textW = (t, size) => String(t).length * size * 0.56;

/* Text that is too long gets broken at a space, not mid-word. "6ft long side overall"
   was being chopped to "6ft long side overa", which reads like a bug because it is one. */
const clip = (t, n) => {
  const str = String(t);
  if (str.length <= n) return str;
  const cut = str.slice(0, n - 1), sp = cut.lastIndexOf(" ");
  return (sp > n * 0.55 ? cut.slice(0, sp) : cut.trimEnd()) + "\u2026";
};

/* A line of prose gets wrapped to the width it actually has. Nothing on this sheet may be
   drawn at a fixed length and hoped for: that is how "redraw this to scale." came to read
   "redraw this to sca" at the page edge. */
const wrapTo = (t, size, max) => {
  const out = [];
  let cur = "";
  for (const word of String(t).split(/\s+/).filter(Boolean)) {
    const next = cur ? cur + " " + word : word;
    if (cur && textW(next, size) > max) { out.push(cur); cur = word; }
    else cur = next;
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
};

/* A SINGLE SHEET MUST NOT CARRY THE SET'S TITLE.
   When somebody asks for one view, the model often answers with a whole set anyway and the
   handler picks the sheet they wanted. The title came with the set, so a lone elevation
   went out stamped "Pump house frame — plan & elevation set" — naming a plan that is not
   in the drawing, in the title block, where a reader trusts it most.

   Only the trailing clause goes, and only when that clause is describing the SET rather
   than the job: "set", "sheets", "elevations", "plan & elevation". A real job title that
   happens to end in "plan" — "Deck stairs — rebuild plan" — is left alone, because that is
   the name of the work and not a list of views. The sheet's own label still prints under
   the title, so the view is never lost. */
const SET_TITLE_TAIL =
  /\s*[—–-]\s*[^—–-]*\b(?:sets?|sheets?|elevations|plan\s*(?:&|and)\s*elevation)\b[^—–-]*$/i;
function oneSheetTitle(setTitle) {
  const full = String(setTitle || "").trim();
  const base = full.replace(SET_TITLE_TAIL, "").trim();
  return base || full;
}

/* FEET AND INCHES, the way a drawing writes them: 6'-0", 15'-2", 0'-8". Always BOTH
   parts, even under a foot — that is what tells a reader the figure is whole and not the
   tail of something cut off. Inches round to the nearest inch, and twelve carries. */
function ftIn(feet) {
  const total = Math.round(Math.abs(Number(feet) || 0) * 12);
  return `${Math.floor(total / 12)}'-${total % 12}"`;
}

/* The model writes plain words — "36in", "24in o.c.", "6ft" — and it stays that way,
   because a quote mark inside a JSON string is an escaping hazard not worth the risk of
   a failed render. The drawing's notation is applied HERE instead, where nothing can
   break: a bad match leaves the text exactly as it was.
     6ft        -> 6'-0"
     36in       -> 3'-0"       a figure on a dimension line, written as a drawing writes it
     24in o.c.  -> 24" o.c.    a spacing stays in inches, as the trade and the sheet both do
   Order matters: the o.c. case has to be taken before the plain-inches case, or 24in
   would become 2'-0" first and the spacing would read wrong to anybody framing from it.

   The lookbehind keeps fractions out of it. Trades write "1/2in line" and "1-5/8in
   screws", and without it the 2 in "1/2in" converts on its own and the text comes out as
   "1/0'-2\" line" — which is not a size, it is wreckage. A number reached through a
   slash or a hyphen belongs to the number before it and is left alone. */
function drawingNotation(t) {
  return String(t)
    .replace(/(?<![\d./-])(\d+(?:\.\d+)?)\s*in\b(?=\s*o\.?c\.?)/gi, (_, v) => `${Math.round(+v)}"`)
    .replace(/(?<![\d./-])(\d+(?:\.\d+)?)\s*in\b/gi, (_, v) => ftIn(+v / 12))
    .replace(/(?<![\d./-])(\d+(?:\.\d+)?)\s*ft\b/gi, (_, v) => ftIn(+v));
}

const NO_SCALE = "No scale bar — nothing here is measured. Give Foreman the real dimensions and it will redraw this to scale.";

/* LINE WEIGHT is most of what makes a drawing read as a drawing rather than a picture of
   one. On a real sheet there are about four weights with clear space between them: the
   thing being built is heaviest, what sits inside it is lighter, dimensions lighter again,
   and anything that merely guides the eye is a hairline. This renderer had drifted to
   eight weights between 1.0 and 2.2 — close enough together to read as one flat weight,
   which is why nothing on the sheet looked more important than anything else.

   The thin end stops at 0.8 rather than going finer: these are drawn on a dark ground by
   default, where a true hairline in a muted colour disappears. The scale bar and the key's
   swatches are furniture, not drawing, and keep their own weights. */
const LW_CUT  = 2.6;   // the thing being built — the boundary of the work
const LW_OBJ  = 1.5;   // what sits inside it: items, fixtures, runs, adjacent conditions
const LW_DIM  = 1.0;   // dimension lines and their ticks
const LW_THIN = 0.8;   // extension lines, the grid — present, never competing

const DIM_BAND = 34;   // centre-to-centre of stacked dimension lines
const DIM_GAP  = 58;   // drawing edge to the first dimension line; clears the edge band
const EXT_OVER = 7;    // how far an extension line runs past its own dimension line

function layoutDims(raw, areaW, areaH, toScale) {
  const H = [], V = [];
  for (const dim of (raw || []).slice(0, MAX_DIMS)) {
    const a = dim.from || [0, 0], b = dim.to || [0, 0];
    const ax = num(a[0], 0, areaW, 0), ay = num(a[1], 0, areaH, 0);
    const bx = num(b[0], 0, areaW, 0), by = num(b[1], 0, areaH, 0);
    // 20 was losing the useful half of a figure ("Door opening 36in w x 80in h"). The
    // prompt now asks for short figures, so this is a safety net rather than the norm.
    const text = clip(drawingNotation(dim.text || ""), 28);
    if (!text) continue;
    const dx = Math.abs(bx - ax), dy = Math.abs(by - ay);
    // The longer axis decides. A dimension with no length in either is nothing to draw.
    if (dx >= dy) { if (dx > 0.02) H.push({ lo: Math.min(ax, bx), hi: Math.max(ax, bx), text }); }
    else          { if (dy > 0.02) V.push({ lo: Math.min(ay, by), hi: Math.max(ay, by), text }); }
  }
  H.push({ lo: 0, hi: areaW, text: (toScale ? "" : "about ") + ftIn(areaW), overall: true });
  V.push({ lo: 0, hi: areaH, text: (toScale ? "" : "about ") + ftIn(areaH), overall: true });

  const band = list => {
    list.sort((p, q) => (p.hi - p.lo) - (q.hi - q.lo));
    const rows = [];
    for (const dm of list) {
      let i = 0;
      while (rows[i] && rows[i].some(o => dm.lo < o.hi - 0.02 && o.lo < dm.hi - 0.02)) i++;
      (rows[i] = rows[i] || []).push(dm);
      dm.band = i;
    }
    return rows.length;
  };
  return { H, V, hBands: band(H), vBands: band(V) };
}

/* A SET, NOT A PICTURE.
   A fence needs a plan to say where it goes and an elevation to say how it is built, and
   those are two sheets of one drawing, not two unrelated images. renderSheet draws ONE,
   complete and self-contained with its own border and title block; renderSvg below stacks
   them into a single document.

   One document rather than one file per sheet is deliberate: the viewer, the zoom, the
   share link, the PNG export and the stored column all go on working untouched. A set is
   just a taller drawing. Splitting them into separate files would mean a storage change,
   a tab strip on two surfaces and an export that has to ask which sheet you meant — for
   a drawing set that people read by scrolling anyway.

   sheetNo is "A1", "A2" and so on, or null when there is only one sheet: a lone drawing
   has no set to be the second of, and numbering it would imply a missing A2. */
function renderSheet(d, sheetNo, siblings) {
  const areaW = num(d.area && d.area.w_ft, 1, 400, 20);
  const areaH = num(d.area && d.area.h_ft, 1, 400, 10);
  const toScale = !!d.to_scale;
  // Read here rather than beside the axis below, because the notes under the drawing are
  // worded from it and they are built before the page is laid out.
  const sheetView = String(d.view || "plan").toLowerCase();
  /* A SECTION IS A VERTICAL VIEW, SO IT BEHAVES LIKE AN ELEVATION.
     Both look sideways at the world, both measure height from grade, both need the
     ground drawn or the numbers mean nothing. The only difference is which horizontal
     axis is on the page — x for an elevation, z for a section — and that is decided in
     pozi-space.js, not here. So everything downstream that says "elevation" means
     "a view with a ground line", and a section gets it for free. */
  const elevation = sheetView === "elevation" || sheetView === "section";
  // v2 sheets carry real three-axis coordinates. Anything without the marker is v1 and
  // goes down the original path unchanged -- that is what keeps saved diagrams identical.
  const schema2 = Number(d.schema) === 2 && !!PoziSpace;
  /* What this sheet is called. The model may name it ("South elevation", "Back side"),
     and a set of elevations that all read "Elevation" is useless to the person holding
     it. Falling back to the view's own name keeps a single-sheet drawing as it was. */
  const viewName = clip(d.label || (elevation ? "Elevation" : "Overhead view"), 28);
  const rawTitle = String(d.title || "Diagram");

  const items = (d.items || []).slice(0, MAX_ITEMS);
  // Legend height decides the page height, so it is counted before anything is drawn.
  const legend = [];
  for (const it of items) {
    const code = esc(String(it.code || "?").slice(0, 3));
    let row = legend.find(r => r.code === code);
    if (!row) {
      row = { code, name: esc(String(it.name || "Item").slice(0, 40)),
              note: esc(clip(it.note || "", 60)),
              color: ROLE_COLORS[num(it.color_role, 0, 5, 0) | 0], n: 0 };
      legend.push(row);
    }
    /* THE KEY IS A MATERIALS LIST, NOT A COUNT OF WHAT IS VISIBLE.
       A section looking along a deck shows two posts because twelve of them stand in a
       line behind one another. The drawing is right to show two; the key would be wrong
       to say two, because somebody is going to buy them. So an item may carry `qty` —
       how many it stands for — and the key adds that instead of one.
       v1 items never carry it, so every saved diagram counts exactly as it always did. */
    row.n += (it.qty === undefined ? 1 : num(it.qty, 0, 99999, 1));
  }

  const dims = layoutDims(d.dimensions, areaW, areaH, toScale);
  // How far below and left of the drawing the dimension bands reach. The margins follow
  // from this rather than from a fixed guess, so adding a third row of callouts grows the
  // page instead of printing the outermost one off the edge.
  const dimBelow = DIM_GAP + dims.hBands * DIM_BAND;
  /* A drawing has to say what its dimensions are measured TO, or every figure on it is
     ambiguous — 24in between two studs means one thing centre to centre and another
     between their faces. A drafter puts that in the title block. The overall sizes here
     span the area itself, so they are outside-to-outside; an o.c. spacing is centre to
     centre. The second line is only earned when something on the sheet actually says o.c.,
     because a note about a convention the drawing never uses is just more to read. */
  const hasOC = (d.dimensions || []).some(dm => /\bo\.?c\.?\b|on cent/i.test(String(dm.text || "")));
  const notes = [elevation
    ? "Heights are measured from grade. Lengths run along the face."
    : "Overall sizes are to the outside of the area."];
  if (hasOC) notes.push("Spacings marked o.c. are measured center to center.");
  const ML = Math.max(92, DIM_GAP + dims.vBands * DIM_BAND + 16);
  const MT = 146, MR = 92;
  // dimBelow clears the callouts, then 40 to the scale line, 54 to the key, 25 a legend
  // row, and 40 for the footnote under the key plus room at the bottom edge.
  /* A 6ft x 4ft pump house makes a 276px-wide drawing, and the page used to be drawn to
     fit it — about 460px — which is narrower than its own header. The header and the key
     have a width of their own regardless of how small the thing being drawn is, so the
     page is sized around whichever is widest: the drawing, the floor below, or the key's
     longest row. The key's notes start 276px in and are not wrapped — they are a column,
     not prose — so if the page is not cut to fit them they run off the edge. */
  const PAGE_MIN = 760;
  const keyW = 276 + legend.reduce((m, row) => Math.max(m, textW(row.note, 13)), 0) + 10;
  // The page has to hold the drawing, the key AND the title block side by side, plus a
  // column wide enough that the notes do not wrap every four words. None of that depends
  // on the drawing, so it is the paperwork that sets the page width — and therefore the
  // room the drawing has to fill.
  const paperW = Math.max(PAGE_MIN, ML + Math.max(keyW, 520) + 40 + 300 + MR);

  /* SCALE: FILL THE ROOM, DO NOT SIT IN THE MIDDLE OF IT.
     This was a flat cap of 46px a foot, chosen when the page was 760 wide and had no key
     column or title block beside the drawing. The page has grown since; the cap did not.
     A 4ft x 6ft shed came out 184px across on an 1158px sheet — 16% of its own drawing,
     with the paperwork around it taking the rest. Nobody draws like that.

     So the drawing is fitted to the column the paperwork leaves it, bounded two ways:
       - 110px a foot, so a 2ft area is not blown up until a 2x4 post reads like a pier;
       - 560px tall, so the sheet stays landscape instead of growing into a column.
     A run too long for the page still drops to the 9px floor and widens the sheet, which
     is what kept a 60ft trench on one page before and still does. */
  /* A drawing taller than it is wide earns a taller box. Bounded by height alone, a 4ft x
     16ft drain run came out 140px across — the height cap was starving the width for a
     shape that is genuinely tall. The sheet stays width-bound on a phone either way, so
     the extra height costs nothing on screen and buys back a third of the width. */
  const DRAW_MAX_PX_FT = 110;
  const DRAW_MAX_H = areaH > areaW * 1.5 ? 760 : 560;
  const drawCol = paperW - ML - MR;
  const S = Math.max(9, Math.min(DRAW_MAX_PX_FT,
                                 Math.floor(drawCol / areaW),
                                 Math.floor(DRAW_MAX_H / areaH)));
  const BWp = areaW * S, BHp = areaH * S;

  const W = Math.max(ML + BWp + MR, paperW);
  // Spare width goes either side of the drawing rather than all of it on the right. Only
  // the drawing shifts: the title, the key and the scale bar stay on the left margin.
  const PAD = Math.max(0, (W - (ML + BWp + MR)) / 2);
  /* TWO DECIMAL PLACES, NOT WHOLE PIXELS.
     This used to be Math.round, which threw away everything finer than one pixel before
     the file was written. At the scale a 40ft deck draws, a pixel is about 0.6in — so a
     1-1/2in joist was stored as "2px" and zooming in only magnified the rounding. The
     drawing knew the real number and then discarded it on the way out.
     SVG takes decimals, and JavaScript drops trailing zeros, so a coordinate that lands
     on a whole number still writes as one. Measured across every golden sheet the whole
     change costs 0.4% more bytes, and in exchange the geometry survives at any zoom. */
  const R = (n) => Math.round(n * 100) / 100;

  /* Everything below the drawing is measured rather than assumed, because its height is
     the bottom margin. Prose wraps to the width the page actually has; the blocks are
     then stacked from those real line counts. */
  /* THE TITLE BLOCK.
     Every sheet in a real set carries one: who drew it, what it is, when, and at what
     scale — in a bordered box in the same corner every time, so a reader checks it
     without hunting. The header at the top of this sheet names the VIEW; this names the
     DRAWING. Both appear on an architect's sheet and they are not duplicates.
     No sheet number: these are drawn one at a time. When a diagram starts coming out as
     a set — a plan and its elevations together — this is where the number goes. */
  const TB_W = 300, TB_PAD = 12;
  const tbTitleLines = wrapTo(rawTitle, 13, TB_W - TB_PAD * 2).slice(0, 2);
  const TB_ROWS = sheetNo ? 4 : 3;                     // date, scale, drawn, and sheet
  const TB_H = TB_PAD + 18 + 15 + 12                   // mark, domain, rule
             + tbTitleLines.length * 17 + 12           // what it is
             + 15 + TB_ROWS * 17 + TB_PAD;             // DRAWING DATA and its rows

  /* Prose below the drawing wraps to the LEFT of the title block, never under it. The
     notes and the key share that column; the block keeps its corner. */
  const CONTENT = W - ML - MR - TB_W - 40;
  const amber = toScale ? [] : wrapTo(NO_SCALE, 12.5, CONTENT);
  const footLines = d.legend_note ? wrapTo(clip(d.legend_note, 220), 12.5, CONTENT) : [];
  const scaleBlock = toScale ? 9 : 6 + 18 * (amber.length - 1);
  const MB = dimBelow + 40 + scaleBlock + 28 + 18 * notes.length + 30
           + 26 + 25 * legend.length + 14 + 18 * footLines.length + 26;
  const H = MT + BHp + Math.max(MB, dimBelow + 50 + TB_H + 30);
  /* PLAN OR ELEVATION.
     In a plan, y runs down the page: it is a second ground direction, and 0 is the far
     edge. In an elevation y is HEIGHT, so 0 is the ground and it belongs at the BOTTOM.
     That is the whole difference, and inverting one function covers it — the dimension
     bands, the labels, the collision work and the key all carry over untouched.

     yBase is the page coordinate of the bottom of the drawing either way, which is where
     the horizontal dimension bands hang and where grade is drawn. Written out rather than
     expressed as Y(areaH) or Y(0), because which of those is the bottom depends on the
     view, and the next person to read it should not have to work that out. */
  const X = ft => ML + PAD + ft * S;
  const Y = ft => elevation ? MT + BHp - ft * S : MT + ft * S;
  const yBase = MT + BHp;

  /* WHERE GRADE SITS INSIDE THE DRAWING AREA.
     Until now the ground was always the bottom of the sheet, because nothing could be
     drawn below it. With real coordinates a footing, a planting hole or a slab base has
     a negative height, so the area has to extend underneath and the grade line has to
     move up into it by however deep the work goes.

     `grade_ft` is how far above the bottom of the area the ground sits. A sheet that
     does not set it gets 0 — the bottom — which is exactly the old behaviour, so every
     diagram already saved draws unchanged. */
  const gradeFt = elevation ? num(d.grade_ft, 0, areaH, 0) : 0;
  const yGrade = elevation ? yBase - gradeFt * S : yBase;

  const o = [];
  const A = s => o.push(s);

  /* ONE DRAWING'S IDS MUST NOT REACH INTO ANOTHER'S.
     These were the fixed strings "hatch", "grain" and "ar". Put two diagrams on one page —
     a list of thumbnails, two versions side by side — and the second one's url(#grain)
     resolves against the FIRST one's pattern, because ids are document-wide and the first
     match wins. Caught it putting two samples next to each other: the light one rendered
     with the dark one's bed fill. Suffixing per render makes that impossible. */
  const U = Math.random().toString(36).slice(2, 8);
  const ID = { hatch: `h${U}` };

  A(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.round(W)} ${Math.round(H)}" width="${Math.round(W)}" height="${Math.round(H)}" font-family="Inter,Helvetica,Arial,sans-serif" role="img" data-dg="1">`);
  A(`<title>${esc(d.title || "Diagram")}</title>`);
  A(`<rect width="${Math.round(W)}" height="${Math.round(H)}" fill="${BG}"/>`);
  /* A drawing sheet has a border, and it is doubled: a hairline at the trim and a heavier
     rule inside it. Two lines rather than one is most of what makes a page read as a
     sheet rather than as a picture that happens to be rectangular. */
  A(`<rect x="10" y="10" width="${Math.round(W - 20)}" height="${Math.round(H - 20)}" fill="none" stroke="${LINE}" stroke-width="${LW_THIN}"/>`);
  A(`<rect x="17" y="17" width="${Math.round(W - 34)}" height="${Math.round(H - 34)}" fill="none" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
  A('<defs>'
    + `<pattern id="${ID.hatch}" width="8" height="8" patternTransform="rotate(45)" patternUnits="userSpaceOnUse"><line x1="0" y1="0" x2="0" y2="8" stroke="${MUTE}" stroke-width="1.4" opacity=".5"/></pattern>`
    // No arrowheads. A dimension is terminated by a 45-degree tick, which is the
    // architectural convention; arrowheads read as an engineering drawing. The tick is
    // two plain lines, so there is no marker to define and nothing for a rasteriser to
    // get wrong.
    + '</defs>');

  // ── header ──
  /* THE TITLE AND THE MARK SHARE A LINE, SO ONE OF THEM HAS TO GIVE.
     Both were drawn at y=46 — the title from the left at 27px, capped at a flat 60
     CHARACTERS, and "POZi FOREMAN" anchored to the right edge — with nothing keeping them
     apart. A count is not a width, so any title past roughly forty characters ran straight
     under the mark. "Front foundation bed — planting plan (sketch)" is 45.
     SVG gives the server no way to measure rendered text, so the width is estimated: Inter
     Bold at 27px averages about 0.56em a character. The estimate is deliberately
     pessimistic and the gap is generous, so the failure mode is a title trimmed a word
     early rather than two pieces of text printed on top of each other. */
  const MARK_W = 118;        // "POZi FOREMAN", 13px bold, letter-spacing 1.6
  const MARK_GAP = 28;
  const titleRoom = W - ML - MR - MARK_W - MARK_GAP;
  /* Shrink before trimming. A page is only ~830px wide, so trimming a long title to fit
     alongside the mark cost real words — "Front foundation bed — planting plan (sketch)"
     came back as "Front foundation bed — planting…". The title is the information and the
     mark is decoration, so the type gives way first: down to 15px, which is still larger
     than the subtitle under it. Only a title too long even at 15px gets trimmed. */
  const TITLE_MAX_PX = 27, TITLE_MIN_PX = 15, CH = 0.56;
  let titleSize = Math.max(TITLE_MIN_PX,
    Math.min(TITLE_MAX_PX, Math.floor(titleRoom / (rawTitle.length * CH))));
  const titleMax = Math.floor(titleRoom / (titleSize * CH));
  const title = rawTitle.length > titleMax
    ? rawTitle.slice(0, titleMax - 1).replace(/[\s—–-]+$/, "") + "…"
    : rawTitle;
  A(`<text x="${ML}" y="46" fill="${INK}" font-size="${titleSize}" font-weight="700" letter-spacing="-.4">${esc(title)}</text>`);
  const sub = toScale
    ? `${viewName} · drawn to the measurements you gave · ${ftIn(areaW)} x ${ftIn(areaH)}`
    // Kept short on purpose: the long version ran under the caption on the right. The
    // "nothing here is measured" warning has its own line lower down, in amber.
    : `${viewName} · SCHEMATIC — NOT TO SCALE`;
  A(`<text x="${ML}" y="70" fill="${toScale ? MUTE : AMBER}" font-size="14.5">${esc(sub)}</text>`);
  A(`<text x="${Math.round(W - MR)}" y="46" fill="${GREEN}" font-size="13" font-weight="700" text-anchor="end" letter-spacing="1.6">POZi FOREMAN</text>`);
  /* These two shared y=68 with nothing keeping them apart, so on a to-scale drawing the
     subtitle ran clean through the caption. The caption drops to its own line when the
     two would meet, rather than the subtitle losing words it is carrying. */
  const CAPTION = "Verify on site before you cut or dig";
  const capY = (ML + textW(sub, 14.5) + 18 > W - MR - textW(CAPTION, 12)) ? 92 : 68;
  A(`<text x="${Math.round(W - MR)}" y="${capY}" fill="${MUTE}" font-size="12" text-anchor="end">${CAPTION}</text>`);

  /* NO TWO LABELS ON THE SAME SPOT.
     Codes were printed at a fixed offset above their crosshair and run labels at the end
     of their run, neither aware of the other. Two posts a foot apart printed "CP" over
     "CP"; a top plate and a sill plate ending near each other printed their names through
     one another. SVG gives the server no way to measure rendered text, so widths are
     estimated the same pessimistic way the title is, and each label takes the first of
     its candidate positions that is still clear. If every candidate is taken the label
     stays where it wanted to be and is recorded anyway, so the NEXT one dodges it —
     a crowded drawing degrades to one collision rather than a pile. */
  const taken = [];
  /* THE HEADER IS GEOMETRY TOO.
     Everything below claims its space, but the four lines of the header never did — they
     are drawn before this list exists. So the first thing that wanted the top of the
     sheet took it, and "Water tank (existing)" printed straight through the subtitle.
     Their boxes go in first, because nothing may move them: they are the header. */
  const over = (b, o) => Math.max(0, Math.min(b.x2, o.x2) - Math.max(b.x1, o.x1))
                       * Math.max(0, Math.min(b.y2, o.y2) - Math.max(b.y1, o.y1));
  /* A label is never blocked by the thing it is labelling. Without this a code sitting
     just off its own post overlapped that post by a fraction of a pixel, every candidate
     position was refused, and the label fell back onto the first one — which is how "CB"
     came to sit under "Top plate — long side" with four clear spots going spare. */
  const clash = (b, self) => taken.reduce((t, o) => o === self ? t : t + over(b, o), 0);
  const boxOf = (c, w, size) => {
    // A label turned on its side occupies a tall narrow box, not a wide short one. Getting
    // this wrong is silent: the label claims a sliver, everything else reads the space as
    // free, and the drawing fills in on top of it.
    if (c.rot) return { x1: c.x - size, y1: c.y - w / 2 - 2, x2: c.x + 5, y2: c.y + w / 2 + 2 };
    const x1 = c.anchor === "middle" ? c.x - w / 2 : c.anchor === "end" ? c.x - w : c.x;
    return { x1: x1 - 2, y1: c.y - size, x2: x1 + w + 2, y2: c.y + 4 };
  };
  function fit(cands, text, size, self) {
    const w = textW(text, size);
    let best = null, bestBox = null, bestAt = 0;
    for (const c of cands) {
      const b = boxOf(c, w, size), t = clash(b, self);
      if (t === 0) { taken.push(b); return c; }
      if (best === null || t < bestAt) { best = c; bestBox = b; bestAt = t; }
    }
    // Nowhere is clear, so take the least crowded rather than the first, and record it so
    // the next label still knows this space is spoken for.
    taken.push(bestBox);
    return best;
  }

  taken.push(boxOf({ x: ML, y: 46, anchor: "start" }, textW(title, titleSize), titleSize));
  taken.push(boxOf({ x: ML, y: 70, anchor: "start" }, textW(sub, 14.5), 14.5));
  taken.push(boxOf({ x: W - MR, y: 46, anchor: "end" }, textW("POZi FOREMAN", 13) * 1.3, 13));
  taken.push(boxOf({ x: W - MR, y: capY, anchor: "end" }, textW(CAPTION, 12), 12));

  // ── edges: the wall you are working against, the walk you must not block ──
  /* WHERE EACH ELEVATION IS TAKEN FROM.
     This is the one thing that turns loose drawings into a set. On an architect's plan a
     circle sits at the edge carrying the sheet its elevation lives on, with a tail
     pointing the way you are looking. Without it a reader has three sheets and no idea
     which wall the second one shows.

     The side is named in plan terms — top, bottom, left, right — and not north, south,
     east or west. POZi has no idea which way north is and will not pretend: a compass
     bearing on a drawing that never had a compass is worse than no bearing at all. */
  if (!elevation) {
    for (const sib of siblings) {
      if (sib.self) continue;
      const face = String(sib.sheet.facing || "").toLowerCase();
      if (!["top", "bottom", "left", "right"].includes(face)) continue;
      const mid = { top: [X(areaW / 2), MT - 56], bottom: [X(areaW / 2), yBase + 56],
                    left: [X(0) - 56, MT + BHp / 2], right: [X(areaW) + 56, MT + BHp / 2] }[face];
      const [mx, my] = mid;
      // the tail points the way the viewer is looking: in, toward the work
      const tail = { top: [0, 18], bottom: [0, -18], left: [18, 0], right: [-18, 0] }[face];
      A(`<line x1="${R(mx)}" y1="${R(my)}" x2="${R(mx + tail[0] * 1.6)}" y2="${R(my + tail[1] * 1.6)}" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
      A(`<circle cx="${R(mx)}" cy="${R(my)}" r="15" fill="${BG}" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
      A(`<text x="${R(mx)}" y="${R(my + 4)}" fill="${INK}" font-size="11.5" font-weight="700" text-anchor="middle">${esc(sib.no)}</text>`);
      taken.push({ x1: mx - 17, y1: my - 17, x2: mx + 17, y2: my + 17 });
    }
  }

  /* GRADE.
     An elevation needs the ground drawn or the heights mean nothing — 3ft above WHAT.
     It is the heaviest line on the sheet, with the standard earth hatch under it, and it
     runs past the work at both ends because the ground does not stop at the fence. */
  if (elevation) {
    const g1 = X(0) - 44, g2 = X(areaW) + 44;
    /* The earth hatch runs from the ground DOWN to the bottom of the area. On a sheet
       with nothing buried that is a 13px band under the line, as before. On one with a
       4ft footing it is the full depth, and the footing is drawn inside it — which is
       the entire point of letting y go negative. */
    const earthTo = Math.max(yGrade + 13, yBase + 13);
    A(`<line x1="${R(g1)}" y1="${R(yGrade)}" x2="${R(g2)}" y2="${R(yGrade)}" stroke="${INK}" stroke-width="${LW_CUT}"/>`);
    for (let gx = g1; gx < g2; gx += 13)
      A(`<line x1="${R(gx)}" y1="${R(yGrade + 11)}" x2="${R(gx + 9)}" y2="${R(yGrade)}" stroke="${MUTE}" stroke-width="${LW_THIN}"/>`);
    taken.push({ x1: g1, y1: yGrade, x2: g2, y2: earthTo });
    const gl = fit([{ x: g1, y: yGrade + 26, anchor: "start" },
                    { x: g2, y: yGrade + 26, anchor: "end" }], "GRADE", 11.5);
    A(`<text x="${R(gl.x)}" y="${R(gl.y)}" fill="${MUTE}" font-size="11.5" letter-spacing="2.2" text-anchor="${gl.anchor}">GRADE</text>`);
  }

  for (const e of (d.edges || []).slice(0, 4)) {
    // In an elevation the ground IS the bottom edge, and it is already drawn. A second
    // band under it would be a wall below the soil.
    if (elevation && String(e.side) === "bottom") continue;
    const label = esc(String(e.label || "").slice(0, 30)).toUpperCase();
    const solid = String(e.style || "") === "wall";
    if (e.side === "top") {
      A(`<rect x="${Math.round(X(0) - 26)}" y="${MT - 34}" width="${Math.round(BWp + 52)}" height="26" fill="${solid ? `url(#${ID.hatch})` : SOLID}" stroke="${solid ? MUTE : LINE}" stroke-width="${LW_OBJ}"/>`);
      taken.push(boxOf({ x: X(0), y: MT - 42, anchor: "start" }, textW(label, 11.5) * 1.25, 11.5));
      taken.push({ x1: X(0) - 26, y1: MT - 34, x2: X(0) + BWp + 26, y2: MT - 8 });
      A(`<text x="${Math.round(X(0))}" y="${MT - 42}" fill="${MUTE}" font-size="11.5" letter-spacing="2.2">${label}</text>`);
    } else if (e.side === "bottom") {
      A(`<rect x="${Math.round(X(0) - 26)}" y="${Math.round(yBase + 10)}" width="${Math.round(BWp + 52)}" height="22" fill="${solid ? `url(#${ID.hatch})` : SOLID}" stroke="${solid ? MUTE : LINE}" stroke-width="${LW_OBJ}"/>`);
      taken.push(boxOf({ x: X(0), y: yBase + 25, anchor: "start" }, textW(label, 11.5) * 1.25, 11.5));
      taken.push({ x1: X(0) - 26, y1: yBase + 10, x2: X(0) + BWp + 26, y2: yBase + 32 });
      A(`<text x="${Math.round(X(0))}" y="${Math.round(yBase + 25)}" fill="${MUTE}" font-size="11.5" letter-spacing="2.2">${label}</text>`);
    }
  }

  // ── the area itself, with a one-foot grid ──
  /* The floor of a plan is BLANK. Not one sheet in a real set has a dot field or a
     one-foot grid inside the work — the paper is empty and the line work carries
     everything. The dots and the grid were the loudest thing on the page and they were
     saying nothing, so the area is now a clean boundary with its contents inside it.
     Square corners too: a drawing is not a card. */
  A(`<rect x="${Math.round(X(0))}" y="${MT}" width="${Math.round(BWp)}" height="${Math.round(BHp)}" fill="none" stroke="${GREEN}" stroke-width="${LW_CUT}"/>`);
  if (S >= 14) {
  }

  /* The items are drawn further down, but their footprints are claimed here, before any
     run is labelled. Otherwise a run label lands on a post or a tank and only finds out
     about it afterwards — which is how "Top plate — short side" ended up lying across a
     door jamb. Geometry wins; labels move. */
  /* WHERE AN ITEM ACTUALLY SITS ON THE PAGE.
     One function, because this used to be worked out twice — once here to claim the
     footprint and once further down to draw it — and two copies of the same arithmetic
     are two things that can drift apart.

     In a PLAN, (x, y) is the CENTRE of the thing. A post at (3, 2) is centred on that
     point, which is what you mark on the ground.

     In an ELEVATION, (x, y) is the BOTTOM-LEFT CORNER. Both halves of that were learned
     the hard way, and both were the same mistake: the prompt describes one thing to the
     model and the renderer drew another.

     y is HEIGHT ABOVE GRADE, which is what the prompt promises and what anyone building it
     means. A post at y 0 STANDS ON the ground. Centring it there buried every full-height
     post to its waist, put half the drawing below the grade line, and ran it down through
     the notes and the key.

     x runs ALONG the face from its left end, so the model gives a 6ft base plate x 0 —
     meaning it starts at the left end, not that it is centred there. Centring it drew the
     plate from −3ft to +3ft, hanging three feet off the end of the wall, and offset every
     door and panel from its own dimension line by half its width.

     A circle sits on its lowest-left point by the same rule, because one rule that covers
     everything is worth more than a second rule that reads better for circles alone.
     A PLAN is untouched: there (x, y) is the centre, which is what you mark on the ground. */
  function itemGeom(it) {
    /* v2: real world coordinates, projected for this view.
       Two things differ from v1 and both are deliberate.
       (x, y, z) is the MINIMUM corner in every view, so there is no centre-vs-corner
       rule to get wrong — that rule cost a deck drawing with every post buried to its
       waist. And the vertical coordinate is NOT clamped at zero: a footing at y -2 is
       meant to be two feet underground, and gradeFt shifts the whole sheet up so the
       ground line lands where it belongs. */
    if (schema2) {
      const p = PoziSpace.project(it, sheetView);
      const w = Math.max(0.5, p.uw * S);
      const h = Math.max(0.5, p.vh * S);
      const left = X(p.u);
      // Plan: v runs down the page from the top, so the corner IS the top.
      // Elevation and section: v is height, so the corner is the BOTTOM, and grade sits
      // gradeFt above the bottom of the area.
      const top = p.flip ? Y(p.v + gradeFt) - h : Y(p.v);
      return { rect: true, x: left, y: top, w, h, cx: left + w / 2, cy: top + h / 2, r: 0 };
    }

    const xft = num(it.x, 0, areaW, 0);
    const yft = num(it.y, 0, areaH, 0);
    if (String(it.shape || "circle") === "rect") {
      const wft = num(it.w_ft, 0.1, areaW, 1);
      const hft = num(it.h_ft, 0.1, areaH, 1);
      // Nothing hangs off the end of the wall or pokes out through the top. x/w_ft and
      // y/h_ft are each clamped to the area on their own, so without this a thing placed
      // near an edge could add up to twice the area and run off the sheet.
      const w = (elevation ? Math.max(0.1, Math.min(wft, areaW - xft)) : wft) * S;
      const h = (elevation ? Math.max(0.1, Math.min(hft, areaH - yft)) : hft) * S;
      const left = elevation ? X(xft)     : X(xft) - w / 2;
      const top  = elevation ? Y(yft) - h : Y(yft) - h / 2;
      return { rect: true, x: left, y: top, w, h, cx: left + w / 2, cy: top + h / 2, r: 0 };
    }
    const r  = (num(it.size_ft, 0.2, Math.max(areaW, areaH), 2) / 2) * S;
    const cx = elevation ? X(xft) + r : X(xft);
    const cy = elevation ? Y(yft) - r : Y(yft);
    return { rect: false, x: cx - r, y: cy - r, w: r * 2, h: r * 2, cx, cy, r };
  }

  const itemBox = [];
  for (const it of items) {
    const g = itemGeom(it);
    const box = { x1: g.x, y1: g.y, x2: g.x + g.w, y2: g.y + g.h };
    itemBox.push(box);
    taken.push(box);
  }

  // ── runs: a drip line, a conduit, a joist run. Something to follow, not decoration ──
  for (const r of (d.runs || []).slice(0, MAX_RUNS)) {
    const pts = (r.points || []).slice(0, 24)
      .map(p => `${Math.round(X(num(p[0], 0, areaW, 0)))},${Math.round(Y(num(p[1], 0, areaH, 0)))}`);
    if (pts.length < 2) continue;
    A(`<polyline points="${pts.join(" ")}" fill="none" stroke="${BLUE}" stroke-width="${LW_OBJ}" stroke-dasharray="9 6" opacity=".85"/>`);
    if (r.label) {
      /* The label used to hang off the END of the run. Several runs finishing near the
         same corner — a top plate and a sill plate both ending at the same post — printed
         their names through each other. A drafter labels along the run, so this takes the
         midpoint and falls back outward from there. */
      const pl = r.points.slice(0, 24);
      const mp = pl[Math.floor((pl.length - 1) / 2)] || [0, 0];
      const np = pl[Math.floor((pl.length - 1) / 2) + 1] || mp;
      const mx = X((num(mp[0], 0, areaW, 0) + num(np[0], 0, areaW, 0)) / 2);
      const my = Y((num(mp[1], 0, areaH, 0) + num(np[1], 0, areaH, 0)) / 2);
      const txt = clip(r.label, 34);
      const tw = textW(txt, 12), bw = tw + 10;
      // A label on a run that goes down the page is turned to follow it, the way a drafter
      // letters along a line. Laid flat it is as wide as the drawing and lands on whatever
      // it crosses — which is exactly what "Top plate — short side" did.
      const upright = Math.abs(Y(num(np[1], 0, areaH, 0)) - Y(num(mp[1], 0, areaH, 0)))
                    > Math.abs(X(num(np[0], 0, areaW, 0)) - X(num(mp[0], 0, areaW, 0)));
      const cands = upright
        ? [{ x: mx - 9,  y: my, anchor: "middle", rot: true },
           { x: mx + 20, y: my, anchor: "middle", rot: true },
           { x: mx - 28, y: my, anchor: "middle", rot: true },
           { x: mx + 38, y: my, anchor: "middle", rot: true }]
        : [{ x: mx, y: my - 9,  anchor: "middle" },
           { x: mx, y: my + 18, anchor: "middle" },
           { x: mx, y: my - 25, anchor: "middle" },
           { x: mx, y: my + 34, anchor: "middle" }];
      /* In an elevation everything under the grade line is earth, and the dimension strings
         live below that again. A base plate runs along y 0, so its label found the space
         above it occupied, took the next candidate DOWNWARD and printed the name of a
         framing member in the dirt, across the overall-width dimension. Below-grade
         candidates are dropped before fitting rather than being allowed to win by being the
         least crowded; if that leaves none, the label goes above grade regardless. */
      const usable = elevation ? cands.filter(c => c.y <= yGrade - 4) : cands;
      const at = fit(usable.length ? usable : [{ x: mx, y: yGrade - 10, anchor: "middle" }], txt, 12);
      // A pill of page colour behind it, so the label reads over the grid and the run.
      if (at.rot) {
        A(`<rect x="${R(at.x - 11)}" y="${R(at.y - bw / 2)}" width="15" height="${R(bw)}" fill="${BG}" opacity=".78" rx="2"/>`);
        A(`<text x="${R(at.x)}" y="${R(at.y)}" transform="rotate(-90 ${R(at.x)} ${R(at.y)})" fill="${BLUE}" font-size="12" text-anchor="middle">${esc(txt)}</text>`);
      } else {
        A(`<rect x="${R(at.x - bw / 2)}" y="${R(at.y - 11)}" width="${R(bw)}" height="15" fill="${BG}" opacity=".78" rx="2"/>`);
        A(`<text x="${R(at.x)}" y="${R(at.y)}" fill="${BLUE}" font-size="12" text-anchor="middle">${esc(txt)}</text>`);
      }
    }
  }

  // ── fixtures on the wall: downspout, hose bib, the post you cannot move ──
  for (const f of (d.fixtures || []).slice(0, MAX_FIXTURES)) {
    const cx = X(num(f.x, 0, areaW, 0));
    A(`<rect x="${Math.round(cx - 7)}" y="${MT - 30}" width="14" height="18" fill="${BG}" stroke="${MUTE}" stroke-width="${LW_OBJ}"/>`);
    /* These were the last labels still drawn blind, at a fixed height with a hard
       mid-word cut — which is how "Water tank (existing)" came to sit across the edge
       band's own label as "Water tank (existing,". They join the queue like everything
       else, and stack upward when the top of the sheet is busy. */
    const ft = clip(f.label || "", 22);
    const fa = fit([{ x: cx, y: MT - 36, anchor: "middle" },
                    { x: cx, y: MT - 52, anchor: "middle" },
                    { x: cx, y: MT - 68, anchor: "middle" }], ft, 11);
    A(`<text x="${Math.round(fa.x)}" y="${Math.round(fa.y)}" fill="${MUTE}" font-size="11" text-anchor="middle">${esc(ft)}</text>`);
  }

  // ── the items ──
  items.forEach((it, idx) => {
    const g = itemGeom(it);
    const cx = g.cx, cy = g.cy;
    const color = ROLE_COLORS[num(it.color_role, 0, 5, 0) | 0];
    const code = esc(String(it.code || "?").slice(0, 3));
    if (g.rect) {
      A(`<rect x="${Math.round(g.x)}" y="${Math.round(g.y)}" width="${Math.round(g.w)}" height="${Math.round(g.h)}" fill="${color}" fill-opacity=".07" stroke="${color}" stroke-width="${LW_OBJ}" stroke-opacity="1"/>`);
    } else {
      A(`<circle cx="${Math.round(g.cx)}" cy="${Math.round(g.cy)}" r="${Math.round(g.r)}" fill="${color}" fill-opacity=".07" stroke="${color}" stroke-width="${LW_OBJ}" stroke-opacity="1"/>`);
    }
    // The crosshair is the centre of the hole or the post — the thing you actually mark.
    A(`<line x1="${Math.round(cx - 6)}" y1="${Math.round(cy)}" x2="${Math.round(cx + 6)}" y2="${Math.round(cy)}" stroke="${color}" stroke-width="${LW_OBJ}"/>`);
    A(`<line x1="${Math.round(cx)}" y1="${Math.round(cy - 6)}" x2="${Math.round(cx)}" y2="${Math.round(cy + 6)}" stroke="${color}" stroke-width="${LW_OBJ}"/>`);
    const at = fit([
      { x: cx,      y: cy - 10, anchor: "middle" },
      { x: cx,      y: cy + 20, anchor: "middle" },
      { x: cx + 10, y: cy + 4,  anchor: "start"  },
      { x: cx - 10, y: cy + 4,  anchor: "end"    },
      { x: cx,      y: cy - 24, anchor: "middle" },
    ], code, 12.5, itemBox[idx]);
    A(`<text x="${Math.round(at.x)}" y="${Math.round(at.y)}" fill="${INK}" font-size="12.5" font-weight="700" text-anchor="${at.anchor}">${code}</text>`);
  });

  /* ── dimensions ──
     Drawn the way they are read: an extension line carrying the edge of the thing out to
     the dimension line, a head at each end pointing OUT so the line is plainly measuring
     between them, and the figure sitting in a gap cut in the line itself rather than
     floating above it. A span too short to hold its own text keeps an unbroken line and
     puts the figure clear of it instead. Vertical figures are turned to read bottom-to-top,
     which is the drafting convention and also the only way they fit in the margin. */
  const DS = 12.5;
  const TICK = 5;   // half the length of the 45-degree terminator

  for (const dm of dims.H) {
    const x1 = X(dm.lo), x2 = X(dm.hi);
    const dy = yBase + DIM_GAP + dm.band * DIM_BAND;
    for (const xe of [x1, x2]) {
      A(`<line x1="${R(xe)}" y1="${R(yBase + 4)}" x2="${R(xe)}" y2="${R(dy + EXT_OVER)}" stroke="${LINE}" stroke-width="${LW_THIN}"/>`);
      A(`<line x1="${R(xe - TICK)}" y1="${R(dy + TICK)}" x2="${R(xe + TICK)}" y2="${R(dy - TICK)}" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
    }
    // One unbroken line with the figure above it. The line is the measurement; cutting a
    // hole in it to hold the text is the engineering habit, not the architectural one.
    A(`<line x1="${R(x1)}" y1="${R(dy)}" x2="${R(x2)}" y2="${R(dy)}" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
    A(`<text x="${R((x1 + x2) / 2)}" y="${R(dy - 7)}" fill="${MUTE}" font-size="${DS}" text-anchor="middle">${esc(dm.text)}</text>`);
  }

  for (const dm of dims.V) {
    const y1 = Y(dm.lo), y2 = Y(dm.hi);
    const dx = X(0) - DIM_GAP - dm.band * DIM_BAND;
    for (const ye of [y1, y2]) {
      A(`<line x1="${R(X(0) - 4)}" y1="${R(ye)}" x2="${R(dx - EXT_OVER)}" y2="${R(ye)}" stroke="${LINE}" stroke-width="${LW_THIN}"/>`);
      A(`<line x1="${R(dx - TICK)}" y1="${R(ye + TICK)}" x2="${R(dx + TICK)}" y2="${R(ye - TICK)}" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
    }
    A(`<line x1="${R(dx)}" y1="${R(y1)}" x2="${R(dx)}" y2="${R(y2)}" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
    /* Turned -90 about its own anchor, the glyphs fall to the LEFT of the anchor. Turn the
       page clockwise to read it and that left side becomes the top — so anchoring just
       left of the line puts the figure above its own dimension line, same as a horizontal
       one, and the figure reads bottom-to-top as drafted. */
    const tx = dx - 3;
    A(`<text x="${R(tx)}" y="${R((y1 + y2) / 2)}" transform="rotate(-90 ${R(tx)} ${R((y1 + y2) / 2)})" fill="${MUTE}" font-size="${DS}" text-anchor="middle">${esc(dm.text)}</text>`);
  }

  // ── the scale bar, when the drawing is honest about scale ──
  const sy = yBase + dimBelow + 40;
  if (toScale) {
    A(`<text x="${ML}" y="${sy - 10}" fill="${MUTE}" font-size="11" letter-spacing="1.6">SCALE</text>`);
    for (let i = 0; i < 4; i++)
      A(`<rect x="${Math.round(ML + i * S)}" y="${Math.round(sy)}" width="${Math.round(S)}" height="9" fill="${i % 2 === 0 ? INK : BG}" stroke="${INK}" stroke-width="1"/>`);
    A(`<text x="${Math.round(ML + 4 * S + 8)}" y="${Math.round(sy + 9)}" fill="${MUTE}" font-size="12">${ftIn(4)}</text>`);
  } else {
    amber.forEach((t, i) =>
      A(`<text x="${ML}" y="${R(sy + 6 + 18 * i)}" fill="${AMBER}" font-size="12.5">${esc(t)}</text>`));
  }

  // ── what the figures are measured to ──
  const ny = sy + scaleBlock + 28;
  A(`<text x="${ML}" y="${R(ny)}" fill="${MUTE}" font-size="11" letter-spacing="1.6">DIMENSIONS</text>`);
  notes.forEach((t, i) =>
    A(`<text x="${ML}" y="${R(ny + 18 * (i + 1))}" fill="${MUTE}" font-size="12.5">${esc(t)}</text>`));

  // ── the key, which is the part that gets worked from ──
  const ly = ny + 18 * notes.length + 30;
  A(`<text x="${ML}" y="${Math.round(ly)}" fill="${INK}" font-size="14" font-weight="700">${esc(String(d.legend_title || "Key").slice(0, 70))}</text>`);
  legend.forEach((row, i) => {
    const yy = ly + 26 + i * 25;
    A(`<circle cx="${ML + 8}" cy="${Math.round(yy - 4)}" r="7" fill="${row.color}" fill-opacity=".18" stroke="${row.color}" stroke-width="1.6"/>`);
    A(`<text x="${ML + 8}" y="${Math.round(yy - 1)}" fill="${INK}" font-size="9" font-weight="700" text-anchor="middle">${row.code}</text>`);
    A(`<text x="${ML + 26}" y="${Math.round(yy)}" fill="${INK}" font-size="13.5">${row.name}</text>`);
    A(`<text x="${ML + 230}" y="${Math.round(yy)}" fill="${MUTE}" font-size="13">x${row.n}</text>`);
    A(`<text x="${ML + 276}" y="${Math.round(yy)}" fill="${MUTE}" font-size="13">${row.note}</text>`);
  });
  {
    const bx = W - MR - TB_W, by = H - 30 - TB_H;
    A(`<rect x="${R(bx)}" y="${R(by)}" width="${TB_W}" height="${R(TB_H)}" fill="none" stroke="${MUTE}" stroke-width="${LW_DIM}"/>`);
    let y = by + TB_PAD;
    A(`<text x="${R(bx + TB_PAD)}" y="${R(y + 14)}" fill="${GREEN}" font-size="13" font-weight="700" letter-spacing="1.6">POZi FOREMAN</text>`);
    y += 18;
    A(`<text x="${R(bx + TB_PAD)}" y="${R(y + 11)}" fill="${MUTE}" font-size="11" letter-spacing="1.1">pozi.live</text>`);
    y += 15;
    const rule = () => { A(`<line x1="${R(bx)}" y1="${R(y)}" x2="${R(bx + TB_W)}" y2="${R(y)}" stroke="${MUTE}" stroke-width="${LW_THIN}"/>`); y += 12; };
    rule();
    tbTitleLines.forEach(t => { A(`<text x="${R(bx + TB_PAD)}" y="${R(y + 12)}" fill="${INK}" font-size="13" font-weight="700">${esc(t)}</text>`); y += 17; });
    rule();
    A(`<text x="${R(bx + TB_PAD)}" y="${R(y + 10)}" fill="${MUTE}" font-size="10" letter-spacing="1.5">DRAWING DATA</text>`);
    y += 15;
    // Stamped when the diagram is drawn, and baked into the file like everything else —
    // so it says when this sheet was made, not when somebody happened to open it.
    const MON = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
    const now = new Date();
    for (const [k, v] of [["date", `${now.getUTCDate()} ${MON[now.getUTCMonth()]} ${now.getUTCFullYear()}`],
                          ["scale", toScale ? "AS MEASURED" : "NOT TO SCALE"],
                          ["drawn", "POZi FOREMAN"]]
                         .concat(sheetNo ? [["sheet", `${sheetNo} of A${siblings.length}`]] : [])) {
      A(`<text x="${R(bx + TB_PAD)}" y="${R(y + 12)}" fill="${MUTE}" font-size="11.5">${k}:</text>`);
      A(`<text x="${R(bx + TB_PAD + 54)}" y="${R(y + 12)}" fill="${INK}" font-size="11.5">${esc(v)}</text>`);
      y += 17;
    }
  }

  footLines.forEach((t, i) =>
    A(`<text x="${ML}" y="${R(ly + 26 + legend.length * 25 + 14 + 18 * i)}" fill="${MUTE}" font-size="12.5">${esc(t)}</text>`));

  A('</svg>');
  return o.join("\n");
}

/* Stacks the sheets into one document, centred on the widest, each keeping its own border
   so the seam between them reads as two sheets rather than one long page.

   Each sheet is rendered whole and then unwrapped. That looks roundabout, but it keeps
   every coordinate in renderSheet local to its own sheet — nothing in there has to know
   it is the third of four — and the per-sheet id suffixes stay distinct, so one sheet's
   hatch can never resolve against another's. */
/* Five, not four: a plan plus four sides. A shed whose faces all differ needs every one
   of them, and capping at four forced a choice between the plan and a wall. Rotating a
   plan tells you nothing new, so one is always enough — it is the elevations that
   multiply. The model is still told to draw only the faces that actually differ. */
const MAX_SHEETS = 5;

/* WHAT A SHEET'S TAB IS CALLED.
   This was written inline as "elevation ? Elevation : Overhead view" back when a
   drawing could only be one of two things. A section is neither, so it fell through
   to the else and a set came back reading "Overhead view, Elevation, Overhead view" —
   two tabs with the same name, one of them on a drawing that is plainly a section.
   Named and exhaustive now, so the next view added has to be answered for here. */
function tabLabel(view) {
  switch (String(view || "plan").toLowerCase()) {
    case "elevation": return "Elevation";
    case "section":   return "Section";
    default:          return "Overhead view";
  }
}

function renderSvg(d) {
  const list = Array.isArray(d.sheets) ? d.sheets.filter(Boolean).slice(0, MAX_SHEETS) : [];
  // A drawing with no sheets array is a single sheet, and is drawn exactly as before.
  if (!list.length) return renderSheet(d, null, []);

  const sheets = list.map(sh => Object.assign({ title: d.title, to_scale: d.to_scale }, sh));
  const nums = sheets.map((_, i) => `A${i + 1}`);
  if (sheets.length === 1) return renderSheet(sheets[0], null, []);

  const drawn = sheets.map((sh, i) =>
    renderSheet(sh, nums[i], sheets.map((s, j) => ({ sheet: s, no: nums[j], self: j === i }))));

  const parts = drawn.map(svg => {
    const m = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
    return { w: +m[1], h: +m[2],
             inner: svg.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "") };
  });

  const GAP = 30;
  const W = Math.max(...parts.map(p => p.w));
  const H = parts.reduce((t, p) => t + p.h, 0) + GAP * (parts.length - 1);
  /* Each sheet says where it is and what it is called. Nothing in the renderer uses
     these, and the drawing is complete without them — they are here so a viewer can build
     a thumbnail strip or a jump-to-sheet control by reading the drawing it already has,
     instead of the surfaces needing a second source of truth about what is in it. */
  let y = 0;
  const body = parts.map((p, i) => {
    const x = Math.round((W - p.w) / 2);
    const g = `<g data-sheet="${nums[i]}" data-label="${esc(clip(sheets[i].label || tabLabel(sheets[i].view), 28))}"`
            + ` data-x="${x}" data-y="${Math.round(y)}" data-w="${p.w}" data-h="${p.h}"`
            + ` transform="translate(${x} ${Math.round(y)})">\n${p.inner}\n</g>`;
    y += p.h + GAP;
    return g;
  }).join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${Math.round(H)}" width="${W}" height="${Math.round(H)}" font-family="Inter,Helvetica,Arial,sans-serif" role="img" data-dg="1">\n`
       + `<rect width="${W}" height="${Math.round(H)}" fill="${BG}"/>\n${body}\n</svg>`;
}


// ═══════════════════════════════════════════════════════════════════════════════
// ASKING FOR THE FACTS
// ═══════════════════════════════════════════════════════════════════════════════

const DIAGRAM_PROMPT = `You are POZi Foreman, drawing a plan view for the person doing the work.

Return ONE JSON object and nothing else. No prose, no markdown fence, no explanation.

WRITE IT MINIFIED. One line. No line breaks inside the JSON, no indentation, no spaces
after colons or commas, and no code fence around it.
This is not a style note. You are writing against a clock, and whitespace costs exactly
what content costs. On 2026-12-31 a spec came back pretty-printed with a fence and ran
out of room mid-object at 2,400 characters -- a complete answer that could not be used,
because the half that mattered was never written. Minified, the same spec is about 40%
shorter and finishes comfortably. Indentation is for people reading JSON; nobody reads
this one.

BEFORE YOU WRITE ANYTHING, CHOOSE THE FORM. THERE ARE THREE, IN THIS ORDER.

  1. An ordinary deck ................ "spec": "deck"   — about 20 lines
  2. Any OTHER built structure ....... "spec": "build"  — about 30 lines
     a bed, a fence, a run, a shed, a wall, a room, a ramp, a roof, a landing,
     or something nobody has built before. Anything with posts, footings,
     framing, or parts stacked on other parts.
  3. A layout that is NOT built ...... the "items" list further down
     a planting plan, a furniture layout, where things sit on a piece of ground.

Forms 1 and 2 are a DESCRIPTION. The code does the arithmetic and draws every
joist, post and footing for you. Twenty lines in, eighty parts out.

Form 3 is a LIST, and you type out every single thing yourself.

So: if the job has joists, posts, beams or footings in it, you are in form 1 or
form 2 — never form 3. Writing eighty members out one by one is the single
mistake that makes a drawing fail outright. It takes ten times longer to write,
the drawing is cut off before it finishes, and the code cannot check any of it.

A DECK CAN BE SAID SHORTER
Because decks come up constantly, there is a shorthand for the usual stack. Use it for
an ordinary deck; use "build" (further down) for everything else, including a deck that does
something unusual. Both produce the same drawing.
{
  "spec": "deck",
  "title": "short title, e.g. Back deck — framing plan",
  "l_ft": number,          length along the house
  "w_ft": number,          depth away from the house
  "height_ft": number,     deck surface above grade, 0 if on grade
  "joists":  { "size": "2x8", "oc_in": 16, "species": "DF-L" },
  "beams":   { "size": "4x8", "at_ft": [0, 6, 12] },
  "posts":   { "size": "4x6", "max_spacing_ft": 8 },
  "railing": { "height_in": 36, "post_size": "4x6", "sides": ["outer","left","right"],
               "mount": "surface" only if the posts sit ON the finished boards },
             post_size is 4x6, and so is "posts" above, so a post carried from the pad
             to the handrail is one size the whole way. NEVER a 2x4 or 2x6: a guard
             takes a 200lb load at the top and the post is all that resists it.
             Do not state which way a post faces. The drawing turns it so the deeper
             face resists the load on whichever edge it guards.
  "stairs":  [ { "at": "outer", "pos_ft": 8, "width_in": 36 } ],
  "cutouts": [ { "x_ft": 35, "y_ft": 0, "w_ft": 5, "h_ft": 5 } ],
  "footings":{ "depth_ft": 2, "width_ft": 1.5, "kind": "pad" or "pier" },
             or { "on_grade": true, "thickness_ft": 0.33, "width_ft": 1.5 },
             add "embed_ft" ONLY if the post is set into the concrete; it rarely is,
  "ledger": false only if the deck is free-standing
}

{
  "title": "short title, e.g. Front bed — planting plan",
  "to_scale": true or false,
  "area": { "w_ft": number, "h_ft": number },
  "edges": [ { "side": "top" | "bottom", "label": "HOUSE WALL", "style": "wall" | "open" } ],
  "fixtures": [ { "x": number, "label": "Downspout" } ],
  "items": [ {
      "code": "LV",
      "name": "Lavender",
      "x": number, "y": number,
      "shape": "circle" | "rect",
      "size_ft": number,
      "w_ft": number, "h_ft": number,
      "note": "hole 14in w x 12in d",
      "color_role": 0-5
  } ],
  "runs": [ { "points": [[x,y],[x,y]], "label": "1/2in drip main" } ],
  "dimensions": [ { "from": [x,y], "to": [x,y], "text": "24in o.c." } ],
  "legend_title": "Plant key — dig these before anything comes off the truck",
  "legend_note": "one short line, e.g. Circles show mature spread, not pot size"
}

RULES THAT MATTER

Coordinates are in FEET from the top-left corner of the area. x runs left to right,
y runs top to bottom. Every item must sit inside the area.

"size_ft" for a circle is the MATURE SPREAD or the finished footprint — not the pot or
the post. Use "rect" with w_ft and h_ft for anything square: a post, a footing, a paver,
a planter box.

"code" is one or two letters, reused for every item of the same kind. Items sharing a
code must share the name, note and color_role. Give each distinct kind a different
color_role, counting from 0.

"note" is what the person does at that spot: the hole size, the footing depth, the
fastener. Keep it under 50 characters. Write inches as in, not a quote mark.

Space items the way the trade actually would and keep them off the edges. Do not stack
two items on the same point.

ON SCALE — THIS IS THE IMPORTANT ONE
If real measurements are supplied below, set to_scale true and use them exactly.
If they are NOT supplied, set to_scale false. "area" is still the SIZE OF THE THING as
the person described it: a 4ft x 6ft pad is 4 by 6, even when nothing has been measured
and even when the items are a tight fit. to_scale false means "these figures are their
estimate rather than a survey" — it does NOT mean the outline is yours to choose.
Never enlarge the area to make the layout read. The overall size is printed on its own
dimension line, which is the most authoritative-looking thing on the sheet; a number
invented for legibility is read as the size of the job and taken to the lumber yard.
If the items will not fit, place them tighter or draw fewer of them. The outline is the
one thing on the drawing that must not be adjusted for the drawing's convenience.
Only when the person has described no size at all do you choose one.

SHEETS — A DRAWING CAN BE A SET
FIRST: if the job can be described as a spec, describe it and STOP. One spec gives every
view, because the job is built once in three dimensions and each view is a projection of
it. Never write the same job out two or three times under "sheets" — that is the same
drawing at triple the cost, and it is what makes a set run out of time.
Everything below is for a job that CANNOT be described as a spec.
A job that needs more than one view returns "sheets": a list, each one a complete drawing
with its own area, items, runs, dimensions and key. Up to five: one plan and up to four
sides. Everything else — title,
to_scale — stays at the top level and is shared.
A fence wants two: a plan showing where the run sits, and an elevation showing how it is
built. A shed can want three: a plan and the two sides that differ.
Give every sheet a "label" naming it the way the person would: "Plan view", "Street side
elevation", "Back side elevation". A set where every sheet says "Elevation" is no use to
the man holding it.
On every elevation sheet set "facing" to the side of the PLAN you are standing on to look
at it: "top", "bottom", "left" or "right". A marker goes on the plan at that side carrying
this sheet's number, which is what tells a reader which wall they are looking at.
Never use north, south, east or west: nothing here knows which way north is, and a bearing
on a drawing that never had a compass is worse than none.
Use ONE sheet when one view says it all. A set of one is just a drawing.

VIEWS — PLAN OR ELEVATION
"view" is "plan" (looking down, the default) or "elevation" (looking straight at a face).
Choose an elevation when the job is about HEIGHT: a fence, a gate, a railing, a retaining
wall, a shed wall, a set of shelves. A 30ft fence seen from above is a line 4 inches
thick, and a line tells nobody how tall the posts are or where the rails sit.
Choose a plan when the job is about where things sit on the ground: a footprint, a bed, a
slab, a room.
In an elevation:
  - x runs ALONG the face in feet, from its left end.
  - y is HEIGHT ABOVE GRADE in feet. y 0 is the ground, and a BIGGER y is HIGHER UP the
    page. This is the opposite of a plan, where y runs down the page. The top plate of an
    8ft wall is y 8; the base plate it stands over is y 0. Reverse those two and the
    building is drawn upside down with its base plate in the air.
  - (x, y) is the BOTTOM-LEFT CORNER of a thing — where it starts and where it rests —
    NOT its middle. This is the one rule that catches people out, so three examples:
      * a 6ft base plate lying across the whole face is x 0, w_ft 6
      * an 8ft corner post standing on the ground is x 0, y 0, h_ft 8 — not y 4
      * a 3ft door whose left jamb is 1.5ft along the face is x 1.5, w_ft 3
    Give the middle instead and everything lands half its own width to the left and half
    its height underground.
  - x plus w_ft must never exceed the area width, and y plus h_ft must never exceed the
    area height: nothing hangs off the end of the wall or pokes out through the top.
  - The ground is drawn for you as a grade line with earth beneath it. NEVER add a
    bottom edge in an elevation; it would be a wall below the soil.
  - "area" w_ft is the length of the face, h_ft its overall height.
  - Put every item at the height it really sits: a rail at 1.5 is a rail 18in off the
    ground, and someone will build it there.
  - Vertical dimensions measure heights from grade; horizontal ones measure along the
    face, which is where post spacing belongs.

ANYTHING THAT REPEATS IS DESCRIBED, NOT DRAWN
Thirty-one joists at 16in, nine shrubs at 30in, seven fence posts: that is arithmetic,
and code does it instantly and never miscounts. Describe it and it gets built for you.
This works for ANY physical thing — a deck, a bed, a fence, a pergola, a retaining
wall, a coop, something nobody has built before. There are only three ideas:

  a BOX     where it is and how big, in x / y / z feet
  a REPEAT  copies of a box along one axis
  UNDER     a box beneath each box of another group — a footing under a post,
            a planting hole under a shrub, gravel under a slab. Same thing.
  BELOW     the stack: "my top is the bottom of that one". Decking on joists on
            beams on posts; siding on sheathing on studs; mulch on soil on fabric
            on gravel. The thickness comes from the material, so you never work
            out a height yourself and never type 4.875.
  BEARS_ON  "I stand on that one". A shed bolted to a slab, a pergola on a patio,
            posts on a single footing. UNDER gives each thing its own piece of
            concrete; BEARS_ON lets one slab carry everything. Declare the slab
            once, then everything standing on it says "bears_on":"SL" and starts
            at its top — you never type the thickness twice.

{
  "spec": "build",
  "title": "short title",
  "wall": "house wall",        only if it attaches to something; omit otherwise
  "groups": [
    { "code":"JO", "name":"2x8 joist", "member":"2x8",
      "repeat":{ "axis":"x", "from":0, "to":40, "oc_in":16 },
      "run":   { "axis":"z", "from":0, "to":12 },
      "top_ft": 4.875 },
    { "code":"PO", "name":"6x6 post", "member":"6x6",
      "repeat":{ "axis":"x", "from":0, "to":40, "max_ft":8 },
      "run":   { "axis":"y", "from":0, "to":3.667 }, "at":{ "z":1 } },
    { "code":"FT", "name":"Concrete pad", "under":"PO",
      "depth_ft":2, "size":{ "w":1.5, "d":1.5 } }
  ]
}

  x  along the job        y  HEIGHT, 0 = grade, NEGATIVE = underground        z  outward
  repeat: oc_in | oc_ft | count | max_ft ("no more than") | at:[2,7,11]
  run:    the long direction of the member. y for anything standing up.
  at:     fixed position on the axes that neither repeat nor run uses.
  size:   { w, h, d } in feet. Give it for anything that is not lumber.
  member: a lumber size — the real cross-section is looked up and oriented for you.
  lay:    "flat" for decking and plates; the default is on edge, which is right
          for joists, beams and rails. A post is worked out from its name.
  top_ft: the TOP of the box. Use it ONCE, on the topmost layer.
  below:  stack under that group. Never give top_ft as well.
  to_ft:  where a stacked member STOPS — "to_ft": 0 is grade. Always give it for
          anything standing up, or it is left out and the sheet says so.
  gaps:   [{ "from":18, "to":22 }] along the run axis — a gate, a doorway, a notch.
          The run breaks round it; things standing up carry straight through.
  species:"DF-L" on a repeating member that runs between supports. The span table
          is then checked and the sheet says what is allowed. Worth giving for any
          joist or rafter.

STACK IT, DO NOT CALCULATE IT
Give the top of the top layer and let everything else hang off it:

  { "code":"DK", "name":"2x6 decking", "member":"2x6", "lay":"flat", "top_ft":5, ... }
  { "code":"JO", "name":"2x8 joist", "member":"2x8", "below":"DK", "species":"DF-L", ... }
  { "code":"BM", "name":"4x8 beam",  "member":"4x8", "below":"JO", ... }
  { "code":"PO", "name":"6x6 post",  "member":"6x6", "below":"BM", "to_ft":0,
    "run":{ "axis":"y" }, ... }

That is a deck, a floor, a roof or a wall depending on what the layers are. Working
the heights out by hand instead gets them wrong by an eighth of an inch at a time.

ONE CODE PER MATERIAL, NOT PER GROUP
Reuse a code whenever it is the same thing. A fence round a yard is four groups —
one per side — all with code "FP", and they become one line in the key: "4x4 fence
post x14", not four lines of x4. One "under":"FP" then digs a hole under every post
on all four sides. Use a new code only for a genuinely different material.

MORE THAN ONE STRUCTURE IN A JOB
Put them in the same "groups". A coop and the fence round it share one world, so the
plan shows how far apart they really are and one elevation cuts through both. Do not
split them into separate drawings unless the person asks.

DUG IN, OR POURED ON TOP — NOT THE SAME CONCRETE
  "under":"PO", "depth_ft":2                     a footing DUG IN. Top at grade,
                                                 goes down. Frost line matters.
  "under":"PO", "on_grade":true, "depth_ft":0.33 concrete POURED ON the surface after
                                                 grading, or a precast pier block.
                                                 Bottom at grade, comes UP. Nothing dug.
With "on_grade" the figure is how THICK the concrete is, not how deep a hole goes,
and whatever stands on it starts on TOP of it — grade, then the pad, then the post.
"pads on grade", "pier blocks", "deck blocks", "no digging" and "no post holes" all
mean on_grade. Use it, or the drawing tells someone to excavate on a job that says not
to.

ONE SLAB, OR ONE PIECE OF CONCRETE EACH?
  "under":"PO"      each post gets its own. Twelve posts, twelve pier blocks.
  "bears_on":"SL"   one slab, everything stands on it. A shed lag-bolted down,
                    a pergola on a patio, a hot tub pad, a row of posts on one
                    continuous footing.
Use bears_on whenever the concrete is ONE pour that several things sit on —
saying it with "under" gives a separate little pad beneath every wall, which is
not a slab. Declare the slab as its own group with its own size, then:

  { "code":"SL", "name":"4in slab", "on_grade":true, "size":{"w":12,"h":0.33,"d":10} }
  { "code":"WL", "name":"Shed wall", "bears_on":"SL", "run":{"axis":"y"}, "top_ft":7 }

It chains, so a roof can bear on the walls the same way.

POSTS ALMOST ALWAYS SIT ON TOP OF CONCRETE, NOT IN IT
A post on a pad or a pier block stands on it and is anchored down with a base or a
saddle. That is the default and you do not have to say anything for it.
"embed_ft" sets a post INTO the concrete — cast in wet, or dropped in a sonotube. It
is uncommon: do not reach for it. In particular a slab or a patio pad is not where
posts go at all — the pad is its own thing and the posts get their own holes beside
it. Use "embed_ft" only when the person actually said the post is set into concrete.

DEPTH IS DEPTH, WHATEVER IT IS CALLED
A planting hole 18in deep is "depth_ft": 1.5. A footing 2ft down is "depth_ft": 2. A
trench, a pier, a post hole, a pond: the same field, and they all draw below the grade
line in an elevation or section. Give a depth ONLY when the person has settled one —
frost depth and root balls are local and particular, and a guessed number on a drawing
looks measured. With no depth, that group is left off and the sheet says which one, by
name. That is the honest answer and it prompts the right question.
Nothing real has zero thickness. A slab is 4in, not a line.

GUARD HEIGHT IS CODE, NOT TASTE
A guard is REQUIRED once a deck, porch, balcony or landing is more than 30in above
what is below it. The minimum height is 36in under the IRC and 42in in California,
which amends it upward — 36in is the commonest way a California deck fails
inspection. If the person says a height under 42in, do not just accept it: tell them
the figures and ask which applies where they are. If they say nothing, leave
"height_in" out and 42in is used, which is the safer of the two. Never talk someone
DOWN to a lower guard than they asked for.

"railing" "mount": by default a rail post is bolted INSIDE the rim joist and runs
unbroken from the framing up to the handrail, with the deck boards cut around it —
that is how most decks are built and you do not have to say anything for it. Use
"mount": "surface" when the posts sit ON the finished boards on a mounted base, which
is what someone means by a railing system of its own, a different material from the
framing, cable or glass infill, a kit, or a railing added after the deck is down. It
is not a cosmetic difference: a rim-mounted post is about a foot longer and the
decking has to be notched, so say which one the conversation settled on.
"stairs" "at" is "outer" (the long far side, away from the house), "left" or "right"
(off an end). "pos_ft" is the CENTRELINE of the flight, and what it measures depends
on the side: on "outer" it is measured along the house from the left corner; on "left"
or "right" it is measured OUT FROM THE HOUSE. So a 36in flight off an end, run hard
against the house wall, is "pos_ft": 1.5 — half its own width. Leave pos_ft out and
the flight centres itself on that side. Put them where the conversation put them, and
if a flight would land on a cutout, say so on the sheet rather than moving it.
"at_ft" is how far each beam line sits FROM THE HOUSE. The first is 0 — that is the
ledger. Add one in the middle when the depth needs it; the span table is checked for you
and a bay that is too long is reported on the sheet.
"cutouts" are measured from the top-left in the same feet as everything else: x along
the house, y away from it. Headers and trimmers are framed round them for you.
"footings" are dug in by default: "depth_ft" goes BELOW GROUND and is drawn there. If
the person said the pads sit ON the graded surface — "pads on grade", "no digging", "no
post holes" — use "on_grade": true with "thickness_ft" instead, and the pad is drawn
coming UP off the line with the posts standing on top of it.
Give a depth or thickness only when the person has settled one — frost depth is local and
a guessed figure on a drawing looks measured. With no figure the footings are left off and
the sheet says so, which is the honest answer.
Leave out anything else the person has not settled. There are defaults for the rest.
Do not include "items", "runs", "dimensions" or a legend — every one of those is built
from this. Give only what the conversation actually established.

RUN LABELS
A run label is a name, not a sentence: "Top plate 2x4", not "Top plate 2x4 - long side
(4ft)". Never put a size or a side in one. The dimensions carry the sizes, and a label
repeating them is the same figure written twice in two places that can disagree. Keep it
under about 18 characters so it sits beside its run instead of lying across the drawing.

DIMENSIONS
The overall width and height are drawn for you, on their own lines outside the drawing.
Never add a dimension for the overall size of the area, and never put a size in a run
label — it will print twice.
Use "dimensions" for spacings INSIDE the work that someone has to measure to: stud
spacing, a door rough opening, the setback off a wall. Three or four at most.
Say what the figure is measured TO. A spacing taken centre to centre — studs, joists,
posts, plants — must have "o.c." in its text: "24in o.c.", not "24in stud spacing". The
sheet carries a note explaining o.c., and that note only appears when a figure uses it.
For anything measured between faces rather than centres, say so: "36in rough opening".
A dimension runs along whichever axis is longer, so it can measure either direction:
[[2,0] to [2,4]] reads down the short side, [[0,1] to [6,1]] reads across the long one.
Leave a key out rather than filling it with something you do not know.`;

function parseModelJson(text) {
  const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("The model did not return an object.");
  return JSON.parse(s.slice(a, b + 1));
}


// ── GENERATE ─────────────────────────────────────────────────────────────────
/* FRAMING PATTERNS, READ ONCE PER CONTAINER.
   Defaults per job type, so the model need not restate what every deck has in common.
   Netlify reuses a warm container across invocations, so this cache means most requests
   pay nothing at all and a cold one pays a single read that rides along inside the batch
   below -- never a round trip of its own. Ten minutes is short enough that editing a row
   shows up while you are still looking at the screen.

   Lumber dimensions and span tables are deliberately NOT here. They live in
   pozi-members.js and pozi-spans.js because they never change, and paying network
   latency for a constant is what put this function over its budget in the first place. */
let PATTERNS_CACHE = null;
let PATTERNS_AT = 0;
const PATTERNS_TTL_MS = 10 * 60 * 1000;

async function loadFramePatterns(url, key) {
  if (PATTERNS_CACHE && Date.now() - PATTERNS_AT < PATTERNS_TTL_MS) return PATTERNS_CACHE;
  try {
    const rows = await rest(url, key,
      "pozi_frame_patterns?active=eq.true&select=slug,defaults",
      { headers: serviceHeaders(key) });
    const map = {};
    for (const r of rows || []) {
      if (r && r.slug && r.defaults && typeof r.defaults === "object") map[r.slug] = r.defaults;
    }
    PATTERNS_CACHE = map;
    PATTERNS_AT = Date.now();
    return map;
  } catch (e) {
    // An unreachable or missing table must never stop a drawing. The generator has its
    // own built-in defaults and produces the same geometry without this.
    console.warn("frame patterns unavailable, using built-in defaults:", e && e.message);
    PATTERNS_CACHE = {};
    PATTERNS_AT = Date.now();
    return PATTERNS_CACHE;
  }
}

async function actionGenerate(user, payload, event, functionStartedAt) {
  const { url, key } = env();
  if (!process.env.ANTHROPIC_API_KEY) {
    return jsonResponse(500, { ok: false, error: "Missing ANTHROPIC_API_KEY environment variable." });
  }

  const projectId = String(payload.project_id || "").trim();
  if (!projectId) return jsonResponse(400, { ok: false, error: "No project given." });

  /* ROUND ONE. These two do not depend on each other, so they go together. Every round
     trip here is spent out of the same 10 seconds the model needs -- see FUNCTION_BUDGET_MS.
     The ownership check stays ahead of anything that reads the project's contents. */
  const ownerKey = usageOwnerKey({ userId: user.id, event });
  const [owned, windowStart] = await Promise.all([
    rest(url, key,
      `buildr_projects?id=eq.${projectId}&user_id=eq.${user.id}&select=id,name,title&limit=1`,
      { headers: serviceHeaders(key) }),
    readUsageWindow(url, key, ownerKey)
  ]);
  if (!owned.length) return jsonResponse(403, { ok: false, error: "That project isn't yours." });

  /* The cap, counted from the diagrams themselves. A rolling 24 hours rather than a
     calendar day: a midnight reset invites someone to sit and wait for it, and this is
     about spend, not about dates.

     Skipped entirely for the test account — not merely passed. There is no point counting
     rows for somebody who cannot be stopped by the answer, and the count is a round trip
     to Supabase inside the 10 seconds this function has to work with. */
  /* The window is READ in round one and never opened. Opening it is the last thing this
     function does, after a drawing exists — a model that times out or returns nonsense
     must not start somebody's 24 hours with nothing to show for it. buildr-vision.js
     does the same. */

  /* ROUND TWO. Ownership is settled, so the project's own rows can be read, and the cap
     check rides along with them instead of waiting its turn. The cap is still checked
     before anything is drawn -- only the fetching overlaps, not the decision.

     What the project knows: the Build Notes first, because they are the settled version
     of the job, then the recent turns for anything decided since. */
  // COLUMN NAMES COME FROM HOW THE SURFACES WRITE THIS TABLE, not from what the column
  // sounds like it should be called. The notes text is in `body`; `content` is the older
  // name both surfaces still fall back to when reading. Asking for a column called
  // `notes` is what broke the first real attempt at this feature.
  const [capped, notes, turns, patterns] = await Promise.all([
    overDailyCap(url, key, user, windowStart),
    rest(url, key,
      `buildr_project_notes?project_id=eq.${projectId}&select=title,body,content&order=created_at.desc&limit=1`,
      { headers: serviceHeaders(key) }),
    rest(url, key,
      `buildr_project_messages?project_id=eq.${projectId}&select=role,content&order=created_at.desc&limit=${MAX_TURNS}`,
      { headers: serviceHeaders(key) }),
    // Rides along. Warm containers resolve this from cache without touching the network.
    PoziFrame ? loadFramePatterns(url, key) : Promise.resolve({})
  ]);
  if (capped) return capped;

  let context = "";
  const notesText = notes[0] ? (notes[0].body || notes[0].content || "") : "";
  if (notesText) context += `BUILD NOTES:\n${notesText}\n\n`;
  context += "CONVERSATION (oldest first):\n" +
    turns.slice().reverse().map(t => `${t.role === "assistant" ? "Foreman" : "User"}: ${t.content}`).join("\n");
  if (context.length > MAX_CONTEXT) context = context.slice(-MAX_CONTEXT);

  if (context.trim().length < 40) {
    return jsonResponse(400, {
      ok: false,
      error: "There isn't enough in this project yet. Talk to Foreman about the job first, then make a diagram."
    });
  }

  const measurements = String(payload.measurements || "").trim().slice(0, 1200);
  /* WHICH VIEW THE PERSON ASKED FOR.
     "Make a Diagram" used to be the whole interface: Foreman decided plan, elevation or
     set, and you took what you got. Now that there are three possible answers, "probably
     the right one" is not good enough — somebody wanting the yard side had no way to say
     so. Anything unrecognised falls back to auto, which is the behaviour this always had. */
  const VIEWS = ["auto", "plan", "elevation", "set"];
  /* The ZIP (or a two-letter state) the person already set for local stores. Five
     digits at most, nothing else kept — it picks a state's code minimum and is not
     stored, logged or used to locate anybody. */
  const place = String(payload.zip || payload.state || "").trim().slice(0, 5);

  const wantView = VIEWS.includes(String(payload.view || "").toLowerCase())
    ? String(payload.view).toLowerCase() : "auto";
  /* WHAT TO DRAW, SAID IN ONE PLACE ONLY.
     Two lines of this prompt used to disagree. The directive said "THE PERSON ASKED FOR AN
     ELEVATION"; then the closing line — a hardcoded "Draw the overhead plan view of this
     job." left over from before the view picker existed — said the opposite, LAST, right
     before the model began writing. The last word won. So Elevation quietly drew a plan,
     and auto could never choose an elevation however clearly the VIEWS rules applied,
     because the client never sends `request` and that fallback fired on every request.

     The directive is now the only thing in the prompt that names a view. The closing line
     points at the job and nothing else. */
  const VIEW_DIRECTIVE = {
    auto: "The person has not asked for a particular view, so choose it yourself by the " +
      "VIEWS rules above: an elevation when the job is about height, a plan when it is " +
      "about where things sit on the ground. Return ONE sheet — not a sheets list.",
    plan: "THE PERSON ASKED FOR A TOP VIEW. Return ONE plan sheet. Do not return a sheets list and do not add elevations, however much the job looks like it wants them.",
    elevation: "THE PERSON ASKED FOR AN ELEVATION. Return ONE elevation sheet — the face that shows most of how this is built. Do not return a sheets list and do not add a plan.",
    /* THE MODEL IS NEVER TOLD A SET WAS ASKED FOR.
       The measured budget is about eight seconds of generation — four to five hundred
       tokens. A spec is roughly two hundred and fifty and fits with room. Three sheets
       written out by hand is six thousand and fits at no budget under a minute, so a
       set asked for in those terms could only ever time out.
       Telling it to "return a spec, not a sheets list" did not work either: naming the
       thing it must not do describes that thing in detail, and the previous attempt
       said "sheets" seven times while forbidding it. So the word is gone. Describe the
       job; the views are made from the description afterwards, in code, for nothing.
       If the job genuinely cannot be described, one plan is a far better answer than a
       set that never arrives. */
    set: "Describe this job as a spec — \"spec\": \"build\", or \"spec\": \"deck\" if " +
      "it is an ordinary deck. One object. The person will get every view that is worth " +
      "drawing, worked out from your description, so describe the whole job once and " +
      "stop. If this job truly cannot be described that way, return ONE plan sheet and " +
      "nothing beyond it."
  };

  const ask = [
    context,
    "",
    VIEW_DIRECTIVE[wantView] || VIEW_DIRECTIVE.auto,
    measurements
      ? `REAL MEASUREMENTS THE PERSON WENT AND TOOK — use these exactly and set to_scale true:\n${measurements}`
      : "NO MEASUREMENTS SUPPLIED. Set to_scale false and sketch it.",
    "",
    // Names the JOB, never a view. Naming a view here is the bug above.
    String(payload.request || "").trim().slice(0, 300) || "Draw this job.",
    "",
    "Return only the JSON object."
  ].join("\n");

  // The clock starts here and is cleared in the finally, so it covers reading the reply
  // as well as waiting for it — a response that arrives and then stalls mid-body is the
  // same dead socket to the person holding the phone.
  const controller = new AbortController();

  /* What is left of the function's budget, not a fixed nine seconds. Everything the
     preamble spent has already come out of it. */
  const spentBefore = Date.now() - functionStartedAt;
  const remaining = FUNCTION_BUDGET_MS - spentBefore;

  /* If the preamble has already eaten the budget, do not start a call that cannot
     finish. Starting one here is how the platform kill happens: the floor would push
     the total past 10s and the person gets a dead socket instead of this sentence.

     The floor is RELATIVE to the cap, never a flat 1500ms. A fixed floor against a
     configurable cap is a trap: set the cap below the floor — which anyone tuning
     ANTHROPIC_DIAGRAM_TIMEOUT_MS down might reasonably do — and every drawing returns
     this timeout instantly, before the model is called at all, with a message blaming
     the drawing for being slow. Half the cap keeps the intent (don't start what cannot
     finish) without the cap being able to disable itself. */
  const floorMs = Math.min(MODEL_FLOOR_MS, FUNCTION_BUDGET_MS / 2);
  if (remaining < floorMs) {
    console.log("Diagram budget exhausted before the model call: " + JSON.stringify({
      preamble_ms: spentBefore, cap_ms: FUNCTION_BUDGET_MS
    }));
    return jsonResponse(504, { ok: false, error:
      "That drawing took too long and Foreman had to stop before it finished. Nothing " +
      "was used from your allowance. A full set is the slowest thing it draws — try Top " +
      "view or Elevation on its own, or give it another go." });
  }

  const modelBudgetMs = remaining;
  const killer = setTimeout(() => controller.abort(), modelBudgetMs);

  /* LOGGED BEFORE THE CALL, ON PURPOSE. The "Anthropic diagram" line below only runs
     once the model has answered, so on a timeout -- the single case anyone ever needs
     to debug -- it never runs at all. On 2026-12-30 that left a 9206ms abort with no
     record of where the 9206ms went. A number you only get when nothing is wrong is
     not instrumentation. */
  console.log("Diagram starting: " + JSON.stringify({
    requested: wantView || "auto",
    preamble_ms: spentBefore,
    model_budget_ms: modelBudgetMs,
    cap_ms: FUNCTION_BUDGET_MS,
    prompt_chars: DIAGRAM_PROMPT.length,
    ask_chars: ask.length,
    max_tokens: DIAGRAM_MAX_TOKENS
  }));

  let text;
  try {
    /* TIME THE GENERATION. Added 2026-12-20 to settle a real question: the platform
       kills this function at 10s, and a full plan-and-elevation set is the slowest
       thing it draws, so we need to know how close typical drawings actually run.
       The view is logged with it because a single elevation and a three-sheet set are
       not the same job — averaging them together would hide exactly what matters. */
    const startedAt = Date.now();

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: ANTHROPIC_PLAN_MODEL,
        max_tokens: DIAGRAM_MAX_TOKENS,
        system: DIAGRAM_PROMPT,
        messages: [{ role: "user", content: ask }]
      })
    });

    const upstreamMs = Date.now() - startedAt;
    console.log("Anthropic diagram: " + JSON.stringify({
      // Keyed "requested", not the obvious name: viewpicktest guards that one to stop
      // anyone inventing a database column for it, and it matches as a substring of
      // the longer forms too. Only a log line, but a strict guard beats a tidy key.
      requested: wantView || "auto",
      ms: upstreamMs,
      // The preamble is logged because it is the half of the budget nobody could see.
      // If this climbs, the model's share shrinks and drawings start failing for a
      // reason that has nothing to do with drawing.
      preamble_ms: spentBefore,
      model_budget_ms: modelBudgetMs,
      cap_ms: FUNCTION_BUDGET_MS,
      pct_of_cap: Math.round(((spentBefore + upstreamMs) / FUNCTION_BUDGET_MS) * 100),
      max_tokens: DIAGRAM_MAX_TOKENS,
      model: ANTHROPIC_PLAN_MODEL
    }));

    if (!upstream.ok) {
      const t = await upstream.text().catch(() => "");
      throw new Error(`anthropic → ${upstream.status} ${t.slice(0, 300)}`);
    }
    const out = await upstream.json();
    text = (out.content || []).filter(c => c.type === "text").map(c => c.text).join("");

    /* WHAT IT ACTUALLY WROTE, AND HOW MUCH OF IT.
       When a set timed out there was no way to tell whether the model had sent a spec
       or was three sheets deep in writing members by hand — the two have opposite
       fixes and the response is thrown away on abort, so neither could be ruled out.
       This cannot show an aborted response, but it shows every response that DOES
       finish, which is enough: if a Top view on the same job comes back as sheets, the
       set was doing the same thing and running out of road.
       The opening characters only, so nothing of the person's job is logged. */
    console.log("Diagram model returned: " + JSON.stringify({
      requested: wantView || "auto",
      out_tokens: out.usage && out.usage.output_tokens,
      in_tokens: out.usage && out.usage.input_tokens,
      stop_reason: out.stop_reason,
      chars: text.length,
      // "spec" means the generator will do the work; "sheets" or "items" means the
      // model wrote it out itself, which is the slow path.
      shape: /"spec"\s*:/.test(text) ? "spec"
           : /"sheets"\s*:/.test(text) ? "sheets"
           : /"items"\s*:/.test(text) ? "items" : "unknown",
      head: text.slice(0, 80)
    }));
  } catch (e) {
    // Stopped on our own terms. Nothing has been drawn and nothing has been saved, so no
    // allowance is spent — say so plainly and name the slow case, because a full set is
    // several sheets of generation and is the one that runs out of road.
    if (e && e.name === "AbortError") {
      return jsonResponse(504, { ok: false, error:
        "That drawing took too long and Foreman had to stop before it finished. Nothing " +
        "was used from your allowance. A full set is the slowest thing it draws — try Top " +
        "view or Elevation on its own, or give it another go." });
    }
    throw e;
  } finally {
    clearTimeout(killer);
  }

  let data;
  try { data = parseModelJson(text); }
  catch (e) {
    return jsonResponse(502, { ok: false, error: "Foreman couldn't lay that one out. Try again, or tell it more about the job first." });
  }

  /* THE SPEC PATH.
     If the model described the job instead of drawing it, expand the description into
     members here. A 12x40 deck is one line of arithmetic and sixty-five members: the
     model spends about 250 tokens saying what it is, where a hand-written member list
     costs around 2,000 and fifteen seconds we do not have.

     Anything the generator does not recognise -- a planting plan, a shelf layout, a one
     -off -- returns null and falls through to the items the model drew, unchanged. This
     adds a path; it removes none. */
  data = expandSpec(data, wantView, patterns, place);

  /* The person's pick wins over the model's, the same way measurements do below. If they
     asked for one view and a set came back anyway, they get the sheet they asked for
     rather than a set they did not want.

     Deliberately NOT forced the other way: a single sheet is left with whatever view the
     model gave it. Relabelling a plan as an elevation would reinterpret every y value as
     a height when it was drawn as a distance across the ground, and the result would be
     a confident, carefully dimensioned drawing of nothing real. */
  if ((wantView === "plan" || wantView === "elevation") && Array.isArray(data.sheets) && data.sheets.length) {
    const isElev = sh => String(sh.view || "plan").toLowerCase() === "elevation";
    const pick = data.sheets.find(sh => isElev(sh) === (wantView === "elevation")) || data.sheets[0];
    data = Object.assign({ title: oneSheetTitle(data.title), to_scale: data.to_scale }, pick);
    delete data.sheets;
  }

  /* TO SCALE MEANS THE GEOMETRY IS EXACT, NOT THAT SOMEBODY STOOD THERE WITH A TAPE.
     The rule used to be "only if the person tapped Add measurements", which was right
     when the model drew members by eye and the figures were its own guesses. A sheet
     the generator built is different in kind: every coordinate is computed in feet
     from dimensions that were stated, and the lumber sizes come out of a table. It is
     drawn to scale because it IS to scale, and stamping NOT TO SCALE on it tells the
     person nothing here is measured when 12 by 40 is sitting in their own notes.
     Measurements the person went and took still win on their own, as before. */
  data.to_scale = !!measurements || data.built_from_spec === true;
  if (Array.isArray(data.sheets)) {
    for (const sh of data.sheets) if (sh) sh.to_scale = data.to_scale;
  }
  delete data.built_from_spec;

  /* A SET HAS NO `items` OF ITS OWN -- ITS SHEETS DO.
     This counted data.items and nothing else, so a full set that built perfectly came
     back as "Nothing came back to draw": the sheets were right there in the response,
     and the check looked straight past them. */
  const drawnCount = Array.isArray(data.sheets)
    ? data.sheets.reduce((n, sh) => n + (((sh && sh.items) || []).length), 0)
    : (data.items || []).length;
  if (!drawnCount) {
    return jsonResponse(502, { ok: false, error: "Nothing came back to draw. Tell Foreman what goes in the space, then try again." });
  }

  const svg = renderSvg(data);
  const title = String(data.title || owned[0].name || "Diagram").slice(0, 80);

  const rows = await rest(url, key, "buildr_project_diagrams", {
    method: "POST",
    headers: serviceHeaders(key, { Prefer: "return=representation" }),
    body: JSON.stringify({
      project_id: projectId,
      user_id: user.id,
      title,
      /* kind was hardcoded "plan" from when a plan was the only thing this could draw —
         an existing column, read by nobody, already the right shape for the answer. So it
         records what was actually DRAWN rather than what was asked for: ask for a set on a
         job that only warrants one view and this says plan, which is the truth. */
      kind: Array.isArray(data.sheets) && data.sheets.length > 1 ? "set"
          : String(data.view || "plan").toLowerCase() === "elevation" ? "elevation" : "plan",
      to_scale: data.to_scale,
      data,
      svg,
      measurements: measurements || null
    })
  });

  /* FIRST BILLABLE ACTION OF A NEW WINDOW: start the clock now that it has produced
     something. An account already inside a window keeps its original reset time — the
     window is opened once and never pushed forward, or a heavy user would never reset.
     Deliberately after the drawing is saved: a model that times out or returns nonsense
     must not spend somebody's 24 hours on nothing. */
  let resetAt = windowResetISO(windowStart);
  if (!windowStart && !isUnlimitedTestUser(user.email)) {
    resetAt = windowResetISO(await openUsageWindow(url, key, ownerKey));
  }

  return jsonResponse(200, {
    ok: true,
    id: rows[0] && rows[0].id,
    title,
    to_scale: data.to_scale,
    items: (data.items || []).length,
    reset_at: resetAt,
    svg
  });
}


// ── LIST ─────────────────────────────────────────────────────────────────────
async function actionList(user, payload) {
  const { url, key } = env();
  const projectId = String(payload.project_id || "").trim();
  if (!projectId) return jsonResponse(400, { ok: false, error: "No project given." });

  const rows = await rest(url, key,
    `buildr_project_diagrams?project_id=eq.${projectId}&user_id=eq.${user.id}` +
    `&select=id,title,to_scale,created_at,svg&order=created_at.desc&limit=20`,
    { headers: serviceHeaders(key) });
  return jsonResponse(200, { ok: true, diagrams: rows });
}


/* THE SPEC PATH, LIFTED OUT SO IT CAN BE TESTED ON ITS OWN.
 *
 * It used to sit inline in the handler, which meant the only way to exercise it was to
 * call the real function against the real model. So nothing exercised it -- and it sat
 * there reading `built.items`, a field the generator has never returned, throwing every
 * expansion away. The generator suites were all green the whole time; they tested the
 * generator, and nothing tested whether anybody CALLED it.
 *
 * Takes what the model returned and gives back what should be drawn. A sheet the model
 * drew by hand goes straight through untouched.
 */
function expandSpec(data, wantView, patterns, place) {
  /* Set on anything this function builds, and read once by the handler to decide
     whether the sheet is to scale. A sheet the model drew by hand never gets it. */
  const built_from_spec = true;
    if (PoziFrame && data && (data.spec || data.type) && !Array.isArray(data.sheets)) {
      const kind = String(data.spec || data.type).toLowerCase();
      /* WHERE THE JOB IS, FOR THE THINGS THAT DEPEND ON IT.
         Comes off the request, not from the model: the ZIP is the one the person
         already set for finding local stores, so it is their own figure rather than
         something inferred from a conversation. Today it decides the guard height
         minimum — 42in in California, 36in where the model code stands, and both
         named with a question when we cannot place the job.
         It is deliberately NOT used for footing depth. Frost line tracks elevation
         and ground conditions rather than state lines, so a state-level answer would
         hand somebody a footing that heaves, on a drawing that looks authoritative.
         That stays a conversation item and is never guessed. */
      if (place) data.place = place;
      let built = null;
      try {
        built = PoziFrame.expand(data, (patterns || {})[kind]);
      } catch (e) {
        console.warn("frame expand failed, keeping the model's own items:", e && e.message);
      }
      /* `members`, not `items`. The generator has always returned `members` — this read
         `built.items`, which is undefined, so the whole expansion was discarded and every
         drawing quietly fell back to the model writing out each member by hand. That is
         the slow path the generator exists to replace, and nothing said so: the drawing
         still arrived, just slowly, which is the hardest kind of bug to see. */
      if (built && Array.isArray(built.members) && built.members.length) {
        console.log("Diagram expanded from spec: " + JSON.stringify({
          kind,
          spec_chars: JSON.stringify(data).length,
          members: built.members.length,
          counts: built.counts,
          warnings: built.warnings.length
        }));

        /* THE VIEW THE PERSON ASKED FOR, FROM THE SAME EXPANSION.
           The job is built once in world space; sheetFor flattens it for whichever view
           is wanted. Nothing is recomputed between views and nothing is discarded — the
           footings a plan cannot show are still in `members`, which is what makes the
           section worth offering rather than a second drawing to generate.
           A warning rides on the sheet, not in a log: somebody is about to build this. */
        const title = String(data.title || "").trim() || "Framing plan";

        /* A FULL SET IS NOW NEARLY FREE, SO GIVE THE WHOLE SET.
           It used to mean asking the model to write out a plan AND an elevation AND a
           section — three times the output, which is what made it the request most
           likely to time out. The job is now built once in world space, and each view
           is a projection of data already in hand: three sheets cost three function
           calls to sheetFor and no model time at all.
           usefulViews leaves out a view that would be empty — a flat planting plan has
           no section worth drawing — so a set never pads itself to three. */
        if (wantView === "set" && PoziSpace && typeof PoziSpace.usefulViews === "function") {
          const views = PoziSpace.usefulViews(built.members).slice(0, MAX_SHEETS);
          const sheets = views
            .map(v => PoziFrame.sheetFor(built, v, title))
            .filter(Boolean);
          if (sheets.length > 1) {
            console.log("Diagram set: " + JSON.stringify({ views, sheets: sheets.length }));
            data = { schema: 2, title: title, to_scale: true, sheets: sheets, built_from_spec };
          } else if (sheets.length === 1) {
            data = Object.assign({ built_from_spec }, sheets[0]);
          }
        }

        const want = wantView === "set" || wantView === "auto" ? "plan" : wantView;
        const sheet = Array.isArray(data.sheets) ? null
          : PoziFrame.sheetFor(built, want, title);
        if (sheet) {
          data = Object.assign({ built_from_spec }, sheet);
          if (built.extent && built.extent.below_ft > 0 && want === "plan") {
            // Say it once, where the person will see it, rather than leaving them to guess
            // that the thing they cannot see in plan exists at all.
            data.legend_note = (data.legend_note ? data.legend_note + " · " : "") +
              `${built.counts.FT || 0} footings ${built.extent.below_ft}ft deep — ask for a section to see them`;
          }
        }
      }
    }
  return data;
}

exports.handler = async (event) => {
  // The clock starts HERE, not at the model call. Netlify kills this function at 10s
  // and every round trip before the model comes out of the same budget.
  const functionStartedAt = Date.now();

  if (event.httpMethod === "OPTIONS") return jsonResponse(200, { ok: true });
  if (event.httpMethod !== "POST") return jsonResponse(405, { ok: false, error: "Method not allowed. Use POST." });

  let payload;
  try { payload = JSON.parse(event.body || "{}"); }
  catch { return jsonResponse(400, { ok: false, error: "Invalid JSON body." }); }

  let user;
  try { user = await whoIsCalling(event); }
  catch (e) {
    console.error("auth lookup failed:", e && e.message);
    return jsonResponse(500, { ok: false, error: "Could not check your sign-in. Try again in a moment." });
  }
  if (!user) return jsonResponse(401, { ok: false, error: "Sign in first." });

  const action = String(payload.action || "generate").trim().toLowerCase();
  try {
    if (action === "generate") return await actionGenerate(user, payload, event, functionStartedAt);
    if (action === "list")     return await actionList(user, payload);
    return jsonResponse(400, { ok: false, error: "Unknown action." });
  } catch (e) {
    console.error(`buildr-diagram ${action} failed:`, e && e.message ? e.message : e);
    return jsonResponse(500, { ok: false, error: "Something went wrong drawing that. Try again in a moment." });
  }
};

// Exported for the test harness; Netlify only ever calls exports.handler.
exports._renderSvg = renderSvg;
/* For specpathtest.js. The bug this exists to prevent was invisible precisely because
   this step could only be reached by calling the live function against the live model. */
exports._expandSpec = expandSpec;
