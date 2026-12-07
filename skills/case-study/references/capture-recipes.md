### 4. Captures (each from a fresh `boot.js`)
- **Film:** `film.js 0 <end> <seconds>` (as shipped, linear scroll), encoded with `media/frames2mp4.sh`. Then cut it into per-chapter and
  per-transition clips plus ~24 stills with `media/cut_film.sh` (clips file: `name|start|end`). Find boundaries from section offsets and a contact sheet.
  Pages that scroll an inner element (a Lenis wrapper): `SCROLLER="<css>"` on any task. **Preloaders and intros:** `cold.js <url> <s>` records
  from first paint (`HIDE="<css>"` removes dev overlays and consent banners from frame one). **Multi-page / app-like sites:** film each page,
  and record the main journey as one take with `interact.js` clicking through the real UI (in-app navigation and page transitions included),
  then cut it into per-step clips; a page-by-page tour (ffmpeg concat) replaces the single scroll film.
- **Layer decomposition per chapter:** write a recipe (`examples/recipe-template.js`; helpers are documented in `layers.js`), then
  `OUT=… node cdp.js layers.js recipes.js <set> 1.25`. That gives stills `NN_label.png` plus a live build video (one layer every 1.25 s, with the scene still
  animating). Typical 3D order: raw geometry/bake → sky → each mesh family (name instance counts) → atmosphere (clouds, mist, fog, rain) →
  lens effects (`fx(__H.LENS, 1)` or a project regex) → type layer → `ui(1)` interface. DOM sites: omit `scene` in the recipe and build the
  page up with `css(selector, true/false)` (background media → illustrations → headlines → copy → interface). Minified builds can mangle
  three/examples pass names; then toggle `__H.effs[i].enabled` by index. Wrap captures in a retry loop, because tabs die under memory pressure.
- **Hero subjects** (characters, products): `hold.js <y> <s>` for a clean hold, or with a target predicate and zoom for a push-in
  (`setViewOffset`, which stays sharp). To time foley to a motion (a head shake), log a bone's quaternion per frame in `perFrame` and find the angular-velocity peak.
- **Transitions:** freeze mid-transition, take over the shader's progress uniform, and switch its ingredients on one by one. Include the shader's
  debug mode if it has one. Deliver a 3×3 16:9 grid plus a labelled sequence (`examples/transition-anatomy.js`; tile with ffmpeg `xstack` into 640×360 cells).
- **Type:** titles alone on black (`examples/type-on-black.js`: either pin a blend shader's inputs black, or hide every non-text mesh), plus a
  scripted cursor pass if the type reacts to the pointer. DOM titles: a DOM-mode recipe that hides everything but the heading.
- **Interactions:** `click.js <y> 7 0.6` for a single click; `interact.js <y> <s> "30-200:path:x0,y0:x1,y1;240:sel:#cta;300-420:drag:…;500:key:ArrowRight"`
  for hovers, cursor sweeps, selector-aimed clicks, drags, wheel and keys at exact frames (it returns the frame of each action). Glide the pointer
  to each target before clicking so pointer-driven cameras stay smooth. Lay the matching sounds at those times.
- **Games and app journeys:** play them, don't scroll them. Copy `examples/play-template.js` into `_toolkit/` and give it rules (read the
  screen each frame, wait a reading time, click or hold real keys); boot with `TIMERS=1` and the guard. Record a winning run, a losing run
  (failures, hints, quitting) and the end screens as separate takes; each writes `events.json` (every click, key, phase and sound with its
  frame), so clip lists and soundtracks come from real beats. Solve levels offline (BFS over the level data) so the script walks the real
  route. Watch a contact sheet after the first minute: a rule that loops wastes the whole take. To end a take from outside, delete
  `window.__probe` (the `finally` still writes the log); to fix one mid-way, continue on the same page into a new folder and stitch with
  `media/join_takes.py`. Long takes run ~1-3 fps on a busy machine: run independent captures in a second Chrome on its own port.
- **3D subjects with no model file** (procedural cards, runtime instancing, shader-drawn surfaces): `spin.js "<target pred>" 8` spins the live
  object a full turn with the site's own shaders, which stands in for the Blender turntable. Say which it is.
- Check every capture with `media/sheet.sh` + Read before moving on.
