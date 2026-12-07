### 4b. Faux UI pieces (DOM product UI)
Real footage can't always show a feature cleanly: it sits behind a login, needs data the account doesn't have, or is buried in other
UI. A faux UI piece rebuilds just that moment as a still or a short cursor demo, in the product's own look. Use the
[Stageshow](https://benji.org/stageshow) skill for it; if it is not installed, ask the user before installing it
(`bunx skills add benjitaylor/skills --skill stageshow`), or skip this phase and say so.
- **Pick the moments:** one per feature the case study must explain, plus a bento grid if the page needs one. Name each in the plan.
- **Build outside the client repo,** in `<WORK>/faux-ui/` (Stageshow's own preview, or a scratch Vite app). Keep the source in
  `_toolkit/faux-ui/` afterwards. The repo stays clean.
- **Its look comes from phase 8:** map `design.json` and the live tokens onto Stageshow's tokens (its `references/looks.md`), and use
  the project's own icons, logos and fonts from phase 7.
- **Its content uses the fake side of `map.json`,** never real values, so the faux UI and the captures show the same fake people.
- **Masters are 1920×1080 like everything else:** keep the stage at Stageshow's own design size (its framing rules depend on it) and
  frame it on the project's ground in a 1920×1080 page; give the stage's container `data-ss-fill` so it grows past its design size.
  Record that page with this skill's rig: `TIMERS=1 boot.js` on the preview URL (Stageshow's script waits on timers, and without
  `TIMERS=1` the loop plays about three times too fast), then `interact.js` with no actions (or `hold.js` with `clean=0`; its
  default hides the DOM and records a blank frame). The take starts wherever the loop is after the rig's settle wait: record one and a
  half loops and cut one whole loop. To find the cut, read `data-mark` on `.ss-stage` every frame (`rec()`'s `hook` option) and
  cut from the first beat's onset to its next onset; the first and last frames must match (`magick compare -metric RMSE` gives 0).
  The stage's crop shows as a hard line on the ground, so nothing may cross the stage edge unless it fades there. Fade it from the
  host page, not the piece: a CSS mask on `.ss-fit` with one `linear-gradient` per side that runs off, joined by
  `mask-composite: intersect`. Where the real window stops at that side (a canvas that ends at a panel), cut it hard at that line
  instead of fading. Use Stageshow's `film.mjs` for its review sheets, and check the first take's contact sheet.
- **Label it:** files start with `faux_` in `NN_faux_ui/`, and the board says "rebuilt with Stageshow, not a capture" on each piece.
- Run Stageshow's own rehearsal (`--gate`) and look at the contact sheet before recording the master. Its gold examples also fail
  some gate lines, so report every line that remains; never clear one by hiding or marking the element it names.
