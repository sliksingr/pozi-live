// netlify/functions/copy-project.js
// SEND A COPY OF A PROJECT TO SOMEONE ELSE.
//
// WHAT THIS DOES
// Three actions behind one endpoint, chosen by the "action" field:
//   create  — the owner mints a handoff link for one of their projects
//   claim   — the recipient opens the link and gets their own full copy
//   revoke  — the owner turns the link off
//   status  — the owner asks where their projects have been sent, for the whole list at
//             once rather than one request a card
//
// A CLAIM IS A COPY, NOT A SHARE. Everything is duplicated into the recipient's own
// account under their own user_id: the project row, the Foreman conversation, Build
// Notes, the item list and its items, saved searches, and the photo FILES themselves.
// After that the two projects are strangers — neither can change the other. That is the
// whole reason this works without a membership table or a single RLS change: every row
// in the copy is owned the ordinary way, so the policies already in place say the right
// thing about it.
//
// WHY THE BROWSER CANNOT DO THIS ITSELF
// A recipient has no right to read the sender's rows — nor should they. Only the service
// role can read one person's project and write it into another person's account, and the
// service role key can never go near a browser. So the whole operation happens here.
//
// WHY COLUMNS ARE NOT LISTED ANYWHERE IN THIS FILE
// Every table is read with select=* and copied with the identifying columns overridden
// (id, project_id, user_id, and the item-list foreign key). Listing columns by hand means
// that the day someone adds a column to buildr_project_notes, copies silently start
// losing it with nothing to notice. Copying everything-except is the version that stays
// correct on its own.
//
// Required Netlify env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//
// Run project-handoffs-table.sql in Supabase before deploying this.

const PHOTO_BUCKET = "project-photos";

// Netlify's free tier kills a function at 10 seconds. Copying photo files is the only
// part of this that scales with project size, so it gets a wall-clock budget rather than
// a fixed count: copy until the budget is spent, then stop and report honestly how many
// made it. A project arriving with most of its photos beats a function that times out
// and leaves the recipient with nothing at all.
const TIME_BUDGET_MS = 6500;
const PHOTO_BATCH = 6;        // copied in parallel; storage copies are server-side and fast

// Mirrors TEST_UNLIMITED_EMAILS on both surfaces and FOREMAN_TEST_UNLIMITED_EMAILS in
// buildr-chat-stream.mjs. Keep all four in step.
const TEST_UNLIMITED_EMAILS = ["info@pozi.live"];

// Mirrors PROJECT_LIMITS on both surfaces. 0 means no cap.
const PROJECT_LIMITS = { guest: 0, free: 3, consumer: 15, pro: 0 };

// Child tables, in the order they must be written. Item-list ITEMS come after item
// LISTS because they carry the new list's id. Everything else only needs project_id.
//   table            the table name
//   remapListId      true when the row carries item_list_id and it must be remapped
const CHILD_TABLES = [
  { table: "buildr_project_messages",        remapListId: false },
  { table: "buildr_project_notes",           remapListId: false },
  { table: "buildr_project_searches",        remapListId: false },
  { table: "buildr_project_item_lists",      remapListId: false },
  { table: "buildr_project_item_list_items", remapListId: true  },
  // Diagrams travel with the job. They carry both the drawing and the facts it was drawn
  // from, so the recipient can redraw one with their own measurements rather than being
  // handed a dead picture. Added after the fact: this table did not exist when the copy
  // was first written, so for a while a copied project arrived with everything except
  // its drawings.
  { table: "buildr_project_diagrams",        remapListId: false }
];

// Deliberately NOT copied: buildr_project_shares. A client link you handed to a
// homeowner is yours, not something the next person inherits along with the job.
// Photos are handled separately because the files have to move, not just the rows.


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

