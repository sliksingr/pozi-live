/* pozi-members.js — nominal lumber to actual dimensions.
 *
 * A 2x4 is not 2 by 4. It is 1-1/2 by 3-1/2, and it has been since the 1960s.
 * Asking a language model for the cross-section of a standard member invites a
 * wrong answer to a question that has a fixed answer, so we look it up instead.
 *
 * The model supplies what VARIES -- where the member sits and how long it is.
 * This table supplies what does NOT -- how thick and how wide it is.
 *
 * All figures are US softwood, surfaced dry (S4S), in INCHES.
 * Sheet goods are nominal thickness; actual varies by mill and grade, which is
 * why sheets carry `approx: true` and should never be presented as measured.
 *
 * Works in a Netlify function (require) and in a browser (window.PoziLumber).
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PoziLumber = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // nominal -> [thickness_in, width_in]
  var DIMENSIONAL = {
    "1x2":  [0.75, 1.5],
    "1x3":  [0.75, 2.5],
    "1x4":  [0.75, 3.5],
    "1x6":  [0.75, 5.5],
    "1x8":  [0.75, 7.25],
    "1x10": [0.75, 9.25],
    "1x12": [0.75, 11.25],
    "2x2":  [1.5, 1.5],
    "2x3":  [1.5, 2.5],
    "2x4":  [1.5, 3.5],
    "2x6":  [1.5, 5.5],
    "2x8":  [1.5, 7.25],
    "2x10": [1.5, 9.25],
    "2x12": [1.5, 11.25],
    "4x4":  [3.5, 3.5],
    "4x6":  [3.5, 5.5],
    "4x8":  [3.5, 7.25],
    "6x6":  [5.5, 5.5],
    "6x8":  [5.5, 7.25],
    "8x8":  [7.25, 7.25]
  };

  // Sheet goods: thickness only. Face dimensions come from the drawing, because
  // a sheet gets cut. Nominal, not measured.
  var SHEET = {
    "t1-11": 0.625,
    "t1 11": 0.625,
    "osb": 0.4375,
    "plywood": 0.5,
    "ply": 0.5,
    "cdx": 0.5,
    "drywall": 0.5,
    "sheetrock": 0.5,
    "hardie": 0.3125,
    "zip": 0.5
  };

  // Round stock, outside diameter in inches, by nominal pipe size.
  var PIPE = {
    "1/2in": 0.84, "3/4in": 1.05, "1in": 1.315,
    "1-1/4in": 1.66, "1-1/2in": 1.9, "2in": 2.375,
    "3in": 3.5, "4in": 4.5, "6in": 6.625
  };

  var IN_PER_FT = 12;

  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[×✕]/g, "x")        // the model writes 2×4 as often as 2x4
      .replace(/\s*x\s*/g, "x")
      .replace(/[^a-z0-9x/\-. ]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /* Returns { thickness_ft, width_ft, source, approx } or null.
   *
   * `source` names where the number came from, so a caller can decide whether to
   * show it as fact. Never guesses: an unrecognised member returns null and the
   * caller falls back to whatever the drawing said. */
  function crossSection(name) {
    var n = norm(name);
    if (!n) return null;

    // Dimensional lumber. Longest key first so 2x12 beats 2x1.
    var keys = Object.keys(DIMENSIONAL).sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      // Word-boundary-ish: must not be part of a longer number run.
      var re = new RegExp("(^|[^0-9])" + k.replace("x", "x") + "([^0-9]|$)");
      if (re.test(n)) {
        return {
          thickness_ft: DIMENSIONAL[k][0] / IN_PER_FT,
          width_ft: DIMENSIONAL[k][1] / IN_PER_FT,
          nominal: k,
          source: "dimensional lumber table (S4S)",
          approx: false
        };
      }
    }

    for (var s in SHEET) {
      if (n.indexOf(s) > -1) {
        return {
          thickness_ft: SHEET[s] / IN_PER_FT,
          width_ft: null,              // a sheet's face comes from the drawing
          nominal: s,
          source: "sheet goods, nominal thickness",
          approx: true
        };
      }
    }

    for (var p in PIPE) {
      if (n.indexOf(p) > -1 && /pipe|conduit|sleeve|post|column/.test(n)) {
        return {
          thickness_ft: PIPE[p] / IN_PER_FT,
          width_ft: PIPE[p] / IN_PER_FT,
          nominal: p,
          source: "nominal pipe size, outside diameter",
          approx: false
        };
      }
    }

    return null;
  }

  /* Which way does the member run? A post stands up, a plate lies flat, a stud
   * stands. The drawing says where it sits; the name says how it is oriented,
   * and that decides which extent gets the thickness and which gets the width. */
  function orientation(name) {
    var n = norm(name);
    if (/\b(post|stud|column|king|jack|trimmer|pier)\b/.test(n)) return "vertical";
    if (/\b(plate|sill|header|beam|joist|rafter|ledger|rim|band|girder|blocking|purlin)\b/.test(n)) return "horizontal";
    if (/\b(brace|diagonal|strut|knee)\b/.test(n)) return "diagonal";
    if (/\b(siding|sheathing|sheet|panel|deck|subfloor|skin)\b/.test(n)) return "sheet";
    return "";
  }

  return {
    crossSection: crossSection,
    orientation: orientation,
    _tables: { DIMENSIONAL: DIMENSIONAL, SHEET: SHEET, PIPE: PIPE }
  };
});
