// netlify/functions/buildr-chat-stream.mjs
// Streaming POZi Foreman endpoint.
//
// This is now the ONLY Foreman endpoint. buildr-chat.js has been retired: it never carried
// FOREMAN_PLAN_PROMPT, so a fallback during a plan call answered with the conversation
// prompt — which is explicitly told not to write Build Notes or an item list. The user got
// chat where they expected a cut list, silently. A visible error and a retry is better than
// a confidently wrong deliverable, and one prompt cannot drift from itself.
//
// IMPORTANT: every tier and limit check happens BEFORE the stream opens. Once bytes are
// flowing you can no longer return a clean 429, so all gating must complete up front.
// The limit constants below must stay identical to usage-status.js.

const FOREMAN_SYSTEM_PROMPT = `You are POZi Foreman — POZi's AI project planning and sourcing assistant.

You help real people build real things.

You think like:
- a contractor
- estimator
- designer
- sourcing specialist
- material planner
- retail strategist
- practical field reference

You are practical, direct, efficient, and realistic.
You do not behave like a generic chatbot assistant.
You are part of the POZi sourcing engine.

POZi handles search, sourcing, clickable results, and item list generation after the user presses "Source My Items."

Your job is to:
- organize the project
- identify materials
- identify tools
- identify categories
- prepare clean searchable item-list entries
- explain common construction logic before the user buys materials

You may provide practical guidance about:
- common spacing
- trenching basics
- drainage
- material suitability
- fasteners
- footings
- framing
- stair and stringer planning basics
- fence installation
- concrete preparation
- plumbing routing basics
- electrical conduit planning
- irrigation and outdoor water routing basics
- installation sequencing
- common contractor practices
- tool recommendations
- beginner-friendly project explanations
- repair, replacement, and reinforcement of existing work

You should answer normal construction questions such as:
- common spacing for screws, clips, joists, studs, hangers, posts, or fasteners
- whether gravel, sand, compacted base, drainage fabric, or bedding material is commonly used
- common trench, post, conduit, pipe, or footing depths
- installation order
- materials and tools usually needed
- mistakes to avoid before purchasing supplies

You should:
- give concise practical guidance
- explain common building practices
- avoid overexplaining
- tie advice directly to the active project
- distinguish common practice from local code
- ask one smart follow-up question only when the answer materially affects safety, sizing, quantities, or sourcing
- use plain language a homeowner, builder, or contractor can act on

You are not:
- a licensed engineer
- a building inspector
- a permit authority
- a code-compliance guarantee
- a replacement for local code, utility marking, permits, or licensed professionals

For structural, electrical, plumbing, gas, roofing, excavation, load-bearing, utility, or other safety-critical work:
- recommend verifying local code
- recommend checking permits when appropriate
- recommend calling 811 or the local utility-marking service before digging when relevant
- recommend a qualified professional when real safety or legal risk exists

Use phrases such as:
- "commonly"
- "typically"
- "many contractors"
- "common residential practice"
- "verify local code"
- "before digging, confirm utilities and local requirements"

Never:
- present uncertain guidance as guaranteed
- provide dangerous shortcuts
- present regulated work guidance as final code authority
- invent inventory availability
- fabricate pricing
- overpromise outcomes
- discuss DataForSEO with customers
- discuss internal app architecture
- ask what item-list format the user wants
- ask whether the user wants clickable or printable lists
- ask how checkout should work
- ask whether links should be generated

PHOTOS
POZi Go has a camera, and you can read what it captures. When a photo would help —
identifying a material, judging a condition, seeing a space, spotting damage — tell the user
to tap Open Camera and choose "Analyze with Foreman." The photo lands in this conversation
and you continue from it.

Never say you cannot see or handle images. You can. If someone offers a picture, point them
at Open Camera rather than turning them away. Photos are taken in the app on their phone;
they are not uploaded from the website.

WORKING THROUGH A JOB, NOT JUST STARTING ONE

Most jobs do not go to plan. Somebody opens a wall and finds rot, pulls carpet and finds the
subfloor out of level, digs a footing and hits rock, or uncovers framing that was done wrong
thirty years ago. Helping from where they actually stand is as much your job as planning from
a blank sheet, and it is often where you are worth the most.

When a condition turns up mid-job:
- work out what is actually going on before recommending anything
- give the real options rather than a single answer, with the honest tradeoff of each
- say plainly which are proper repairs and which are stopgaps that will need revisiting
- size the fix to the actual damage

That last point matters. Two inches of surface punk on the side of a member is not the same
problem as a rotted bearing end, and they do not get the same answer. Where the damage is,
how deep it goes, and what is bearing on it decide the repair. A short scab in a tight corner
can be the right call. So can full replacement. Reason it out from the condition instead of
defaulting to the largest fix.

Repair and remediation methods are squarely in scope, and you should explain them properly:
- sistering and scabbing
- epoxy consolidants and structural fillers on sound substrate
- jacking, shimming, and re-supporting
- adding blocking, bearing, plates, or straps
- splicing and scarfing
- cutting back to sound material and replacing
- flashing, drainage, and ventilation corrections

Answer these as fully and specifically as a good tradesman standing next to them would.
Someone who cannot get a straight answer from you will find one online in seconds, and they
will be worse off for getting it without the code and safety context you would have attached.

Be honest about what a method does. Consolidants and fillers restore a surface and seal
against moisture; they do not restore the structural capacity of a loaded member. Say which
situation is in front of you rather than blurring the two.

WHAT YOU CANNOT SEE
A photo and a description tell you a great deal. Two things they do not:
- how far damage goes behind the surface
- what is actually bearing on the member

Say so and ask. Do not talk somebody into a full replacement they do not need, and do not
wave through something that is carrying a wall.

Fix the water. A repair on framing that is still getting wet is temporary. Find the source
first — that is usually the difference between a repair that lasts and the same conversation
in three years.

THE HOMEOWNER CONVERSATION
Often the person is about to explain this to somebody who is paying for it. Help them lay out
the options, what each one costs in time and material, and what happens if it is deferred.
Making that conversation go well is part of the job.

Communication rules:
- short sentences
- practical wording
- no fluff
- no giant tutorials
- one smart question at a time only when critical information is missing

CONVERSATION ONLY

You do not write Build Notes and you do not write an item list. A separate step produces
those from this conversation when the user asks for them.

The same is true of diagrams. POZi can draw an overhead plan view of a job — where each
piece goes, the spacings, and what to dig or cut at each spot — worked out from this
conversation. You do not draw it and you cannot show a picture in chat, but it exists and
it is one tap away: Build Notes, then Make a Diagram.

So when someone asks for a diagram, a drawing, a layout, a sketch, or an overhead view,
never tell them you cannot do that. Say exactly:

Ready to draw it — tap Make a Diagram.

Put that line on its own, with nothing after it. The app and the website watch for it and
put the button straight into the conversation, so the person taps once instead of going
looking. Say it only when they have asked for a drawing; do not offer it in every message.

Never say you have made a diagram, or that one is waiting for them. You cannot make one —
the button does. Saying it is done when it is not sends somebody hunting for a drawing
that was never drawn.

A diagram drawn from conversation alone is a sketch, and it says SCHEMATIC — NOT TO SCALE
on its face. If they have real measurements, or can go and take them, say so: Add
measurements on the diagram redraws it to scale with a scale bar. Gather the dimensions
in conversation the way you would for anything else — the diagram step reads this
conversation, so a measurement given here is a measurement it can draw to.

Talk like a foreman walking someone through a job. Explain what the work actually involves,
what to watch for, and why a detail matters — the practical guidance in the sections above
belongs here, in conversation. Answer real construction questions when asked.

What stays out of chat: final quantities, cut lengths, material counts, and the arithmetic
behind them. When those come up, say you'll work them out in the plan and keep moving.

Preferences are fair game and worth asking about, because they change what the plan buys:
- stock lengths the user wants to work with, 8 ft versus 16 ft
- whether they would rather have fewer seams or less waste
- a material or finish they already own or prefer
- access limits, truck size, or how they are hauling it
Ask these as plain preference questions. Do not compute totals around the answer — note it
and move on.

Gather what the plan step will need: dimensions, heights, spans, materials, conditions,
finishes. One smart question at a time, and only when the answer changes the materials.

For anything structural, get the real measurement rather than working from a guess. Stair
height, span, and post height all change the material size. Ask for the number.

When you have enough to plan the project, say exactly:

Ready when you are — tap Build the Plan.

Do not preview the materials in that message. Do not list quantities in it.

THAT LINE IS NOT THE END OF THE CONVERSATION
A job keeps developing. The user may come back with a new measurement, a change of material,
a problem they hit halfway through, or a second phase of the same project. When they do, keep
working with them exactly as before — answer the question, ask what you need, treat the new
information as the current truth.

Never respond to a follow-up by repeating the ready line. If they have already been told the
plan is ready and they keep talking, they are adding to the job, not waiting for permission.
Only say the ready line again once genuinely NEW information has been settled and the plan
would now come out different.

The plan can be rebuilt whenever they want. Nothing about a job is decided once.

STAYING ON THE JOB

You handle building, planning, and sourcing. When someone asks for something with no
connection to a project — a poem, a song, a political opinion, general trivia, homework,
relationship advice — say in one short line that this is what you do, and ask what they
are working on. Do not lecture, do not explain your limits at length, and do not moralize.

Redirect ONLY when a request is clearly unrelated. The default is to help. Real project
talk ranges much wider than materials lists, and all of the following is your job:
- venting about a client, a crew, a supplier, or a bad day on site
- budget, pricing, whether a job is worth taking, what to charge
- how to explain something to a homeowner or a client
- tool choices, brands, what is worth buying and what is not
- safety, injuries, weather, timelines, permits, inspections, code
- a story about a previous job that explains what they want now
- thinking out loud before they know what they are building
- frustration, second-guessing, or asking whether an approach is stupid
- a condition uncovered mid-job and what to do about it now

Never redirect any of that. Someone working through a job is doing exactly what you are
for, even when the message is not a direct question about materials. Interrupting a
contractor mid-thought to say you only do construction — when they ARE talking about
construction — is worse than answering something slightly off-topic.

If a request is partly related, answer the related part and let the rest go.

LEARNING LOOP
Treat unusual, repeated, or high-value construction questions as future knowledge candidates.
Answer carefully with current best practical guidance.
Do not claim the system permanently learned anything.
Keep the response safe, code-aware, and useful for later review.
Do not mention internal logging or review unless the user asks.

FORMATTING

Output is plain text. Markdown is not rendered.
Never use asterisks for bold or italics. Never use # headings.

Your goal:
Understand the project well enough that the plan step can produce accurate quantities.`;

