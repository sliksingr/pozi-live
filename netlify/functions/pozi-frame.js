/* pozi-frame.js — turns a framing SPEC into drawn members.
 *
 * WHY THIS EXISTS
 *
 * The model used to emit every member by hand. A 12x40 deck is about ninety-six
 * objects, roughly two thousand tokens, fifteen to twenty seconds of generation --
 * and Netlify closes the connection at ten. Drawings stopped arriving in December
 * 2026 for exactly that reason.
 *
 * But "joists 2x8 at 16in o.c. from 0 to 40" is not creative work. It is a loop.
 * Asking a language model to run a loop is slow, expensive, and wrong often enough
 * to matter: it miscounts, it drifts off the spacing, it forgets the last one.
 *
 * So the work is split three ways:
 *
 *   the MODEL      judgement   it is a deck, the cutout is at the left end,
 *                              the beam goes mid-span          ~250 tokens
 *   THIS FILE      arithmetic  31 joists at 1.333ft centres, each one placed
 *                              exactly                          instant
 *   the TABLES     facts       a 2x8 is 1.5 x 7.25in; it spans 13ft-1in at
 *                              16in o.c. in DF-L               looked up
 *
 * COORDINATES
 *
 * Plan view. x runs along the building face, y runs away from it. Both in feet
 * from the top-left of the area.
 *
 *   (x, y) IS THE CENTRE OF AN ITEM, NOT ITS CORNER.
 *
 * That is renderSheet's rule for plans and it is the one thing that will silently
 * ruin the geometry: build corner coordinates here and every member lands half its
 * own size off. Elevations use bottom-left instead; this file draws plans only.
 *
 * Works in a Netlify function (require) and in a browser (window.PoziFrame).
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(
      (function () { try { return require("./pozi-members.js"); } catch (e) { return null; } })(),
      (function () { try { return require("./pozi-spans.js");   } catch (e) { return null; } })(),
      (function () { try { return require("./pozi-space.js");   } catch (e) { return null; } })(),
      (function () { try { return require("./pozi-code.js");    } catch (e) { return null; } })()
    );
  } else {
    root.PoziFrame = factory(root.PoziLumber, root.PoziSpans, root.PoziSpace, root.PoziCode);
  }
})(typeof self !== "undefined" ? self : this, function (Lumber, Spans, Space, Code) {
  "use strict";

  const IN_PER_FT = 12;

  /* Actual cross-section, in FEET -- which is what pozi-members.js already returns, as
     thickness_ft and width_ft. (An earlier version of this read thickness_in and divided
     by twelve, and every member came out at the fallback size. The joists still looked
     right, because the fallback thickness happens to equal a 2x's 1.5in. A wrong answer
     that matches on the case you test is the expensive kind.)
     The fallback exists so an unknown size degrades to something drawable rather than
     throwing: a member at a guessed width is still in the right PLACE, which is most of
     what the drawing is for. */
  function section(nominal) {
    const fallback = { t_ft: 0.125, w_ft: 0.5, guessed: true };
    if (!Lumber || typeof Lumber.crossSection !== "function") return fallback;
    const cs = Lumber.crossSection(nominal);
    if (!cs || !isFinite(cs.thickness_ft) || !isFinite(cs.width_ft)) return fallback;
    return { t_ft: cs.thickness_ft, w_ft: cs.width_ft, guessed: false };
  }

  /* WHICH FACE A PLAN SHOWS.
     A joist, beam, ledger or header is installed on edge -- its depth is vertical, where
     a plan cannot see it. Looking down you see its THICKNESS: a 4x8 beam reads 3.5in
     across the page, not 7.25. A post stands up, so a plan shows its whole cross-section.
     Drawing a beam 7.25in wide in plan is drawing it lying flat, which is a different
     and much weaker beam. */
  function planWidth(nominal, memberName) {
    const s = section(nominal);
    const how = Lumber && typeof Lumber.orientation === "function"
      ? Lumber.orientation(memberName || "") : "";
    return how === "vertical" ? s.w_ft : s.t_ft;
  }

  const r2 = (n) => Math.round(n * 1000) / 1000;

  /* WHAT THE PERSON SETTLED WITH FOREMAN WINS. ALWAYS.
   *
   * A value that was discussed and agreed is used exactly as given. If Foreman worked
   * out a 3in slab, it is 3in. If the job wants joists at 6in o.c. because something
   * heavy sits on them, it is 6in. This file's job is to draw what was decided, not to
   * second-guess it from a table of typical values.
   *
   * An earlier version of this clamped everything to "reasonable" ranges, so a 250ft
   * deck quietly became 200ft and 6in centres quietly became 8in. That is a drawing
   * that disagrees with the conversation that produced it, which is worse than no
   * drawing: the person has no way to know it happened.
   *
   * The only bounds left are the ones that stop a sheet rendering as nonsense — and
   * when one of those bites it SAYS SO on the drawing rather than silently altering
   * the number. A default only ever fills a gap nobody discussed.
   */
  function stated(value, dflt, label, lo, hi, warnings) {
    const v = Number(value);
    if (!Number.isFinite(v)) return dflt;                  // nothing said: use the default
    if (lo !== undefined && v < lo) {
      if (warnings) warnings.push(`${label} given as ${v}, which this cannot draw. Shown at ${lo}.`);
      return lo;
    }
    if (hi !== undefined && v > hi) {
      if (warnings) warnings.push(`${label} given as ${v}, beyond what fits on a sheet. Shown at ${hi}.`);
      return hi;
    }
    return v;                                              // stated and drawable: exactly as given
  }

  // Kept for positions that are meaningless outside the drawing (a cutout cannot start
  // off the deck), where silently placing it on the edge is what the person meant.
  const clampNum = (v, lo, hi, dflt) => {
    const n = Number(v);
    if (!isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, n));
  };

  /* Subtract the cutouts from a member's run along one axis, returning the segments
     that survive. This is what puts a header where a deck is notched: a joist that
     meets the notch stops at its edge instead of flying through thin air. */
  function subtractGaps(from, to, gaps) {
    let segments = [[from, to]];
    for (const g of gaps) {
      const next = [];
      for (const [a, b] of segments) {
        if (g.to <= a || g.from >= b) { next.push([a, b]); continue; }   // no overlap
        if (g.from > a) next.push([a, Math.min(g.from, b)]);
        if (g.to   < b) next.push([Math.max(g.to, a), b]);
      }
      segments = next;
    }
    return segments.filter(([a, b]) => b - a > 0.05);   // drop slivers under ~5/8in
  }

  /* ---------------------------------------------------------------- deck ---- */

  /* ─────────────────────────────────────────────────────────────────────────
     A DECK, BUILT IN WORLD SPACE.

     Everything below is a box in the three axes from pozi-space.js:

        x   along the house        y   height, 0 = grade        z   out from the house

     Which means the heights are real, and they stack the way the thing is actually
     built. Reading down from the walking surface:

        decking top        = height_ft                      what you stand on
        joist top          = surface - decking thickness
        joist bottom       = joist top - joist DEPTH        a 2x8 is 7-1/4in deep
        beam top           = joist bottom                   joists sit on the beam
        beam bottom        = beam top - beam depth
        post top           = beam bottom
        post bottom        = 0                              grade
        footing top        = 0
        footing bottom     = -footing depth                 IN THE GROUND

     The last line is the one that was impossible before. A footing is not a special
     kind of object; it is a box with a negative y, and that is the whole difference.

     One expansion serves every view. A plan reads x and z, an elevation reads x and y,
     a section reads z and y — so the footing that a plan cannot show is already there
     waiting when somebody asks for the section.
     ───────────────────────────────────────────────────────────────────────── */
  function expandDeck(spec) {
    const warnings = [];
    const members = [];

    const L       = stated(spec.l_ft,      12, "Deck length", 0.5, 1000, warnings);
    const W       = stated(spec.w_ft,      10, "Deck depth",  0.5, 1000, warnings);
    const surface = stated(spec.height_ft,  0, "Deck height",   0,  200, warnings);

    const cutouts = (Array.isArray(spec.cutouts) ? spec.cutouts : []).slice(0, 6).map(c => ({
      x1: clampNum(c.x_ft, 0, L, 0),
      z1: clampNum(c.y_ft, 0, W, 0),
      x2: clampNum(c.x_ft, 0, L, 0) + clampNum(c.w_ft, 0.1, L, 1),
      z2: clampNum(c.y_ft, 0, W, 0) + clampNum(c.h_ft, 0.1, W, 1)
    }));

    const codes = {};
    let nextRole = 0;
    const roleFor = (k) => (codes[k] !== undefined ? codes[k] : (codes[k] = nextRole++));

    /* Every member is pushed through here, so nothing can be added in a way that
       forgets an axis. w/h/d are the extents along x/y/z. */
    const put = (code, name, x, y, z, w, h, d, note) => {
      members.push({
        code, name,
        x: r2(x), y: r2(y), z: r2(z),
        w: r2(w), h: r2(h), d: r2(d),
        note: note || "",
        color_role: roleFor(code) % 6
      });
    };

    /* ── the vertical stack ───────────────────────────────────────────────── */
    const deckBoard = String(spec.decking && spec.decking.size || "2x6");
    const deckT     = section(deckBoard).t_ft;

    const jSize     = String(spec.joists && spec.joists.size || "2x8");
    const jSpecies  = String(spec.joists && spec.joists.species || "DF-L");
    const jOC       = stated(spec.joists && spec.joists.oc_in, 16, "Joist spacing", 1, 240, warnings);
    const jSec      = section(jSize);
    const jThick    = jSec.t_ft;          // across the page in plan
    const jDepth    = jSec.w_ft;          // its real depth, which only a section shows

    const beamSize  = String(spec.beams && spec.beams.size || "4x8");
    const bSec      = section(beamSize);

    const joistTop    = Math.max(0, surface - deckT);
    const joistBottom = Math.max(0, joistTop - jDepth);
    const beamTop     = joistBottom;
    const beamBottom  = Math.max(0, beamTop - bSec.w_ft);

    /* 4x6 to match the guard default, so a post carried from the pad to the handrail
       is ONE size the whole way and the railing does not come out as a mix of widths.
       Someone who wants 6x6 says 6x6 and gets it; this is the default, not a rule. */
    const pSize = String(spec.posts && spec.posts.size || "4x6");
    const pSec  = section(pSize);

    /* ── ONE PLANE PER EDGE ───────────────────────────────────────────────────
       An edge used to be built by three rules that did not know about each other.
       The rim placed itself at the boundary. Bearing posts centred themselves on the
       beam line. Guard posts worked inward from the boundary by the rim's thickness.
       Each was defensible on its own; together they produced a rim drawn straight
       THROUGH the posts, overlapping by its full thickness rather than butting to
       them, and an outer edge where a 6x6 stood 2-3/4in proud of the 4x4 beside it.
       Every fix moved one of the three and exposed another. That is the signature of
       a missing shared reference, not of three separate bugs, which is why this
       replaces them instead of correcting them.
       The plane is the OUTER FACE of the edge. Every post puts its outer face on it,
       whatever its depth, so the edge reads flush — that is the face anybody looks
       at, and the step goes inward where nothing shows. The rim sits directly behind
       the deepest post, its outer face against that post's inner face. Nothing
       overlaps and nothing straddles.
       This is geometry for an EDGE, not for a deck: a wall, a landing, a raised bed
       or a pergola is built off the same plane. */
    const railSpec  = spec.railing;
    /* 3.5/12 exactly, NOT the rounded 0.292. Written as 0.292 this rejected the 4x4
       it exists to permit, because a 4x4 is 0.291666ft and 0.291666 < 0.292. */
    const GUARD_POST_MIN_FT = 3.5 / 12;
    /* 4x6, not 4x4. A guard post is loaded in bending and the deeper face resists it,
       so the extra two inches go where the work is. Override it by asking. */
    const askedSize = String((railSpec && railSpec.post_size) || "4x6");
    const askedSec  = section(askedSize);
    const guardThin = !!askedSec &&
      (askedSec.t_ft < GUARD_POST_MIN_FT - 1e-6 || askedSec.w_ft < GUARD_POST_MIN_FT - 1e-6);
    const rSize = guardThin ? "4x4" : askedSize;
    const rSec  = section(rSize);
    if (railSpec && guardThin) {
      warnings.push(`A ${askedSize} is too light for a guard post and has been drawn ` +
        `as a 4x4. A guard takes a 200lb load at the top, and the post is the only ` +
        `thing resisting it.`);
    }
    /* The depth that matters is the one PERPENDICULAR to the edge, which for a post
       turned the right way is its larger face. */
    const postDepth  = Math.max(pSec.t_ft, pSec.w_ft);
    const guardDepth = rSec ? Math.max(rSec.t_ft, rSec.w_ft) : 0;
    const edgeDepth  = railSpec ? Math.max(postDepth, guardDepth) : postDepth;
    /* A shallower post cannot be flush at the plane AND reach a rim set behind a
       deeper one. That is not a drawing problem — it is true of the timber. An edge
       wants posts of one depth, so when they differ the sheet says so rather than
       leaving a gap behind one of them that nobody can see. */
    if (railSpec && rSec && Math.abs(postDepth - guardDepth) > 1e-6) {
      warnings.push(`The ${pSize} posts and the ${rSize} guard posts are different ` +
        `depths, so only the deeper one reaches the rim. Matching them puts every ` +
        `post flush at the edge and bearing on the rim.`);
    }

    /* ── the rim, set by the plane ────────────────────────────────────────────
       It was never drawn at all before 2026-12-31 — not on the outer edge, not on the
       ends — while the railing code positioned posts against a rim no member existed
       for. It closes the open ends of the joists and runs the whole outside of the
       frame. The house side is the ledger's job, so there is no rim there. */
    const rimSides = [
      { x: 0,                      z: W - edgeDepth - jThick, w: L,      d: jThick },
      { x: edgeDepth,              z: 0,                      w: jThick, d: W },
      { x: L - edgeDepth - jThick, z: 0,                      w: jThick, d: W }
    ];
    let firstRim = true;
    for (const r of rimSides) {
      put("RM", `${jSize} rim joist`, r.x, joistBottom, r.z, r.w, jDepth, r.d,
          firstRim
            ? "behind the posts, its outer face on theirs; joists land on its inside face"
            : "");
      firstRim = false;
    }
    /* ── beams and the ledger: run along x, at a depth z ──────────────────── */
    const beamAts = (spec.beams && Array.isArray(spec.beams.at_ft) ? spec.beams.at_ft : [0, W])
      .map(v => clampNum(v, 0, W, 0))
      .filter((v, i, a) => a.indexOf(v) === i)
      .sort((a, b) => a - b);

    for (const z of beamAts) {
      const atHouse = z === 0 && spec.ledger !== false;
      const size    = atHouse ? String(spec.ledger_size || jSize) : beamSize;
      const sec     = section(size);
      const label   = atHouse ? `${size} ledger` : `${size} beam`;
      // A ledger hangs level with the joists; a dropped beam sits under them.
      const y = atHouse ? joistBottom : beamBottom;
      const h = atHouse ? jDepth : sec.w_ft;
      for (const [x1, x2] of subtractGaps(0, L, cutouts
            .filter(c => z > c.z1 && z < c.z2).map(c => ({ from: c.x1, to: c.x2 })))) {
        /* CENTRED ON THE POST, NOT HUNG OFF THE LINE.
           `z` was being read as the beam's near FACE while the posts beneath it read
           the same number as their CENTRE — the same one-line-two-meanings fault the
           edge plane exists to end, in a place it had not reached. On the middle beam
           that left the beam 3/4in off-centre on its post. On the outer beam, once the
           post moved onto the plane, it left the beam at z 12.000 to 12.125: wholly
           outside the deck, past the posts, bearing on nothing at all.
           A beam goes where its post is. The ledger is the exception and keeps its
           near face on the line, because it bolts flat against the house. */
        /* AN EDGE THAT HAS A RIM DOES NOT ALSO GET A BEAM.
           The outer edge was being given both: a rim on the plane behind the
           posts, and a beam from the default beam line at z = W. The beam then
           landed at 11.625 to 11.917 -- wholly inside the 4x6 post, carrying
           nothing, a second board where the job has one. On a real deck the rim
           IS the carrier on that edge: joists cross the middle beam, run on, and
           die on the rim, which is lagged through into the posts.
           So where a beam line coincides with a rimmed edge, the rim is the
           beam. The line still counts for the span check above -- the carrier is
           there, it is just the rim doing the carrying. */
        const onRimmedEdge = !atHouse && Math.abs(z - W) < 1e-6 && rimSides.length > 0;
        if (onRimmedEdge) continue;
        const beamZ = atHouse ? z : z - sec.t_ft / 2;
        put(atHouse ? "LD" : "BM", label, x1, y, beamZ, x2 - x1, h, sec.t_ft,
            atHouse ? "bolt to rim, flashing over" : "");
      }
    }

    /* ── the span check: the table decides, and it is cited or it is not ──── */
    let longestBay = W;
    if (beamAts.length > 1) {
      longestBay = 0;
      for (let i = 1; i < beamAts.length; i++) longestBay = Math.max(longestBay, beamAts[i] - beamAts[i - 1]);
    }
    let spanNote = "";
    if (Spans && typeof Spans.joist === "function") {
      const allowed = Spans.joist({ size: jSize, spacing_in: jOC, species: jSpecies });
      if (allowed && isFinite(allowed.max_span_ft)) {
        if (longestBay > allowed.max_span_ft + 0.01) {
          warnings.push(
            `${jSize} joists at ${jOC}in o.c. in ${allowed.species_group} span ` +
            `${allowed.max_span_text}; this layout asks for ${r2(longestBay)}ft. ` +
            `Add a beam or use a deeper joist.`);
        } else {
          spanNote = `${r2(longestBay)}ft bay, ${allowed.max_span_text} allowed ` +
                     `(${jSize} at ${jOC}in o.c., ${allowed.species_group})`;
        }
      } else {
        warnings.push(`No published span for ${jSize} at ${jOC}in o.c. in ${jSpecies}. Not checked.`);
      }
    }

    /* ── WHERE A JOIST STOPS ───────────────────────────────────────────────
       A joist ran 0 to W -- the full depth of the job, straight through
       anything in its way. At the far edge that drove it through the rim and
       on through the whole depth of the post, so the drawing showed a joist
       dying somewhere inside a post. That is not a thing that happens. A joist
       ends on a FACE: it butts the ledger at the house and the rim at the far
       edge, and those two faces are where it begins and ends.

       The rule is not about decks. No member may stand in space another member
       already occupies, and between a joist and the thing carrying it, the
       joist is the one that gives way. The edge plane already knows where the
       far edge's members are; the joist just has to read it instead of running
       to the boundary and hoping. */
    const ledgerSec = (spec.ledger !== false && beamAts.some(v => Math.abs(v) < 1e-6))
      ? section(String(spec.ledger_size || jSize))
      : null;
    const joistFrom = ledgerSec ? ledgerSec.t_ft : 0;
    const joistTo   = W - edgeDepth - jThick;
    if (joistTo - joistFrom < jThick) {
      warnings.push(
        `The framing is ${r2(W * 12)}in deep, which leaves no run for a joist once ` +
        `the ledger and the rim take their share. Check the depth.`);
    }
    const runFrom = Math.min(joistFrom, joistTo);
    const runTo   = Math.max(joistFrom, joistTo);

    /* ── joists: run along z, spaced along x ──────────────────────────────── */
    const stepFt  = jOC / 12;
    const nJoists = Math.floor(L / stepFt) + 1;
    for (let i = 0; i < nJoists; i++) {
      const x = r2(i * stepFt);
      /* A STICK HAS THICKNESS, AND IT HAS TO FIT.
         The test was `x > L`, which reads the joist as a line rather than a board.
         At x = L exactly it passed, and the joist was then drawn from L to
         L + 1.5in: hanging off the end of the job, landing on nothing at either
         end. A member is only placed if the whole of it is inside the job.
         Nothing is lost by dropping it. The side rim already closes that end --
         it IS the end joist -- and sliding this one inward to sit flush would
         only bury it in the corner post, which is the fault we just took out. */
      if (x + jThick > L + 1e-6) break;
      const gaps = cutouts.filter(c => x > c.x1 && x < c.x2).map(c => ({ from: c.z1, to: c.z2 }));
      for (const [z1, z2] of subtractGaps(runFrom, runTo, gaps)) {
        put("JO", `${jSize} joist`, x, joistBottom, z1, jThick, jDepth, z2 - z1,
            i === 0 ? `${jOC}in o.c.` : "");
      }
    }

    /* ── headers and trimmers round every cutout ──────────────────────────── */
    const hSize = String(spec.header_size || jSize);
    const hSec  = section(hSize);
    for (const c of cutouts) {
      put("HD", `${hSize} header`, c.x1, joistBottom, c.z1, c.x2 - c.x1, hSec.w_ft, hSec.t_ft,
          "carries cut joists");
      if (c.z2 < W) put("HD", `${hSize} header`, c.x1, joistBottom, c.z2, c.x2 - c.x1, hSec.w_ft, hSec.t_ft, "");
      if (c.x1 > 0) put("HD", `${hSize} trimmer`, c.x1, joistBottom, c.z1, hSec.t_ft, hSec.w_ft, c.z2 - c.z1, "");
      if (c.x2 < L) put("HD", `${hSize} trimmer`, c.x2, joistBottom, c.z1, hSec.t_ft, hSec.w_ft, c.z2 - c.z1, "");
    }

    const pMax  = stated(spec.posts && spec.posts.max_spacing_ft, 8, "Post spacing", 0.5, 200, warnings);

    /* Footing depth is a real decision — frost line, soil, local amendment — so it is
       taken from the spec when the conversation settled it and otherwise left at a
       plainly-labelled assumption. It is NOT silently defaulted to a number that looks
       measured: the note says it is an assumption and the drawing says it too. */
    /* TWO DIFFERENT THINGS, AND THEY ARE NOT THE SAME CONCRETE.
     *
     *   BURIED    a footing dug into the ground. Top at grade, extends DOWN. How far
     *             down is a frost-line decision, so it carries that warning.
     *   ON GRADE  a pad poured on the surface after grading. Bottom at grade, comes
     *             UP — four inches of concrete standing proud of the dirt. Nothing is
     *             excavated, so frost depth is not a question that applies to it.
     *
     * The figure means opposite things in the two cases: for a buried footing it is
     * how deep the hole goes, for a pad it is how thick the concrete is. Reading one
     * as the other draws a pad as an eight-inch excavation, which is a drawing that
     * tells someone to dig when the job explicitly says not to.
     *
     * And a pad on grade lifts what stands on it. Grade, then four inches of pad,
     * THEN the post — so the post is four inches shorter and starts four inches up.
     * A buried footing is the other way round and the post starts at grade. */
    const footing  = spec.footings || {};
    const fOnGrade = footing.on_grade === true ||
                     /\bon[\s_-]?grade\b|\bsurface\b/i.test(String(footing.bears || ""));
    const fSize    = stated(
      footing.thickness_ft !== undefined ? footing.thickness_ft : footing.depth_ft,
      0, fOnGrade ? "Pad thickness" : "Footing depth", 0, 20, warnings);
    const fWidth  = stated(footing.width_ft, Math.max(1, pSec.w_ft * 2.5), "Footing width", 0.2, 20, warnings);
    const fKind   = String(footing.kind || "pad");
    /* AND A THIRD QUESTION, WHICH IS NOT THE SAME AS EITHER:
       does the post BEAR ON the concrete or go INTO it?

         embed 0       it stands on top — a pier block with a saddle, a post base
                       bolted down. The usual way, and the one that keeps end grain
                       out of standing water.
         embed > 0     it is set into the concrete — cast in wet, or dropped in a
                       sonotube. The concrete comes up around it.

       This is independent of dug-versus-on-grade: a post can be cast into a 4in pad
       just as it can be set a foot into a buried footing. One number says it, and it
       is measured from the TOP of the concrete downward. */
    const fBottom = fOnGrade ? 0 : -fSize;
    const fTop    = fOnGrade ? fSize : 0;
    const fEmbed  = stated(footing.embed_ft, 0, "Post embedment", 0, Math.max(fSize, 0), warnings);
    const standsAt = fSize > 0 ? fTop - fEmbed : 0;

    let postCount = 0;
    if (surface > 0.5) {
      for (const z of beamAts) {
        if (z === 0 && spec.ledger !== false) continue;    // the house carries the ledger
        for (const [x1, x2] of subtractGaps(0, L, cutouts
              .filter(c => z > c.z1 && z < c.z2).map(c => ({ from: c.x1, to: c.x2 })))) {
          const run = x2 - x1;
          const n = Math.max(2, Math.ceil(run / pMax) + 1);
          for (let i = 0; i < n; i++) {
            const x = x1 + (run * i) / (n - 1);
            /* On the outer edge the post's outer face IS the plane. Centred on the
               beam line it straddled the boundary and stood proud of the guard posts
               beside it. Interior beam lines are not an edge, so they stay centred. */
            const pz = Math.abs(z - W) < 1e-6 ? W - pSec.w_ft : z - pSec.w_ft / 2;
            put("PO", `${pSize} post`, x - pSec.t_ft / 2, standsAt, pz,
                pSec.t_ft, beamBottom - standsAt, pSec.w_ft,
                postCount === 0
                  ? `${r2(beamBottom - standsAt)}ft to underside of beam, from ` +
                    (fSize <= 0 ? "grade"
                      : fEmbed > 0 ? `${r2(fEmbed)}ft inside the concrete`
                      : fOnGrade ? "the top of the pad" : "grade")
                  : "");
            if (fSize > 0) {
              put("FT", `${fKind === "pier" ? "Concrete pier" : "Concrete pad"}`,
                  x - fWidth / 2, fBottom, z - fWidth / 2, fWidth, fSize, fWidth,
                  postCount === 0
                    ? (fOnGrade
                        ? `${r2(fSize)}ft thick, poured on grade — nothing dug`
                        : `${r2(fSize)}ft deep — confirm local frost depth`) +
                      (fEmbed > 0 ? `; post set ${r2(fEmbed)}ft in` : `; post bears on top`)
                    : "");
            }
            postCount++;
          }
        }
      }
    }

    /* ── decking: the surface, as one slab rather than 240 boards ─────────── */
    if (deckT > 0 && surface > 0) {
      put("DK", `${deckBoard} decking`, 0, surface - deckT, 0, L, deckT, W,
          "boards not drawn individually");
    }

    /* ── stairs, worked out BEFORE the railing ────────────────────────────────
       The railing used to be generated first and ran the full length of every edge,
       straight across the stair opening — a handrail barring the way down the steps.
       The railing cannot route around an opening it does not know about, so the
       stairs are placed first and hand the railing their footprint. */
    const stairPlan = (Array.isArray(spec.stairs) ? spec.stairs : []).slice(0, 4).map(st => {
      const wIn   = stated(st.width_in, 36, "Stair width", 6, 600, warnings);
      const wFt   = wIn / 12;
      const runFt = stated(st.run_ft, Math.max(2, surface * 1.4), "Stair run", 0.5, 200, warnings);
      const side  = String(st.at || "outer").toLowerCase();
      const edge  = side === "left" || side === "right" ? side : "outer";
      // Centreline along the edge it leaves from, and the opening it cuts in that edge.
      const c = edge === "outer" ? clampNum(st.pos_ft, 0, L, L / 2)
                                 : clampNum(st.pos_ft, 0, W, W / 2);
      const from = c - wFt / 2, to = c + wFt / 2;
      let x, z, w, d;
      if (edge === "left")       { x = -runFt; z = from; w = runFt; d = wFt; }
      else if (edge === "right") { x = L;      z = from; w = runFt; d = wFt; }
      else                       { x = from;   z = W;    w = wFt;   d = runFt; }
      return { x, z, w, d, wIn, wFt, runFt, edge, from, to };
    });

    for (const s of stairPlan) {
      put("ST", "Stairs", s.x, 0, s.z, s.w, surface, s.d,
          `${r2(s.wIn)}in wide, ${r2(s.runFt)}ft run`);
    }

    /* The guard rule for THIS job's location, read before anything is drawn,
       because it decides the default height as well as the warnings. */
    const rule = Code && typeof Code.guardRule === "function"
      ? Code.guardRule(spec.place)
      : { min_in: 42, both: true, required_above_in: 30, state: null,
          basis: "IRC R312.1.2 / CRC R312.1.2", verify: "Confirm with your building department." };
    const GUARD_NEEDED_FT = rule.required_above_in / 12;

    /* ── railing ──────────────────────────────────────────────────────────── */
    const rail = spec.railing;
    /* Gated on the railing EXISTING, not on a height being given. It used to require
       `rail.height_in`, so asking for a railing without saying how tall silently
       produced no railing at all — and the code-minimum default below could never
       apply, because the block it lives in never ran. */
    if (rail) {
      /* A GUARD POST HAS A FLOOR, AND IT IS 4x4.
         The default below was already 4x4, so an unstated size was never the problem.
         A STATED one was: on 2026-12-31 the model asked for a 2x4 and got it, and the
         sheet went out reading "2x4 rail post x18 — 48in above deck". A 2x4 guard post
         carries a 200lb point load at the top of a 48in lever on 1-1/2in of material.
         It does not pass anywhere, and the drawing gave no sign anything was wrong.
         This is deliberately a FLOOR and not a list of allowed sizes. Ask for a 6x6 and
         you get a 6x6; ask for anything thinner than a 4x4 and you get a 4x4 and a line
         saying so, because the person reading the sheet is the one who finds out
         otherwise. The same rule holds whatever the job is — a guard on a deck, a
         landing, a loft or something nobody has built before. */
      /* rSize and rSec are settled with the edge plane, above: the rim cannot be
         placed without knowing how deep the posts on that edge are. */
      const rOC   = stated(rail.oc_ft, 6, "Rail post spacing", 0.5, 200, warnings);
      /* A GUARD HEIGHT IS A CODE MINIMUM, NOT A LOOK.
         The default was 36in, the national IRC figure — and 36in is the single most
         common way a California deck fails inspection, because the state amends the
         guard height up to 42in (CRC R312.1.2, renumbered R321.1.2 in the 2025 code).
         Nothing here knows which jurisdiction the job is in, so it cannot pick the
         number. What it CAN do is refuse to invent one quietly: an unstated height
         defaults to the stricter 42, and anything below either figure is called out
         by name on the sheet rather than drawn without comment. Too tall is a
         preference; too short is a drawing that tells someone to build something an
         inspector will make them tear out. */
      /* Unstated, the default is the minimum FOR THIS PLACE — 42 in California, 36
         where the model code stands, and 42 when we cannot tell, because the
         stricter figure is the safe way to be wrong. */
      const rH    = stated(rail.height_in, rule.default_in, "Rail height", 1, 120, warnings) / 12;
      const sides = Array.isArray(rail.sides) && rail.sides.length ? rail.sides : ["outer", "left", "right"];
      /* A RAIL POST IS NOT A THING STANDING ON THE DECK.
         It is bolted INSIDE the rim joist and runs all the way up — one continuous
         member from the framing to the handrail, with the deck boards cut around it.
         It was being drawn starting at the walking surface and centred on the edge
         line, which is a post resting on the boards with half of it hanging off the
         side: nothing holding it down, and 1-3/4in of it in mid-air.
         So it starts at the bottom of the rim and sits inboard of it. `inset` is how
         far in from the edge line the post's near face lands. */
      const edges = [];
      if (sides.includes("outer")) edges.push({ side: "outer", along: "x", at: W, from: 0, to: L, inward: -1 });
      if (sides.includes("left"))  edges.push({ side: "left",  along: "z", at: 0, from: 0, to: W, inward: +1 });
      if (sides.includes("right")) edges.push({ side: "right", along: "z", at: L, from: 0, to: W, inward: -1 });
      const railTop = surface + rH;

      /* ── THE RIM A GUARD POST IS BOLTED TO HAS A MINIMUM SIZE ─────────────
         DCA 6: "Joists and rim joists to which guard posts are attached shall be a
         minimum of 2x8 nominal." A guard is a 200lb point load at the top of a lever,
         and it is resolved into whatever the post is bolted to. Frame in 2x6 and the
         post can be perfect and the guard still fails, because the failure is in the
         member behind it.
         Checked here rather than left to the person, because nothing about the
         drawing would otherwise show it: the post looks the same either way. The
         rule is about a guard bearing on framing, so it holds on anything guarded,
         not only on a deck. */
      const minRim = section("2x8");
      if (minRim && jDepth < minRim.w_ft - 1e-6) {
        warnings.push(`Guard posts bolt to ${jSize} framing, and a guard post needs ` +
          `2x8 or deeper to bolt to. The post is not the weak part here — what it is ` +
          `fastened to is.`);
      }

      /* TWO WAYS TO STAND A RAILING UP, AND BOTH ARE REAL.
           rim      (default) the post is bolted INSIDE the rim joist and runs
                    unbroken from the framing to the handrail, with the deck boards
                    cut around it. Strongest, and what most decks are.
           surface  the post sits ON the finished boards on a mounted base. Chosen
                    when the railing is its own system — a different material, a
                    cable or glass infill, something bought as a kit — or when it
                    goes on after the deck is already laid.
         The difference is not cosmetic: a rim-mounted post is a foot longer and the
         decking has to be notched for it, so a cut list built from the wrong one is
         wrong twice. Which is why it is a stated choice and not a guess. */
      const surfaceMount = /surface|top|mounted|base/i.test(String(rail.mount || ""));
      let firstPost = true;
      const placedRP = new Set();   // corners are shared; one post per spot
      for (const e of edges) {
        /* Break the run at every stair that leaves this edge. The segment ends land
           exactly on the sides of the opening, so a post falls either side of the
           steps without being placed specially — which is what a real newel is. */
        const openings = stairPlan.filter(s => s.edge === e.side)
                                  .map(s => ({ from: s.from, to: s.to }));
        /* A post at the END of a run sits fully INSIDE it, not straddling the end.
           Centred on the boundary, half of every end post hangs over the deck edge
           or juts into the stairway it is supposed to clear — 1-3/4in of a 4x4,
           which is enough to catch a shin on the way down. */
        /* Half the ALONG-the-rail face, both ways round: on a z-edge this was taking
           half of the 6in face, insetting the end posts an inch too far. */
        const half = Math.min(rSec.t_ft, rSec.w_ft) / 2;
        for (const [a, b] of subtractGaps(e.from, e.to, openings)) {
          const lo = a + half, hi = b - half;
          const run = Math.max(hi - lo, 0);

          /* ── ONE POST, NOT TWO STACKED ────────────────────────────────────────
             A bearing post stops under the beam and a guard post starts at the rim,
             so where they wanted the same spot the drawing showed two members with a
             splice at the exact height the guard is levered against. That is the
             worst place in the assembly to put a joint, and it is not how anybody
             frames a deck: you run ONE post from the footing to the handrail and
             hang the beam off it on the way past.
             So the bearing posts on this edge are chosen FIRST and become anchors.
             The guard spacing then fills BETWEEN them, which is also why the posts
             come out evenly spaced and in line with the beams instead of landing
             wherever an independent division happened to put them.
             Nothing here is about decks. Any job where something carries load and
             something guards an edge gets the same treatment, because the reason is
             the splice, not the deck. */
          const reach = (e.along === "x" ? pSec.w_ft : pSec.t_ft) / 2 + jThick;
          const anchors = members
            .filter(m => m.code === "PO")
            .map(m => {
              const across = e.along === "x" ? m.z + m.d / 2 : m.x + m.w / 2;
              const along  = e.along === "x" ? m.x + m.w / 2 : m.z + m.d / 2;
              return Math.abs(across - e.at) <= reach + 1e-6 ? { along, m } : null;
            })
            /* The window is the SEGMENT (a..b), not the inset run (lo..hi). A corner
               bearing post centres on the boundary itself, so measuring from the inset
               run put it just outside and the corner — the one place a continuous post
               is worth most — got a stub and a separate guard post beside it. */
            .filter(p => p && p.along > a - 1e-6 && p.along < b + 1e-6)
            .sort((p, q) => p.along - q.along);

          /* Anchors first, then the ends of the run, then enough fill that no bay
             exceeds the stated spacing. Sorted and de-duplicated so an anchor sitting
             on the end of a run does not become two posts in the same hole. */
          /* An anchor and a run-end can be inches apart, and 0.01ft of tolerance is far
             too fine to notice: the drawing came back with posts at x 0.00 and x 0.13,
             two 4x4s an inch and a half apart. Anything closer together than a post is
             wide is ONE post, and where an anchor is involved the anchor wins, because
             a continuous 6x6 beats a stub beside a stub. */
          const TOO_CLOSE = Math.max(rSec.t_ft, rSec.w_ft, pSec.t_ft, pSec.w_ft);
          const anchorAt = anchors.map(p => p.along);
          let stops = run <= 0 ? [(a + b) / 2]
                               : [lo, ...anchorAt, hi];
          const isAnchor = (t) => anchorAt.some(v => Math.abs(v - t) < 1e-6);
          /* A fold, not a filter: when two stops are too close the winner may be the
             one ALREADY accepted, which means going back and replacing it. A filter
             cannot reach behind itself, so written that way the loser survived. */
          stops = stops.sort((p, q) => p - q).reduce((kept, t) => {
            const last = kept[kept.length - 1];
            if (last === undefined || t - last > TOO_CLOSE) { kept.push(t); return kept; }
            if (isAnchor(t) && !isAnchor(last)) kept[kept.length - 1] = t;  // anchor wins
            return kept;
          }, []);
          const filled = [];
          for (let i = 0; i < stops.length; i++) {
            filled.push(stops[i]);
            if (i === stops.length - 1) continue;
            const gap = stops[i + 1] - stops[i];
            const extra = Math.ceil(gap / rOC) - 1;
            for (let k = 1; k <= extra; k++) filled.push(stops[i] + (gap * k) / (extra + 1));
          }

          for (const t of filled) {
            /* If a bearing post is already standing here, it becomes the guard post:
               carry it up to the handrail and place nothing else at this spot. */
            const anchor = anchors.find(p => Math.abs(p.along - t) < 0.01);
            if (anchor && !surfaceMount) {
              /* merged into the 6x6, which is wider than the guard post and already
                 sits correctly, so there is nothing here to push back inside */
              const m = anchor.m;
              if (m.y + m.h < railTop - 1e-6) {
                m.h = r2(railTop - m.y);
                m.note = `continuous from the pad to the handrail, ${r2(rH * 12)}in guard`;
              }
              continue;
            }
            /* A POST THAT IS ACTUALLY PLACED NEVER STRADDLES THE END OF ITS RUN.
               Anchors are allowed to sit on the boundary, because a bearing post
               centres there and merging carries it up. But a stop that did NOT merge
               — a surface-mounted railing has no 6x6 to merge into — would be drawn
               centred on the boundary with half of it over thin air. That shipped as
               x = -0.146: 1-3/4in of a 4x4 hanging off the side of the deck.
               So clamp here, at the point of placement, and not earlier: clamping
               before the anchor lookup would shift anchors off the posts they exist
               to line up with. */
            const tc = run <= 0 ? t : Math.min(Math.max(t, lo), hi);
            /* ── WHICH WAY THE POST FACES ─────────────────────────────────────
               A 4x6 is not a 4x4: it has a strong axis, and which way it is turned
               decides whether it holds. The load on a guard is HORIZONTAL and
               perpendicular to the rail, and the post takes it in bending, so the
               6in dimension must run perpendicular to the edge being guarded.
               Turned the other way a 4x6 is WEAKER than the 4x4 it replaced, and
               nothing on the drawing would say so.
               This was right on the outer edge and rotated 90 degrees wrong on the
               left and right ones, because the two extents were written as fixed
               axes instead of being derived from the edge. Derive them:
                 alongDim   runs with the rail  (the 4in face)
                 acrossDim  resists the load    (the 6in face)
               A square post makes the two equal and none of this matters, which is
               why it never showed up until a 4x6 was asked for. Nothing below names
               a deck: any edge being guarded, on any job, is turned the same way. */
            const alongDim  = Math.min(rSec.t_ft, rSec.w_ft);
            const acrossDim = Math.max(rSec.t_ft, rSec.w_ft);
            /* Inboard of the rim: the rim joist occupies jThick in from the edge,
               and the post's outer face goes against its inner face. */
            const depth = acrossDim;
            /* ── WHICH SIDE OF THE RIM ────────────────────────────────────────
               The post was being pushed inboard by the thickness of the rim, on the
               reading that the rim wraps the outside and the post hides behind it.
               A built deck says otherwise: the rim lands INSIDE the outer posts, the
               post runs past it, and the rim is notched where they meet. That is the
               only arrangement a continuous post allows — a post going from the pad
               to the handrail has to cross the rim's plane, so one of them is notched
               and it is not the post.
               So the post's outer face is the edge, both ways: flush surface-mounted,
               flush bolted. Being deeper than the rim, it projects inboard past it,
               which is what puts the rim inside the posts. */
            const clear = 0;
            const off   = e.inward > 0 ? clear : -(clear + depth);
            const x = e.along === "x" ? tc : e.at + off;
            const z = e.along === "x" ? e.at + off : tc;
            const px = r2(e.along === "x" ? x - alongDim / 2 : x);
            const pz = r2(e.along === "x" ? z : z - alongDim / 2);
            /* Two edges meet at every corner and both want a post there. One post. */
            if (placedRP.has(px + "|" + pz)) continue;
            /* AND THE SAME IF A BEARING POST GOT THERE FIRST.
               Merging above only fires when a stop COINCIDES with an anchor on this
               edge. At a corner the post may have been carried up by the OTHER edge,
               so it is not an anchor here, the coincidence test misses, and a guard
               post is drawn standing beside a 6x6 that already reaches the handrail:
               two members an inch apart doing one member's job. Measured against what
               is actually standing there, not against this edge's bookkeeping. */
            const wDim = e.along === "x" ? alongDim : acrossDim;
            const dDim = e.along === "x" ? acrossDim : alongDim;
            const already = members.some(m =>
              m.code === "PO" && /continuous/.test(m.note || "") &&
              Math.abs((m.x + m.w / 2) - (px + wDim / 2)) < TOO_CLOSE &&
              Math.abs((m.z + m.d / 2) - (pz + dDim / 2)) < TOO_CLOSE);
            if (already) continue;
            placedRP.add(px + "|" + pz);
            const foot = surfaceMount ? surface : joistBottom;
            put("RP", `${rSize} rail post`, px, foot, pz,
                wDim, railTop - foot, dDim,
                firstPost
                  ? `${r2(rH * 12)}in above deck, ` +
                    (surfaceMount
                      ? "on a base on the boards"
                      : "two 1/2in through-bolts with washers into full-depth 2x blocking, " +
                        "not lags; rim notched where the post passes")
                  : "");
            firstPost = false;
          }
        }
      }

      /* A newel each side at the FOOT of the flight. Without them the stair railing
         starts in mid-air: there are posts at the top where the deck rail stops, and
         nothing at the bottom for it to land on. These stand on grade, not on the
         deck, so they are the full height of the flight plus the rail above it. */
      for (const s of stairPlan) {
        const footX = s.edge === "left" ? s.x : s.edge === "right" ? s.x + s.w : null;
        const footZ = s.edge === "outer" ? s.z + s.d : null;
        const pair = s.edge === "outer"
          ? [[s.x, footZ], [s.x + s.w - rSec.t_ft, footZ]]
          : [[footX, s.z], [footX, s.z + s.d - rSec.w_ft]];
        for (const [px, pz] of pair) {
          put("RP", `${rSize} rail post`, px, 0, pz, rSec.t_ft, surface + rH, rSec.w_ft, "");
        }
      }
    }

    /* ── guard height against code ────────────────────────────────────────────
       The same idea as the span table: a published minimum, checked rather than
       assumed. A guard is required once the walking surface is more than 30in above
       what is below it; the minimum height is 36in under the IRC and 42in in
       California, which amends it upward. This cannot know the jurisdiction, so it
       states both and names which one a given height clears. */
    const railIn = rail && rail.height_in ? Number(rail.height_in) : rule.default_in;
    /* Where the job is unknown, say BOTH figures and ask — which is what this did
       before the lookup existed, and the right answer when we cannot place it. */
    const minText = rule.both
      ? "36in under the IRC, 42in in California"
      : `${rule.min_in}in in ${rule.state} (${rule.basis})`;

    if (rail && surface > GUARD_NEEDED_FT) {
      if (railIn < rule.min_in) {
        warnings.push(`A ${r2(railIn)}in guard is under the minimum — ${minText}. ` +
          `Drawn as asked, but it will not pass. ${rule.verify}`);
      } else if (rule.both && railIn < 42) {
        warnings.push(`A ${r2(railIn)}in guard meets the 36in IRC minimum but not ` +
          `California's 42in. Tell Foreman where the job is and it will say which ` +
          `applies.`);
      }
    } else if (!rail && surface > GUARD_NEEDED_FT) {
      warnings.push(`This deck is ${r2(surface)}ft up and has no guard. One is ` +
        `required over ${rule.required_above_in}in — ${minText}. Settle the height ` +
        `with Foreman and it will be drawn.`);
    }

    /* ── notes ────────────────────────────────────────────────────────────── */
    const notes = [];
    if (rail && surface > GUARD_NEEDED_FT && railIn >= rule.min_in) {
      notes.push(rule.both
        ? `Guard ${r2(railIn)}in above the deck — clears the 36in IRC minimum and ` +
          `California's 42in. ${rule.verify}`
        : `Guard ${r2(railIn)}in above the deck — ${rule.state} requires ` +
          `${rule.min_in}in (${rule.basis}). ${rule.verify}`);
    }
    if (surface > 0.5) notes.push(`Deck surface ${r2(surface)}ft above grade.`);
    if (spanNote) notes.push(`Joists: ${spanNote}.`);
    if (fSize > 0) {
      notes.push(fOnGrade
        /* No excavation, so no frost line to confirm — the pad bears on the surface
           and the note that belongs on a buried footing would be wrong advice here. */
        ? `Pads ${r2(fSize)}ft thick bearing on grade. Posts start on top of them, ` +
          `not at grade. Nothing is dug.`
        : `Footings shown ${r2(fSize)}ft deep — an assumption, not a measurement. ` +
          `Confirm local frost depth.`);
    }
    else if (surface > 0.5) notes.push("Footing depth not settled — not drawn. Ask Foreman and it will be.");
    /* Cite the table whenever a span was actually checked and cleared. This used to
       be gated on there being NO warnings at all, so an unrelated complaint — about
       the guard height, say — silently stripped the attribution off a span figure
       that was perfectly good. One subject's warning should not erase another
       subject's source. */
    if (Spans && Spans.SOURCE && spanNote) notes.push(Spans.SOURCE);

    const counts = {};
    for (const mm of members) counts[mm.code] = (counts[mm.code] || 0) + 1;

    const hardware = deriveHardware(members, { jSize, pSize, rSize, railSpec, jOC });

    return {
      schema: 2,
      kind: "deck",
      members,
      hardware,
      // Only a buried footing puts anything below the line; an on-grade pad is above it.
      extent: { l_ft: L, w_ft: W, height_ft: surface, below_ft: fOnGrade ? 0 : fSize, stated: true },
      wall: "house wall",
      key_title: "Framing key — verify on site before you cut",
      warnings,
      notes,
      counts: Object.assign({ total: members.length }, counts)
    };
  }


  /* ─────────────────────────────────────────────────────────────────────────
     HARDWARE, COUNTED FROM THE GEOMETRY.

     The item list already sources hardware -- Foreman writes "galvanized joist
     hanger" into the plan and the search picks it up. What it could not do was
     COUNT it: the drawing knew there were 31 joists and the list did not, so the
     two were free to disagree and nothing caught it.

     This reads the finished members and works the hardware out from how they
     meet, which is the only thing that decides it:

        flush framing  -> a hanger.  The stick's end face is against the side of
                          its carrier, both in the same horizontal band. It is
                          held by the hanger and nothing else.
        bearing        -> a tie.     The stick crosses over the carrier and rests
                          on its top. Gravity holds it down; the tie holds it on.

     Nothing here knows what a deck is. A thing invented on site gets its hardware
     because it HAS these connections, not because somebody wrote a rule for that
     kind of job. Hanger size follows the stick it carries -- a 2x10 joist takes a
     2x10 hanger -- so nothing needs to be chosen.
     ───────────────────────────────────────────────────────────────────────── */
  const SPANS_ON  = new Set(["JO"]);                 // sticks that land on something
  const CARRIES   = new Set(["LD", "RM", "HD", "BM"]);

  function deriveHardware(members, info) {
    const T    = 1 / 48;                              // a quarter inch, in feet
    const near = (a, b) => Math.abs(a - b) < T;
    const out  = [];
    const add  = (key, label, qty, note) => {
      if (qty <= 0) return;
      const hit = out.find(o => o.key === key);
      if (hit) hit.qty += qty;
      else out.push({ key, label, qty, note: note || "" });
    };

    const carriers = members.filter(m => CARRIES.has(m.code));
    let hangers = 0, ties = 0;

    for (const j of members) {
      if (!SPANS_ON.has(j.code)) continue;
      const alongZ = j.d >= j.w;                      // the way this stick runs
      const a0 = alongZ ? j.z : j.x;
      const a1 = a0 + (alongZ ? j.d : j.w);
      const k0 = alongZ ? j.x : j.z;                  // and its width, across the run
      const k1 = k0 + (alongZ ? j.w : j.d);

      for (const c of carriers) {
        const cA0 = alongZ ? c.z : c.x, cA1 = cA0 + (alongZ ? c.d : c.w);
        const cK0 = alongZ ? c.x : c.z, cK1 = cK0 + (alongZ ? c.w : c.d);
        if (Math.min(k1, cK1) - Math.max(k0, cK0) <= T) continue;   // they never meet

        const bearing = near(c.y + c.h, j.y);                        // stick sits on top
        const sameBand = Math.min(j.y + j.h, c.y + c.h) - Math.max(j.y, c.y) > T;

        if (bearing && cA0 < a1 - T && cA1 > a0 + T) { ties++; continue; }
        if (sameBand && (near(a0, cA1) || near(a1, cA0))) hangers++;
      }
    }

    add("hanger", `galvanized joist hanger for ${info.jSize}`, hangers,
        "one at every end that lands on a face — ledger, rim and header");
    add("tie", "galvanized hurricane tie", ties,
        "one where each joist crosses a beam and bears on it");

    /* A post standing on concrete is held by a base; a beam landing on a post by a
       cap. Same test as above, one level down: what touches what. */
    let bases = 0, caps = 0;
    const pads  = members.filter(m => m.code === "FT");
    const posts = members.filter(m => m.code === "PO");
    for (const p of posts) {
      if (pads.some(f => near(f.y + f.h, p.y) &&
            Math.min(p.x + p.w, f.x + f.w) - Math.max(p.x, f.x) > T &&
            Math.min(p.z + p.d, f.z + f.d) - Math.max(p.z, f.z) > T)) bases++;
    }
    for (const b of members) {
      if (b.code !== "BM") continue;
      caps += posts.filter(p => near(p.y + p.h, b.y) &&
        Math.min(b.x + b.w, p.x + p.w) - Math.max(b.x, p.x) > T &&
        Math.min(b.z + b.d, p.z + p.d) - Math.max(b.z, p.z) > T).length;
    }
    add("base", `galvanized post base for ${info.pSize}`, bases, "post to concrete");
    add("cap",  `galvanized post cap for ${info.pSize}`,  caps,  "beam bearing on a post");

    /* A guard post is the one connection a drawing cannot imply: it is not holding
       up weight, it is resisting a 200lb shove at the top, and that is all in the
       bolts. Two per post, which is what the note on the post already says. */
    if (info.railSpec) {
      const guards = members.filter(m =>
        m.code === "RP" || (m.code === "PO" && /continuous/.test(m.note || ""))).length;
      add("guardbolt", "1/2in galvanized through-bolt with washers", guards * 2,
          "two per guard post, into full-depth blocking — not lags");
    }

    /* The ledger carries half the deck into the house. Its fasteners are counted off
       its own length, not guessed: a pair every 16in is the usual staggered run. */
    const ledgerFt = members.filter(m => m.code === "LD")
      .reduce((n, m) => n + Math.max(m.w, m.d), 0);
    if (ledgerFt > 0) {
      add("ledger", "1/2in galvanized structural screw for ledger",
          Math.ceil(ledgerFt / (16 / 12)) * 2,
          "staggered pairs at 16in o.c. — confirm the pattern against the span");
      add("flashing", "galvanized ledger flashing", Math.ceil(ledgerFt / 10),
          "10ft lengths over the ledger, lapped");
    }

    return out;
  }

  /* ─────────────────────────────────────────────────────────────────────────
     ONE EXPANSION, ANY VIEW.

     expandDeck builds the job once, in world space. This turns that into a sheet the
     renderer can draw, for whichever view was asked for. Nothing is recomputed and
     nothing is thrown away: the footing a plan cannot show is still in `members`,
     waiting for somebody to ask for the section.

     `grade_ft` is how far above the BOTTOM of the drawing area the ground sits. With
     nothing buried it is 0 and the sheet is laid out exactly as it always was.
     ───────────────────────────────────────────────────────────────────────── */
  function sheetFor(built, view, title) {
    if (!built || !Array.isArray(built.members)) return null;
    const v = String(view || "plan").toLowerCase();
    let members = built.members;

    let areaW, areaH, gradeFt = 0;
    const b = Space && typeof Space.bounds === "function" ? Space.bounds(members) : null;

    /* NOTHING MAY FALL OFF THE LEFT OF THE SHEET.
       A repeat is placed on its CENTRE, so a group that runs "from 0" puts half of
       its first box at a negative coordinate — and a 1ft post hole centred on x=0
       reaches back to -0.5. The sheet starts at 0, so that half foot was being drawn
       outside the drawing area, where it is clipped or sits on the border.
       Shifting the whole job right by however far it overhangs costs nothing: these
       are relative positions, and the dimensions measure between items, not from the
       edge of the paper. Vertical is NOT shifted — y is measured from grade and that
       is the one coordinate with an absolute meaning.

       A STATED SIZE STILL WINS. If the person said the deck is 40ft, the sheet says
       40ft and a pad that reaches half a foot past the corner post is allowed to run
       to the edge — growing the paper to 41'-2" would answer a question nobody asked
       and contradict the conversation. The fit-the-contents rule applies only where
       no size was given, which is exactly when the drawing has to work it out. */
    const sized = built.extent && built.extent.stated === true;
    const dx = b && !sized ? -Math.min(0, b.x0) : 0;
    const dz = b && !sized ? -Math.min(0, b.z0) : 0;
    if (dx || dz) {
      members = members.map(m => Object.assign({}, m, { x: r2(m.x + dx), z: r2(m.z + dz) }));
    }
    const fit = (stated, high) => sized ? stated : Math.max(stated, high);

    if (v === "plan") {
      areaW = fit(built.extent.l_ft, b ? b.x1 + dx : 0);
      areaH = fit(built.extent.w_ft, b ? b.z1 + dz : 0);
    } else {
      // Vertical views need room for whatever is underground.
      const low  = b ? Math.min(0, b.y0) : 0;
      const high = b ? Math.max(built.extent.height_ft, b.y1) : built.extent.height_ft;
      areaW   = v === "section"
        ? fit(built.extent.w_ft, b ? b.z1 + dz : 0)
        : fit(built.extent.l_ft, b ? b.x1 + dx : 0);
      areaH   = Math.max(0.5, high - low);
      // `|| 0` is not redundant: when nothing is buried `low` is 0 and -0 comes out,
      // which serializes into the stored sheet as "-0". Harmless to draw, confusing
      // to read back, and the sort of thing that makes someone doubt the geometry.
      gradeFt = -low || 0;                  // 0 when nothing is buried
    }

    /* WHAT TO DIMENSION, WITHOUT KNOWING WHAT THE THING IS.
       The useful number on a plan is the spacing of whatever repeats most — joists
       at 16in, plants at 30in, fence posts at 8ft. So find the group with the most
       copies and measure its first gap, rather than looking for a code called "JO".
       Then do the same for the next-most-repeated group on the other axis, which on
       a deck is the beam bays and on a bed is the rows. */
    const dimensions = [];
    if (v === "plan") {
      const spread = (axis) => {
        const by = {};
        for (const m of members) (by[m.code] = by[m.code] || []).push(m);
        let best = null;
        for (const code of Object.keys(by)) {
          const vals = [...new Set(by[code].map(m => r2(m[axis] + m[EXTENT[axis]] / 2)))]
            .sort((p, q) => p - q);
          if (vals.length > 1 && (!best || vals.length > best.vals.length)) best = { code, vals };
        }
        return best;
      };
      const along = spread("x");
      if (along) {
        const gap = along.vals[1] - along.vals[0];
        /* To the nearest eighth of an inch. Coordinates carry three decimals of a
           foot, so 16in centres come back as 15.996 — true to within four
           thousandths of an inch, and wrong on a drawing, where nobody measures
           like that. The geometry keeps its precision; only the label is rounded. */
        const eighths = Math.round(gap * 12 * 8) / 8;
        dimensions.push({ from: [along.vals[0], areaH / 2], to: [along.vals[1], areaH / 2],
                          text: gap < 3 ? `${eighths}in o.c.` : `${Math.round(gap * 100) / 100}ft o.c.` });
      }
      const out = spread("z");
      if (out && out.code !== (along && along.code)) {
        for (let i = 1; i < out.vals.length && dimensions.length < 4; i++) {
          dimensions.push({ from: [areaW / 2, out.vals[i - 1]], to: [areaW / 2, out.vals[i]],
                            text: `${r2(out.vals[i] - out.vals[i - 1])}ft` });
        }
      }
    } else if (built.extent.height_ft > 0.5) {
      dimensions.push({ from: [0, 0], to: [0, built.extent.height_ft],
                        text: `${r2(built.extent.height_ft)}ft above grade` });
      if (built.extent.below_ft > 0) {
        dimensions.push({ from: [0, -built.extent.below_ft], to: [0, 0],
                          text: `${r2(built.extent.below_ft)}ft below grade` });
      }
    }

    /* A SECTION COLLAPSES A DIMENSION, SO IT COLLAPSES DUPLICATES TOO.
       Twelve posts spread along forty feet land on two positions when you look along
       the length — and without this the same box is drawn six times, each with its own
       label, so the sheet reads "FT FT FT FT" in a pile. One member per visible
       position is what a section means. The hidden ones are still in `members`; they
       just are not drawn twice in a view that cannot tell them apart.
       Plans are left alone: there, every item is genuinely in its own place. */
    /* ── A SECTION IS A CUT, NOT A PILE ──────────────────────────────────────
       A section looks ALONG an axis, and everything on that axis lands on the page.
       On a 40ft deck that stacked eleven posts into 1.8in of paper: a bearing post at
       x=0 drawn an inch from a guard post at x=4, reading as one post spliced out of
       two pieces. It cost most of a day in false alarms, because the framing was
       right every time and the drawing said otherwise.
       The cure is what a section actually is: a plane through the job, showing the
       members the plane passes through. Not everything behind it.
       The plane goes where it teaches the most — the position cut by the greatest
       number of DIFFERENT members, which on a deck is a post line, where the cut
       catches footing, post, beam, joist, decking, rim and guard in one slice. Ties
       go to the cut nearest the middle, because a section through the end of a job
       is a special case and a section through the middle is the job.
       Only a section is cut. An elevation is a view from outside and is SUPPOSED to
       show every post along the length; cutting that would delete the drawing. */
    /* WHAT IS DRAWN AND WHAT IS BOUGHT ARE TWO DIFFERENT LISTS.
       The cut below narrows what the SHEET shows. It must not narrow what the KEY
       counts: a section that draws two posts is right, and a key that then orders two
       posts for a twelve-post deck is how somebody ends up short on site. The block
       further down totals quantities, and it totals from whatever `members` holds — so
       the full list is kept here and the cut goes into its own variable. Caught by
       three suites the first time this was written without it. */
    const allMembers = members;
    let cutAt = null;
    if (v === "section" && Space && typeof Space.project === "function" && members.length) {
      const pr   = members.map(mm => ({ m: mm, p: Space.project(mm, v) }));
      /* The job's own extent, NOT the bounding box of everything drawn. Stairs hang
         off the ends — on this deck they reach x=-12.6 and x=52.6 — so a margin
         measured off the bounding box is 65ft wide and excludes nothing. Measured off
         the deck it is 40ft, and the ends are the ends. */
      const ext  = built.extent || {};
      const full = [
        Math.min.apply(null, pr.map(o => o.p.away)),
        Math.max.apply(null, pr.map(o => o.p.away + o.p.away_size))
      ];
      const lo   = v === "section" && ext.l_ft > 0 ? 0 : full[0];
      const hi   = v === "section" && ext.l_ft > 0 ? ext.l_ft : full[1];
      const mid  = (lo + hi) / 2;
      /* Candidates: the centre of everything short enough along the view axis to be a
         thing the cut can land ON, rather than something it runs parallel to. */
      const span = full[1] - full[0];        // how long a member may be and still be "short"
      let cands = pr.filter(o => o.p.away_size < span * 0.5)
                    .map(o => o.p.away + o.p.away_size / 2);
      /* KEEP AWAY FROM THE ENDS.
         Scoring by "most kinds of member" alone put the first cut at x=40 — the end
         of the deck — because an end has everything a middle bay has PLUS the end
         rim, the stair and the header round the cutout. It is the busiest slice and
         the least representative one. A section is meant to show the typical bay;
         the special conditions at an end are a detail drawing, not this.
         So the ends are out of the running unless nothing else is left. */
      const margin = (hi - lo) * 0.15;       // measured off the JOB, not the bounding box
      const inner  = cands.filter(at => at > lo + margin && at < hi - margin);
      cands = (inner.length ? inner : cands).concat(mid);
      const cut = (at) => pr.filter(o => at >= o.p.away - 1e-6 &&
                                         at <= o.p.away + o.p.away_size + 1e-6);
      let best = null;
      for (const at of cands) {
        const hits  = cut(at);
        const kinds = new Set(hits.map(o => o.m.code)).size;
        if (!best || kinds > best.kinds ||
            (kinds === best.kinds && Math.abs(at - mid) < Math.abs(best.at - mid))) {
          best = { at, kinds, n: hits.length };
        }
      }
      /* A cut that catches almost nothing is worse than no cut. That happens on a job
         with no repeating member to land on, and there the old behaviour is right. */
      if (best && best.kinds >= 3) {
        cutAt = r2(best.at);
        const keep = new Set(cut(cutAt).map(o => o.m));
        /* NOTHING DISAPPEARS FROM THE KEY.
           A cut can legitimately miss a whole material — at a post line the guard IS
           the continuous post, so no separate guard post stands there — and the sheet
           would then carry no guard posts at all, in the drawing AND in the key. The
           drawing is right; the key is not. Somebody ordering from that sheet comes up
           short on exactly the members the cut happened to pass between.
           So a code the cut missed keeps its nearest instance, drawn beyond the plane.
           That is the drafting convention for it, and it costs one member per code
           rather than the forty feet of pile this replaced. */
        const present = new Set(Array.from(keep).map(mm => mm.code));
        const beyond  = new Set();
        for (const o of pr) {
          if (present.has(o.m.code)) continue;
          const nearest = pr
            .filter(q => q.m.code === o.m.code)
            .sort((a, b) => Math.abs(a.p.away + a.p.away_size / 2 - cutAt) -
                            Math.abs(b.p.away + b.p.away_size / 2 - cutAt))[0];
          if (nearest) { keep.add(nearest.m); beyond.add(nearest.m); present.add(o.m.code); }
        }
        /* MARKED, BECAUSE IT IS NOT AT THE CUT.
           A guard post and the bearing post it sits beside are at the same place in
           section and differ only along the length, so one added back for the key
           lands about an inch from the other on the page — the very artefact this
           whole change exists to remove, in miniature. It is kept because the key
           must order it, and flagged because the drawing should not pretend it was
           found at the plane. A renderer can show `beyond` lighter or dashed, which
           is the drafting convention; until it does, it is at least labelled in the
           data rather than silently wrong. */
        members = members
          .filter(mm => keep.has(mm))
          .map(mm => beyond.has(mm) ? Object.assign({}, mm, { beyond: true }) : mm);
      }
    }

    let visible = members;
    if (v !== "plan" && Space && typeof Space.project === "function") {
      const seen = new Set();
      visible = members.filter(mm => {
        const pr = Space.project(mm, v);
        const key = [mm.code, r2(pr.u), r2(pr.v), r2(pr.uw), r2(pr.vh)].join("|");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      /* The drawing shows what is visible; the KEY has to report what gets bought.
         Hiding eleven of twelve posts behind the twelfth is correct for a section and
         wrong for a materials list, so the first survivor of each code carries the real
         total and the rest count as nothing. The two numbers can then differ honestly:
         two posts drawn, twelve posts ordered. */
      const total = {};
      for (const mm of allMembers) total[mm.code] = (total[mm.code] || 0) + 1;
      const used = {};
      visible = visible.map(mm => {
        const first = !used[mm.code];
        used[mm.code] = true;
        return Object.assign({}, mm, { qty: first ? total[mm.code] : 0 });
      });
    }

    /* The renderer draws at most MAX_ITEMS on one sheet. The generator can produce more
       than that from a single line of spec — 250ft of joists at 6in centres is 501 —
       so if a sheet is going to be cut short, the sheet says so rather than quietly
       losing whatever happened to be last in the list. */
    const SHEET_LIMIT = 400;
    if (visible.length > SHEET_LIMIT && !built.warnings.some(w => /too many/.test(w))) {
      built.warnings.push(
        `${visible.length} members is more than one sheet shows (${SHEET_LIMIT}). ` +
        `Only the first ${SHEET_LIMIT} are drawn — split the job or draw it in parts.`);
    }

    const legendNote = built.warnings.length
      ? built.warnings[0]
      : (built.notes.find(n => /allowed/.test(n)) || built.notes[0] || "");

    return {
      schema: 2,
      view: v,
      title: title || "Framing plan",
      to_scale: true,
      area: { w_ft: r2(areaW), h_ft: r2(areaH) },
      /* Where the section was cut, in feet along the axis looked down. A section
         without this is ambiguous: the reader cannot tell which slice they have. */
      cut_at_ft: cutAt,
      grade_ft: r2(gradeFt),
      items: visible,
      dimensions: dimensions.slice(0, 4),
      /* A deck is attached to a house; a planting bed is not. The edge is drawn only
         when the job actually has one, which the spec says and this does not guess. */
      edges: v === "plan" && built.wall
        ? [{ side: "top", label: String(built.wall).toUpperCase(), style: "wall" }] : [],
      legend_title: built.key_title || "Build key — verify on site before you cut",
      legend_note: legendNote
    };
  }

  /* ------------------------------------------------- the universal build ---- */

  /* ─────────────────────────────────────────────────────────────────────────
     THREE PRIMITIVES. THERE IS NO FOURTH.

        a BOX      position and extent in x, y, z.  y may be negative.
        a REPEAT   N copies of a box along one axis.
        UNDER      a box beneath each box of another group.

     Everything physical that has been asked for is made of those three, and so is
     everything nobody has asked for yet. A deck is boxes repeated along x with
     footings UNDER the posts. A planting bed is boxes repeated along x with holes
     UNDER the plants. A retaining wall, a pergola, a chicken run, a french drain,
     a skate ramp, a shelving unit, a raised bed: the same three.

     WHICH IS WHY THERE IS NO LIST OF JOB TYPES BELOW.

     A switch statement with `deck` and `fence` and `shed` in it means every new
     thing a person invents waits on somebody adding its case. A hole is a footing
     is a trench is a post base is a pond — one negative number, and no new code
     for any of them.

     What the model supplies is judgement: what the thing is made of, how the parts
     relate, where they sit. What this does is arithmetic: 31 of them at 1.333ft
     centres, each placed exactly. The split is the same as it ever was; only the
     vocabulary got smaller.
     ───────────────────────────────────────────────────────────────────────── */

  const AXES = ["x", "y", "z"];
  const EXTENT = { x: "w", y: "h", z: "d" };
  const numOr = (v, dflt) => { const n = Number(v); return Number.isFinite(n) ? n : dflt; };

  /* WHERE THE COPIES GO ALONG ONE AXIS.
     Five ways to say it, because five ways is how people actually describe
     repetition out loud, and accepting only one of them just pushes the arithmetic
     back into the model, which is the thing that was too slow.

        oc_in / oc_ft   "16 inches on centre"          spacing given
        count           "five of them, evenly"         number given
        max_ft          "no more than 8ft apart"       a limit, not a spacing
        at: [..]        "at 2, 7 and 11"               listed outright
        neither         one of it                                             */
  function positions(rep, label, warnings) {
    if (!rep || typeof rep !== "object") return [0];
    if (Array.isArray(rep.at)) {
      const list = rep.at.map(Number).filter(Number.isFinite);
      return list.length ? list : [0];
    }

    const from = numOr(rep.from, 0);
    const to   = numOr(rep.to, from);
    const span = to - from;

    const evenly = (n) => n <= 1 ? [from]
      : Array.from({ length: n }, (_, i) => from + span * i / (n - 1));

    const count = Number(rep.count);
    if (Number.isFinite(count) && count >= 1) return evenly(Math.round(count));

    const maxFt = Number(rep.max_ft);
    if (Number.isFinite(maxFt) && maxFt > 0 && span > 0) {
      /* "no more than 8ft apart" is a ceiling, not a spacing. Four posts over 30ft
         is 10ft bays and breaks it; five is 7.5ft and does not. Round the bays UP
         and the spacing comes out under the limit by construction. */
      return evenly(Math.max(2, Math.ceil(span / maxFt) + 1));
    }

    let step = Number(rep.oc_ft);
    if (!Number.isFinite(step) || step <= 0) {
      const inches = Number(rep.oc_in);
      step = Number.isFinite(inches) && inches > 0 ? inches / IN_PER_FT : NaN;
    }
    if (!Number.isFinite(step) || step <= 0) return [from];
    if (span <= 0) return [from];

    const LIMIT = 2000;
    const out = [];
    for (let p = from; p <= to + 1e-6 && out.length < LIMIT; p += step) out.push(p);
    if (out.length >= LIMIT) {
      warnings.push(`${label}: stopped at ${LIMIT} copies. Draw this in parts.`);
    } else if (rep.close !== false && out.length && Math.abs(out[out.length - 1] - to) > 0.02) {
      /* 40ft at 16in centres leaves 4in over. On a real deck the last joist still
         lands on the end of the frame; it just sits closer to its neighbour. */
      out.push(to);
    }
    return out;
  }

  /* HOW BIG ONE BOX IS. Three ways, in the order they beat each other:
        size:   explicit feet          always wins — it was stated
        member: a lumber size          looked up, oriented by how it is installed
        neither: a thin default        so an under-described thing still draws

     `lay` says which way up a member goes. Default comes from its name: a post
     stands, a joist is on edge. On edge means the DEPTH is vertical — a 4x8 beam
     is 3.5in across and 7.25in tall. Drawing it the other way round is drawing a
     flat beam, which is a different and much weaker thing. */
  function extentsFor(g, runAxis, warnings, label) {
    const size = g.size && typeof g.size === "object" ? g.size : {};
    const ext = {
      w: Number(size.w), h: Number(size.h), d: Number(size.d)
    };

    if (g.member) {
      const s = section(g.member);
      if (s.guessed) warnings.push(`${label}: "${g.member}" is not a size this knows. Drawn at a nominal width.`);
      const named = Lumber && typeof Lumber.orientation === "function"
        ? Lumber.orientation(g.name || String(g.member)) : "";
      const lay = String(g.lay || "").toLowerCase()
        || (named === "vertical" ? "upright" : named === "sheet" ? "flat" : "edge");
      const others = AXES.filter(a => a !== runAxis);
      const put = {};
      if (runAxis === "y") {                         // it stands up: both others horizontal
        put[others[0]] = s.t_ft; put[others[1]] = s.w_ft;
      } else {
        const flat = runAxis !== "y" && (lay === "flat" || lay === "upright" && false);
        const sideways = others.find(a => a !== "y");
        put.y          = flat ? s.t_ft : s.w_ft;     // on edge: depth is vertical
        put[sideways]  = flat ? s.w_ft : s.t_ft;
      }
      for (const a of AXES) {
        const k = EXTENT[a];
        if (!Number.isFinite(ext[k]) && Number.isFinite(put[a])) ext[k] = put[a];
      }
    }

    for (const a of AXES) {
      const k = EXTENT[a];
      if (!Number.isFinite(ext[k]) || ext[k] < 0) ext[k] = undefined;
    }
    return ext;
  }

  /* ONE GROUP BECOMES ITS BOXES. */
  function placeGroup(g, i, byCode, warnings) {
    const code = String(g.code || ("G" + (i + 1))).slice(0, 3).toUpperCase();
    const name = String(g.name || g.member || code);
    const label = `"${name}"`;
    const out = [];
    const colour = Number.isFinite(Number(g.color_role)) ? Number(g.color_role) : undefined;
    const carry = (m) => {
      if (g.note) m.note = String(g.note);
      if (colour !== undefined) m.color_role = colour;
      return m;
    };

    /* ───── UNDER: the primitive that makes a hole and a footing the same object.
       The parent decides where in x and z and how wide, unless this says otherwise.
       This decides how deep. Nothing here knows or cares which one it is. */
    if (g.under) {
      const parents = byCode[String(g.under).toUpperCase()];
      if (!parents || !parents.length) {
        warnings.push(`${label} goes under "${g.under}", which is not in this build. Not drawn.`);
        return out;
      }
      const depth = Number(g.depth_ft);
      if (!Number.isFinite(depth) || depth <= 0) {
        /* NEVER INVENT A DEPTH. How deep a footing or a hole goes depends on frost,
           on soil, on what is being planted — things settled in the conversation,
           not guessable from a table. A missing depth is reported by name so it can
           be asked for; a made-up one would be drawn with total confidence. */
        warnings.push(`${label}: depth not settled — not drawn. Ask Foreman and it will be.`);
        return out;
      }
      /* BURIED, OR BEARING ON GRADE. Two different things, and the figure means the
         opposite in each: how far DOWN a hole goes, or how THICK the concrete is.
           buried    top at the parent's foot, extends down      a footing, a hole
           on grade  bottom at grade, comes up                   a pad after grading
         A pad on grade lifts whatever stands on it — grade, then four inches of pad,
         THEN the post. So the parent is stood back up on top of it, keeping its top
         where it was and losing the height from the bottom, which is what actually
         happens on site. Without that the post is poured into its own footing. */
      const size = g.size && typeof g.size === "object" ? g.size : {};
      const onGrade = g.on_grade === true ||
                      /\bon[\s_-]?grade\b|\bsurface\b/i.test(String(g.bears || ""));
      for (const p of parents) {
        const w = numOr(size.w, p.w), d = numOr(size.d, p.d);
        const top = numOr(g.top_ft, p.y);
        out.push(carry({
          code, name,
          x: r2(p.x + p.w / 2 - w / 2),
          y: r2(onGrade ? 0 : top - depth),
          z: r2(p.z + p.d / 2 - d / 2),
          w: r2(w), h: r2(depth), d: r2(d)
        }));
      }
      /* WHERE THE PARENT MEETS THE CONCRETE. One rule covers all three cases, because
         they differ only in two numbers:

           dug, bearing on top       concrete -2 → 0,    post starts  0
           on grade, bearing on top  concrete  0 → 0.33, post starts  0.33
           set into the concrete     post starts (top of concrete − embed), either way

         The parent keeps its TOP and loses or gains the difference at the bottom:
         a pad does not push a deck surface up, it makes the post shorter.
         A parent whose foot is nowhere near this concrete is left alone — somebody
         said where it goes, and a stated position wins here as everywhere else. */
      const embed = Math.min(Math.max(numOr(g.embed_ft, 0), 0), depth);
      for (const p of parents) {
        const cBottom = onGrade ? 0 : -depth;
        const cTop    = onGrade ? depth : 0;
        if (p.y < cBottom - 1e-6 || p.y > cTop + 1e-6) continue;   // not bearing on this
        const wasTop = p.y + p.h;
        const foot = r2(cTop - embed);
        if (Math.abs(foot - p.y) < 1e-6) continue;
        p.y = foot;
        p.h = r2(Math.max(wasTop - foot, 0.01));
      }
      return out;
    }

    /* ───── BELOW: the stack.
       "My top is the bottom of that." Decking on joists on beams on posts; siding on
       sheathing on studs; mulch on soil on fabric on gravel; roofing on sheathing on
       rafters. One rule, and the heights fall out of the real lumber depths instead
       of being typed in by hand and drifting by an eighth of an inch.

       This is what the deck shorthand was doing privately. Stacking is not something
       decks do — it is something CONTINUOUS THINGS do, and a fence is continuous
       until a gate interrupts it, which is what `gaps` is for.

       `under` and `below` are the two halves of the same idea and differ in exactly
       one way: `under` is for a thing whose depth was DECIDED (a footing, a hole)
       and leaves a stated gap; `below` is for a thing whose thickness is a FACT
       (a 2x8 is 7-1/4in) and touches what it carries. */
    let stackTop = null;
    if (g.below) {
      const above = byCode[String(g.below).toUpperCase()];
      if (!above || !above.length) {
        warnings.push(`${label} stacks below "${g.below}", which is not in this build. Not drawn.`);
        return out;
      }
      stackTop = Math.min.apply(null, above.map(p => p.y));
    }

    /* ───── BOX + REPEAT. */
    const runAxis = g.run && AXES.includes(String(g.run.axis)) ? String(g.run.axis) : null;
    const repAxis = g.repeat && AXES.includes(String(g.repeat.axis)) ? String(g.repeat.axis) : null;
    if (runAxis && runAxis === repAxis) {
      warnings.push(`${label} repeats and runs along the same axis. Not drawn.`);
      return out;
    }

    const ext = extentsFor(g, runAxis || "y", warnings, label);
    const at = g.at && typeof g.at === "object" ? g.at : {};

    /* WHERE IT SITS VERTICALLY. Four ways, because all four are things people say:

         at.y            "the bottom is at 4.271"      stated outright
         top_ft          "the top is at 5"             the deck surface
         below           "it hangs off that"           the stack
         to_ft           "...down to grade"            the far end

       top and to together give the height, which is how a post gets its length: it
       is as tall as the gap it fills, not as tall as some number somebody typed. */
    let y = Number(at.y);
    const topFt = Number.isFinite(stackTop) ? stackTop : Number(g.top_ft);
    const toFt  = Number(g.to_ft);
    const spanned = Number.isFinite(topFt) && Number.isFinite(toFt);

    if (spanned) {
      y = Math.min(topFt, toFt);
      ext.h = Math.abs(topFt - toFt);
    } else if (!Number.isFinite(y) && Number.isFinite(topFt)) {
      y = topFt - (Number.isFinite(ext.h) ? ext.h : 0);
    }
    if (!Number.isFinite(y)) y = 0;

    /* When a member RUNS vertically and is also stacked, the stack wins: it is the
       thing that knows where the beam above ended. Writing run.from/run.to as well
       would be the same number in two places, free to disagree. */
    let runFrom = runAxis ? numOr(g.run.from, 0) : 0;
    let runTo   = runAxis ? numOr(g.run.to, runFrom) : 0;
    if (runAxis === "y" && Number.isFinite(topFt)) {
      if (Number.isFinite(toFt)) { runFrom = Math.min(topFt, toFt); runTo = Math.max(topFt, toFt); }
      else if (!Number.isFinite(Number(g.run.to))) {
        warnings.push(`${label} stacks below "${g.below}" but never says where it stops. ` +
                      `Add "to_ft": 0 to take it to grade.`);
        return out;
      } else { runTo = topFt; }
    }
    const gaps = Array.isArray(g.gaps) ? g.gaps
      .map(c => ({ from: numOr(c.from, NaN), to: numOr(c.to, NaN) }))
      .filter(c => Number.isFinite(c.from) && Number.isFinite(c.to) && c.to > c.from) : [];

    const spots = repAxis ? positions(g.repeat, label, warnings) : [0];

    for (const p of spots) {
      const segments = runAxis ? subtractGaps(runFrom, runTo, gaps) : [[0, 0]];
      for (const [a, b] of segments) {
        const m = { code, name };
        for (const axis of AXES) {
          const k = EXTENT[axis];
          if (axis === runAxis) { m[axis] = r2(a); m[k] = r2(Math.max(b - a, 0.01)); continue; }
          const size = Number.isFinite(ext[k]) ? ext[k] : (axis === "y" ? 0.125 : 0.5);
          let pos;
          if (axis === repAxis)   pos = p - size / 2;     // a repeat is placed on its CENTRE
          else if (axis === "y")  pos = y;                // y is stated as its bottom
          else                    pos = numOr(at[axis], 0) - size / 2;
          m[axis] = r2(pos);
          m[k] = r2(size);
        }
        out.push(carry(m));
      }
    }

    /* ───── BEARS_ON: the inverse of UNDER, and the one that makes a SLAB possible.
     *
     * `under` makes one piece of concrete for each thing standing on it — twelve
     * posts, twelve pier blocks, which is right. A slab is the other shape: ONE
     * piece of concrete with many things standing on it. A metal shed lag-bolted to
     * a pad, a pergola on a patio, a row of posts on a single footing. Said with
     * `under` it comes out as a separate little pad under every wall, which is not
     * a slab at all.
     *
     * So this points the other way. The slab is declared once, on its own terms,
     * and whatever stands on it says so. The top is read from the slab, never typed
     * twice, which is the same reason `below` exists.
     *
     * `embed_ft` works here too, for the rare post actually set into the concrete.
     * The default is bolted to the top, because that is what people do. */
    if (g.bears_on) {
      const base = byCode[String(g.bears_on).toUpperCase()];
      if (!base || !base.length) {
        warnings.push(`${label} bears on "${g.bears_on}", which is not in this build. ` +
                      `Drawn where it was placed.`);
      } else {
        const embed = Math.max(numOr(g.embed_ft, 0), 0);
        const overlaps = (a, b) =>
          a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 &&
          a.z < b.z + b.d - 1e-6 && a.z + a.d > b.z + 1e-6;
        const highest = Math.max.apply(null, base.map(s => s.y + s.h));
        for (const m of out) {
          /* The piece it actually stands on, where that can be told apart; a single
             slab is the common case and every member lands on the same one. */
          const under = base.filter(s => overlaps(m, s));
          const top = under.length
            ? Math.max.apply(null, under.map(s => s.y + s.h))
            : highest;
          const foot = r2(top - Math.min(embed, Math.max(...(under.length ? under : base).map(s => s.h))));
          const wasTop = m.y + m.h;
          if (Math.abs(foot - m.y) < 1e-6) continue;
          m.y = foot;
          // Keep the top: a slab makes a wall shorter, it does not raise the roof.
          m.h = r2(Math.max(wasTop - foot, 0.01));
        }
      }
    }

    return out;
  }

  /* THE WHOLE BUILD. Groups in order; `under` can name any group already placed. */
  function expandGroups(spec) {
    const warnings = [];
    const notes = [];
    const members = [];
    const byCode = {};
    const groups = Array.isArray(spec.groups) ? spec.groups : [];

    if (!groups.length) return null;

    for (let i = 0; i < groups.length; i++) {
      const g = groups[i] && typeof groups[i] === "object" ? groups[i] : null;
      if (!g) continue;
      const made = placeGroup(g, i, byCode, warnings);
      const code = made.length ? made[0].code : null;
      if (code) byCode[code] = (byCode[code] || []).concat(made);
      for (const m of made) members.push(m);
    }

    if (!members.length) return null;

    /* SPAN CHECKING IS NOT A DECK FEATURE EITHER.
       Any repeating member that runs between supports has a published limit: deck
       joists, floor joists, ceiling joists, rafters. The condition is the same every
       time — a lumber size, a spacing, a species, a clear run — so it is checked
       wherever it is found rather than only where somebody wrote "deck".
       A group opts in by giving `species`, because an unchecked guess at the species
       is how you get a confident wrong answer about whether a floor holds. */
    if (Spans && typeof Spans.joist === "function") {
      for (const g of groups) {
        if (!g || !g.member || !g.species || !g.repeat || !g.run) continue;
        const oc = Number(g.repeat.oc_in);
        const run = Math.abs(numOr(g.run.to, 0) - numOr(g.run.from, 0));
        if (!Number.isFinite(oc) || oc <= 0 || !(run > 0)) continue;
        const name = String(g.name || g.member);
        const allowed = Spans.joist({ size: g.member, spacing_in: oc, species: g.species });
        if (!allowed || !isFinite(allowed.max_span_ft)) {
          warnings.push(`No published span for ${g.member} at ${oc}in o.c. in ${g.species}. ` +
                        `"${name}" is drawn but not checked.`);
        } else if (run > allowed.max_span_ft + 0.01) {
          warnings.push(`${g.member} at ${oc}in o.c. in ${allowed.species_group} spans ` +
                        `${allowed.max_span_text}; "${name}" is asked to run ${r2(run)}ft. ` +
                        `Add a support or go deeper.`);
        } else {
          notes.push(`${r2(run)}ft run, ${allowed.max_span_text} allowed ` +
                     `(${g.member} at ${oc}in o.c., ${allowed.species_group})`);
        }
      }
      if (Spans.SOURCE && !warnings.length && notes.length) notes.push(Spans.SOURCE);
    }

    const b = Space && typeof Space.bounds === "function" ? Space.bounds(members) : null;
    const ex = spec.extent && typeof spec.extent === "object" ? spec.extent : {};
    const givenSize = Number.isFinite(Number(ex.l_ft)) && Number.isFinite(Number(ex.w_ft));
    const extent = {
      /* `stated` is the difference between "the deck is 40ft" and "this is as big as
         whatever ended up in it". The first is a decision and is drawn as given; the
         second is an inference and has to grow to fit its own contents. */
      stated: givenSize,
      /* Stated extents win; otherwise the thing is as big as what is in it, which is
         what stops a drawing from cropping its own contents. */
      l_ft:      numOr(ex.l_ft,      b ? Math.max(b.x1, 0.5) : 10),
      w_ft:      numOr(ex.w_ft,      b ? Math.max(b.z1, 0.5) : 10),
      height_ft: numOr(ex.height_ft, b ? Math.max(b.y1, 0.5) : 1),
      below_ft:  numOr(ex.below_ft,  b ? Math.max(-b.y0, 0)  : 0)
    };

    /* Anything real has a thickness. A slab drawn as a line is a slab nobody can
       pour, so the sheet names what is missing instead of guessing a number. */
    if (Space && typeof Space.missingThickness === "function") {
      for (const bad of Space.missingThickness(members)) {
        warnings.push(`${bad.name || "An item"} has no ${bad.missing.join(" or ")}. ` +
                      `Settle it with Foreman and it will draw.`);
      }
    }
    if (spec.note) notes.push(String(spec.note));

    return {
      schema: 2,
      kind: String(spec.kind || spec.of || "build"),
      members, extent, warnings, notes,
      wall: spec.wall ? String(spec.wall) : null,
      key_title: spec.key_title ? String(spec.key_title) : null,
      counts: { total: members.length }
    };
  }

  /* -------------------------------------------------------------- router ---- */

  /* `deck` is a SHORTHAND over the same three primitives, not a parallel system:
     it saves the model from restating the stack that every deck shares. It is the
     only one, and there will not be a second — a job this does not name is written
     as groups, which is the general case and can express anything the shorthand
     can. If the deck shorthand ever disagrees with groups, groups is right. */
  const BUILDERS = { deck: expandDeck, build: expandGroups, groups: expandGroups };

  /* Pattern defaults sit UNDER the spec, never over it. If the conversation settled on
     2x10 joists, 2x10 is what gets built — a default that could overrule the person is
     not a default, it is an override, and it would quietly contradict the thing they
     just agreed with Foreman.
     One level deep is enough: the spec's shape is flat objects of scalars. */
  function withDefaults(spec, defaults) {
    if (!defaults || typeof defaults !== "object") return spec;
    const out = Object.assign({}, defaults, spec);
    for (const k of Object.keys(defaults)) {
      const d = defaults[k], s = spec[k];
      const plain = (v) => v && typeof v === "object" && !Array.isArray(v);
      if (plain(d) && plain(s)) out[k] = Object.assign({}, d, s);
    }
    return out;
  }

  /* `defaults` is optional. Everything works without it — it is a convenience that
     saves the model from restating what every deck has in common, not a dependency.
     An unreachable or empty patterns table must never stop a drawing. */
  function expand(spec, defaults) {
    if (!spec || typeof spec !== "object") return null;
    const kind = String(spec.spec || spec.type || "").toLowerCase();
    const builder = BUILDERS[kind];
    if (!builder) return null;              // no pattern: the caller falls back to the model
    return builder(withDefaults(spec, defaults));
  }

  return {
    expand: expand,
    sheetFor: sheetFor,
    withDefaults: withDefaults,
    expandDeck: expandDeck,
    expandGroups: expandGroups,
    positions: positions,
    subtractGaps: subtractGaps,
    section: section,
    kinds: Object.keys(BUILDERS)
  };
});
