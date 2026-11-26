#!/usr/bin/env node
// Source for syntaxes/supercollider.tmLanguage.json.
//
//     node syntaxes/src/supercollider.grammar.js
//
// Edit this file, never the generated JSON. Regexes are written with String.raw
// so they read as Oniguruma sees them; shared fragments are defined once below.
//
// Tokens follow sclang's own lexer -- supercollider/langutils/sc_lexer
// (lexer.hpp, codepoint.cpp) -- and the bison grammar
// (lang/LangSource/Bison/lang11d). Where the lexer has a quirk, the grammar
// copies it, so the highlighting shows what sclang will actually read:
//
//   3sin      the accidental 3s, then the name `in` (accidentals are 1+ s/b, or s/b + cents)
//   0b1010    an accidental with cents, NOT a binary literal (SC has none; use 2r1010)
//   a+//b     `+//` is one operator: an operator run swallows `/`, so this is no comment
//   {|a|-a}   `|-` is one operator, so this arg list never closes
//   Foo:Bar   `Foo:` is a keyword token; a class definition needs `Foo : Bar`
//   ~Foo      a parse error: ~ must be followed by a lowercase name
//   var FOO   a parse error: an uppercase name is a class name
//
// Efficiency: match rules that start with the same kind of character are merged
// into one regex at build time (see merge() and the build step at the bottom),
// no variable-length lookbehind, possessive quantifiers on names and digit
// runs, and no `while` rules.
//
// Checked against: a lexer-derived test suite, every .sc/.scd file in the class
// library, Extensions and quarks (regions balance; no invalid.illegal token in
// any class file sclang compiles), and every method and class sclang compiled
// (each is scoped as a definition at its charPos).

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Character classes. ASCII only, as in the lexer.
// ---------------------------------------------------------------------------
const W = '[A-Za-z0-9_]'; //                      is_continuing_identifier
const NAME = `[a-z]${W}*+`; //                     TokenType::Name
const CLASS = `[A-Z]${W}*+`; //                    TokenType::ClassName
const OP_CHARS = String.raw`!@%&*\-+=|<>?/`; //    is_binary_operator_character
const OP = `[${OP_CHARS}]`;
const NOT_OP = `(?!${OP})`; //                     end of an operator run
const BLANK = String.raw`[ \t]*+`;
const CALL = String.raw`(?=[ \t]*+[({])`; //       name( / name { -- always a message send

const LANG = 'supercollider';
const sc = (scope) => `${scope}.${LANG}`;
const include = (name) => ({ include: `#${name}` });
// Several match rules folded into one regex at build time (see the build step
// at the bottom). Group rules that start with the same kind of character.
const merge = (...names) => ({ merge: names });

// A group whose alternatives each get a scope: alt(['true', 'constant.language.boolean.true'], ...)
// Returns { match, captures } for a single combined regex.
function alternatives(prefix, alts, suffix = '') {
    const captures = {};
    let n = 0;
    const body = alts
        .map(([re, scope]) => {
            n += 1;
            captures[n] = { name: sc(scope) };
            return `(${re})`;
        })
        .join('|');
    return { match: `${prefix}(?:${body})${suffix}`, captures };
}

// A class or method definition: a header, then its { } body -- which may follow
// on a later line, or after a comment (`Foo : Bar /* note */ {`, Allman style).
// The header region ends right after the body closes, or, if anything but
// whitespace, a comment or `{` follows the header, at once.
function definition({ name, header, captures, brace, body }) {
    const scoped = {};
    for (const [i, scope] of Object.entries(captures)) scoped[i] = { name: sc(scope) };
    return {
        name: sc(name),
        begin: header + String.raw`(?=\s*+(?:\{|//|/\*|$))`,
        end: String.raw`(?<=\})|(?=[^\s{/]|/[^/*])`,
        beginCaptures: scoped,
        patterns: [
            include('comments'),
            {
                begin: String.raw`\{`,
                end: String.raw`\}`,
                beginCaptures: { 0: { name: sc(`${brace}.begin`) } },
                endCaptures: { 0: { name: sc(`${brace}.end`) } },
                patterns: [body],
            },
        ],
    };
}

