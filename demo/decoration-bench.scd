/*
    @decoration-bench

    PERFORMANCE HARNESS — companion to decoration-zoo.scd.
    TEMPORARY: delete src/demo/ + demo/*.scd + the calls in extension.ts.

    ────────────────────────────────────────────────────────────────────────
    HOW TO DRIVE IT
    ────────────────────────────────────────────────────────────────────────
    The status bar (bottom-left, "$(dashboard) bench ...") shows our cost per
    frame and the actual frame interval. CLICK IT to switch which bank animates
    — benchmarking one bank at a time is the only way to get clean numbers.

    Command palette:
      Developer: ... > `supercollider.bench.report`      full timing table
      `supercollider.bench.setFps`                        5 / 10 / 25 / 60 fps
      `supercollider.bench.resetStats`                    clear the rolling window

    Each bank exists TWICE:
      perType  — one TextEditorDecorationType per cell, recreated every frame
      batched  — ONE type, 20 per-range `renderOptions`. No type churn.

    The batched variant is the one to use in real code. Per-instance
    renderOptions supports only `before`/`after` — NOT range styling like
    backgroundColor — so a live *background* still needs the per-type route.

    WHAT THE TWO NUMBERS MEAN
      "Xms/f"  our synchronous cost: building strings/SVG + setDecorations.
      "gap"    wall-clock between timer firings. setDecorations is async
               internally, so paint cost shows up HERE, not above. If gap
               drifts above the target while our cost stays flat, the
               renderer is the bottleneck.
*/

//═══════════════════════════════════════════════════════════════════════════
// 1. TWENTY TEXT-BLOCK METERS  (█░ + percentage)
//    Bank "text" = per-type · bank "textB" = batched
//═══════════════════════════════════════════════════════════════════════════

~txtPerType00                               //<text>
~txtPerType01                               //<text>
~txtPerType02                               //<text>
~txtPerType03                               //<text>
~txtPerType04                               //<text>
~txtPerType05                               //<text>
~txtPerType06                               //<text>
~txtPerType07                               //<text>
~txtPerType08                               //<text>
~txtPerType09                               //<text>
~txtPerType10                               //<text>
~txtPerType11                               //<text>
~txtPerType12                               //<text>
~txtPerType13                               //<text>
~txtPerType14                               //<text>
~txtPerType15                               //<text>
~txtPerType16                               //<text>
~txtPerType17                               //<text>
~txtPerType18                               //<text>
~txtPerType19                               //<text>

~txtBatched00                               //<textB>
~txtBatched01                               //<textB>
~txtBatched02                               //<textB>
~txtBatched03                               //<textB>
~txtBatched04                               //<textB>
~txtBatched05                               //<textB>
~txtBatched06                               //<textB>
~txtBatched07                               //<textB>
~txtBatched08                               //<textB>
~txtBatched09                               //<textB>
~txtBatched10                               //<textB>
~txtBatched11                               //<textB>
~txtBatched12                               //<textB>
~txtBatched13                               //<textB>
~txtBatched14                               //<textB>
~txtBatched15                               //<textB>
~txtBatched16                               //<textB>
~txtBatched17                               //<textB>
~txtBatched18                               //<textB>
~txtBatched19                               //<textB>


//═══════════════════════════════════════════════════════════════════════════
// 2. TWENTY SVG LEVEL-HISTORY SPARKLINES  (20 steps, regenerated per frame)
//    Each frame builds a 20-bar SVG, base64-encodes it, and hands VS Code a
//    brand-new data: URI — the most expensive thing in this file.
//═══════════════════════════════════════════════════════════════════════════

~svgPerType00                               //<wave>
~svgPerType01                               //<wave>
~svgPerType02                               //<wave>
~svgPerType03                               //<wave>
~svgPerType04                               //<wave>
~svgPerType05                               //<wave>
~svgPerType06                               //<wave>
~svgPerType07                               //<wave>
~svgPerType08                               //<wave>
~svgPerType09                               //<wave>
~svgPerType10                               //<wave>
~svgPerType11                               //<wave>
~svgPerType12                               //<wave>
~svgPerType13                               //<wave>
~svgPerType14                               //<wave>
~svgPerType15                               //<wave>
~svgPerType16                               //<wave>
~svgPerType17                               //<wave>
~svgPerType18                               //<wave>
~svgPerType19                               //<wave>

~svgBatched00                               //<waveB>
~svgBatched01                               //<waveB>
~svgBatched02                               //<waveB>
~svgBatched03                               //<waveB>
~svgBatched04                               //<waveB>
~svgBatched05                               //<waveB>
~svgBatched06                               //<waveB>
~svgBatched07                               //<waveB>
~svgBatched08                               //<waveB>
~svgBatched09                               //<waveB>
~svgBatched10                               //<waveB>
~svgBatched11                               //<waveB>
~svgBatched12                               //<waveB>
~svgBatched13                               //<waveB>
~svgBatched14                               //<waveB>
~svgBatched15                               //<waveB>
~svgBatched16                               //<waveB>
~svgBatched17                               //<waveB>
~svgBatched18                               //<waveB>
~svgBatched19                               //<waveB>