// 32 hex characters from Node's CSPRNG. Minted HERE and never accepted from the client:
// the token is the only thing between a stranger and somebody's entire project, so the
// server decides what it is.
function makeToken() {
  return require("crypto").randomBytes(16).toString("hex");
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

/* WHO SENT IT, for the label on the copy.
   A received project used to land carrying the sender's project name and nothing else,
   so it was indistinguishable from one you made yourself. POZi stores no display name
   for anybody — buildr_profiles has no name column — so the only identity a sender has
   is their email address, which lives in auth.users and is not reachable through
   PostgREST. The Admin API is, with the service role key.

   This must never be the reason a claim fails. Somebody's whole project is being handed
   over; a cosmetic lookup is not allowed to stand in the way of it, so every failure
   path here returns null and the copy is labelled "(shared)" without a name. */
async function senderLabel(url, key, userId) {
  try {
    const res = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` }
    });
    if (!res.ok) return null;
    const who = await res.json().catch(() => null);
    const local = String((who && who.email) || "").split("@")[0].trim();
    if (!local) return null;
    return local.charAt(0).toUpperCase() + local.slice(1, 24);
  } catch (_) {
    return null;
  }
}

/* WHERE HAVE MY PROJECTS GONE.
   Answers for the whole list in one request. The obvious shape — ask per project while
   painting the cards — is a request a card, which on a list of twenty is twenty round
   trips to render something nobody asked a question about.

   People, not claims: claim_count counts openings, and one person opening a link three
   times is still one person who has the project. The claims table records claimed_by, so
   distinct recipients is a question with a real answer; "sent to 3 people" had better
   mean three people.

   A revoked or expired link still counts its past claims — the copies it produced are
   out there and turning the link off does not recall them — but it no longer counts as
   a live link. Those are two different facts and the caller gets both. */
async function actionStatus(user) {
  const { url, key } = env();
  const handoffs = await rest(url, key,
    `buildr_project_handoffs?user_id=eq.${user.id}` +
    `&select=id,project_id,claim_count,revoked,expires_at`,
    { headers: serviceHeaders(key) });

  const out = {}, projectOf = {}, now = Date.now();
  for (const h of handoffs) {
    projectOf[h.id] = h.project_id;
    const entry = out[h.project_id] || (out[h.project_id] = { people: 0, live: 0 });
    const dead = h.revoked || (h.expires_at && new Date(h.expires_at).getTime() <= now);
    if (!dead) entry.live += 1;
  }

  const ids = handoffs.map(h => h.id);
  if (ids.length) {
    const claims = await rest(url, key,
      `buildr_project_handoff_claims?handoff_id=in.(${ids.join(",")})&select=handoff_id,claimed_by`,
      { headers: serviceHeaders(key) });
    const seen = new Set();
    for (const c of claims) {
      const pid = projectOf[c.handoff_id];
      if (!pid) continue;                       // a claim whose handoff is gone
      const once = `${pid}|${c.claimed_by}`;
      if (seen.has(once)) continue;             // same person, same project, counted once
      seen.add(once);
      out[pid].people += 1;
    }
  }

  return jsonResponse(200, { ok: true, projects: out });
}

// WHO IS CALLING. The browser sends its own Supabase access token; this exchanges it for
// the user it belongs to. A forged or expired token simply fails here, which is the only
// identity check this function trusts — never a user id sent in the body.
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

async function planFor(user) {
  if (TEST_UNLIMITED_EMAILS.indexOf(user.email) !== -1) return "unlimited";
  const { url, key } = env();
  const rows = await rest(url, key,
    `buildr_profiles?id=eq.${user.id}&select=plan&limit=1`, { headers: serviceHeaders(key) });
  const plan = rows[0] && rows[0].plan ? String(rows[0].plan).toLowerCase() : "free";
  return plan;
}

async function projectCountFor(userId) {
  const { url, key } = env();
  const res = await fetch(`${url}/rest/v1/buildr_projects?user_id=eq.${userId}&select=id`, {
    headers: serviceHeaders(key, { Prefer: "count=exact", Range: "0-0" })
  });
  // PostgREST reports the total in Content-Range as "0-0/37". The rows themselves are
  // not wanted — only how many there are.
  const range = res.headers.get("content-range") || "";
  const total = parseInt(String(range).split("/")[1], 10);
  return Number.isFinite(total) ? total : 0;
}


// ─── CREATE ──────────────────────────────────────────────────────────────────
async function actionCreate(user, payload) {
  const { url, key } = env();
  const projectId = String(payload.project_id || "").trim();
  if (!projectId) return jsonResponse(400, { ok: false, error: "No project given." });

  // OWNERSHIP IS CHECKED AGAINST THE DATABASE, not against anything the browser said.
  // Otherwise anyone who learned a project id could mint a link to a stranger's job.
  const owned = await rest(url, key,
    `buildr_projects?id=eq.${projectId}&user_id=eq.${user.id}&select=id,name,title&limit=1`,
    { headers: serviceHeaders(key) });
  if (!owned.length) {
    return jsonResponse(403, { ok: false, error: "That project isn't yours to send." });
  }

  // Reuse a live link for the same project rather than piling up tokens, the same way
  // the client-share sheet does. Sending twice should hand over the same link.
  const live = await rest(url, key,
    `buildr_project_handoffs?project_id=eq.${projectId}&user_id=eq.${user.id}` +
    `&revoked=is.false&select=token,expires_at&order=created_at.desc&limit=1`,
    { headers: serviceHeaders(key) });
  const existing = live[0];
  if (existing && (!existing.expires_at || new Date(existing.expires_at) > new Date())) {
    return jsonResponse(200, { ok: true, token: existing.token, reused: true });
  }

  const token = makeToken();
  const expires = payload.expires
    ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    : null;

  await rest(url, key, "buildr_project_handoffs", {
    method: "POST",
    headers: serviceHeaders(key, { Prefer: "return=minimal" }),
    body: JSON.stringify({
      token,
      project_id: projectId,
      user_id: user.id,
      project_name: owned[0].name || owned[0].title || null,
      expires_at: expires
    })
  });

  return jsonResponse(200, { ok: true, token, reused: false });
}


// ─── REVOKE ──────────────────────────────────────────────────────────────────
async function actionRevoke(user, payload) {
  const { url, key } = env();
  const token = String(payload.token || "").trim();
  if (!token) return jsonResponse(400, { ok: false, error: "No link given." });

  // Scoped to user_id as well as token, so one person cannot turn off another's link.
  const updated = await rest(url, key,
    `buildr_project_handoffs?token=eq.${encodeURIComponent(token)}&user_id=eq.${user.id}`, {
      method: "PATCH",
      headers: serviceHeaders(key, { Prefer: "return=representation" }),
      body: JSON.stringify({ revoked: true })
    });
  if (!updated.length) return jsonResponse(404, { ok: false, error: "That link isn't yours." });
  return jsonResponse(200, { ok: true });
}


// ─── CLAIM ───────────────────────────────────────────────────────────────────
async function actionClaim(user, payload) {
  const { url, key } = env();
  const started = Date.now();
  const token = String(payload.token || "").trim();
  if (!token) return jsonResponse(400, { ok: false, error: "No link given." });

  const found = await rest(url, key,
    `buildr_project_handoffs?token=eq.${encodeURIComponent(token)}&select=*&limit=1`,
    { headers: serviceHeaders(key) });
  const handoff = found[0];

  // One message for "no such link", "turned off" and "expired" on purpose. A stranger
  // guessing tokens should not be able to tell a wrong guess from a revoked real one.
  const dead = !handoff || handoff.revoked ||
    (handoff.expires_at && new Date(handoff.expires_at) <= new Date());
  if (dead) {
    return jsonResponse(404, { ok: false, error: "This link isn't active any more. Ask for a new one." });
  }

  // Claiming your own link is ALLOWED. It is the first thing anyone does when testing a
  // feature like this, and refusing it would mean you could never try your own link
  // without a second account. It simply gives you a duplicate of your own project.

  // The recipient's plan decides whether they have room. A gift still counts against the
  // cap — otherwise a link is a way around the project limit.
  const plan = await planFor(user);
  const cap = plan === "unlimited" ? 0 : (PROJECT_LIMITS[plan] != null ? PROJECT_LIMITS[plan] : PROJECT_LIMITS.free);
  if (cap > 0) {
    const have = await projectCountFor(user.id);
    if (have >= cap) {
      return jsonResponse(409, {
        ok: false,
        error: `You've saved ${cap} projects on your plan. Delete one to make room for this, or upgrade for more.`
      });
    }
  }

  const src = await rest(url, key,
    `buildr_projects?id=eq.${handoff.project_id}&select=*&limit=1`,
    { headers: serviceHeaders(key) });
  if (!src.length) {
    return jsonResponse(404, { ok: false, error: "That project no longer exists." });
  }

  /* HOW THE COPY IS NAMED.
     The copy says where it came from, in the name itself rather than as a badge beside
     it. A badge has to be rendered somewhere, and then somewhere else, and is missing
     from wherever nobody thought of; the name travels everywhere the project does — the
     list, the header, the hamburger, a share link — for free. The recipient can rename
     it, which is the right way to say "this is mine now".

     A second copy from the same link — what happens when the sender sends again because
     the first one got into a mess — lands beside the first rather than replacing it, so
     the count goes inside the same brackets: "(shared by Corey, copy 2)".

     An already-shared project being passed on a second time would otherwise accumulate
     brackets: "Pump house (shared by Dave) (shared by Corey)". The trailing marker is
     stripped first, so a forwarded project reads as shared by whoever forwarded it. */
  const priorForThisPerson = await rest(url, key,
    `buildr_project_handoff_claims?handoff_id=eq.${handoff.id}&claimed_by=eq.${user.id}&select=id`,
    { headers: serviceHeaders(key) });
  const rawName = src[0].name || src[0].title || "Shared project";
  const baseName = rawName.replace(/\s*\(shared[^)]*\)\s*$/i, "").trim() || rawName;
  const from = await senderLabel(url, key, handoff.user_id);
  const nth = priorForThisPerson.length ? `, copy ${priorForThisPerson.length + 1}` : "";
  const copyName = `${baseName} (${from ? `shared by ${from}` : "shared"}${nth})`;

  // THE PROJECT ROW. Everything the source had, with identity and timestamps reset. The
  // copy is a new project that happens to start life full, not a clone pretending to be
  // as old as the original.
  const newProjectRow = Object.assign({}, src[0]);
  delete newProjectRow.id;
  newProjectRow.user_id = user.id;
  newProjectRow.name = copyName;
  if ("title" in newProjectRow && newProjectRow.title) newProjectRow.title = copyName;
  newProjectRow.created_at = new Date().toISOString();
  newProjectRow.updated_at = new Date().toISOString();

  const made = await rest(url, key, "buildr_projects", {
    method: "POST",
    headers: serviceHeaders(key, { Prefer: "return=representation" }),
    body: JSON.stringify(newProjectRow)
  });
  if (!made.length) throw new Error("The project row came back empty.");
  const newProjectId = made[0].id;

  const counts = {};
  const listIdMap = {};   // old item_list_id → new item_list_id

  for (const spec of CHILD_TABLES) {
    const rows = await rest(url, key,
      `${spec.table}?project_id=eq.${handoff.project_id}&select=*`,
      { headers: serviceHeaders(key) });
    if (!rows.length) { counts[spec.table] = 0; continue; }

    const payloadRows = rows.map(function (row) {
      const copy = Object.assign({}, row);
      const oldId = copy.id;
      delete copy.id;
      copy.project_id = newProjectId;
      if ("user_id" in copy) copy.user_id = user.id;
      if (spec.remapListId && copy.item_list_id) {
        copy.item_list_id = listIdMap[copy.item_list_id] || copy.item_list_id;
      }
      copy.__oldId = oldId;
      return copy;
    });

    // __oldId is only carried so the item lists can be mapped; it is never sent.
    const toInsert = payloadRows.map(function (r) { const c = Object.assign({}, r); delete c.__oldId; return c; });

    const inserted = await rest(url, key, spec.table, {
      method: "POST",
      headers: serviceHeaders(key, { Prefer: "return=representation" }),
      body: JSON.stringify(toInsert)
    });
    counts[spec.table] = inserted.length;

    // PostgREST returns inserted rows in the order they were sent, which is what lets
    // the old list id be paired with the new one for the items that follow.
    if (spec.table === "buildr_project_item_lists") {
      inserted.forEach(function (row, i) {
        if (payloadRows[i] && payloadRows[i].__oldId) listIdMap[payloadRows[i].__oldId] = row.id;
      });
    }
  }

  // ─── PHOTOS ───────────────────────────────────────────────────────────────
  // The FILES are copied, not referenced. A row pointing back at the sender's storage
  // path would break the day the sender deletes their project — and on most Supabase
  // setups it would never have been readable by the recipient in the first place,
  // because storage policies fence the bucket by the first folder in the path, which is
  // the uploader's user id.
  //
  // Each row is only written AFTER its file lands. A photo row whose file is missing
  // renders as a broken tile, which is worse than the photo simply not being there.
  const photoRows = await rest(url, key,
    `buildr_project_photos?project_id=eq.${handoff.project_id}&select=*&order=created_at.asc`,
    { headers: serviceHeaders(key) });

  let photosCopied = 0;
  let photosSkipped = 0;
  let ranOutOfTime = false;

  for (let i = 0; i < photoRows.length; i += PHOTO_BATCH) {
    if (Date.now() - started > TIME_BUDGET_MS) {
      ranOutOfTime = true;
      photosSkipped += photoRows.length - i;
      break;
    }
    const batch = photoRows.slice(i, i + PHOTO_BATCH);
    const results = await Promise.all(batch.map(async function (row) {
      const sourceKey = row.storage_path;
      if (!sourceKey) return null;
      const base = String(sourceKey).split("/").pop();
      const destinationKey = `${user.id}/${newProjectId}/${base}`;
      const res = await fetch(`${url}/storage/v1/object/copy`, {
        method: "POST",
        headers: serviceHeaders(key),
        body: JSON.stringify({ bucketId: PHOTO_BUCKET, sourceKey, destinationKey })
      });
      if (!res.ok) {
        console.warn("photo copy failed:", sourceKey, res.status, await res.text().catch(() => ""));
        return null;
      }
      const copy = Object.assign({}, row);
      delete copy.id;
      copy.project_id = newProjectId;
      copy.user_id = user.id;
      copy.storage_path = destinationKey;
      return copy;
    }));

    const landed = results.filter(Boolean);
    photosSkipped += batch.length - landed.length;
    if (!landed.length) continue;

    try {
      await rest(url, key, "buildr_project_photos", {
        method: "POST",
        headers: serviceHeaders(key, { Prefer: "return=minimal" }),
        body: JSON.stringify(landed)
      });
      photosCopied += landed.length;
    } catch (e) {
      console.warn("photo rows insert failed:", e && e.message);
      photosSkipped += landed.length;
    }
  }

  // ─── RECORD THE CLAIM ─────────────────────────────────────────────────────
  // Logged, never thrown. The copy already exists in their account; failing the response
  // over a bookkeeping row would tell them it did not work and invite a second claim.
  try {
    await rest(url, key, "buildr_project_handoff_claims", {
      method: "POST",
      headers: serviceHeaders(key, { Prefer: "return=minimal" }),
      body: JSON.stringify({
        handoff_id: handoff.id,
        token: handoff.token,
        claimed_by: user.id,
        new_project_id: newProjectId,
        photos_copied: photosCopied,
        messages_copied: counts["buildr_project_messages"] || 0
      })
    });
    await rest(url, key, `buildr_project_handoffs?id=eq.${handoff.id}`, {
      method: "PATCH",
      headers: serviceHeaders(key, { Prefer: "return=minimal" }),
      body: JSON.stringify({
        claim_count: (handoff.claim_count || 0) + 1,
        last_claim_at: new Date().toISOString()
      })
    });
  } catch (e) {
    console.warn("claim bookkeeping failed:", e && e.message);
  }

  return jsonResponse(200, {
    ok: true,
    project_id: newProjectId,
    name: copyName,
    messages: counts["buildr_project_messages"] || 0,
    notes: counts["buildr_project_notes"] || 0,
    searches: counts["buildr_project_searches"] || 0,
    item_lists: counts["buildr_project_item_lists"] || 0,
    items: counts["buildr_project_item_list_items"] || 0,
    diagrams: counts["buildr_project_diagrams"] || 0,
    photos: photosCopied,
    photos_skipped: photosSkipped,
    partial: ranOutOfTime
  });
}


exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return jsonResponse(200, { ok: true });
  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed. Use POST." });
  }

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

  const action = String(payload.action || "").trim().toLowerCase();

  try {
    if (action === "status") return await actionStatus(user);
    if (action === "create") return await actionCreate(user, payload);
    if (action === "revoke") return await actionRevoke(user, payload);
    if (action === "claim")  return await actionClaim(user, payload);
    return jsonResponse(400, { ok: false, error: "Unknown action." });
  } catch (e) {
    console.error(`copy-project ${action} failed:`, e && e.message ? e.message : e);
    return jsonResponse(500, { ok: false, error: "Something went wrong with that copy. Try again in a moment." });
  }
};
