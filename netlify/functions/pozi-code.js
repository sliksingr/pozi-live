/* pozi-code.js — code minimums that depend on WHERE the job is.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS FOR, AND WHAT IT MUST NEVER BECOME
 *
 * A lookup with a dated source, the same shape as the span table. It answers one
 * narrow question per entry, from published code, and says where the figure came
 * from so a person can check it.
 *
 * It is NOT a building-code oracle, and the model must never be asked to recall a
 * code figure from memory. A model will sound entirely confident about a county
 * amendment it has no way to know, and somebody will build to it. A number you can
 * read, date and argue with is honest. A number recalled is not.
 *
 * WHAT IS DELIBERATELY ABSENT, AND WHY
 *
 *   FROST DEPTH.  This is the figure a location lookup is most tempting for, and
 *   the one it gets most dangerously wrong. Frost depth tracks elevation and local
 *   ground conditions, not state lines: within California it runs from nothing on
 *   the coast to well over a foot in the Sierra foothills and deeper in the
 *   mountains. A state-level answer would hand somebody a footing that heaves, with
 *   a drawing that looks authoritative. Footing depth stays a conversation item and
 *   is never guessed — which is the rule the generator already follows.
 *
 *   SNOW AND SEISMIC LOADS.  Same reason, more so.
 *
 *   LOCAL AMENDMENTS.  Cities and counties amend state code, in their thousands.
 *   Nothing here can be authoritative at that level, which is why every answer
 *   carries `verify` rather than pretending to settle it.
 * ─────────────────────────────────────────────────────────────────────────────
 */
"use strict";

/* ── guard height ────────────────────────────────────────────────────────────
   A guard is required once a walking surface is more than 30in above what is
   below it, measured within 36in horizontally of the open edge.

   The model residential code says 36in, and nearly every state that adopts it
   keeps that number. California amends it to 42in — and 36in is the commonest way
   a California deck fails inspection, so the exception matters more than the rule.

   verified 2026-12-31
     IRC / model code      R312.1.2      36in   (R321.1.2 in the 2024-25 renumber)
     California CRC        R312.1.2      42in   (R321.1.2 in the 2025 CRC)
   Add a state here only with a section number and the date it was checked. An
   entry without those is somebody's recollection wearing a table's clothes. */
const GUARD = {
  _default: { min_in: 36, basis: "IRC R312.1.2", note: "the model residential code" },
  CA:       { min_in: 42, basis: "CRC R312.1.2 (R321.1.2 in the 2025 code)",
              note: "California amends the model code upward" }
};

/* Required at all above this height. Same in both codes. */
const GUARD_REQUIRED_ABOVE_IN = 30;

/* ── ZIP to state ────────────────────────────────────────────────────────────
   By leading-three ranges, which is how ZIPs are allocated. Good enough to pick a
   state's code; not a geocoder, and not used for anything finer. A ZIP that falls
   in no range returns null, and null means "say both figures and ask", which is
   exactly what the code did before any of this existed. */
const ZIP3 = [
  [[5,5],"NY"],[[6,9],"PR"],[[10,27],"MA"],[[28,29],"RI"],[[30,38],"NH"],
  [[39,49],"ME"],[[50,59],"VT"],[[60,69],"CT"],[[70,89],"NJ"],[[100,149],"NY"],
  [[150,196],"PA"],[[197,199],"DE"],[[200,205],"DC"],[[206,219],"MD"],
  [[220,246],"VA"],[[247,268],"WV"],[[270,289],"NC"],[[290,299],"SC"],
  [[300,319],"GA"],[[320,349],"FL"],[[350,369],"AL"],[[370,385],"TN"],
  [[386,397],"MS"],[[398,399],"GA"],[[400,427],"KY"],[[430,459],"OH"],
  [[460,479],"IN"],[[480,499],"MI"],[[500,528],"IA"],[[530,549],"WI"],
  [[550,567],"MN"],[[570,577],"SD"],[[580,588],"ND"],[[590,599],"MT"],
  [[600,629],"IL"],[[630,658],"MO"],[[660,679],"KS"],[[680,693],"NE"],
  [[700,714],"LA"],[[716,729],"AR"],[[730,749],"OK"],[[750,799],"TX"],
  [[800,816],"CO"],[[820,831],"WY"],[[832,838],"ID"],[[840,847],"UT"],
  [[850,865],"AZ"],[[870,884],"NM"],[[889,898],"NV"],[[900,961],"CA"],
  [[967,968],"HI"],[[970,979],"OR"],[[980,994],"WA"],[[995,999],"AK"]
];

function stateFromZip(zip) {
  const digits = String(zip == null ? "" : zip).replace(/\D/g, "");
  if (digits.length < 5) return null;
  const p = Number(digits.slice(0, 3));
  if (!Number.isFinite(p)) return null;
  for (const [[lo, hi], st] of ZIP3) if (p >= lo && p <= hi) return st;
  return null;
}

/* The guard rule for a place. Pass a ZIP, a two-letter state, or nothing.
   With nothing, `state` comes back null and `both` is true: the caller should name
   both figures and ask, rather than pick one. */
function guardRule(where) {
  const raw = String(where == null ? "" : where).trim().toUpperCase();
  const state = /^[A-Z]{2}$/.test(raw) ? raw : stateFromZip(raw);
  const known = state && GUARD[state] ? GUARD[state] : null;
  return {
    state: state || null,
    known: !!known,
    /* TWO NUMBERS, NOT ONE, AND THEY DIFFER ONLY WHERE WE CANNOT PLACE THE JOB.
       `min_in` is what can be ASSERTED — the figure a guard is judged against. With
       no location that is 36, because claiming California's 42 applies to someone in
       Ohio would be inventing a rule.
       `default_in` is what to DRAW when nobody said a height. With no location that
       is 42, because an unasked-for number should fail safe, and too tall is a
       preference while too short is a tear-out.
       Collapsing them into one value gets one of the two wrong whichever you pick. */
    min_in: known ? known.min_in : GUARD._default.min_in,
    /* A state we placed but have no entry for follows the model code — that is the
       documented assumption of this table, since California is the only state
       confirmed to amend the figure. Only an UNPLACED job falls back to 42. */
    default_in: state ? (known ? known.min_in : GUARD._default.min_in) : 42,
    basis: known ? known.basis : GUARD._default.basis,
    note: known ? known.note : GUARD._default.note,
    /* True when we could not place the job, or placed it somewhere that simply
       follows the model code. The caller still mentions California, because a
       person's ZIP is where they are, not necessarily where the deck is. */
    both: !state,
    required_above_in: GUARD_REQUIRED_ABOVE_IN,
    verify: "Local amendments sit on top of state code — confirm with your building department."
  };
}

module.exports = {
  guardRule,
  stateFromZip,
  GUARD_REQUIRED_ABOVE_IN,
  VERIFIED: "Guard heights verified 2026-12-31 against IRC R312.1.2 and CRC R312.1.2."
};
