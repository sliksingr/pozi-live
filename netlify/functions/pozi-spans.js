/* pozi-spans.js — prescriptive deck span lookups.
 *
 * WHY THIS EXISTS
 * A language model will tell you a 2x8 at 16in o.c. is fine, in the same
 * confident sentence whether the span is 6ft or 14ft. It is reading a pattern,
 * not a table. Span is not a judgement: it is a published number, and getting
 * it wrong on a deck five feet in the air is how people get hurt.
 *
 * So the conversation GATHERS the inputs -- size, spacing, species, span --
 * and this file DECIDES, from the table, and names its source so a building
 * inspector can check it.
 *
 * SOURCE
 * 2021 IRC Table R507.6, published in identical form as Table 2 of the
 * American Wood Council's DCA 6, Prescriptive Residential Wood Deck
 * Construction Guide. No. 2 grade, 40 psf live + 10 psf dead, wet service,
 * L/360 deflection.
 *
 * ── VERIFY BEFORE YOU RELY ON THIS ───────────────────────────────────────
 * These figures were gathered from several published reproductions of the
 * table, not from the AWC document itself. Southern Pine agreed across every
 * source checked. The DF-L / Hem-Fir / SPF group did NOT: one source gives a
 * 2x8 at 16in o.c. as 11'-1" (the DCA 6 grouping) and another gives SPF alone
 * as 10'-7". Until the AWC PDF is checked, that group is marked unverified and
 * the shorter figure is used where they differ.
 *
 * Gaps are left EMPTY on purpose. An unknown combination returns null, and the
 * caller must say it does not know. It must never interpolate, estimate, or
 * fall back to a neighbouring cell.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * NOT IN HERE YET: beam spans (IRC R507.5), post sizing, footing sizing,
 * ledger fastening. Each needs the same treatment and the same verification.
 *
 * This is PRESCRIPTIVE. It covers ordinary residential decks inside the
 * table's assumptions. Outside them -- unusual loads, long spans, hot tubs,
 * snow country, anything the table does not cover -- the answer is an
 * engineer, not an extrapolation.
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PoziSpans = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SOURCE = "2021 IRC Table R507.6 / AWC DCA 6 Table 2";
  var ASSUMPTIONS = "No. 2 grade, 40 psf live + 10 psf dead, wet service, L/360";

  /* Species groups as the table groups them. The table does NOT give a figure
     per species -- it gives one per group, and that is how it must be read. */
  var SPECIES = {
    southern_pine: { label: "Southern Pine", verified: true },
    df_hf_spf:     { label: "Douglas Fir-Larch / Hem-Fir / SPF", verified: false },
    redwood_cedar: { label: "Redwood / Western Cedars", verified: false }
  };

  /* span[group][size][spacing_in] = [feet, inches] -- maximum CLEAR span
     between faces of supports, not counting overhang.
     null, or an absent key, means "not established here". */
  var JOIST_SPAN = {
    southern_pine: {
      "2x6":  { 12: [9, 11], 16: [9, 0],   24: [7, 7] },
      "2x8":  { 12: [13, 1], 16: [11, 10], 24: [9, 8] },
      "2x10": { 12: [16, 2], 16: [14, 0],  24: [11, 5] },
      "2x12": { 12: [18, 0], 16: [16, 6],  24: [13, 6] }
    },
    df_hf_spf: {
      "2x6":  { 12: [9, 6],  16: [8, 4],   24: [6, 10] },
      "2x8":  { 12: [12, 6], 16: [10, 7],  24: [9, 1] },
      // 2x10: only the 16in figure is corroborated (13'-7"); 12 and 24 unknown.
      "2x10": { 16: [13, 0] },
      "2x12": {}
    },
    redwood_cedar: {
      // 2x8 and 2x10 at 16in are corroborated; the rest of the group is not.
      "2x8":  { 16: [10, 7] },
      "2x10": { 16: [13, 0] }
    }
  };

  /* Maximum cantilever past the support, from the same table. The governing
     figure is the LESSER of this and one quarter of the actual span. */
  var OVERHANG = {
    southern_pine: { "2x8": [2, 0], "2x10": [3, 5] }
  };

  var SPACINGS = [12, 16, 24];

  function toFeet(pair) { return pair ? pair[0] + pair[1] / 12 : null; }
  function fmt(pair) { return pair ? pair[0] + "'-" + pair[1] + '"' : ""; }

  function normSize(size) {
    return String(size || "").toLowerCase().replace(/[×✕]/g, "x").replace(/\s+/g, "");
  }

  function normSpecies(s) {
    var n = String(s || "").toLowerCase();
    if (/southern|^sp$|yellow pine|syp/.test(n)) return "southern_pine";
    if (/redwood|cedar|ponderosa|red pine/.test(n)) return "redwood_cedar";
    if (/douglas|df|hem|spf|spruce|fir/.test(n)) return "df_hf_spf";
    return null;
  }

  /* The headline call.
     Returns null when the combination is not in the table -- the caller must
     then say it does not know, and must not substitute a nearby value. */
  function joist(opts) {
    opts = opts || {};
    var group = normSpecies(opts.species);
    var size = normSize(opts.size);
    var spacing = Number(opts.spacing_in);

    if (!group || !JOIST_SPAN[group]) return null;
    if (SPACINGS.indexOf(spacing) === -1) return null;

    var row = JOIST_SPAN[group][size];
    if (!row) return null;
    var cell = row[spacing];
    if (!cell) return null;

    var maxFt = toFeet(cell);
    var over = (OVERHANG[group] || {})[size] || null;

    var out = {
      species_group: SPECIES[group].label,
      size: size,
      spacing_in: spacing,
      max_span_ft: Math.round(maxFt * 100) / 100,
      max_span_text: fmt(cell),
      max_overhang_ft: over ? Math.round(toFeet(over) * 100) / 100 : null,
      max_overhang_text: over ? fmt(over) : "",
      source: SOURCE,
      assumptions: ASSUMPTIONS,
      verified: SPECIES[group].verified
    };

    // If an actual span was supplied, say plainly whether it passes.
    var actual = Number(opts.span_ft);
    if (isFinite(actual) && actual > 0) {
      out.actual_span_ft = actual;
      out.passes = actual <= maxFt;
      out.margin_ft = Math.round((maxFt - actual) * 100) / 100;
      out.note = out.passes
        ? size + " at " + spacing + 'in o.c. — ' + fmtFt(actual) + " span, within the " +
          out.max_span_text + " allowed (" + SOURCE + ")"
        : size + " at " + spacing + "in o.c. will NOT span " + fmtFt(actual) +
          " — the table allows " + out.max_span_text + " (" + SOURCE + ")";
      // Cantilever is the lesser of the table figure and a quarter of the span.
      if (over) {
        var quarter = actual / 4;
        out.allowed_overhang_ft = Math.round(Math.min(toFeet(over), quarter) * 100) / 100;
      }
    }
    return out;
  }

  function fmtFt(ft) {
    var f = Math.floor(ft), i = Math.round((ft - f) * 12);
    if (i === 12) { f += 1; i = 0; }
    return f + "'-" + i + '"';
  }

  /* Smallest member that carries a given span. Returns null if nothing in the
     table reaches it -- which is a real answer, not a failure. */
  function smallestFor(opts) {
    opts = opts || {};
    var group = normSpecies(opts.species);
    if (!group || !JOIST_SPAN[group]) return null;
    var order = ["2x6", "2x8", "2x10", "2x12"];
    for (var i = 0; i < order.length; i++) {
      var r = joist({ species: opts.species, size: order[i],
                      spacing_in: opts.spacing_in, span_ft: opts.span_ft });
      if (r && r.passes) return r;
    }
    return null;
  }

  function coverage() {
    var have = 0, holes = [];
    for (var g in JOIST_SPAN) {
      for (var s in JOIST_SPAN[g]) {
        for (var i = 0; i < SPACINGS.length; i++) {
          if (JOIST_SPAN[g][s][SPACINGS[i]]) have++;
          else holes.push(g + " " + s + " @" + SPACINGS[i] + "in");
        }
      }
    }
    return { filled: have, missing: holes };
  }

  return {
    joist: joist,
    smallestFor: smallestFor,
    coverage: coverage,
    SOURCE: SOURCE,
    ASSUMPTIONS: ASSUMPTIONS,
    _tables: { JOIST_SPAN: JOIST_SPAN, OVERHANG: OVERHANG, SPECIES: SPECIES }
  };
});
