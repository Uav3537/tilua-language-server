/** Quick fixes: the changes a diagnostic carries with it.
 *
 *  The analysis says what would answer a problem where it can — `.success`
 *  after a `pcall(f)` tested as it is — and `diagnostics` puts that on the
 *  diagnostic's `data`. The editor hands the diagnostics back with the
 *  request, so a fix needs nothing but them: no analysis is redone. */
import { CodeActionKind, type CodeAction, type Diagnostic, type TextEdit } from "vscode-languageserver"

/** What `diagnostics` puts on a diagnostic that has a fix: text to write
 *  after what it points at, or an edit anywhere in the file (an import). */
export interface FixData {
    fix: { title: string; append?: string; edit?: TextEdit }
}

function fixOf(diagnostic: Diagnostic): FixData["fix"] | undefined {
    const data = diagnostic.data as Partial<FixData> | undefined
    const fix = data?.fix
    return fix && typeof fix.title === "string" && (typeof fix.append === "string" || fix.edit !== undefined) ? fix : undefined
}

export function quickFixes(uri: string, diagnostics: readonly Diagnostic[]): CodeAction[] {
    const actions: CodeAction[] = []
    for (const diagnostic of diagnostics) {
        const fix = fixOf(diagnostic)
        if (!fix) continue
        actions.push({
            title: fix.title,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            isPreferred: true,
            edit: { changes: { [uri]: [fix.edit ?? { range: { start: diagnostic.range.end, end: diagnostic.range.end }, newText: fix.append! }] } },
        })
    }
    return actions
}