// Names that may not be declared: an uppercase name is lexed as a class name.
const invalidDeclaredName = { match: String.raw`\b${CLASS}`, name: sc('invalid.illegal.name') };

const grammar = {
    name: 'SuperCollider',
    scopeName: `source.${LANG}`,
    fileTypes: ['sc', 'scd'],
    // Class definitions are only recognised at the top level of a file. Inside
    // ( ) code blocks a line like `Routine {` is an ordinary expression.
    patterns: [include('class-definition'), include('class-extension'), include('statements')],

    repository: {
        // =====================================================================
        // Expressions and statements (everything inside a method, a block, or
        // an interpreted .scd file).
        // =====================================================================
        // Begin/end rules come first: each must win over any match rule that
        // could start at the same position (`var` over a name, `|` over an
        // operator, `#[` over `#`, `/*` over `/`).
        statements: {
            patterns: [
                include('comments'),
                include('string'),
                include('literal-array'),
                include('closed-function'),
                include('block'),
                include('group'),
                include('brackets'),
                include('var-declaration'),
                include('arg-declaration'),
                include('parameters'),
                merge('symbol-quoted', 'symbol', 'character', 'environment-variable'), // ' \ $ ~
                merge('language-constants', 'names', 'class-name', 'primitive'), //       words
                include('number'), //                                                     digits
                merge('adverb', 'method-call', 'dots'), //                                .
                include('operators'), //                                                  operator runs
                include('punctuation'), //                                                ; , : ^ ` #
            ],
        },

        // ---------------------------------------------------------------------
        // Comments. Block comments nest, as in the lexer.
        // ---------------------------------------------------------------------
        comments: {
            patterns: [
                {
                    match: '(//).*',
                    name: sc('comment.line.double-slash'),
                    captures: { 1: { name: sc('punctuation.definition.comment') } },
                },
                include('comment-block'),
            ],
        },
        'comment-block': {
            name: sc('comment.block'),
            begin: String.raw`/\*`,
            end: String.raw`\*/`,
            beginCaptures: { 0: { name: sc('punctuation.definition.comment.begin') } },
            endCaptures: { 0: { name: sc('punctuation.definition.comment.end') } },
            patterns: [include('comment-block')],
        },

        // ---------------------------------------------------------------------
        // Literals
        // ---------------------------------------------------------------------
        string: {
            name: sc('string.quoted.double'),
            begin: '"',
            end: '"',
            beginCaptures: { 0: { name: sc('punctuation.definition.string.begin') } },
            endCaptures: { 0: { name: sc('punctuation.definition.string.end') } },
            patterns: [{ match: String.raw`\\.`, name: sc('constant.character.escape') }],
        },

        // 'quoted symbol' -- cannot span a line; unclosed is a lex error.
        'symbol-quoted': alternatives('', [
            [String.raw`'(?:[^'\\\n]|\\.)*+'`, 'constant.other.symbol.quoted'],
            [String.raw`'(?:[^'\\\n]|\\.)*+`, 'invalid.illegal.unclosed-symbol'],
        ]),

        // \symbol -- after an alpha or _ start: alnum and _. After a digit:
        // digits only. A bare backslash is the empty symbol.
        symbol: {
            match: String.raw`\\(?:[A-Za-z_]${W}*+|[0-9]++)?`,
            name: sc('constant.other.symbol'),
        },

        // $c  $\c  -- any printable ASCII; a tab, newline or non-ASCII is an error.
        character: alternatives('', [
            [String.raw`\$(?:\\[\x20-\x7E]|[\x20-\x7E])`, 'constant.character'],
            [String.raw`\$\\?`, 'invalid.illegal.character'],
        ]),

        // Order matters: the first alternative that matches wins.
        number: alternatives(String.raw`\b`, [
            [String.raw`[0-9]++r[0-9A-Za-z]++\.[0-9A-Z]++`, 'constant.numeric.float.radix'], //   36rZ.Z
            [String.raw`[0-9]++r[0-9A-Za-z]*+`, 'constant.numeric.integer.radix'], //             16rFF 2r1010
            [String.raw`[0-9]++x[0-9A-Fa-f]*+`, 'constant.numeric.integer.hexadecimal'], //       0xFF
            [String.raw`[0-9]++(?:\.[0-9]++)?(?:[eE][+\-]?[0-9]++)?pi\b`, 'constant.numeric.float.pi'], // 2pi 0.5pi
            [String.raw`[0-9]++(?:\.[0-9]++)?[eE][+\-]?[0-9]++`, 'constant.numeric.float'], //     1e4 1.5e-3
            [String.raw`[0-9]++(?:\.[0-9]++)?[eE][+\-]?`, 'invalid.illegal.missing-exponent'], // 1e
            [String.raw`[0-9]++\.[0-9]++`, 'constant.numeric.float'], //                           3.14
            [String.raw`[0-9]++(?:[sb][0-9]++|s++|b++)`, 'constant.numeric.float.accidental'], //  4s 2bb 3s25
            [String.raw`[0-9]++`, 'constant.numeric.integer'],
        ]),

        // #[1, \a, b, nil]  #Int8Array[1, 2]  -- bare names are symbols.
        'literal-array': {
            name: sc('meta.array.literal'),
            begin: String.raw`(#)${BLANK}(?:(${CLASS})${BLANK})?(\[)`,
            end: String.raw`\]|(?=[)}])`,
            beginCaptures: {
                1: { name: sc('punctuation.definition.array.literal') },
                2: { name: sc('support.class') },
                3: { name: sc('punctuation.section.array.begin') },
            },
            endCaptures: { 0: { name: sc('punctuation.section.array.end') } },
            patterns: [include('literal-array-contents')],
        },
        'literal-array-contents': {
            patterns: [
                include('comments'),
                include('string'),
                include('symbol-quoted'),
                include('symbol'),
                include('character'),
                include('number'),
                {
                    // nested [..] or Class[..] -- the # is only needed outermost
                    begin: String.raw`(?:(${CLASS})${BLANK})?(\[)`,
                    end: String.raw`\]|(?=[)}])`,
                    beginCaptures: {
                        1: { name: sc('support.class') },
                        2: { name: sc('punctuation.section.array.begin') },
                    },
                    endCaptures: { 0: { name: sc('punctuation.section.array.end') } },
                    patterns: [include('literal-array-contents')],
                },
                include('literal-constants'),
                // #[Pin, Pout] is a syntax error: capitalised names are class refs
                { match: String.raw`\b${CLASS}`, name: sc('invalid.illegal.class-in-literal-array') },
                { match: String.raw`\b${NAME}`, name: sc('constant.other.symbol') },
                { match: '-', name: sc('keyword.operator.arithmetic') },
                { match: ',', name: sc('punctuation.separator.comma') },
            ],
        },

        // true false nil inf pi, as allowed in literal positions
        'literal-constants': alternatives(
            String.raw`\b`,
            [
                ['true', 'constant.language.boolean.true'],
                ['false', 'constant.language.boolean.false'],
                ['nil', 'constant.language.nil'],
                ['inf', 'constant.language.infinity'],
                ['pi', 'constant.language.pi'],
            ],
            String.raw`\b(?!:)`,
        ),

        // Word rules have no leading \b: as in the lexer, a name starts wherever
        // the previous token ended (`\1a` is the symbol \1 then the name a;
        // `2pix` is 2 then pix). Leftmost matching keeps them off mid-word
        // positions otherwise.
        'language-constants': alternatives(
            '',
            [
                ['true', 'constant.language.boolean.true'],
                ['false', 'constant.language.boolean.false'],
                ['nil', 'constant.language.nil'],
                ['inf', 'constant.language.infinity'],
                ['pi', 'constant.language.pi'],
                ['this', 'variable.language.this'],
                ['super', 'variable.language.super'],
                // compiler pseudo-variables (PyrObject.cpp: s_curProcess etc.)
                ['thisProcess|thisThread|thisMethod|thisFunctionDef|thisFunction', 'variable.language'],
                // intrinsic class variables of Object, visible everywhere
                ['currentEnvironment|topEnvironment', 'variable.language.environment'],
                // only valid in a class body; anywhere else still a keyword
                ['classvar', 'storage.type.classvar'],
                ['const', 'storage.type.const'],
            ],
            String.raw`\b(?!:)`,
        ),

        // ---------------------------------------------------------------------
        // Brackets. All three are regions so that declarations can tell a
        // top-level comma from one inside a call. A bracket region also ends
        // (without consuming) at a mismatched closer, so one typo cannot
        // swallow the rest of the file.
        // ---------------------------------------------------------------------
        block: {
            begin: String.raw`\{`,
            end: String.raw`\}`,
            beginCaptures: { 0: { name: sc('punctuation.section.block.begin') } },
            endCaptures: { 0: { name: sc('punctuation.section.block.end') } },
            patterns: [include('statements')],
        },
        // #{ } -- a closed function: may not reference outer variables
        'closed-function': {
            begin: String.raw`(#)(\{)`,
            end: String.raw`\}`,
            beginCaptures: {
                1: { name: sc('storage.modifier.closed') },
                2: { name: sc('punctuation.section.block.begin') },
            },
            endCaptures: { 0: { name: sc('punctuation.section.block.end') } },
            patterns: [include('statements')],
        },
        group: {
            begin: String.raw`\(`,
            end: String.raw`\)|(?=[\]}])`,
            beginCaptures: { 0: { name: sc('punctuation.section.group.begin') } },
            endCaptures: { 0: { name: sc('punctuation.section.group.end') } },
            patterns: [include('statements')],
        },
        brackets: {
            begin: String.raw`\[`,
            end: String.raw`\]|(?=[)}])`,
            beginCaptures: { 0: { name: sc('punctuation.section.brackets.begin') } },
            endCaptures: { 0: { name: sc('punctuation.section.brackets.end') } },
            patterns: [include('statements')],
        },

        // ---------------------------------------------------------------------
        // Declarations
        // ---------------------------------------------------------------------

        // |a, b = 1, c = (expr) ...rest, kwargs|
        // Recognised right after `{` (or `(` -- interpreted code may take args),
        // or as the first thing on a line, which in practice is always an arg
        // list (including the `|\n  a = 1,\n|` layout). A `|` that starts an
        // operator run (`||`, `|>`) is not a delimiter, here as in the lexer.
        parameters: {
            name: sc('meta.parameters'),
            begin:
                String.raw`\G${BLANK}(\|)${NOT_OP}` +
                String.raw`|^${BLANK}(\|)${NOT_OP}(?=${BLANK}(?:$|\.\.\.|${NAME}${BLANK}(?:[,=(|]|\.\.\.|$)))`,
            // Also ends, unconsumed, at a character no arg list can contain at
            // its top level, so a stray `|` cannot swallow the following code.
            end: String.raw`(\|)${NOT_OP}|(?=[;{}~^)\]*+<>!?&@%])`,
            beginCaptures: {
                1: { name: sc('punctuation.definition.parameters.begin') },
                2: { name: sc('punctuation.definition.parameters.begin') },
            },
            endCaptures: { 1: { name: sc('punctuation.definition.parameters.end') } },
            patterns: [
                include('comments'),
                include('group'),
                include('literal-values'),
                // `{ |a|-a }`: `|-` is one operator, so the list is still open
                { match: String.raw`\|${OP}++`, name: sc('keyword.operator') },
                { match: String.raw`\.\.\.`, name: sc('keyword.operator.rest') },
                { match: ',', name: sc('punctuation.separator.comma') },
                { match: `=${NOT_OP}`, name: sc('keyword.operator.assignment') },
                invalidDeclaredName,
                { match: String.raw`\b${NAME}`, name: sc('variable.parameter.function') },
            ],
        },

        // arg a, b = expr ...rest;   (also the old `arg a(expr)` form)
        'arg-declaration': {
            name: sc('meta.declaration.arguments'),
            begin: String.raw`\b(arg)\b(?!:)`,
            end: String.raw`(;)|(?=[)\]}])`,
            beginCaptures: { 1: { name: sc('storage.type.arg') } },
            endCaptures: { 1: { name: sc('punctuation.terminator.statement') } },
            patterns: [
                include('comments'),
                include('initializer'),
                include('group'),
                { match: String.raw`\.\.\.`, name: sc('keyword.operator.rest') },
                { match: ',', name: sc('punctuation.separator.comma') },
                invalidDeclaredName,
                { match: String.raw`\b${NAME}`, name: sc('variable.parameter.function') },
            ],
        },

        // var a = expr, b;   (also the rare `var a(expr)` form)
        'var-declaration': {
            name: sc('meta.declaration.variable'),
            begin: String.raw`\b(var)\b(?!:)`,
            end: String.raw`(;)|(?=[)\]}])`,
            beginCaptures: { 1: { name: sc('storage.type.var') } },
            endCaptures: { 1: { name: sc('punctuation.terminator.statement') } },
            patterns: [
                include('comments'),
                include('initializer'),
                include('group'),
                { match: ',', name: sc('punctuation.separator.comma') },
                invalidDeclaredName,
                { match: String.raw`\b${NAME}`, name: sc('variable.other.readwrite.declaration') },
            ],
        },

        // `= expr` inside a declaration: runs to the next top-level , or ;
        initializer: {
            begin: `(=)${NOT_OP}`,
            end: String.raw`(?=[,;)\]}]|\.\.\.)`,
            beginCaptures: { 1: { name: sc('keyword.operator.assignment') } },
            patterns: [include('statements')],
        },

        // Values allowed as arg defaults and class variable initialisers.
        'literal-values': {
            patterns: [
                include('string'),
                include('symbol-quoted'),
                include('symbol'),
                include('character'),
                include('number'),
                include('literal-array'),
                include('literal-constants'),
                { match: '-', name: sc('keyword.operator.arithmetic') },
            ],
        },

        // ---------------------------------------------------------------------
        // Names
        // ---------------------------------------------------------------------

        // One regex for every lowercase-initial name, so the alternatives are
        // tried in this order at each name:
        names: alternatives('', [
            // a and: b / a or: b -- inlined by the compiler like && ||
            ['(?:and|or):', 'keyword.operator.logical'],
            // keyword argument, Event key, or keyword selector: ANY identifier
            // immediately followed by : (the lexer also makes `_type:` and
            // `Foo:` keyword tokens; true: / pi: are excluded above by (?!:))
            [`[A-Za-z_]${W}*+(?=:)`, 'variable.parameter.keyword'],
            // control-flow messages written function-style: if (..) { } / case { } { }
            [String.raw`(?:if|case|switch)\b(?=[ \t]*+(?:[({]|$))`, 'keyword.control.conditional'],
            [String.raw`(?:while|for|forBy|loop)\b(?=[ \t]*+(?:[({]|$))`, 'keyword.control.loop'],
            [String.raw`(?:try|protect)\b(?=[ \t]*+(?:[({]|$))`, 'keyword.control.exception'],
            // name(...) and name { } are message sends
            [`${NAME}${CALL}`, 'entity.name.function.call'],
            [NAME, 'variable.other.readwrite'],
        ]),

        'class-name': { match: CLASS, name: sc('support.class') },

        // ~name. `variable.environment` is not a standard scope, but nothing
        // standard fits and themes already target it.
        'environment-variable': alternatives('', [
            [`~${NAME}`, 'variable.environment'],
            [`~[A-Z_]${W}*+`, 'invalid.illegal.environment-variable'],
            ['~', 'variable.environment'],
        ]),

        // _PrimitiveName  /  _ (partial application)
        primitive: alternatives('', [
            [`_${W}++`, 'support.function.primitive'],
            ['_', 'variable.language.curry'],
        ]),

        // [1, 2] +.x [3, 4]  -- an adverb on a binary operator
        adverb: {
            match: String.raw`(?<=${OP})\.(?:${NAME}|[0-9]++)`,
            name: sc('keyword.operator.adverb'),
        },

        // .name -- every dotted name is a message send, with or without parens
        'method-call': {
            match: String.raw`(\.)${BLANK}(${NAME})`,
            captures: {
                1: { name: sc('punctuation.accessor') },
                2: { name: sc('entity.name.function.call') },
            },
        },

        // ---------------------------------------------------------------------
        // Operators and punctuation
        // ---------------------------------------------------------------------

        // The lexer reads a maximal run of operator characters as ONE token,
        // so each family must match a whole run (NOT_OP), and anything else is
        // a user-defined binary operator (<>, ++, !?, ->, <==, |>, +/+, ...).
        operators: alternatives(
            '',
            [
                [`=${NOT_OP}`, 'keyword.operator.assignment'],
                [`(?:===|!==|==|!=|<=|>=|<|>)${NOT_OP}`, 'keyword.operator.comparison'],
                [String.raw`(?:&&|\|\|)${NOT_OP}`, 'keyword.operator.logical'],
                [String.raw`(?:\*\*|[+\-*/%])${NOT_OP}`, 'keyword.operator.arithmetic'],
                [`${OP}++`, 'keyword.operator'],
            ],
        ),

        dots: alternatives('', [
            [String.raw`\.\.\.`, 'keyword.operator.rest'],
            [String.raw`\.\.`, 'keyword.operator.range'],
            [String.raw`\.`, 'punctuation.accessor'], // f.(x)  a.[i]
        ]),

        punctuation: alternatives('', [
            [';', 'punctuation.terminator.statement'],
            [',', 'punctuation.separator.comma'],
            [':', 'punctuation.separator.colon'],
            [String.raw`\^`, 'keyword.control.flow.return'],
            ['`', 'keyword.operator.ref'],
            // #a, b = [1, 2]  -- multiple assignment
            [String.raw`#(?=${BLANK}[a-z])`, 'keyword.operator.destructuring'],
            ['#', 'punctuation.definition.hash'],
            // a closer that no open bracket here can take (bracket regions
            // consume their own closers, or end before a mismatched one)
            [String.raw`[)\]}]`, 'invalid.illegal.stray-bracket'],
        ]),

        // =====================================================================
        // Class files (.sc)
        // =====================================================================

        // Name : Superclass {      Name[slot] : Superclass {      Name {
        'class-definition': definition({
            name: 'meta.class',
            header:
                `^${BLANK}(${CLASS})` +
                String.raw`(?:${BLANK}(\[)${BLANK}(${NAME})?${BLANK}(\]))?` +
                // `Foo:Bar` lexes `Foo:` as a keyword: a space is required
                String.raw`(?:(?:(?<=${W})(:)|${BLANK}(:))${BLANK}(${CLASS}))?`,
            captures: {
                1: 'entity.name.type.class',
                2: 'punctuation.section.brackets.begin',
                3: 'variable.other.member',
                4: 'punctuation.section.brackets.end',
                5: 'invalid.illegal.class-colon',
                6: 'punctuation.separator.inheritance',
                7: 'entity.other.inherited-class',
            },
            brace: 'punctuation.section.class',
            body: include('class-body'),
        }),

        // + Name {
        'class-extension': definition({
            name: 'meta.class.extension',
            header: String.raw`^${BLANK}(\+)${BLANK}(${CLASS})`,
            captures: { 1: 'storage.modifier.extension', 2: 'entity.name.type.class' },
            brace: 'punctuation.section.class',
            body: include('class-body'),
        }),

        // A class body holds only declarations and methods; `statements` is a
        // fallback so a malformed body still highlights.
        'class-body': {
            patterns: [
                include('comments'),
                include('member-declaration'),
                include('constant-declaration'),
                include('method-definition'),
                include('statements'),
            ],
        },

        // classvar <a, <>b = 1;    var <>c, >d;
        'member-declaration': {
            name: sc('meta.declaration.member'),
            begin: String.raw`\b(?:(classvar)|(var))\b(?!:)`,
            end: String.raw`(;)|(?=\})`,
            beginCaptures: {
                1: { name: sc('storage.type.classvar') },
                2: { name: sc('storage.type.var') },
            },
            endCaptures: { 1: { name: sc('punctuation.terminator.statement') } },
            patterns: [
                include('comments'),
                { match: String.raw`(?:<>|<|>)(?=${BLANK}[a-z])`, name: sc('storage.modifier.accessor') },
                { match: `=${NOT_OP}`, name: sc('keyword.operator.assignment') },
                include('literal-values'),
                { match: ',', name: sc('punctuation.separator.comma') },
                invalidDeclaredName,
                { match: String.raw`\b${NAME}`, name: sc('variable.other.member') },
            ],
        },

        // const <a = 1, b = 2;
        'constant-declaration': {
            name: sc('meta.declaration.constant'),
            begin: String.raw`\b(const)\b(?!:)`,
            end: String.raw`(;)|(?=\})`,
            beginCaptures: { 1: { name: sc('storage.type.const') } },
            endCaptures: { 1: { name: sc('punctuation.terminator.statement') } },
            patterns: [
                include('comments'),
                { match: String.raw`<(?=${BLANK}[a-z])`, name: sc('storage.modifier.accessor') },
                { match: `=${NOT_OP}`, name: sc('keyword.operator.assignment') },
                include('literal-values'),
                { match: ',', name: sc('punctuation.separator.comma') },
                invalidDeclaredName,
                { match: String.raw`\b${NAME}`, name: sc('variable.other.constant') },
            ],
        },

        // name { }    *name { }    + { }  (a binary operator method)
        'method-definition': definition({
            name: 'meta.method',
            // `**` / `*+` are single operators (instance methods), not `*` + a name
            header: String.raw`(?:(\*)${NOT_OP}${BLANK})?(?:(${NAME})|(${OP}++))`,
            captures: {
                1: 'storage.modifier.class-method',
                2: 'entity.name.function.definition',
                3: 'entity.name.function.definition.operator',
            },
            brace: 'punctuation.section.block',
            body: include('statements'),
        }),
    },
};

