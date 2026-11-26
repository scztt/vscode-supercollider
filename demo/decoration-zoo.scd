/*
    @decoration-zoo

    A-Z FEATURE DEMO — every in-editor annotation surface VS Code gives an
    extension. The marker above activates src/demo/DecorationZoo.ts; close this
    document and everything is disposed.

    Ranges are targeted by a trailing `//<tagName>` comment, so you can move
    lines around freely — nothing is pinned to a line number.

    TEMPORARY. Delete src/demo/ + this file + the one call in extension.ts.

    ────────────────────────────────────────────────────────────────────────
    WHAT UPDATES WHILE YOU WATCH, AND WHAT DOES NOT
    ────────────────────────────────────────────────────────────────────────
      decorations .... YES — re-call setDecorations(); the only ~12fps surface
      inlay hints .... YES — fire onDidChangeInlayHints; coarser granularity
      code lenses .... YES — fire onDidChangeCodeLenses
      diagnostics .... YES — re-set the collection
      status bar ..... YES — assign .text
      hover .......... NO  — frozen once rendered (async *before* showing is OK)
      webview ........ YES — full HTML/JS, but cannot be inline in the text
*/

//═══════════════════════════════════════════════════════════════════════════
// 1. HOVER — markdown only, and static once on screen
//═══════════════════════════════════════════════════════════════════════════

// Hover this token: tables, code fences, codicons, HTML swatches, command links
SinOsc.ar(440)                                      //<hover>

// Hover this one: a generated SVG via a data: URI (envelope + scope)
Env.perc(0.01, 1.0)                                 //<hoverImg>

// Hover this repeatedly: it recomputes per hover, but never while open
Amplitude.kr(in)                                    //<hoverLive>

// A decoration can carry its OWN hoverMessage, with no HoverProvider at all
Pbind(freq: 440, dur: 0.25)                         //<decoHover>


//═══════════════════════════════════════════════════════════════════════════
// 2. INLAY HINTS — inline, themed, and the only inline CLICK target
//═══════════════════════════════════════════════════════════════════════════

// A plain type-style hint appended after the range
LFNoise1.ar(4)                                      //<inlayPlain>

// CLICK the hint to flip it — InlayHintLabelPart carries a .command
Saw.ar(220)                                         //<inlayClick>

// A hint whose text is re-pushed on a timer (coarser than a decoration)
Lag.kr(sig, 0.1)                                    //<inlayLive>

// A hint with a .location — ctrl/cmd-click jumps to a definition
Pan2.ar(sig, 0)                                     //<inlayJump>


//═══════════════════════════════════════════════════════════════════════════
// 3. CODE LENS — clickable actions on the line ABOVE
//═══════════════════════════════════════════════════════════════════════════

{ SinOsc.ar(440) * 0.1 }.play                       //<lens>


//═══════════════════════════════════════════════════════════════════════════
// 4. TEXT STYLING — background, foreground, opacity
//═══════════════════════════════════════════════════════════════════════════

~backgroundHighlight                                //<bg>
~foregroundColor                                    //<fg>
~dimmedAndItalic                                    //<dim>


//═══════════════════════════════════════════════════════════════════════════
// 5. BORDERS, OUTLINES, UNDERLINES
//═══════════════════════════════════════════════════════════════════════════

~fullBorderBox                                      //<border>
~dottedOutline                                      //<outline>
~bottomBorderOnly                                   //<underline>
~wavyStrikethrough                                  //<strike>


//═══════════════════════════════════════════════════════════════════════════
// 6. THE textDecoration CSS ESCAPE HATCH
//
//    VS Code injects this string as a raw CSS declaration, so properties with
//    no dedicated API field are reachable: box-shadow, text-shadow, gradients,
//    transform, filter, clip-path. Undocumented but relied on by error-lens,
//    gitlens and friends. You cannot define @keyframes (no stylesheet
//    injection), so animation names must already exist in the workbench.
//═══════════════════════════════════════════════════════════════════════════

~pillWithGlowAndShadow                              //<css>
~gradientBackground                                 //<gradient>
~transformAndFilter                                 //<transform>


