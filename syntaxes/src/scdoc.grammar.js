#!/usr/bin/env node
// Source for syntaxes/scdoc.tmLanguage.json -- SCDoc help files (.schelp).
//
//     node syntaxes/src/scdoc.grammar.js
//
// Follows the SCDoc lexer, supercollider/SCDoc/SCDoc.l:
//   - tags are case-insensitive words followed by `::`
//   - header tags (title:: method:: argument:: ...) take the rest of the line
//   - inline tags (code:: link:: strong:: ...) are verbatim up to the next `::`,
//     and may run over several lines
//   - container tags (list:: table:: note:: ...) hold other markup and also end
//     at a `::` of their own
//   - `code::` at the end of a line opens a block that ends at a line starting
//     with `::`; code blocks and single-line inline code embed the SuperCollider
//     grammar
//   - `\::` `\||` `\##` are escapes; there is no comment syntax

'use strict';

const fs = require('fs');
const path = require('path');

const sc = (scope) => `${scope}.scdoc`;
const include = (name) => ({ include: name.includes('.') ? name : `#${name}` });
const tag = (words) => `(?i:${words})`; // case-insensitive tag word(s)

const tagCaptures = { 1: { name: sc('entity.name.tag') }, 2: { name: sc('punctuation.definition.tag') } };
const escape = { match: String.raw`\\(?:::|\|\||##)`, name: sc('constant.character.escape') };

// A header tag that takes the rest of its line, e.g. `section:: Name`.
function headerLine(words, contentName, extra = []) {
    return {
        begin: String.raw`^[ \t]*(${tag(words)})(::)[ \t]*`,
        end: '$',
        beginCaptures: tagCaptures,
        ...(contentName ? { contentName: sc(contentName) } : {}),
        patterns: [...extra, include('inline')],
    };
}

// A verbatim inline tag: text up to the next `::`.
function verbatim(words, contentName, extra = []) {
    return {
        begin: String.raw`\b(${tag(words)})(::)`,
        end: '::',
        beginCaptures: tagCaptures,
        endCaptures: { 0: { name: sc('punctuation.definition.tag') } },
        contentName: sc(contentName),
        patterns: [escape, ...extra],
    };
}

