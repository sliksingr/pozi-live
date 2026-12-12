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

const ANTHROPIC_PLAN_MODEL = String(process.env.ANTHROPIC_PLAN_MODEL || "claude-sonnet-4-6").trim();
const DIAGRAM_MAX_TOKENS   = 2600;

// Self-contained cost guard. Deliberately NOT wired into buildr_usage_windows: that meter
// and its display strings are shared by four functions and two surfaces, and quietly
// adding a fifth writer to it is how the duplicate-writer bugs happened before. This caps
// runaway spend today; metering it properly against the plan tiers is a separate job.
const DIAGRAMS_PER_DAY = 25;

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
const AMBER = V("amber","#ffd166"), GRAIN= V("grain","#171726"), SOLID = V("solid","#15151f");

const MAX_ITEMS = 60, MAX_RUNS = 12, MAX_DIMS = 14, MAX_FIXTURES = 12;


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

function renderSvg(d) {
  const areaW = num(d.area && d.area.w_ft, 1, 400, 20);
  const areaH = num(d.area && d.area.h_ft, 1, 400, 10);
  const toScale = !!d.to_scale;

  // Fit the drawing to a sensible page rather than letting a 60 ft run run off the edge.
  const S = Math.max(9, Math.min(46, Math.round(760 / areaW)));
  const BWp = areaW * S, BHp = areaH * S;

  const items = (d.items || []).slice(0, MAX_ITEMS);
  // Legend height decides the page height, so it is counted before anything is drawn.
  const legend = [];
  for (const it of items) {
    const code = esc(String(it.code || "?").slice(0, 3));
    let row = legend.find(r => r.code === code);
    if (!row) {
      row = { code, name: esc(String(it.name || "Item").slice(0, 40)),
              note: esc(String(it.note || "").slice(0, 60)),
              color: ROLE_COLORS[num(it.color_role, 0, 5, 0) | 0], n: 0 };
      legend.push(row);
    }
    row.n++;
  }

  const ML = 92, MT = 146, MR = 92;
  // 150 clears the width dimension and the scale line, 25 a legend row, 66 the footnote
  // under the key plus breathing room at the bottom edge.
  const MB = 150 + legend.length * 25 + 66;
  const W = ML + BWp + MR, H = MT + BHp + MB;
  const X = ft => ML + ft * S, Y = ft => MT + ft * S;

  const o = [];
  const A = s => o.push(s);

  /* ONE DRAWING'S IDS MUST NOT REACH INTO ANOTHER'S.
     These were the fixed strings "hatch", "grain" and "ar". Put two diagrams on one page —
     a list of thumbnails, two versions side by side — and the second one's url(#grain)
     resolves against the FIRST one's pattern, because ids are document-wide and the first
     match wins. Caught it putting two samples next to each other: the light one rendered
     with the dark one's bed fill. Suffixing per render makes that impossible. */
  const U = Math.random().toString(36).slice(2, 8);
  const ID = { hatch: `h${U}`, grain: `g${U}`, ar: `a${U}` };

  A(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.round(W)} ${Math.round(H)}" width="${Math.round(W)}" height="${Math.round(H)}" font-family="Inter,Helvetica,Arial,sans-serif" role="img" data-dg="1">`);
  A(`<title>${esc(d.title || "Diagram")}</title>`);
  A(`<rect width="${Math.round(W)}" height="${Math.round(H)}" fill="${BG}"/>`);
  A('<defs>'
    + `<pattern id="${ID.hatch}" width="8" height="8" patternTransform="rotate(45)" patternUnits="userSpaceOnUse"><line x1="0" y1="0" x2="0" y2="8" stroke="${MUTE}" stroke-width="1.4" opacity=".5"/></pattern>`
    + `<pattern id="${ID.grain}" width="14" height="14" patternUnits="userSpaceOnUse"><rect width="14" height="14" fill="${GRAIN}"/><circle cx="3" cy="4" r="1.1" fill="${MUTE}" opacity=".30"/><circle cx="10" cy="9" r="1.3" fill="${MUTE}" opacity=".26"/><circle cx="7" cy="12" r="0.9" fill="${MUTE}" opacity=".22"/></pattern>`
    + `<marker id="${ID.ar}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,1 L7,4 L0,7 z" fill="${MUTE}"/></marker>`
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
  const rawTitle = String(d.title || "Diagram");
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
    ? `Overhead view · drawn to the measurements you gave · ${areaW} ft x ${areaH} ft`
    // Kept short on purpose: the long version ran under the caption on the right. The
    // "nothing here is measured" warning has its own line lower down, in amber.
    : `Overhead view · SCHEMATIC — NOT TO SCALE`;
  A(`<text x="${ML}" y="70" fill="${toScale ? MUTE : AMBER}" font-size="14.5">${esc(sub)}</text>`);
  A(`<text x="${Math.round(W - MR)}" y="46" fill="${GREEN}" font-size="13" font-weight="700" text-anchor="end" letter-spacing="1.6">POZi FOREMAN</text>`);
  A(`<text x="${Math.round(W - MR)}" y="68" fill="${MUTE}" font-size="12" text-anchor="end">Verify on site before you cut or dig</text>`);

  // ── edges: the wall you are working against, the walk you must not block ──
  for (const e of (d.edges || []).slice(0, 4)) {
    const label = esc(String(e.label || "").slice(0, 30)).toUpperCase();
    const solid = String(e.style || "") === "wall";
    if (e.side === "top") {
      A(`<rect x="${Math.round(X(0) - 26)}" y="${MT - 34}" width="${Math.round(BWp + 52)}" height="26" fill="${solid ? `url(#${ID.hatch})` : SOLID}" stroke="${solid ? MUTE : LINE}" stroke-width="1.5"/>`);
      A(`<text x="${Math.round(X(0))}" y="${MT - 42}" fill="${MUTE}" font-size="11.5" letter-spacing="2.2">${label}</text>`);
    } else if (e.side === "bottom") {
      A(`<rect x="${Math.round(X(0) - 26)}" y="${Math.round(Y(areaH) + 10)}" width="${Math.round(BWp + 52)}" height="22" fill="${solid ? `url(#${ID.hatch})` : SOLID}" stroke="${solid ? MUTE : LINE}" stroke-width="1.5"/>`);
      A(`<text x="${Math.round(X(0))}" y="${Math.round(Y(areaH) + 25)}" fill="${MUTE}" font-size="11.5" letter-spacing="2.2">${label}</text>`);
    }
  }

  // ── the area itself, with a one-foot grid ──
  A(`<rect x="${Math.round(X(0))}" y="${Math.round(Y(0))}" width="${Math.round(BWp)}" height="${Math.round(BHp)}" fill="url(#${ID.grain})" stroke="${GREEN}" stroke-width="2.2" rx="3"/>`);
  if (S >= 14) {
    for (let ft = 1; ft < areaW; ft++)
      A(`<line x1="${Math.round(X(ft))}" y1="${Math.round(Y(0))}" x2="${Math.round(X(ft))}" y2="${Math.round(Y(areaH))}" stroke="${LINE}" stroke-width="1" opacity=".55"/>`);
    for (let ft = 1; ft < areaH; ft++)
      A(`<line x1="${Math.round(X(0))}" y1="${Math.round(Y(ft))}" x2="${Math.round(X(areaW))}" y2="${Math.round(Y(ft))}" stroke="${LINE}" stroke-width="1" opacity=".55"/>`);
  }

  // ── runs: a drip line, a conduit, a joist run. Something to follow, not decoration ──
  for (const r of (d.runs || []).slice(0, MAX_RUNS)) {
    const pts = (r.points || []).slice(0, 24)
      .map(p => `${Math.round(X(num(p[0], 0, areaW, 0)))},${Math.round(Y(num(p[1], 0, areaH, 0)))}`);
    if (pts.length < 2) continue;
    A(`<polyline points="${pts.join(" ")}" fill="none" stroke="${BLUE}" stroke-width="2" stroke-dasharray="9 6" opacity=".85"/>`);
    if (r.label) {
      const last = (r.points[r.points.length - 1] || [0, 0]);
      A(`<text x="${Math.round(X(num(last[0], 0, areaW, 0)) - 4)}" y="${Math.round(Y(num(last[1], 0, areaH, 0)) - 9)}" fill="${BLUE}" font-size="12" text-anchor="end">${esc(String(r.label).slice(0, 34))}</text>`);
    }
  }

  // ── fixtures on the wall: downspout, hose bib, the post you cannot move ──
  for (const f of (d.fixtures || []).slice(0, MAX_FIXTURES)) {
    const cx = X(num(f.x, 0, areaW, 0));
    A(`<rect x="${Math.round(cx - 7)}" y="${MT - 30}" width="14" height="18" fill="${BG}" stroke="${MUTE}" stroke-width="1.6"/>`);
    A(`<text x="${Math.round(cx)}" y="${MT - 36}" fill="${MUTE}" font-size="11" text-anchor="middle">${esc(String(f.label || "").slice(0, 22))}</text>`);
  }

  // ── the items ──
  for (const it of items) {
    const cx = X(num(it.x, 0, areaW, 0)), cy = Y(num(it.y, 0, areaH, 0));
    const color = ROLE_COLORS[num(it.color_role, 0, 5, 0) | 0];
    const code = esc(String(it.code || "?").slice(0, 3));
    if (String(it.shape || "circle") === "rect") {
      const w = num(it.w_ft, 0.1, areaW, 1) * S, h = num(it.h_ft, 0.1, areaH, 1) * S;
      A(`<rect x="${Math.round(cx - w / 2)}" y="${Math.round(cy - h / 2)}" width="${Math.round(w)}" height="${Math.round(h)}" fill="${color}" fill-opacity=".14" stroke="${color}" stroke-width="1.8" stroke-opacity=".75" rx="2"/>`);
    } else {
      const r = (num(it.size_ft, 0.2, Math.max(areaW, areaH), 2) / 2) * S;
      A(`<circle cx="${Math.round(cx)}" cy="${Math.round(cy)}" r="${Math.round(r)}" fill="${color}" fill-opacity=".14" stroke="${color}" stroke-width="1.8" stroke-opacity=".75"/>`);
    }
    // The crosshair is the centre of the hole or the post — the thing you actually mark.
    A(`<line x1="${Math.round(cx - 6)}" y1="${Math.round(cy)}" x2="${Math.round(cx + 6)}" y2="${Math.round(cy)}" stroke="${color}" stroke-width="2"/>`);
    A(`<line x1="${Math.round(cx)}" y1="${Math.round(cy - 6)}" x2="${Math.round(cx)}" y2="${Math.round(cy + 6)}" stroke="${color}" stroke-width="2"/>`);
    A(`<text x="${Math.round(cx)}" y="${Math.round(cy - 10)}" fill="${INK}" font-size="12.5" font-weight="700" text-anchor="middle">${code}</text>`);
  }

  // ── spacing callouts ──
  for (const dim of (d.dimensions || []).slice(0, MAX_DIMS)) {
    const a = dim.from || [0, 0], b = dim.to || [0, 0];
    const x1 = X(num(a[0], 0, areaW, 0)), x2 = X(num(b[0], 0, areaW, 0));
    const yy = Y(num(a[1], 0, areaH, 0)) - 34;
    A(`<line x1="${Math.round(x1)}" y1="${Math.round(yy)}" x2="${Math.round(x2)}" y2="${Math.round(yy)}" stroke="${MUTE}" stroke-width="1.3" marker-end="url(#${ID.ar})"/>`);
    A(`<line x1="${Math.round(x1)}" y1="${Math.round(yy - 5)}" x2="${Math.round(x1)}" y2="${Math.round(yy + 5)}" stroke="${MUTE}" stroke-width="1.3"/>`);
    A(`<line x1="${Math.round(x2)}" y1="${Math.round(yy - 5)}" x2="${Math.round(x2)}" y2="${Math.round(yy + 5)}" stroke="${MUTE}" stroke-width="1.3"/>`);
    A(`<text x="${Math.round((x1 + x2) / 2)}" y="${Math.round(yy - 7)}" fill="${MUTE}" font-size="12" text-anchor="middle">${esc(String(dim.text || "").slice(0, 20))}</text>`);
  }

  // ── overall width, and the scale bar when the drawing is honest about scale ──
  const yb = Y(areaH) + 52;
  A(`<line x1="${Math.round(X(0))}" y1="${Math.round(yb)}" x2="${Math.round(X(areaW))}" y2="${Math.round(yb)}" stroke="${MUTE}" stroke-width="1.3"/>`);
  for (const ex of [0, areaW])
    A(`<line x1="${Math.round(X(ex))}" y1="${Math.round(yb - 6)}" x2="${Math.round(X(ex))}" y2="${Math.round(yb + 6)}" stroke="${MUTE}" stroke-width="1.3"/>`);
  A(`<text x="${Math.round(X(areaW / 2))}" y="${Math.round(yb - 9)}" fill="${MUTE}" font-size="12.5" text-anchor="middle">${esc(toScale ? `${areaW} ft` : `about ${areaW} ft`)}</text>`);

  const sy = yb + 44;
  if (toScale) {
    A(`<text x="${ML}" y="${sy - 10}" fill="${MUTE}" font-size="11" letter-spacing="1.6">SCALE</text>`);
    for (let i = 0; i < 4; i++)
      A(`<rect x="${Math.round(ML + i * S)}" y="${Math.round(sy)}" width="${Math.round(S)}" height="9" fill="${i % 2 === 0 ? INK : BG}" stroke="${INK}" stroke-width="1"/>`);
    A(`<text x="${Math.round(ML + 4 * S + 8)}" y="${Math.round(sy + 9)}" fill="${MUTE}" font-size="12">4 ft</text>`);
  } else {
    A(`<text x="${ML}" y="${Math.round(sy + 6)}" fill="${AMBER}" font-size="12.5">No scale bar — nothing here is measured. Give Foreman the real dimensions and it will redraw this to scale.</text>`);
  }

  // ── the key, which is the part that gets worked from ──
  const ly = sy + 54;
  A(`<text x="${ML}" y="${Math.round(ly)}" fill="${INK}" font-size="14" font-weight="700">${esc(String(d.legend_title || "Key").slice(0, 70))}</text>`);
  legend.forEach((row, i) => {
    const yy = ly + 26 + i * 25;
    A(`<circle cx="${ML + 8}" cy="${Math.round(yy - 4)}" r="7" fill="${row.color}" fill-opacity=".18" stroke="${row.color}" stroke-width="1.6"/>`);
    A(`<text x="${ML + 8}" y="${Math.round(yy - 1)}" fill="${INK}" font-size="9" font-weight="700" text-anchor="middle">${row.code}</text>`);
    A(`<text x="${ML + 26}" y="${Math.round(yy)}" fill="${INK}" font-size="13.5">${row.name}</text>`);
    A(`<text x="${ML + 230}" y="${Math.round(yy)}" fill="${MUTE}" font-size="13">x${row.n}</text>`);
    A(`<text x="${ML + 276}" y="${Math.round(yy)}" fill="${MUTE}" font-size="13">${row.note}</text>`);
  });
  if (d.legend_note)
    A(`<text x="${ML}" y="${Math.round(ly + 26 + legend.length * 25 + 14)}" fill="${MUTE}" font-size="12.5">${esc(String(d.legend_note).slice(0, 110))}</text>`);

  A('</svg>');
  return o.join("\n");
}


// ═══════════════════════════════════════════════════════════════════════════════
// ASKING FOR THE FACTS
// ═══════════════════════════════════════════════════════════════════════════════

const DIAGRAM_PROMPT = `You are POZi Foreman, drawing a plan view for the person doing the work.

Return ONE JSON object and nothing else. No prose, no markdown fence, no explanation.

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
If they are NOT supplied, set to_scale false and choose a sensible area size so the
layout reads. Never invent a measurement and present it as real: the spacings between
items are still genuine trade spacings, but the outline is a sketch.

Add "dimensions" only for spacings that matter to the work, three or four at most.
Leave a key out rather than filling it with something you do not know.`;

function parseModelJson(text) {
  const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("The model did not return an object.");
  return JSON.parse(s.slice(a, b + 1));
}


// ── GENERATE ─────────────────────────────────────────────────────────────────
async function actionGenerate(user, payload) {
  const { url, key } = env();
  if (!process.env.ANTHROPIC_API_KEY) {
    return jsonResponse(500, { ok: false, error: "Missing ANTHROPIC_API_KEY environment variable." });
  }

  const projectId = String(payload.project_id || "").trim();
  if (!projectId) return jsonResponse(400, { ok: false, error: "No project given." });

  const owned = await rest(url, key,
    `buildr_projects?id=eq.${projectId}&user_id=eq.${user.id}&select=id,name,title&limit=1`,
    { headers: serviceHeaders(key) });
  if (!owned.length) return jsonResponse(403, { ok: false, error: "That project isn't yours." });

  // Daily cap, counted from the diagrams themselves so there is no second meter to keep
  // in step with anything.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const recent = await fetch(
    `${url}/rest/v1/buildr_project_diagrams?user_id=eq.${user.id}&created_at=gt.${since}&select=id`,
    { headers: serviceHeaders(key, { Prefer: "count=exact", Range: "0-0" }) });
  const used = parseInt(String(recent.headers.get("content-range") || "").split("/")[1], 10);
  if (Number.isFinite(used) && used >= DIAGRAMS_PER_DAY) {
    return jsonResponse(429, { ok: false, error: `That's ${DIAGRAMS_PER_DAY} diagrams today. Try again tomorrow.` });
  }

  // What the project knows: the Build Notes first, because they are the settled version
  // of the job, then the recent turns for anything decided since.
  // COLUMN NAMES COME FROM HOW THE SURFACES WRITE THIS TABLE, not from what the column
  // sounds like it should be called. The notes text is in `body`; `content` is the older
  // name both surfaces still fall back to when reading. Asking for a column called
  // `notes` is what broke the first real attempt at this feature.
  const notes = await rest(url, key,
    `buildr_project_notes?project_id=eq.${projectId}&select=title,body,content&order=created_at.desc&limit=1`,
    { headers: serviceHeaders(key) });
  const turns = await rest(url, key,
    `buildr_project_messages?project_id=eq.${projectId}&select=role,content&order=created_at.desc&limit=${MAX_TURNS}`,
    { headers: serviceHeaders(key) });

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
  const ask = [
    context,
    "",
    measurements
      ? `REAL MEASUREMENTS THE PERSON WENT AND TOOK — use these exactly and set to_scale true:\n${measurements}`
      : "NO MEASUREMENTS SUPPLIED. Set to_scale false and sketch it.",
    "",
    String(payload.request || "").trim().slice(0, 300) || "Draw the overhead plan view of this job.",
    "",
    "Return only the JSON object."
  ].join("\n");

  const upstream = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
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

  if (!upstream.ok) {
    const t = await upstream.text().catch(() => "");
    throw new Error(`anthropic → ${upstream.status} ${t.slice(0, 300)}`);
  }
  const out = await upstream.json();
  const text = (out.content || []).filter(c => c.type === "text").map(c => c.text).join("");

  let data;
  try { data = parseModelJson(text); }
  catch (e) {
    return jsonResponse(502, { ok: false, error: "Foreman couldn't lay that one out. Try again, or tell it more about the job first." });
  }

  // The person's own say-so wins over the model's: if measurements were supplied, the
  // drawing is to scale whatever the model claimed, and if they were not, it is not.
  data.to_scale = !!measurements;
  if (!(data.items || []).length) {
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
      kind: "plan",
      to_scale: data.to_scale,
      data,
      svg,
      measurements: measurements || null
    })
  });

  return jsonResponse(200, {
    ok: true,
    id: rows[0] && rows[0].id,
    title,
    to_scale: data.to_scale,
    items: (data.items || []).length,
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


exports.handler = async (event) => {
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
    if (action === "generate") return await actionGenerate(user, payload);
    if (action === "list")     return await actionList(user, payload);
    return jsonResponse(400, { ok: false, error: "Unknown action." });
  } catch (e) {
    console.error(`buildr-diagram ${action} failed:`, e && e.message ? e.message : e);
    return jsonResponse(500, { ok: false, error: "Something went wrong drawing that. Try again in a moment." });
  }
};

// Exported for the test harness; Netlify only ever calls exports.handler.
exports._renderSvg = renderSvg;