//═══════════════════════════════════════════════════════════════════════════
// 7. before: / after: ATTACHMENTS — pseudo-widgets in the text flow
//═══════════════════════════════════════════════════════════════════════════

~textAppendedAfter                                  //<after>
~iconPrependedBefore                                //<before>
~styledValueBadge                                   //<badge>

// contentIconPath takes a Uri — including data: — so arbitrary SVG inline
Env.adsr(0.9, 0.3, 0.5, 1)                         //<svgEnv>


//═══════════════════════════════════════════════════════════════════════════
// 8. LIVE / ANIMATED — re-set on a timer. THIS is the answer to the
//    hover-cannot-update problem. Pause it from the code lens above.
//═══════════════════════════════════════════════════════════════════════════

// A number that moves, rendered in an after: attachment
Amplitude.kr(SoundIn.ar(0))                         //<liveNumber>

// A bar meter — regenerated SVG per frame
NamedOut(\out)                                      //<liveMeter>

// A scope trace scrolling past
SoundIn.ar(0)                                       //<liveScope>

// The same meter as text blocks: no SVG, no layout jitter, re-colours live
RMS.kr(sig)                                         //<liveBars>

// An animated background colour on the range itself
~pulsingBackground                                  //<livePulse>

// A gutter indicator that walks down these four lines
~gutterWalkerLine0                                  //<liveGutter>
~gutterWalkerLine1
~gutterWalkerLine2
~gutterWalkerLine3

// A playhead sweeping character by character across the range
Pseq([0, 2, 4, 5, 7, 9, 11, 12], inf)               //<livePlayhead>


//═══════════════════════════════════════════════════════════════════════════
// 9. GUTTER + OVERVIEW RULER
//═══════════════════════════════════════════════════════════════════════════

~customSvgGutterIcon                                //<gutter>
~themeIconInGutter                                  //<gutterIcon>
~wholeLineAndRulerMark                              //<wholeLine>
~rulerMarkOnly                                      //<ruler>


//═══════════════════════════════════════════════════════════════════════════
// 10. MISC DECORATION PROPERTIES
//═══════════════════════════════════════════════════════════════════════════

// Separate light: / dark: variants — switch your theme to see it flip
~themeAwareColors                                   //<theme>

// letterSpacing + a custom mouse cursor over the range
~spacedOutWithCrosshair                             //<spacing>

// Reacts to the cursor: click this line, then another
~cursorSensitiveLine                                //<cursor>


//═══════════════════════════════════════════════════════════════════════════
// 11. DIAGNOSTICS — squiggle + Problems panel + ruler + code-action anchor,
//     all from one object. Often abused as a general annotation channel.
//═══════════════════════════════════════════════════════════════════════════

~severityError                                      //<diagError>
~severityWarning                                    //<diagWarn>
~severityInformation                                //<diagInfo>
~severityHint                                       //<diagHint>


//═══════════════════════════════════════════════════════════════════════════
// 12. COLOR DECORATOR — the one NATIVE inline interactive widget.
//     Click the swatch for a real colour picker; it edits the text back.
//═══════════════════════════════════════════════════════════════════════════

~fill = Color(0.31, 0.79, 0.69);
~stroke = Color(0.78, 0.52, 0.75);


//═══════════════════════════════════════════════════════════════════════════
// 13. DOCUMENT HIGHLIGHTS — put the cursor in a repeated word below
//═══════════════════════════════════════════════════════════════════════════

~highlightTarget = ~highlightTarget + ~highlightTarget;


//═══════════════════════════════════════════════════════════════════════════
// 14. NOT AVAILABLE TO EXTENSIONS, for the record
//
//     · an inline interactive widget anchored in the text (no "inline
//       webview" — microsoft/vscode#10559, open since 2016)
//     · keeping a hover alive / re-rendering it in place
//     · injecting a stylesheet, hence no custom @keyframes
//     · a click handler on a decoration or an attachment (inlay hints and
//       code lenses are the only clickable inline surfaces)
//     · arbitrary fonts or per-decoration font-size that reflows the line
//═══════════════════════════════════════════════════════════════════════════
