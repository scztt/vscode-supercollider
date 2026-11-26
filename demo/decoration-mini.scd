/*
    @decoration-mini

    DECORATIONS vs INLAY HINTS, side by side on the same cells — plus a bank
    of hint interactivity experiments.

    ┌────────────────────────────────────────────────────────────────────────┐
    │  HOLD Ctrl+Alt  (Cmd+Alt on macOS)  to reveal the hints.               │
    │                                                                        │
    │  Decorations are always visible. Hints are hidden by default, because   │
    │  `editor.inlayHints.enabled` defaults to "onUnlessPressed":             │
    │                                                                        │
    │     "onUnlessPressed"  hidden; hold the modifier to reveal  ← default  │
    │     "on"               always visible                                  │
    │     "offUnlessPressed" visible; hold the modifier to hide               │
    │     "off"              never                                           │
    │                                                                        │
    │  So on each line below you get:                                        │
    │     ~cell   <decoration>   <hint, only while held>                     │
    └────────────────────────────────────────────────────────────────────────┘

    Status bar, bottom-left:   deco 0.05ms · hints 4/4Hz 0.31ms
    Click it for a menu: toggle either renderer, change either rate, reset.

    ┌─ WHY HINTS REFRESH SLOWLY (4/sec, not 25) ─────────────────────────────┐
    │  Firing the change event at frame rate makes VS Code tear down and     │
    │  rebuild EVERY hint each frame. Two symptoms:                          │
    │     · the labels visibly flash                                         │
    │     · the hint under the pointer is destroyed mid-click, so a label    │
    │       part's command never fires — clicking feels broken               │
    │                                                                        │
    │  Three things keep it usable here:                                     │
    │     1. hints refresh at 4/sec while decorations run at 25 fps          │
    │     2. refresh PAUSES entirely while the pointer is on a hint (the     │
    │        status bar shows $(lock)); detected via resolveInlayHint, which │
    │        the editor calls when it wants a tooltip                        │
    │     3. the expensive SVG tooltip is built lazily on hover, not on      │
    │        every refresh                                                   │
    │                                                                        │
    │  Push "hint refresh/sec" to 15 or 25 from the menu to reproduce the    │
    │  flashing and the lost clicks — it is a good thing to have seen.       │
    │                                                                        │
    │  THE LESSON: hints are not a live-value surface. Use them for values   │
    │  that change a few times a second at most, and use decorations for     │
    │  anything meter-like.                                                  │
    └────────────────────────────────────────────────────────────────────────┘

    SUMMARY OF THE DIFFERENCE
                              decoration        inlay hint
      visible by default      yes               no  (modifier-gated)
      images                  yes (SVG etc.)    label no / tooltip yes
      arbitrary colour         yes               no (theme decides)
      continuous CSS bar      yes (clip-path)   no (text ⇒ quantised)
      clickable               NO                YES
      navigable (ctrl-click)  no                yes (.location)
      edits the document      no                yes (.textEdits, dbl-click)
      refresh rate            high              debounced by the editor
*/

// ═══ BANK 1 — 10 NUMBERS, both renderers ═══════════════════════════════════
//
// Left: decoration (coloured, bold). Right: hint, prefixed "hint" so you can
// tell them apart. Same value, two surfaces.

~level0                                     //<num>
~level1                                     //<num>
~level2                                     //<num>
~level3                                     //<num>
~level4                                     //<num>
~level5                                     //<num>
~level6                                     //<num>
~level7                                     //<num>
~level8                                     //<num>
~level9                                     //<num>


// ═══ BANK 2 — 10 SINGLE-CHAR METERS, both renderers ════════════════════════
//
// Left:  one █ clipped by CSS `clip-path` — CONTINUOUS and colour-ramped.
// Right: a quantised glyph, because a hint label is text:
//          even cells  eighth-blocks ▁▂▃▄▅▆▇█   (8 levels)
//          odd cells   braille ⠀⣀⣤⣶⣿           (4 levels x 2 columns)
// Hover either to see which is which.

~meter0                                     //<meter>
~meter1                                     //<meter>
~meter2                                     //<meter>
~meter3                                     //<meter>
~meter4                                     //<meter>
~meter5                                     //<meter>
~meter6                                     //<meter>
~meter7                                     //<meter>
~meter8                                     //<meter>
~meter9                                     //<meter>


// ═══ BANK 3 — HINT INTERACTIVITY EXPERIMENTS ═══════════════════════════════
//
// Hints only (decorations cannot do any of this). Hold the modifier, then
// click / ctrl-click / double-click / hover as each line says.

// A. one label part, one command — click increments a counter
~clickCounter                               //<click>

// B. three parts in ONE hint, each with its own command: [info] [pin] [panel]
~multiPart                                  //<click>

// C. reads the pin state set by [pin] above — click it, watch this change
~pinnedMirror                               //<click>

// D. a part with .location instead of .command — CTRL/CMD-CLICK navigates
~navigable                                  //<click>

// E. tooltip is full markdown: table, code fence, codicon, and an SVG image
//    (so an image IS reachable from a hint — in the tooltip, never the label)
~richTooltip                                //<click>

// F. tooltip containing COMMAND LINKS — click them inside the hover
~tooltipLinks                               //<click>

// G. .textEdits — DOUBLE-CLICK the hint to insert the value into this line
~insertOnAccept                             //<click>

// H. no tooltip set; resolveInlayHint fills it in lazily on first hover
//    (the editor resolves each hint at most ONCE — never use it for live data)
~lazyResolve                                //<click>

// I. three hints on one line showing InlayHintKind: Type / Parameter / none
~kinds                                      //<click>

// J. paddingLeft + paddingRight — the only spacing control a hint has
~padding                                    //<click>


/*
    THINGS WORTH NOTICING

    · Click a hint label part and the command fires with its arguments — this
      is the only inline click target VS Code gives an extension. Decorations
      have no click handler at all.

    · Hint refresh is capped at a few per second deliberately — see the box at
      the top. At frame rate the labels flash and clicks get eaten, because
      every hint is rebuilt each frame. Decorations have no such problem: they
      are a style applied to a range, not an object the editor re-creates.

    · `resolveInlayHint` is called at most ONCE per hint, lazily — good for an
      expensive tooltip nobody may hover, useless for live values. Bank 3E uses
      it for its SVG tooltip, and it doubles as the only available "pointer is
      on a hint" signal, which is what drives the refresh pause.

    · A hint tooltip is markdown, so SVG, tables and command links all work
      there. It is still frozen once displayed, like any hover.

    · Toggle the two renderers independently from the status-bar menu to see
      each in isolation.
*/