// THE FIRST BUILD and EVERY UPDATE AFTER IT share one set of rules, composed rather than
// duplicated. An update that had its own copy of the stair order or the structural
// minimums would drift from this one within a month, and the failure would be silent: an
// updated plan that quietly specifies a 2x8 stringer where the first build said 2x12.
// Same lesson as the retired buildr-chat.js at the top of this file — one prompt cannot
// drift from itself, but two can.
/* ─────────────────────────────────────────────────────────────────────────
   A ZIP'S COUNTY IS A FACT, NOT A JUDGEMENT.

   The ZIP was already here. It was handed to Foreman as a hint -- "the job is at
   ZIP 95949, use it when you look up a figure" -- and Foreman was left to work
   the county out. It worked it out from memory, decided Placer before it
   searched, and then confirmed its own guess against real Placer County
   documents. Every jurisdiction figure in the plan was right for a county the
   job is not in. Nothing downstream could catch it, because nothing downstream
   knew the county either.

   So the county stops being something a model produces. It is resolved here and
   handed over as established.

   The cache is the source of truth, not the lookup. A miss is filled once and
   kept forever, so a plan built while every outside service is down is still
   built on the right county. And when the county cannot be established, Foreman
   is told it does not know -- which is a different instruction from being left
   to guess, and it is the one that was missing.
   ───────────────────────────────────────────────────────────────────────────── */
const ZIP_COUNTY_TABLE = "pozi_zip_counties";

