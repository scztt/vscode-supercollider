import { CancellationToken, FoldingContext, FoldingRange, FoldingRangeKind, FoldingRangeProvider, TextDocument } from 'vscode';

// Must match the "folding.markers" patterns in language-configuration.json.
const REGION_START = /^\s*\/\/\s*#?region\b/;
const REGION_END = /^\s*\/\/\s*#?endregion\b/;

interface OpenRegion {
    /** Indent of the line that opened this region, or -2 for a pending "//endregion". */
    indent: number;
    /** The line above the next sibling; a region closes here. */
    endAbove: number;
    line: number;
}

/**
 * Restores VS Code's built-in indentation and region-marker folding.
 *
 * VS Code drops the built-in folding as soon as any FoldingRangeProvider is
 * registered for a language. The SuperCollider LSP registers one, but it only
 * contributes a few special cases - so without this, ordinary indent folds and
 * "//region" markers are lost. VS Code merges results from all registered
 * providers, so this coexists with the LSP's ranges.
 *
 * This is a port of monaco/vscode's own computeRanges() for the indent provider,
 * which scans backwards so a region can end at the line above its next sibling.
 * Note the asymmetry, which is the built-in behaviour: an indent region ends at
 * the last line *above* the dedent (so a trailing "}" at indent 0 is not folded
 * into the block), while a marker region *includes* its "//endregion" line.
 */
export class IndentFoldingProvider implements FoldingRangeProvider {
    provideFoldingRanges(
        document: TextDocument,
        context: FoldingContext,
        token: CancellationToken
    ): FoldingRange[] {
        const ranges: FoldingRange[] = [];
        // Sentinel, so there is always an enclosing entry to inspect.
        const previousRegions: OpenRegion[] = [
            { indent: -1, endAbove: document.lineCount, line: document.lineCount }
        ];

        for (let line = document.lineCount - 1; line >= 0; line--) {
            if (token.isCancellationRequested) {
                return [];
            }

            const textLine = document.lineAt(line);
            let previous = previousRegions[previousRegions.length - 1];

            if (textLine.isEmptyOrWhitespace) {
                continue;
            }

            const text = textLine.text;
            const indent = textLine.firstNonWhitespaceCharacterIndex;

            if (REGION_START.test(text)) {
                // Discard everything back to the matching "//endregion", if there is one.
                let i = previousRegions.length - 1;
                while (i > 0 && previousRegions[i].indent !== -2) {
                    i--;
                }
                if (i > 0) {
                    previousRegions.length = i + 1;
                    previous = previousRegions[i];
                    // A marker region includes its end line.
                    ranges.push(new FoldingRange(line, previous.line, FoldingRangeKind.Region));
                    previous.line = line;
                    previous.indent = indent;
                    previous.endAbove = line;
                    continue;
                }
                // No end marker found - fall through and treat it as an ordinary line.
            } else if (REGION_END.test(text)) {
                previousRegions.push({ indent: -2, endAbove: line, line: line });
                continue;
            }

            if (previous.indent > indent) {
                // Close every region with a larger indent.
                do {
                    previousRegions.pop();
                    previous = previousRegions[previousRegions.length - 1];
                } while (previous.indent > indent);

                const endLine = previous.endAbove - 1;
                if (endLine - line >= 1) {
                    ranges.push(new FoldingRange(line, endLine));
                }
            }

            if (previous.indent === indent) {
                previous.endAbove = line;
            } else {
                previousRegions.push({ indent: indent, endAbove: line, line: line });
            }
        }

        return ranges;
    }
}