//═══════════════════════════════════════════════════════════════════════════
// 3. TWENTY SINGLE-CHARACTER METERS
//    Three techniques, alternating down the bank:
//      i%3==0  eighth-blocks ▁▂▃▄▅▆▇█     — 8 quantised levels, 1 char
//      i%3==1  braille U+2800+mask        — 4 levels x 2 columns, 1 char
//      i%3==2  one █ clipped by CSS       — CONTINUOUS, via clip-path
//    The third is the interesting one: clip-path through the textDecoration
//    escape hatch gives a smooth 1-character bar with no quantisation.
//═══════════════════════════════════════════════════════════════════════════

~uniPerType00                               //<uni>
~uniPerType01                               //<uni>
~uniPerType02                               //<uni>
~uniPerType03                               //<uni>
~uniPerType04                               //<uni>
~uniPerType05                               //<uni>
~uniPerType06                               //<uni>
~uniPerType07                               //<uni>
~uniPerType08                               //<uni>
~uniPerType09                               //<uni>
~uniPerType10                               //<uni>
~uniPerType11                               //<uni>
~uniPerType12                               //<uni>
~uniPerType13                               //<uni>
~uniPerType14                               //<uni>
~uniPerType15                               //<uni>
~uniPerType16                               //<uni>
~uniPerType17                               //<uni>
~uniPerType18                               //<uni>
~uniPerType19                               //<uni>

~uniBatched00                               //<uniB>
~uniBatched01                               //<uniB>
~uniBatched02                               //<uniB>
~uniBatched03                               //<uniB>
~uniBatched04                               //<uniB>
~uniBatched05                               //<uniB>
~uniBatched06                               //<uniB>
~uniBatched07                               //<uniB>
~uniBatched08                               //<uniB>
~uniBatched09                               //<uniB>
~uniBatched10                               //<uniB>
~uniBatched11                               //<uniB>
~uniBatched12                               //<uniB>
~uniBatched13                               //<uniB>
~uniBatched14                               //<uniB>
~uniBatched15                               //<uniB>
~uniBatched16                               //<uniB>
~uniBatched17                               //<uniB>
~uniBatched18                               //<uniB>
~uniBatched19                               //<uniB>


//═══════════════════════════════════════════════════════════════════════════
// 4. TWENTY INLAY HINTS
//    ANSWER: no SVG is possible. `InlayHint.label` is `string |
//    InlayHintLabelPart[]`, and `InlayHintLabelPart.value` is a plain string —
//    there is no contentIconPath and the label is not markdown.
//    So the ceiling is a unicode sparkline, which is what these show (20
//    steps of history as eighth-blocks). Hover one for the details.
//    The hint TOOLTIP is markdown and can hold an SVG — but only on hover.
//═══════════════════════════════════════════════════════════════════════════

~inlayCell00                                //<inlay>
~inlayCell01                                //<inlay>
~inlayCell02                                //<inlay>
~inlayCell03                                //<inlay>
~inlayCell04                                //<inlay>
~inlayCell05                                //<inlay>
~inlayCell06                                //<inlay>
~inlayCell07                                //<inlay>
~inlayCell08                                //<inlay>
~inlayCell09                                //<inlay>
~inlayCell10                                //<inlay>
~inlayCell11                                //<inlay>
~inlayCell12                                //<inlay>
~inlayCell13                                //<inlay>
~inlayCell14                                //<inlay>
~inlayCell15                                //<inlay>
~inlayCell16                                //<inlay>
~inlayCell17                                //<inlay>
~inlayCell18                                //<inlay>
~inlayCell19                                //<inlay>


//═══════════════════════════════════════════════════════════════════════════
// 5. RENDERING *INSIDE* THE PARENS  ← the `trace()` case
//
//    A decoration anchored on the ZERO-WIDTH range between ( and ), with an
//    `after` attachment. The source text is never modified; the glyph/SVG/
//    number appears to live inside the call. Works for any empty-paren call.
//
//    This bank always animates regardless of selected mode (it's cheap).
//    Three styles alternate: numeric readout, text meter, SVG sparkline.
//═══════════════════════════════════════════════════════════════════════════

~sig = SinOsc.ar(440).trace();
~env = Env.perc(0.01, 1).trace();
~lfo = LFNoise1.kr(4).trace();

~a = Saw.ar(110).poll();
~b = Amplitude.kr(~in).poll();
~c = RMS.kr(~sig).poll();

~scopeMe = SoundIn.ar(0).scope();

// Nested and inline also work — the range is found by regex on each line:
~chain = LPF.ar(Saw.ar(220).trace(), 800).trace();


//═══════════════════════════════════════════════════════════════════════════
// 6. WHAT TO EXPECT / WHAT TO WATCH FOR
//
//    · Type churn is the dominant cost. createTextEditorDecorationType +
//      dispose 20x per frame does real work in the renderer; the batched
//      variant avoids it entirely. Compare the two rows in the report.
//    · SVG cost is base64 + a fresh URI per cell per frame. Caching by
//      quantised level (e.g. round to 64 steps) cuts this hard if you need it.
//    · Below ~10 fps nothing here is measurable. The interesting range for a
//      level meter is 15-30 fps; try setFps 60 to find the ceiling.
//    · `isWholeLine` + many ranges is much worse than attachments; avoided here.
//    · Scrolling while animating is the real stress test — scroll this file
//      with a bank running and watch the "gap" number.
//═══════════════════════════════════════════════════════════════════════════
