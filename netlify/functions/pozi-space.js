/* pozi-space.js — the coordinate system every POZi drawing is built in.
 *
 * ONE WORLD. THREE AXES. NO AXIS CHANGES MEANING BETWEEN VIEWS.
 *
 *   x   along the building face / along the job      + to the right
 *   y   HEIGHT.  0 is GRADE.  + is up, - is UNDERGROUND
 *   z   depth away from the face / out from the house    + away from the viewer
 *
 * All in feet. An item is a box: its MINIMUM corner (x, y, z) and its extents
 * (w, h, d) along those axes. Minimum corner means lowest x, lowest y, lowest z —
 * the same rule in every view, so there is nothing to remember per view.
 *
 * WHY THIS REPLACED WHAT CAME BEFORE
 *
 * The old schema was two-dimensional and "y" meant different things depending on the
 * sheet: depth-from-the-house in a plan, height-above-grade in an elevation. Same
 * letter, two meanings. That cost a deck drawing where every post was buried to its
 * waist, and it is why an earlier attempt at 3D bolted on two extra fields ("thk_ft",
 * "off_ft") that also meant different things per view. A patch on a patch.
 *
 * With one world space those problems do not exist to be solved:
 *
 *   a plan      is this world seen from above        (x across, z down the page)
 *   an elevation is this world seen from the front    (x across, y up the page)
 *   a section   is this world seen from the end       (z across, y up the page)
 *   a 3D view   is this world
 *
 * AND NEGATIVE Y IS THE WHOLE POINT
 *
 * Below grade is not a special case, a flag or a second schema. It is a minus sign.
 *
 *   deck surface        y  5.00   h 0.12
 *   post, above ground  y  0.00   h 5.00
 *   post footing        y -2.00   h 2.00      in the ground
 *   planting hole       y -1.50   h 1.50      in the ground
 *   root ball           y -1.20   h 1.20
 *   frost line          y -1.00   h 0
 *
 * Holes, footings, piers, buried conduit, drainage — one axis, one sign. A section
 * through them is not a feature to build; it is the third projection of data that is
 * already there.
 *
 * Works in a Netlify function (require) and in a browser (window.PoziSpace).
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PoziSpace = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VIEWS = ["plan", "elevation", "section"];

  /* HOW EACH VIEW FLATTENS THE WORLD.
     `across` is the axis that runs left-to-right on the page. `up` is the axis that
     runs up the page — except in a plan, where the second axis runs DOWN the page,
     because a plan is drawn looking down and further-from-the-house reads as further
     down the sheet. `flip` records that difference in one place so no caller has to
     remember it. `depth` is the axis being looked along: it is not drawn, but it is
     what decides what sits in front of what in a 3D view. */
  const PROJECTION = {
    plan:      { across: "x", up: "z", depth: "y", flip: false, label: "looking down" },
    elevation: { across: "x", up: "y", depth: "z", flip: true,  label: "looking at the face" },
    section:   { across: "z", up: "y", depth: "x", flip: true,  label: "looking along the length" }
  };

  const SIZE = { x: "w", y: "h", z: "d" };

  const n = (v, dflt) => {
    const f = Number(v);
    return Number.isFinite(f) ? f : (dflt === undefined ? 0 : dflt);
  };
  const r3 = (v) => Math.round(v * 1000) / 1000;

  /* An item, with every axis present and every extent positive. A negative extent is
     taken as the box being given back-to-front rather than as an error: the corner
     moves and the extent is made positive, which is what the person meant. */
  function normalise(item) {
    const it = item || {};
    let x = n(it.x), y = n(it.y), z = n(it.z);
    let w = n(it.w, 0), h = n(it.h, 0), d = n(it.d, 0);
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    if (d < 0) { z += d; d = -d; }
    return { x: r3(x), y: r3(y), z: r3(z), w: r3(w), h: r3(h), d: r3(d) };
  }

  /* Flatten one item for one view.
     Returns the page rectangle in FEET, with `u` across and `v` up (or down, in a
     plan). The caller scales it; this file never knows about pixels. */
  function project(item, view) {
    const p = PROJECTION[String(view || "plan").toLowerCase()] || PROJECTION.plan;
    const it = normalise(item);
    return {
      u: it[p.across],
      v: it[p.up],
      uw: it[SIZE[p.across]],
      vh: it[SIZE[p.up]],
      // how far away it is along the axis being looked down, for draw order
      away: it[p.depth],
      away_size: it[SIZE[p.depth]],
      flip: p.flip
    };
  }

  /* Is any of this below ground? A plan cannot show it, which is exactly why a drawing
     with buried work in it should offer a section. */
  function belowGrade(items) {
    return (items || []).some(it => n(it.y) < -0.001);
  }

  /* The box every item fits inside. Used to size a sheet, and to tell whether a view
     would show anything at all. */
  function bounds(items) {
    const list = (items || []).map(normalise);
    if (!list.length) return null;
    const b = {
      x0:  Infinity, x1: -Infinity,
      y0:  Infinity, y1: -Infinity,
      z0:  Infinity, z1: -Infinity
    };
    for (const it of list) {
      b.x0 = Math.min(b.x0, it.x); b.x1 = Math.max(b.x1, it.x + it.w);
      b.y0 = Math.min(b.y0, it.y); b.y1 = Math.max(b.y1, it.y + it.h);
      b.z0 = Math.min(b.z0, it.z); b.z1 = Math.max(b.z1, it.z + it.d);
    }
    for (const k of Object.keys(b)) b[k] = r3(b[k]);
    b.below_grade = r3(Math.min(0, b.y0));
    return b;
  }

  /* NOTHING REAL HAS ZERO THICKNESS.
   *
   * A slab is 4in. The compacted base under it is another 4in. Decking is 1-1/2in.
   * Bed fabric is thin but it is not nothing, and the mulch over it is two inches.
   * An item with h = 0 is not a flat thing — it is a thickness nobody wrote down, and
   * that number is usually the one the person most needs: it is how much concrete to
   * order and how deep to dig.
   *
   * So a zero extent is reported, not quietly accepted and not quietly defaulted. A
   * made-up thickness drawn to scale is worse than an admitted gap, because it looks
   * measured.
   */
  function missingThickness(items) {
    return (items || []).map((it, i) => {
      const b = normalise(it);
      const flat = [];
      if (b.h <= 0) flat.push("height");
      if (b.d <= 0) flat.push("depth");
      if (b.w <= 0) flat.push("width");
      return flat.length ? { index: i, name: it && it.name, missing: flat } : null;
    }).filter(Boolean);
  }

  /* Which views would show something. A zero extent makes a view degenerate — but the
     answer to that is usually to supply the missing thickness, not to hide the view,
     so callers should check missingThickness() first and say so. */
  function usefulViews(items) {
    const b = bounds(items);
    if (!b) return [];
    const out = [];
    if (b.x1 - b.x0 > 0.01 && b.z1 - b.z0 > 0.01) out.push("plan");
    if (b.x1 - b.x0 > 0.01 && b.y1 - b.y0 > 0.01) out.push("elevation");
    if (b.z1 - b.z0 > 0.01 && b.y1 - b.y0 > 0.01) out.push("section");
    return out;
  }

  /* ------------------------------------------------------------ v1 bridge --- */

  /* Read an OLD (v1) item into world space.
   *
   * v1 is two-dimensional and its meaning depends on the sheet it was drawn on:
   *   plan       (x, y) is the CENTRE; y is depth from the house
   *   elevation  (x, y) is the BOTTOM-LEFT; y is height above grade
   *
   * This exists so old drawings can be measured, analysed or shown in 3D. It is NOT
   * used to render them: v1 sheets go through the original render path untouched,
   * because the one thing that must never change is how a diagram somebody already
   * saved comes out. A conversion that is 99.9% faithful is a conversion that redraws
   * their work slightly differently, which is worse than not converting at all.
   */
  function fromV1(item, view) {
    const it = item || {};
    const elevation = String(view || "plan").toLowerCase() === "elevation";
    const round = String(it.shape || "circle") !== "rect";
    const size = n(it.size_ft, 2);
    const w = round ? size : n(it.w_ft, 1);
    const sec = round ? size : n(it.h_ft, 1);          // the OTHER plan axis, or height

    if (elevation) {
      return normalise({
        x: round ? n(it.x) : n(it.x),                  // v1 elevation: x is the left edge
        y: n(it.y),                                    // already height above grade
        z: 0,
        w: w, h: sec, d: 0.125                         // depth unknown; a nominal 1.5in
      });
    }
    // Plan: x,y is the centre, and v1's y is depth — which is world z.
    return normalise({
      x: n(it.x) - w / 2,
      y: 0,                                            // v1 plans carry no height at all
      z: n(it.y) - sec / 2,
      w: w, h: 0, d: sec
    });
  }

  return {
    VIEWS: VIEWS,
    PROJECTION: PROJECTION,
    normalise: normalise,
    project: project,
    bounds: bounds,
    belowGrade: belowGrade,
    missingThickness: missingThickness,
    usefulViews: usefulViews,
    fromV1: fromV1
  };
});