// ---------------------------------------------------------------------------
// Build step: expand merge(...) markers, folding those match rules into ONE
// alternation. This cannot change what matches: a pattern list picks the
// leftmost match, ties going to the earlier rule, and an alternation picks the
// leftmost position, ties going to the earlier alternative -- the same rule.
//
// Merge only rules with the same kind of first character. Oniguruma skips
// ahead to a regex's possible first characters and caches each regex's last
// result, so one giant alternation of everything is SLOWER (measured 2x on a
// long line of `0, 0, 0`): every token re-runs every alternative. A few small
// groups keep both optimisations and still save searches.
// ---------------------------------------------------------------------------

// Number of capturing groups in an Oniguruma pattern (no named groups used).
function countGroups(re) {
    let n = 0;
    for (let i = 0, inClass = false; i < re.length; i++) {
        const c = re[i];
        if (c === '\\') i++;
        else if (inClass) inClass = c !== ']';
        else if (c === '[') {
            inClass = true;
            if (re[i + 1] === '^') i++;
            if (re[i + 1] === ']') i++; // a leading ] is literal
        } else if (c === '(' && re[i + 1] !== '?') n++;
    }
    return n;
}

function mergeMatchRules(rules) {
    const captures = {};
    let n = 0;
    const parts = rules.map((r) => {
        let re = `(?:${r.match})`;
        if (r.name) {
            n += 1;
            captures[n] = { name: r.name };
            re = `(${re})`;
        }
        for (const [i, c] of Object.entries(r.captures || {})) captures[n + Number(i)] = c;
        n += countGroups(r.match);
        return re;
    });
    return { match: parts.join('|'), captures };
}

for (const rule of Object.values(grammar.repository)) {
    if (!rule.patterns) continue;
    rule.patterns = rule.patterns.map((p) => {
        if (!p.merge) return p;
        return mergeMatchRules(
            p.merge.map((name) => {
                const r = grammar.repository[name];
                if (r.match === undefined) throw new Error(`merge(): '${name}' is not a match rule`);
                return r;
            }),
        );
    });
}

const out = path.join(__dirname, '..', 'supercollider.tmLanguage.json');
const header = {
    information_for_contributors: [
        'This file is generated from syntaxes/src/supercollider.grammar.js -- edit that and run:',
        'node syntaxes/src/supercollider.grammar.js',
    ],
};
fs.writeFileSync(out, JSON.stringify({ ...header, ...grammar }, null, 2) + '\n');
console.log(`wrote ${path.relative(process.cwd(), out)}`);