const grammar = {
    name: 'SCDoc',
    scopeName: 'text.scdoc',
    fileTypes: ['schelp'],
    patterns: [include('content')],

    repository: {
        content: {
            patterns: [
                include('code-block'),
                include('raw-block'),
                include('headers'),
                include('sections'),
                include('containers'),
                include('inline'),
            ],
        },

        // code::            (a code:: tag ending its line opens a block)
        //     SinOsc.ar
        // ::                (closed by a line that starts with ::)
        //
        // A `while` rule, so an unbalanced example (an open paren, a string)
        // still ends at the closing `::` line instead of swallowing the file.
        'code-block': {
            begin: String.raw`^[ \t]*(${tag('code')})(::)[ \t]*$`,
            while: String.raw`^(?![ \t]*::)`,
            beginCaptures: tagCaptures,
            contentName: 'meta.embedded.block.supercollider',
            patterns: [{ match: String.raw`^[ \t]*\\::`, name: sc('constant.character.escape') }, include('source.supercollider')],
        },
        'raw-block': {
            begin: String.raw`^[ \t]*(${tag('teletype|math')})(::)[ \t]*$`,
            while: String.raw`^(?![ \t]*::)`,
            beginCaptures: tagCaptures,
            contentName: sc('markup.raw.block'),
            patterns: [{ match: String.raw`^[ \t]*\\::`, name: sc('constant.character.escape') }],
        },

        headers: {
            patterns: [
                headerLine('title|class', 'markup.heading.1'),
                headerLine('section', 'markup.heading.2'),
                headerLine('subsection', 'markup.heading.3'),
                headerLine('subsubsection', 'markup.heading.4'),
                headerLine('summary', null),
                headerLine('related', 'markup.underline.link', [
                    { match: ',', name: sc('punctuation.separator.comma') },
                ]),
                headerLine('categories', null, [
                    { match: '[,>]', name: sc('punctuation.separator') },
                ]),
                headerLine('redirect|keyword', null),
                headerLine('classtree', 'support.class'),
                // copymethod:: Class *methodName
                {
                    match: String.raw`^[ \t]*(${tag('copymethod')})(::)[ \t]*([A-Z][A-Za-z0-9_]*)?[ \t]*(\*|-)?(\S*)`,
                    captures: {
                        ...tagCaptures,
                        3: { name: sc('support.class') },
                        4: { name: sc('punctuation.definition.method') },
                        5: { name: sc('entity.name.function') },
                    },
                },
                // method:: ar, kr (freq: 440, phase: 0)     private:: prFoo, prBar
                {
                    begin: String.raw`^[ \t]*(${tag('method|private')})(::)`,
                    end: '$',
                    beginCaptures: tagCaptures,
                    patterns: [
                        {
                            match: String.raw`(\()([^()]*)(\))`,
                            captures: {
                                1: { name: sc('punctuation.definition.parameters.begin') },
                                2: { patterns: [{ match: String.raw`\b[a-z][A-Za-z0-9_]*`, name: sc('variable.parameter') }] },
                                3: { name: sc('punctuation.definition.parameters.end') },
                            },
                        },
                        { match: String.raw`[a-z][A-Za-z0-9_]*|[-<>@|&%*+/!?=]+`, name: sc('entity.name.function') },
                        { match: ',', name: sc('punctuation.separator.comma') },
                    ],
                },
                headerLine('argument', 'variable.parameter'),
            ],
        },

        // Section markers that take no text.
        sections: {
            patterns: [
                {
                    match: String.raw`\b(${tag('description|classmethods|instancemethods|examples')})(::)`,
                    captures: {
                        1: { name: sc('markup.heading.2') },
                        2: { name: sc('punctuation.definition.tag') },
                    },
                },
                { match: String.raw`\b(${tag('returns|discussion')})(::)`, captures: tagCaptures },
            ],
        },

        // list:: ## a ## b ::      table:: ## a || b ::     note:: text ::
        containers: {
            begin: String.raw`\b(${tag('numberedlist|definitionlist|list|tree|table|footnote|warning|note')})(::)`,
            end: '::',
            beginCaptures: tagCaptures,
            endCaptures: { 0: { name: sc('punctuation.definition.tag') } },
            name: sc('meta.container'),
            patterns: [include('content')],
        },

        inline: {
            patterns: [
                escape,
                // code::x:: on one line: embed SuperCollider. A capture confines
                // the embedded tokens, so an unbalanced snippet cannot leak.
                {
                    match: String.raw`\b(${tag('code')})(::)((?:\\::|[^:\n]|:(?!:))*+)(::)`,
                    captures: {
                        ...tagCaptures,
                        3: { name: 'meta.embedded.inline.supercollider', patterns: [include('source.supercollider')] },
                        4: { name: sc('punctuation.definition.tag') },
                    },
                },
                verbatim('code|teletype', 'markup.inline.raw'),
                verbatim('math', 'markup.inline.raw.math'),
                // link::Classes/SinOsc#-ar#label::
                verbatim('link', 'markup.underline.link', [{ match: '#', name: sc('punctuation.separator.link') }]),
                verbatim('image', 'markup.underline.link.image', [{ match: '#', name: sc('punctuation.separator.link') }]),
                verbatim('anchor', 'entity.name.label'),
                verbatim('strong', 'markup.bold'),
                verbatim('emphasis', 'markup.italic'),
                verbatim('soft', 'markup.other.soft'),
                { match: '##', name: sc('punctuation.definition.list.begin') },
                { match: String.raw`\|\|`, name: sc('punctuation.separator.table') },
                { match: String.raw`[a-zA-Z]+://[^ \t\n\r:,]+`, name: sc('markup.underline.link') },
                // any other `::` ends the innermost open tag
                { match: '::', name: sc('punctuation.definition.tag') },
            ],
        },
    },
};

const out = path.join(__dirname, '..', 'scdoc.tmLanguage.json');
const header = {
    information_for_contributors: [
        'This file is generated from syntaxes/src/scdoc.grammar.js -- edit that and run:',
        'node syntaxes/src/scdoc.grammar.js',
    ],
};
fs.writeFileSync(out, JSON.stringify({ ...header, ...grammar }, null, 2) + '\n');
console.log(`wrote ${path.relative(process.cwd(), out)}`);