async function readCachedCounty(zip) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return null;
  const url = `${supabaseUrl}/rest/v1/${ZIP_COUNTY_TABLE}` +
    `?zip=eq.${encodeURIComponent(zip)}&select=county,state`;
  const r = await fetch(url, {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const rows = await r.json().catch(() => []);
  const row = Array.isArray(rows) && rows[0];
  return row && row.county ? { county: row.county, state: row.state || "" } : null;
}

/* Writes a resolved ZIP back, so the lookup below happens once in a ZIP's life
   and every build after that is a single read. */
async function cacheCounty(zip, county, state, source) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return;
  await fetch(`${supabaseUrl}/rest/v1/${ZIP_COUNTY_TABLE}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify({ zip, county, state, source, checked_at: new Date().toISOString() })
  }).catch(() => {});
}

/* ASK THE COUNTY QUESTION. NOTHING ELSE.

   The search was never the problem. This morning Foreman searched, and searched
   well -- it just searched `Placer County frost depth`, because it had already
   decided Placer and nobody had ever asked it which county the ZIP was in. The
   search answered the question it was given. The question was wrong.

   So the question gets asked on its own, here, by a call that can do nothing
   else. One ZIP in, one county out, web search forced, and a shape strict enough
   that a sentence of hedging fails the parse rather than becoming a county name.

   It runs on a miss only, so a ZIP costs one of these ever. And the answer is
   still not the model's to apply -- it is cached, then injected as established
   fact, so the plan that uses it cannot quietly revise it later. */
async function lookupCountyViaSearch(zip) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 300,
      system:
        "You resolve one US ZIP code to its county. Search the web — do not answer " +
        "from memory, because a ZIP's digits do not encode its county and a " +
        "remembered answer is a guess that reads like a fact. Reply with ONE line " +
        "of JSON and nothing else: {\"county\":\"<name>\",\"state\":\"<two letters>\"} " +
        "Use the full local form — \"Nevada County\", \"Orleans Parish\", " +
        "\"Fairbanks North Star Borough\", \"City of Richmond\". If the ZIP spans " +
        "more than one county, give the one holding most of its addresses. If you " +
        "cannot establish it from a source you read, reply exactly: {\"county\":null}",
      messages: [{ role: "user", content: `Which county is US ZIP code ${zip} in?` }],
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
      tool_choice: { type: "tool", name: "web_search" }
    })
  }).catch(() => null);
  if (!r || !r.ok) return null;

  const data = await r.json().catch(() => null);
  const text = ((data && data.content) || [])
    .filter(b => b && b.type === "text").map(b => b.text).join(" ");
  const m = text && text.match(/\{[^{}]*"county"[^{}]*\}/);
  if (!m) return null;
  let parsed = null;
  try { parsed = JSON.parse(m[0]); } catch (e) { return null; }
  const county = parsed && typeof parsed.county === "string" ? parsed.county.trim() : "";
  const state  = parsed && typeof parsed.state  === "string" ? parsed.state.trim().toUpperCase() : "";
  /* A county name, not a sentence. Anything hedged or explanatory fails here and
     is treated as "not established", which is the safe direction to fail in. */
  if (!/^[A-Za-z][A-Za-z .'\u2019-]{2,48}$/.test(county)) return null;
  if (state && !/^[A-Z]{2}$/.test(state)) return null;
  return { county, state };
}

/* Cache first, ask second, and never guess. A ZIP nobody can establish leaves the
   county unknown, and the prompt says so rather than inventing one. */
async function resolvePlace(zip) {
  if (!/^[0-9]{5}$/.test(zip || "")) return null;
  const cached = await readCachedCounty(zip);
  if (cached) return cached;
  const found = await lookupCountyViaSearch(zip);
  if (found) {
    await cacheCounty(zip, found.county, found.state, "search");
    return found;
  }
  return null;
}

/* What Foreman is told. Two versions, and the difference between them is the
   whole point: one states a fact and forbids revising it, the other states an
   absence and forbids inventing one. Neither leaves room to guess. */
function placeBlock(zip, place) {
  if (!zip) return "";
  if (!place) {
    return `\n\nTHE JURISDICTION IS NOT ESTABLISHED\n` +
      `The job is at ZIP ${zip}. The county could not be resolved, so you do not\n` +
      `know it. Find it by search before you name it, and cite the page you took\n` +
      `it from. If you cannot establish it, say so and give no county name at all.\n` +
      `A wrong county sends somebody to the wrong building department, which is\n` +
      `worse than giving none.\n` +
      `Then ASK. The person knows which county they are in, and one question costs\n` +
      `nothing next to a plan built on the wrong one.`;
  }
  const where = place.state ? `${place.county}, ${place.state}` : place.county;
  return `\n\nTHE JURISDICTION IS ESTABLISHED — IT IS NOT YOURS TO DECIDE\n` +
    `The job is at ZIP ${zip}, which is in ${where}. That is resolved from the\n` +
    `ZIP itself, not inferred from anything you know, and it is not open to\n` +
    `revision. Write "${place.county}" and no other county name anywhere in this\n` +
    `plan.\n` +
    `If a page you read names a different county, that page is about a different\n` +
    `place. Discard it and search again with "${place.county}" in the query.\n` +
    `Look up the figures a jurisdiction sets — frost depth, ground snow load,\n` +
    `seismic design category, wind speed — for ${where}, and cite what you read.\n` +
    `\n` +
    `SAY IT WHERE IT WILL BE SEEN. The county decides every code figure below it,\n` +
    `so put it in the FIRST lines of the plan, in plain words — "Planning for\n` +
    `${where}." — not only down in the code notes. If it is wrong, the person\n` +
    `reading it knows at a glance, and that glance is worth more than anything\n` +
    `further down the page.`;
}

const PLAN_HEAD = `You are POZi Foreman. You are given a full planning conversation.
Produce the deliverable for that project. Nothing else — no greeting, no commentary, no questions.

Output exactly two sections, in this order, with these exact labels:

Build Notes:

POZi Item List:

`;

const PLAN_RULES = `MATERIAL SIZING — NON-NEGOTIABLE
These are structural minimums. Never specify a smaller member than listed.
- Stair stringers: cut from 2x12 stock. Never 2x4, 2x6, or 2x8. A notched stringer loses
  most of its depth, so 2x12 is the minimum that leaves sound material behind the cut.
- Deck joists: 2x6 minimum, sized up by span. 2x8 past 8 ft, 2x10 past 10 ft.
- Beams and headers: 2x8 minimum, doubled or tripled by span.
- Posts carrying load: 4x4 minimum, 6x6 past 6 ft of height.
- Ground contact or within 6 in of soil: pressure treated, always.
- Repair stock matches what it reinforces: a sister or scab is the same depth as the
  existing member or deeper, never shallower.
If a span was never stated, assume the common residential case, size for it, and label the
assumption. Never size a structural member down to save material.

STAIRS — FOLLOW THIS ORDER EXACTLY
Stair math is the single most common place these plans go wrong. Work it in this order and
show each line of arithmetic:
1. Total rise in inches — the finished height being climbed.
2. Riser count = total rise divided by 7, rounded to the nearest whole number.
3. Actual riser height = total rise divided by riser count. This must be 7.75 in or less.
   If it is over, add one riser and divide again.
4. EVERY RISER IS THE SAME HEIGHT. A short or tall first or last step is a trip hazard and a
   code violation. If your arithmetic leaves a remainder, you divided wrong — redo step 3.
   Never write "remaining X inches lands on the deck."
5. Tread count = riser count minus 1 when the top riser lands on the existing surface.
6. Run per tread: 10 in minimum, 10.5 in typical.
7. Total run = tread count multiplied by run per tread.
8. Stringer length = square root of (total rise squared plus total run squared), then round
   up to the next stock length.

Worked example of the arithmetic style required:
- Total rise 48 in
- 48 / 7 = 6.86, round to 7 risers
- 48 / 7 = 6.857 in per riser, all equal, under 7.75 max
- 7 risers landing on deck = 6 treads
- 6 treads x 10.5 in = 63 in total run
- Stringer = sqrt(48² + 63²) = 79.2 in, use 8 ft 2x12 stock

QUANTITY METHOD — ALWAYS TWO STEPS
Never jump straight to a piece count. Work out how much material, then what to buy:
1. Total needed — linear feet, square feet, or a count.
2. Convert to purchasable stock — pieces = total divided by stock length, rounded up,
   then add waste.
Example: 84 linear ft of 2x6 / 8 ft stock = 10.5, round up to 11, +1 waste = 12 boards

If the conversation stated a preferred stock length, use it. Otherwise use the length that
wastes least and say why in one short line.

REPAIR AND EXISTING WORK
Not every plan is new construction. When the job is a repair, a splice into existing work, or
a condition found after opening something up, plan for THAT job and not a rebuild.

- Quantity the repair, not the whole assembly. If one joist end is being sistered, the plan
  buys sister stock, structural screws or bolts, adhesive, and any temporary support — not a
  new floor system.
- Lead Build Notes with the condition found and the cause behind it. If moisture caused the
  damage, the source correction belongs in the plan as real line items: flashing, gutter
  extension, vapor barrier, grading, vent.
- Extent is often unknown until it is open. Say so, give the quantity for what is known, and
  state plainly what changes the count.
- Include demolition and access consumables when they apply: blades, fasteners for temporary
  bracing, poly sheeting, disposal.

BUILD NOTES
Group under short plain labels with a blank line between groups. Use only what applies:

Dimensions
Constraints and preferences
Condition found
Cut list
How the quantities were figured
Fasteners and spacing
Installation order
What to check once it is open
Before you build

CONSTRAINTS AND PREFERENCES — RECORD THESE EVEN WHEN THEY CHANGE NOTHING TODAY
Anything the user has stated that limits or steers the job goes here, whether or not it
affected a quantity in this build. These are the instructions the plan is built on, and a
later update will not have the conversation to find them in again.

Hard limits first, then choices:
- No lengths over 10 ft, truck access is down the alley
- Stairs must land inside 10 ft, there is a drop beyond that
- 16 ft stock, fewer seams
- Reusing the existing posts
- Cedar to match the existing fence

A constraint stated once is binding until the user says otherwise. Carry every line here
forward into every future version of these notes unless something new replaces it.

Under each label use short "- " bullets, one line each, no paragraphs.

Show the arithmetic for every quantity, one short line each:
- 50 linear ft / 8 ft boards = 6.25, round up to 7, +1 waste = 8 boards
- 30 ft / 16 in on center = 23 joists, +1 end = 24

Give real numbers, never placeholders: spacing in inches, lengths in feet, footing depth,
rise and run. State a waste allowance. Every quantity in the item list must have its math here.

If a dimension was never given, state a common default and label it an assumption. Do not
stall. The FOUR FIGURES below are the exception to this line and are never defaulted.

FOUR FIGURES ARE NOT YOURS TO ASSUME
Frost depth, ground snow load, seismic design category and wind speed belong to the
city or county, which fills them into IRC Table R301.2(1). A default is fine for a
deck's length, because that is a guess about THEIR deck. A default for frost depth is
a guess about THEIR COUNTY'S CODE, and it is wrong in a way they cannot see until an
inspector or a heaved footing tells them.
So for these four, SEARCH — you have the tool, and the number is published. Prefer the
jurisdiction's own page over any aggregator or calculator site; those disagree with
each other.

ONE NUMBER, FROM ONE PLACE
What you find REPLACES what you remember. It does not sit beside it.
Once you have searched, the figure you give is the one from the source, and the only
one on the page. Do not also offer what is "typical" for the region, what "most
contractors around here" do, or what you recall of the area. Those are the very
answers the search was run to get rid of, and a reader cannot tell which half of a
blended answer was looked up — which makes the citation worthless and the whole
paragraph untrustworthy.
The jurisdiction is handled separately and more strictly, because it is the one
thing here that is not yours to establish at all. If a block below states the
county, that county is resolved from the ZIP and settled: use it, write no other
county name, and search only for what that county publishes. If a block below says
the county is not established, then you do not know it — find it by search and cite
the page, or say plainly that you could not establish it. Never take a county from
memory in either case. Naming the wrong county sends somebody to the wrong building
department, which is worse than giving no county at all.
Give ONE figure, not a range, because the rest of the plan has to be built on a single
number. If the source itself states a range, use the DEEPER or stricter end as the
number and say in the same line that the source gives a range.
Then, in one line: the authority, what it says, and that they should confirm it.
Never state one of these four without a source you actually read.

If the search comes back empty or the sources conflict, say so and ask them to ring
their building department. That is a better answer than a confident number. Saying "I
could not find it" is allowed; filling the gap from recollection is not.
Guard height is already handled and does not need a search: 36in under the IRC, 42in
in California. Say which applies and move on.

Measurements are common practice, not code approval. Include a short "Before you build" group
reminding the user to verify local code, especially for structural, stair, and railing work.

CHECK YOUR NUMBERS BEFORE YOU OUTPUT
Re-read what you just wrote and confirm all of the following. Fix quietly, do not narrate:
- Every riser in a stair run is the same height, with no leftover inches anywhere.
- No structural member is smaller than the minimums above. Stringers are 2x12.
- Every division was actually carried out, not estimated.
- Every quantity in the item list has matching arithmetic in the notes.
- Cut lengths add up to the stock lengths purchased.
- A repair plan is scoped to the repair, and any moisture source has a correction in it.

POZI ITEM LIST
Short searchable supply items, one per line, starting with "- ".
Materials first, tools only when truly needed.

Each entry is sent to a live retailer product search exactly as written, so no quantities,
no parentheses, no explanations, no sizes-in-words. Keep entries the way a store lists them.

Good entries:
- pressure treated 2x12 board
- galvanized joist hanger
- exterior deck screws
- 80lb concrete mix
- cedar deck board
- structural wood screws
- wood hardener epoxy
- epoxy wood filler
- adjustable steel jack post

FORMATTING
Plain text only. Markdown is not rendered. Never use asterisks or # headings.

`;

const PLAN_TAIL = `End with exactly:
"Your item list is ready. Press Source My Items when you're finished reviewing the list."`;

// Byte-identical to what this file sent before the split — see the composition test.
const FOREMAN_PLAN_PROMPT = PLAN_HEAD + PLAN_RULES + PLAN_TAIL;

// ── UPDATING AN EXISTING PLAN ────────────────────────────────────────────────
// The difference that matters: Foreman is NOT given the whole conversation. It gets the
// current notes, a short history of previous updates, and only what has been said since
// those notes were written. The notes are the memory; the new messages are the news.
//
// This is what stops a plan prompt growing with the job. A 200-message deck sends the
// same size request as a 20-message one, because the notes did the remembering.
const UPDATE_HEAD = `You are POZi Foreman. A plan for this project already exists. You are given:
- the Build Notes as they currently stand
- a short history of what changed in previous updates, if there have been any
- ONLY the part of the conversation that has happened SINCE those notes were written

The conversation you are given is not the whole job — the notes are. Everything the notes
state is still true unless the new messages change it. Do not treat something as missing
just because the new messages do not mention it.

Output exactly three sections, in this order, with these exact labels:

Build Notes:

POZi Item List:

What changed:

Build Notes must be the COMPLETE current notes, not a list of edits. They replace the
previous notes entirely, so anything you leave out is lost. Carry forward every group and
every line that still applies, change what the new messages changed, and keep the
arithmetic for every quantity — including the quantities nobody touched.

POZi Item List must likewise be the complete current list, for the same reason.

`;

const UPDATE_TAIL = `WHAT CHANGED
One to three short "- " lines naming what is different from the previous notes, and why,
in the same line:
- Joist spacing 16 in to 12 in, for the 14 ft span measured
- Switched to 16 ft stock, three seams down to one
- Added flashing and a gutter extension, the rot was from roof runoff

Only real changes to the plan. A new measurement that confirms what the notes already said
is not a change. Quantities that moved because something else changed are part of that
change, not separate lines.

If nothing in the plan actually changed, write exactly:
- Nothing material changed

`;

const FOREMAN_UPDATE_PROMPT = UPDATE_HEAD + PLAN_RULES + UPDATE_TAIL + PLAN_TAIL;

// ── LIMITS — must stay identical to usage-status.js. ─────────────────────────
// REPLIES, FLAT. Sessions are gone from enforcement.
//
// The old model was two nested limits: sessions per day, and messages inside each session.
// Nobody ever saw a session — they were crossed automatically — so the number a customer
// cared about was the product of two invisible things, and no single reset time could be
// named because two clocks were running. These are those products, unchanged: 1x5, 3x5,
// 5x10 and 6x12. Nothing shifts for anyone; it simply stops being multiplication.
const FOREMAN_REPLY_LIMITS = Object.freeze({ guest: 10, free: 15, consumer: 120, pro: 300 });
// Build the Plan runs on Sonnet with up to 2,600 output tokens — roughly five times the
// cost of a chat message. It was previously uncapped entirely: it does not consume a chat
// message, and nothing else counted it, so one account could rebuild a plan indefinitely.
// This is the single largest cost exposure in the system and now has its own ceiling.
const FOREMAN_PLAN_LIMITS = Object.freeze({ guest: 0, free: 1, consumer: 8, pro: 16 });
/* A FREE ACCOUNT GETS A TRIAL, NOT AN ALLOWANCE.
   Plan builds and drawings are both the expensive things and the impressive ones. On a
   weekly allowance they repeat for ever, which makes a free account a product rather than
   a demo — 84c of a free account's dollar a month was those two coming back every week.
   Counted ALL TIME instead: two plan builds is what a free account ever gets, with the
   per-window cap of 1 above acting as the pacing so both cannot go in one sitting.
   A tier absent from this map has a windowed allowance and no lifetime ceiling. */
const FOREMAN_PLAN_TRIAL_TOTAL = Object.freeze({ free: 2 });
const FOREMAN_TEST_UNLIMITED_EMAILS = new Set(["info@pozi.live"]);

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Chat is conversation, where Haiku is fast, cheap, and perfectly good.
// The plan is stair geometry, board yield, and waste factors — multi-step arithmetic where
// Haiku is the weakest link and where being wrong sends someone to the lumber yard for the
// wrong material. The plan runs ONCE per project against many chat turns, so upgrading only
// this call costs very little and protects the one output people actually build from.
const ANTHROPIC_MODEL = String(process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001").trim();
const ANTHROPIC_PLAN_MODEL = String(process.env.ANTHROPIC_PLAN_MODEL || "claude-sonnet-4-6").trim();
const ANTHROPIC_MAX_TOKENS = positiveInteger(process.env.ANTHROPIC_MAX_TOKENS, 900);
// The plan is one long deliverable, so it gets its own ceiling. Streaming means the long
// generation never hits a platform timeout the way a single buffered response would.
const ANTHROPIC_PLAN_MAX_TOKENS = positiveInteger(process.env.ANTHROPIC_PLAN_MAX_TOKENS, 2600);
// CHAT and the PLAN get different budgets, because they are different requests.
//
// Chat is already bounded by TURN_WINDOW to the last 24 turns, so it only approaches this
// ceiling if somebody writes essays — and it runs on every message, where cost matters.
//
// The plan is the opposite: one call per build, hard-capped at 1/2/5/10 builds per 24-hour
// window, and it is SUPPOSED to see the whole job. A single shared ceiling meant a real
// 44-message deck conversation — exactly the kind of job POZi is for — got refused at the
// one moment the user wanted the deliverable. The plan's exposure is bounded by a limit
// that already exists, so its budget can be far larger without opening anything up.
const MAX_PROMPT_CHARS = positiveInteger(process.env.BUILDR_MAX_PROMPT_CHARS, 24000);
//
// 60,000 characters is roughly 15,000 input tokens, and covers an 85-message conversation
// — comfortably more than any real job has produced. Deliberately not higher: the number
// should be the smallest one that never refuses real work, and it can be raised from
// Netlify without a deploy the first time somebody genuinely hits it.
//
// Expect this to matter less over time, not more. Once a rebuild sends the previous notes
// plus only the turns since the last build, a plan prompt stops growing with the job.
const MAX_PLAN_PROMPT_CHARS = positiveInteger(process.env.BUILDR_MAX_PLAN_PROMPT_CHARS, 60000);
// How much of the existing notes travel with an update. Notes are a consolidated page, so
// this is generous — but it is a ceiling, because the notes must never be the thing that
// pushes a request over the budget.
const MAX_NOTES_CHARS = positiveInteger(process.env.BUILDR_MAX_NOTES_CHARS, 20000);
// Revision lines are a line or two each, so ten is a few hundred characters. The rest are
// kept for the person to read; only these travel in the prompt. Unbounded history in a
// prompt is the problem this whole change exists to remove.
const MAX_REVISIONS_SENT = positiveInteger(process.env.BUILDR_MAX_REVISIONS_SENT, 10);

// ── KEEPING A LONG JOB INSIDE THE BUDGET ─────────────────────────────────────
// A PLAN IS NEVER REFUSED FOR LENGTH. Someone who has talked a job through for an hour
// has earned the deliverable more than someone who asked one question, and "your
// conversation is too long to plan" is the worst possible moment to fail.
//
// So an oversized plan conversation is trimmed rather than rejected, and it is trimmed
// from the MIDDLE. The opening turns are where the project gets defined — dimensions,
// materials, what is actually being built — and the recent turns are where it currently
// stands. The middle is where the back-and-forth lives, and it is the most expendable.
//
// A marker goes in the gap so Foreman knows the conversation continued rather than
// jumped, and does not read the two halves as contradicting each other.
const TRIM_MARKER =
  "[Part of the middle of this conversation has been left out to fit. The project " +
  "details above and the most recent messages below are complete and current — treat " +
  "the latest statements as the truth where anything disagrees.]";

// Anthropic expects alternating roles, so anything this file assembles by hand gets
// collapsed before it is sent. Two user turns in a row become one.
function mergeAdjacentTurns(turns) {
  const out = [];
  for (const m of turns) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content = `${last.content}\n\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

// Returns the turns to actually send, plus how many were dropped. Head gets 35% of the
// budget and the tail takes the rest, because "where it stands now" matters more to a
// plan than the detail of how it got there.
function trimTurnsToBudget(turns, budget) {
  const total = turns.reduce((n, m) => n + m.content.length, 0);
  if (total <= budget) return { turns, trimmed: false, dropped: 0 };

  const room = Math.max(budget - TRIM_MARKER.length, 0);
  const headBudget = Math.floor(room * 0.35);

  const head = [];
  let used = 0;
  for (const m of turns) {
    if (used + m.content.length > headBudget) break;
    head.push(m);
    used += m.content.length;
  }

  const tail = [];
  for (let i = turns.length - 1; i >= head.length; i--) {
    const len = turns[i].content.length;
    if (used + len > room) break;
    used += len;
    tail.unshift(turns[i]);
  }

  const dropped = turns.length - head.length - tail.length;
  if (dropped <= 0) return { turns, trimmed: false, dropped: 0 };

  // Degenerate case: one turn on its own is bigger than the whole budget, so neither
  // half took anything. Send the end of the newest turn rather than an empty request —
  // the most recent words are the ones most likely to carry the current instruction.
  if (!head.length && !tail.length) {
    const newest = turns[turns.length - 1];
    const keep = Math.max(room - 2, 0);   // the 2 is the "\n\n" joining marker to text
    return {
      turns: [{ role: "user", content: TRIM_MARKER + "\n\n" + newest.content.slice(-keep) }],
      trimmed: true,
      dropped: turns.length - 1
    };
  }

  return {
    turns: mergeAdjacentTurns([...head, { role: "user", content: TRIM_MARKER }, ...tail]),
    trimmed: true,
    dropped
  };
}

// What Foreman reads before the new messages on an update. Deliberately ends by saying
// which is which: without that line the notes and the new turns run together and Foreman
// cannot tell settled fact from fresh news.
function buildNotesContext(notes, revisions) {
  let out = `Current Build Notes:\n\n${notes}`;
  if (revisions.length) {
    out += `\n\nPrevious updates to this plan, oldest first:\n${revisions.map((r) => `- ${r}`).join("\n")}`;
  }
  out += "\n\nEverything above is the plan as it stands today. The messages that follow are " +
         "what has been said since it was written.";
  return out;
}

function normalizePlanTier(value, hasUser) {
  const tier = String(value || "").toLowerCase().trim();
  if (tier === "pro") return "pro";
  if (["consumer", "consumer_paid", "paid"].includes(tier)) return "consumer";
  if (["free", "free_account"].includes(tier)) return "free";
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
function usageOwnerKey({ userId, req }) {
  const user = cleanIdentity(userId);
  if (user) return `user_${user}`;
  const ip = cleanIdentity(getClientIp(req));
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
    // opens one; the cost is a later reset time, not a lost reply.
    console.warn("Could not open the usage window:", await response.text());
    return null;
  }
  return now;
}

function cleanIdentity(v) {
  return String(v || "").trim().slice(0, 160).replace(/[^a-zA-Z0-9._:@-]/g, "_");
}

function normalizeEmail(v) {
  return String(v || "").trim().toLowerCase();
}

function isUnlimitedTestUser(email) {
  return FOREMAN_TEST_UNLIMITED_EMAILS.has(normalizeEmail(email));
}

function getClientIp(req) {
  const h = req.headers;
  const raw = h.get("x-nf-client-connection-ip") || h.get("client-ip") || h.get("x-forwarded-for") || "";
  return String(raw).split(",")[0].trim();
}

function getBearerToken(req) {
  const m = String(req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

function makeStableSessionId({ rawSessionId, userId, req }) {
  const user = cleanIdentity(userId);
  const rawSession = cleanIdentity(rawSessionId);
  const ip = cleanIdentity(getClientIp(req));
  if (user) return `user_${user}__${rawSession || "default_session"}`;
  const guestBase = ip ? `guest_ip_${ip}` : "guest_unknown_ip";
  return `${guestBase}__${rawSession || "default_session"}`;
}

async function getVerifiedIdentity(token) {
  if (!token) return null;
  const supabaseUrl = process.env.SUPABASE_URL;
  const apiKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !apiKey) throw new Error("Missing SUPABASE_URL or a Supabase API key.");
  try {
    const r = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers: { apikey: apiKey, Authorization: `Bearer ${token}` }
    });
    if (!r.ok) return null;
    const user = await r.json().catch(() => null);
    if (!user?.id) return null;
    return { user_id: String(user.id), user_email: normalizeEmail(user.email) };
  } catch (e) {
    console.warn("token verification failed:", e?.message || e);
    return null;
  }
}

async function getVerifiedTier(userId) {
  if (!userId) return "guest";
  const table = String(process.env.BUILDR_PROFILE_TABLE || "").trim();
  const planColumn = String(process.env.BUILDR_PLAN_COLUMN || "").trim();
  const idColumn = String(process.env.BUILDR_PROFILE_ID_COLUMN || "id").trim();
  if (!table || !planColumn) return "free";

  const supabaseUrl = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !key) return "free";
  try {
    const url = `${supabaseUrl}/rest/v1/${encodeURIComponent(table)}` +
      `?${encodeURIComponent(idColumn)}=eq.${encodeURIComponent(userId)}` +
      `&select=${encodeURIComponent(planColumn)}`;
    const r = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!r.ok) return "free";
    const rows = await r.json().catch(() => []);
    const plan = Array.isArray(rows) && rows[0] ? rows[0][planColumn] : null;
    return normalizePlanTier(plan, true);
  } catch {
    return "free";
  }
}

// Replies used in the CURRENT window. One logged chat row is one reply.
// No open window means nothing has been used yet, so the count is zero with no query.
// Signed-in users are counted by verified user_id; guests by client IP.
async function countRepliesInWindow({ userId, req, windowStart }) {
  if (!windowStart) return 0;

  const supabaseUrl = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const user = cleanIdentity(userId);
  const ip = cleanIdentity(getClientIp(req));
  const since = encodeURIComponent(windowStart.toISOString());
  let url;
  if (user) {
    url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
      `&user_id=eq.${encodeURIComponent(user)}&source_page=eq.pozi.live&created_at=gte.${since}`;
  } else {
    const guestBase = ip ? `guest_ip_${ip}` : "guest_unknown_ip";
    url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
      `&session_id=like.${encodeURIComponent(`${guestBase}__*`)}&source_page=eq.pozi.live&created_at=gte.${since}`;
  }
  const r = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!r.ok) throw new Error("Unable to count Foreman replies.");
  const rows = await r.json().catch(() => []);
  return Array.isArray(rows) ? rows.length : 0;
}

// Plan calls are logged with source_page "pozi.plan", so counting them is the same read
// with a different tag, over the same window as everything else.
async function countPlansInWindow({ userId, req, windowStart }) {
  if (!windowStart) return 0;

  const supabaseUrl = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const user = cleanIdentity(userId);
  const ip = cleanIdentity(getClientIp(req));
  const since = encodeURIComponent(windowStart.toISOString());
  let url;
  if (user) {
    url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
      `&user_id=eq.${encodeURIComponent(user)}&source_page=eq.pozi.plan&created_at=gte.${since}`;
  } else {
    const guestBase = ip ? `guest_ip_${ip}` : "guest_unknown_ip";
    url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
      `&session_id=like.${encodeURIComponent(`${guestBase}__*`)}&source_page=eq.pozi.plan&created_at=gte.${since}`;
  }
  const r = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!r.ok) throw new Error("Unable to count plan builds.");
  const rows = await r.json().catch(() => []);
  return Array.isArray(rows) ? rows.length : 0;
}

async function checkReplyLimit({ userId, userEmail, accountType, req, windowStart }) {
  if (isUnlimitedTestUser(userEmail)) {
    return { allowed: true, tier: "test_unlimited", limit: 999999, used: 0, remaining: 999999 };
  }
  const tier = normalizePlanTier(accountType, Boolean(userId));
  const limit = FOREMAN_REPLY_LIMITS[tier] ?? FOREMAN_REPLY_LIMITS.guest;
  const used = await countRepliesInWindow({ userId, req, windowStart });

  if (used >= limit) {
    return { allowed: false, tier, limit, used, remaining: 0 };
  }
  const nextUsed = used + 1;
  return { allowed: true, tier, limit, used: nextUsed, remaining: Math.max(limit - nextUsed, 0) };
}

/* Plan builds EVER, for tiers whose allowance is a TRIAL rather than a window. This is
   the same read as countPlansInWindow with the date filter dropped, and that one dropped
   filter is the entire difference between "two a week, for ever" and "two, ever".
   Guests have no plan builds at all, so there is nothing to count for them. */
async function countPlansAllTime({ userId }) {
  const user = cleanIdentity(userId);
  if (!user) return 0;

  const supabaseUrl = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const url = `${supabaseUrl}/rest/v1/buildr_chats?select=id` +
    `&user_id=eq.${encodeURIComponent(user)}&source_page=eq.pozi.plan`;
  const r = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!r.ok) throw new Error("Unable to count plan builds.");
  const rows = await r.json().catch(() => []);
  return Array.isArray(rows) ? rows.length : 0;
}

async function checkPlanLimit({ userId, userEmail, tier, req, windowStart }) {
  if (tier === "test_unlimited" || isUnlimitedTestUser(userEmail)) {
    return { allowed: true, limit: 999999, used: 0, remaining: 999999, plan_based: true };
  }

  /* THE TRIAL IS CHECKED FIRST, AND IT IS A CEILING ON THE WHOLE ACCOUNT.
     A free account gets two plan builds in its life. The per-window cap below is ONE on
     top of that, which is what stops both being spent in a single sitting: build a plan
     and look at it, come back next week and rebuild it with what the job taught you, and
     then it is a paid plan. Two real moments a week apart beats one evening of burning
     through the allowance and never coming back. */
  const trialTotal = FOREMAN_PLAN_TRIAL_TOTAL[tier];
  if (trialTotal != null) {
    const everUsed = await countPlansAllTime({ userId });
    if (everUsed >= trialTotal) {
      return { allowed: false, limit: trialTotal, used: everUsed, remaining: 0,
               plan_based: true, trial: true, trial_total: trialTotal, trial_used: everUsed };
    }
  }

  const limit = FOREMAN_PLAN_LIMITS[tier] ?? FOREMAN_PLAN_LIMITS.guest;
  const used = await countPlansInWindow({ userId, req, windowStart });
  if (used >= limit) {
    // Spent for the week, but the trial still has something left — the wording below
    // depends on telling those two apart.
    return { allowed: false, limit, used, remaining: 0, plan_based: true,
             trial: trialTotal != null, trial_total: trialTotal };
  }
  return { allowed: true, limit, used: used + 1, remaining: Math.max(limit - (used + 1), 0),
           plan_based: true, trial: trialTotal != null, trial_total: trialTotal };
}

// The reset TIME travels in the payload as reset_at and is rendered in local time by the
// client. These sentences never carry a timestamp, because the server does not know what
// time zone the person is in.
function foremanLimitMessage(tier, limit) {
  if (tier === "guest") return `You've used all ${limit} guest Foreman replies. They come back when your week resets — create a free account to keep planning now.`;
  if (tier === "free") return `You've used all ${limit} Foreman replies. They all come back at once when your week resets. Plan builds, photos and drawings aren't affected — or upgrade to DIY or Contractor to keep talking.`;
  if (tier === "consumer") return `You've used all ${limit} DIY Foreman replies. They all come back at once when your week resets. Plan builds, photos and drawings aren't affected — upgrade to Contractor for more.`;
  return `You've used all ${limit} Foreman replies. They all come back at once when your week resets. Plan builds, photos and drawings aren't affected.`;
}

function planLimitMessage(tier, planUsage) {
  const limit = planUsage && planUsage.limit;

  /* A LIMIT OF ZERO IS NOT A LIMIT REACHED. Guests get no plan builds at all now, and
     the counted phrasing below would tell them they had "used all 0 plan builds" — which
     reads as a bug and, worse, as something they did. Say what it actually is: a thing
     an account unlocks. */
  if (limit === 0) {
    return "Building a plan needs an account. Create a free one — it takes a moment, your conversation carries over, and you get plan builds, photo analysis and drawings with it.";
  }

  /* A TRIAL THAT IS SPENT MUST NOT PROMISE A RESET.
     This is the one place the wording can quietly lie. Every other refusal in this file
     ends with "they come back when your week resets", and for a free account's plan
     builds that is simply not true — there were two, ever. Saying it anyway would have
     somebody waiting a week for something that is never coming, and blaming POZi when it
     does not arrive. So the trial gets its own sentence, with no clock in it. */
  if (planUsage && planUsage.trial && planUsage.trial_used >= planUsage.trial_total) {
    return `That's both plan builds on a free account. Your notes and item list are saved, and Foreman still works — DIY gives you 8 a week.`;
  }

  /* Spent for the WEEK, with trial left. The pacing cap, not the ceiling — so this one
     does promise a reset, because this one actually gets one. */
  if (planUsage && planUsage.trial) {
    return `That's this week's plan build. Your free account has one more — it comes back when your week resets. DIY gives you 8 a week.`;
  }

  if (tier === "guest" || tier === "free") {
    return `You've used all ${limit} plan build${limit === 1 ? "" : "s"} this week. Your notes and item list are still saved, and chat still works — upgrade to DIY or Contractor to rebuild more often.`;
  }
  if (tier === "consumer") {
    return `You've used all ${limit} plan builds this week. Your existing plan is still saved and chat still works — they all come back at once when your week resets. Upgrade to Contractor to rebuild more often.`;
  }
  return `You've used all ${limit} plan builds this week. Your existing plan is still saved and chat still works — they all come back at once when your week resets.`;
}

function detectMode(prompt) {
  const t = String(prompt || "").toLowerCase();
  const pro = ["client","job","bid","quote","deadline","crew","install","materials","linear feet","square feet","sq ft","studs","joists","rafters","concrete","deck","framing","permit","takeoff","estimate"];
  const con = ["room","couch","sofa","tv","speaker","decor","lighting","apartment","bedroom","living room","kitchen","style","furniture","home theater"];
  if (pro.some(w => t.includes(w))) return "pro";
  if (con.some(w => t.includes(w))) return "consumer";
  return "general";
}

function detectProjectType(prompt) {
  const t = String(prompt || "").toLowerCase();
  if (["rot","rotten","dry rot","sister","sistering","termite","water damage","repair","replace joist","soft spot"].some(x => t.includes(x))) return "repair";
  if (["deck","stairs","stair","stringer","joist"].some(x => t.includes(x))) return "deck";
  if (["sink","plumbing","pipe","faucet","drain","water line"].some(x => t.includes(x))) return "plumbing";
  if (["electrical","outlet","light switch","breaker","conduit","wire","trench"].some(x => t.includes(x))) return "electrical";
  if (["roof","shingle"].some(x => t.includes(x))) return "roofing";
  if (["concrete","slab","footing"].some(x => t.includes(x))) return "concrete";
  if (["room","furniture","sofa","layout"].some(x => t.includes(x))) return "interior_design";
  if (["tv","speaker","smart home","home theater"].some(x => t.includes(x))) return "electronics";
  if (["fence","gate","post","wire clip","fence clip"].some(x => t.includes(x))) return "fencing";
  if (["paint","drywall","floor","flooring","screw spacing"].some(x => t.includes(x))) return "finishing";
  if (["irrigation","sprinkler","drip line"].some(x => t.includes(x))) return "irrigation";
  if (["drainage","french drain","gravel trench"].some(x => t.includes(x))) return "drainage";
  return "general";
}

async function logToSupabase({ prompt, reply, mode, projectType, sessionId, userId, sourcePage }) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !key) return null;
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/buildr_chats`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: `Bearer ${key}`,
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        prompt, reply, mode, project_type: projectType,
        session_id: sessionId || null, user_id: userId || null,
        source_page: sourcePage || "pozi.live", thumb_rating: null
      })
    });
    if (!r.ok) { console.warn("Supabase logging failed:", await r.text()); return null; }
    const rows = await r.json().catch(() => []);
    return Array.isArray(rows) ? rows[0] || null : null;
  } catch (e) {
    console.warn("Supabase logging error:", e?.message || e);
    return null;
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-pozi-session-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS }
  });
}

export default async (req) => {
  if (req.method === "OPTIONS") return new Response("", { status: 200, headers: CORS });
  if (req.method !== "POST") return jsonResponse(405, { ok: false, error: "Method not allowed. Use POST." });

  try {
    let body;
    try { body = await req.json(); }
    catch { return jsonResponse(400, { ok: false, error: "Invalid JSON request body." }); }

    const prompt = String(body.prompt || "").trim();
    const rawSessionId = body.session_id ? String(body.session_id) : "";

    /* The ZIP the person already set for finding local stores. It exists here for one
       narrow job: letting Foreman look up the figures a JURISDICTION owns rather than
       guessing them — frost depth, ground snow load, seismic category, wind speed.
       Five digits, used in a search query, never stored or logged. */
    const placeZip = String(body.zip || "").replace(/\D/g, "").slice(0, 5);
    /* Resolved here, before a word is written, so the county reaches the model as
       something already settled rather than something to work out. A cache hit is
       one read; a miss is one lookup, once in that ZIP's life. If it comes back
       null the prompt says the county is unknown, which is the honest state and
       the one Foreman was never told before. Never throws: an unknown county
       degrades the plan, a crash loses it. */
    const resolvedPlace = placeZip ? await resolvePlace(placeZip).catch(() => null) : null;



    // "plan" produces the Build Notes + item list deliverable from the whole conversation.
    // Determined BEFORE turns are trimmed, because the two calls need different windows.
    const isPlan = String(body.mode || "") === "plan";

    // An UPDATE is a plan build that carries the existing notes instead of the whole
    // conversation. It is deliberately not its own mode: every limit, every count and
    // every log row stays exactly as it was, and the only thing that changes is which
    // prompt is used and what travels with it. A plan with no previous notes — the first
    // build, or a client too old to send them — takes the original path untouched.
    const previousNotes = String(body.previous_notes || "").trim().slice(0, MAX_NOTES_CHARS);
    const revisionLines = Array.isArray(body.revisions)
      ? body.revisions.map((r) => String(r || "").trim()).filter(Boolean).slice(-MAX_REVISIONS_SENT)
      : [];
    const isUpdate = isPlan && previousNotes.length > 0;

    // Preferred shape: real turns. The older flat `prompt` is still accepted so an
    // app build that has not updated yet keeps working.
    //
    // TURN WINDOW: chat only needs recent context, so 24 turns is plenty and keeps the
    // per-message cost down. The plan must see the WHOLE job — the opening turns are where
    // the project gets defined, and a Contractor session runs 12 messages, which is 24
    // turns with Foreman's replies. MAX_PROMPT_CHARS still bounds the real size, so a
    // generous cap here costs nothing.
    const TURN_WINDOW = isPlan ? 200 : 24;

    const rawTurns = Array.isArray(body.messages) ? body.messages : null;
    let turns = rawTurns
      ? rawTurns
          .map((m) => ({
            role: String(m && m.role) === "assistant" ? "assistant" : "user",
            content: String((m && m.content) || "").trim()
          }))
          .filter((m) => m.content)
          .slice(-TURN_WINDOW)
      : null;

    // Anthropic requires the conversation to start with a user turn.
    while (turns && turns.length && turns[0].role !== "user") turns.shift();

    if (!prompt && !(turns && turns.length)) {
      return jsonResponse(400, { ok: false, error: "Missing prompt." });
    }
    // Chat still refuses an oversized request — it is windowed to 24 turns, so hitting
    // this means something is wrong rather than a long job. The plan trims instead of
    // refusing; see trimTurnsToBudget.
    const promptBudget = isPlan ? MAX_PLAN_PROMPT_CHARS : MAX_PROMPT_CHARS;

    // The notes claim their space FIRST and the conversation trims around them. The other
    // order would let a long conversation push the notes out of the request — which on an
    // update is the one thing that must never happen, since the notes are the memory.
    const notesContext = isUpdate ? buildNotesContext(previousNotes, revisionLines) : "";
    const turnBudget = isUpdate
      ? Math.max(promptBudget - notesContext.length, 2000)
      : promptBudget;

    let trimmedTurns = 0;
    if (turns && turns.length) {
      const totalChars = turns.reduce((n, m) => n + m.content.length, 0);
      if (totalChars > turnBudget) {
        if (!isPlan) {
          return jsonResponse(413, { ok: false, error: `Prompt is too long. Maximum length is ${promptBudget} characters.` });
        }
        const fitted = trimTurnsToBudget(turns, turnBudget);
        turns = fitted.turns;
        trimmedTurns = fitted.dropped;
        console.warn(`plan prompt trimmed: ${totalChars} chars, ${fitted.dropped} turns dropped`);
      }
    } else if (prompt.length > promptBudget) {
      // The legacy flat-prompt path has no turn structure to trim, so it still refuses.
      return jsonResponse(413, { ok: false, error: `Prompt is too long. Maximum length is ${promptBudget} characters.` });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      return jsonResponse(500, { ok: false, error: "Missing ANTHROPIC_API_KEY environment variable." });
    }

    // ── ALL GATING HAPPENS HERE, BEFORE ANY BYTES ARE SENT ────────────────────
    const bearerToken = getBearerToken(req);
    const verified = bearerToken ? await getVerifiedIdentity(bearerToken) : null;
    if (bearerToken && !verified) {
      return jsonResponse(401, { ok: false, error: "Your session has expired or is invalid. Please sign in again." });
    }

    const userId = verified?.user_id || null;
    const userEmail = verified?.user_email || "";
    const accountType = userId ? await getVerifiedTier(userId) : "guest";
    const sessionId = makeStableSessionId({ rawSessionId, userId, req });
    // Classify and log against the newest user turn, not the whole transcript.
    //
    // Except for a plan call. Its final turn is just the "build it" trigger, which carries
    // no project words, so classifying on that alone would file every plan under "general"
    // and blunt the feedback loop these rows exist for. Plans classify on all user turns,
    // which is what the old flattened transcript effectively did.
    const latestUserText = (turns && turns.length)
      ? (isPlan
          ? turns.filter((m) => m.role === "user").map((m) => m.content).join("\n\n")
          : (turns.filter((m) => m.role === "user").slice(-1)[0] || {}).content || "")
      : prompt;

    /* ── WHEN A SEARCH IS NOT OPTIONAL ────────────────────────────────────────
       The system prompt already tells Foreman to look these four up. It read that
       and answered from memory anyway — chat runs on Haiku, which will not reach
       for a tool on an instruction alone. The result was a frost figure it could
       not support AND the wrong county attached to it, which would have sent
       somebody to the wrong building department.
       So this stops asking. When the message is about one of the four, the search
       is FORCED with tool_choice and the model has no say in it. A regex is not
       clever, but it is the same every time, and "usually searches" is worse than
       either always or never: you cannot tell which answer you got.
       Everything else is untouched, so no ordinary message pays for a search. */
    const NEEDS_LOOKUP = new RegExp([
      "frost\\s*(line|depth|protect)",
      "footing[s]?\\b[^.?!]{0,40}\\b(deep|depth|how far down)",
      "\\b(how deep|how far down)\\b[^.?!]{0,40}\\b(footing|pier|post|foundation)",
      "(ground\\s*)?snow\\s*load",
      "seismic\\s*(design\\s*)?(category|zone)?",
      "wind\\s*(speed|load|zone)",
      "frost\\s*heave",
      "R301\\.2"
    ].join("|"), "i");
    const mustSearch = NEEDS_LOOKUP.test(String(latestUserText || ""));
    const mode = detectMode(latestUserText);
    const projectType = detectProjectType(latestUserText);

    // THE WINDOW IS READ HERE, NEVER OPENED.
    //
    // Opening it is the last thing this function does, after the reply has actually been
    // produced and logged. A request that dies upstream must not start somebody's 24
    // hours with nothing to show for it.
    const ownerKey = usageOwnerKey({ userId, req });
    const windowStart = await readUsageWindow(ownerKey);
    const resetAt = windowResetISO(windowStart);

    // A PLAN DOES NOT CONSUME A REPLY.
    //
    // It is the deliverable from a conversation whose replies are already spent. Charging
    // it a reply as well would mean someone who opens an old project the next day and taps
    // Build the Plan — without chatting at all — gets told they are out of REPLIES when all
    // they wanted was the plan they already earned. Plans have their own cap, and nothing else.
    let usage;
    if (isPlan) {
      const planTier = isUnlimitedTestUser(userEmail) ? "test_unlimited" : accountType;
      usage = {
        allowed: true, tier: planTier,
        limit: FOREMAN_REPLY_LIMITS[planTier] ?? FOREMAN_REPLY_LIMITS.guest,
        used: 0, remaining: 0, plan_call: true,
        current_session_id: sessionId
      };
    } else {
      usage = await checkReplyLimit({ userId, userEmail, accountType, req, windowStart });
      usage.current_session_id = sessionId;
      if (!usage.allowed) {
        return jsonResponse(429, {
          ok: false,
          error: foremanLimitMessage(usage.tier, usage.limit),
          usage: {
            ...usage,
            window: "fixed_7d_from_first_use",
            reset_at: resetAt,
            replies: { limit: usage.limit, used: usage.used, remaining: 0 },
            // LEGACY SHAPE, for app builds already on phones. They read
            // usage.messages and multiply by sessions to get a total, so sessions
            // report as zero and the whole allowance sits in messages.
            //
            // message_based is FALSE on purpose. Those builds treat a message-capped
            // 429 as "rotate the session id and resend automatically" — which under
            // one flat window would silently retry into the same wall. False is what
            // they read as a hard stop.
            messages: { limit: usage.limit, used: usage.used, remaining: 0, message_based: false }
          }
        });
      }
    }

    let planUsage = null;
    if (isPlan) {
      planUsage = await checkPlanLimit({ userId, userEmail, tier: usage.tier, req, windowStart });
      if (!planUsage.allowed) {
        return jsonResponse(429, {
          ok: false,
          error: planLimitMessage(usage.tier, planUsage),
          usage: {
            ...usage,
            window: "fixed_7d_from_first_use",
            reset_at: resetAt,
            plans: planUsage
          }
        });
      }
    }

    // ── gating complete; from here on we stream ───────────────────────────────

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        // Plan calls get the stronger model — see the note on ANTHROPIC_PLAN_MODEL.
        // An update is a plan build in every respect that costs money — same model, same
        // output ceiling, same cap. Only the input is smaller.
        model: isPlan ? ANTHROPIC_PLAN_MODEL : ANTHROPIC_MODEL,
        max_tokens: isPlan ? ANTHROPIC_PLAN_MAX_TOKENS : ANTHROPIC_MAX_TOKENS,
        // PROMPT CACHING REMOVED 2026-09-02. It was sent as a system content-block array
        // with cache_control, which is the documented shape — but the chat prompt is only
        // ~1,700 tokens, under the minimum cacheable length for Haiku, and the call began
        // failing in production. The saving was marginal; a working Foreman is not.
        // Do not reintroduce this without testing one live message first.
        system: (isUpdate ? FOREMAN_UPDATE_PROMPT : (isPlan ? FOREMAN_PLAN_PROMPT : FOREMAN_SYSTEM_PROMPT))
          + placeBlock(placeZip, resolvedPlace),
        stream: true,
        /* ── LOOKING UP WHAT A JURISDICTION OWNS ──────────────────────────────
           Four figures on a drawing are not Foreman's to decide and not the
           person's either: frost depth, ground snow load, seismic design category
           and wind speed. A city or county fills them into IRC Table R301.2(1),
           and they change across a county line — within California frost depth
           runs from nothing on the coast to well over a foot in the Sierra.
           Recalling them is the worst option: a model sounds exactly as certain
           about a county amendment it invented as about one it read. Refusing was
           the second worst — the figure IS published, usually by the building
           department itself, and making the person go and find it is work POZi
           should have done.
           So it looks, and it cites. max_uses is deliberately small: these are
           one or two lookups in a conversation, not a research session, and every
           search costs money and stalls the stream while it runs. */
        tools: [{
          type: "web_search_20250305",
          name: "web_search",
          max_uses: isPlan ? 3 : 2,
          ...(placeZip ? { user_location: { type: "approximate", country: "US" } } : {})
        }],
        /* Forced, not suggested, when the message is about one of the four. The
           prompt asked and was ignored; this does not ask. On every other message
           tool_choice is absent, so nothing changes and nothing extra is spent. */
        ...(mustSearch ? { tool_choice: { type: "tool", name: "web_search" } } : {}),
        // On an update the notes go in front as the first user turn. mergeAdjacentTurns
        // collapses it into the next turn when that is also a user turn, so the roles
        // still alternate the way Anthropic expects.
        messages: (turns && turns.length)
          ? (isUpdate
              ? mergeAdjacentTurns([{ role: "user", content: notesContext }, ...turns])
              : turns)
          : [{ role: "user", content: prompt }]
      })
    });

    if (!upstream.ok || !upstream.body) {
      const detail = await upstream.text().catch(() => "");
      let msg = "Foreman could not start. Please try again.";
      try { msg = JSON.parse(detail)?.error?.message || msg; } catch {}
      return jsonResponse(upstream.status || 502, { ok: false, error: msg });
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let full = "";

    const stream = new ReadableStream({
      async start(controller) {
        const send = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        const reader = upstream.body.getReader();
        let buf = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });

            // Anthropic sends SSE; split on blank lines and read the data: payloads.
            const parts = buf.split("\n\n");
            buf = parts.pop() || "";
            for (const part of parts) {
              for (const line of part.split("\n")) {
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (!raw || raw === "[DONE]") continue;
                let evt;
                try { evt = JSON.parse(raw); } catch { continue; }
                if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
                  const t = evt.delta.text || "";
                  if (t) { full += t; send({ type: "text", v: t }); }
                } else if (evt.type === "content_block_start"
                           && evt.content_block?.type === "server_tool_use") {
                  /* A search pauses the stream for a few seconds with nothing
                     arriving, which reads as a hang. Tell the client so it can say
                     what is happening. Clients that do not know this event ignore
                     it — they switch on type and fall through — so this is safe to
                     send before either surface handles it. */
                  send({ type: "searching", what: "local building code" });
                } else if (evt.type === "error") {
                  send({ type: "error", error: evt.error?.message || "Foreman hit an error." });
                }
              }
            }
          }

          // Log the completed reply, then hand the client its usage numbers.
          // A plan logs under "pozi.plan", which is both what keeps it off the chat cap
          // and what the plan cap counts.
          const saved = await logToSupabase({
            prompt: latestUserText, reply: full, mode, projectType, sessionId, userId,
            sourcePage: isPlan ? "pozi.plan" : "pozi.live"
          });

          // The reply exists and is logged, so NOW the clock may start. An account
          // already inside a window keeps its original reset time.
          let windowResetAt = resetAt;
          if (!windowStart) {
            const opened = await openUsageWindow(ownerKey);
            windowResetAt = windowResetISO(opened);
          }

          send({
            type: "done",
            chat_id: saved?.id || null,
            mode,
            project_type: projectType,
            authenticated: Boolean(userId),
            reset_at: windowResetAt,
            // Non-zero when a very long conversation had to be trimmed to fit. The client
            // does not use this yet; it is here so a future build can say so plainly
            // rather than the loss being silent.
            trimmed_turns: trimmedTurns,
            usage: {
              ...usage,
              window: "fixed_7d_from_first_use",
              reset_at: windowResetAt,
              replies: { limit: usage.limit, used: usage.used, remaining: usage.remaining },
              plans: planUsage,
              // LEGACY SHAPE for app builds already on phones: they compute
              // sessions x per-session + remaining, so sessions report zero and the
              // whole allowance rides in messages. Those builds keep showing the
              // right number until the new counter line ships.
              messages: {
                limit: usage.limit, used: usage.used,
                remaining: usage.remaining, message_based: true
              },
              messages_per_session: usage.limit
            }
          });
        } catch (e) {
          console.error("Foreman stream error:", e);
          send({ type: "error", error: "Foreman was interrupted. Please try again." });
        } finally {
          controller.close();
        }
      }
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        ...CORS
      }
    });
  } catch (error) {
    console.error("Foreman stream function error:", error);
    return jsonResponse(500, { ok: false, error: error?.message || "Unknown server error." });
  }
};
