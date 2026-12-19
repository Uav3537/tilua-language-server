/** Quick fixes: the changes a diagnostic carries with it.
 *
 *  The analysis says what would answer a problem where it can — `.success`
 *  after a `pcall(f)` tested as it is — and `diagnostics` puts that on the
 *  diagnostic's `data`. The editor hands the diagnostics back with the
 *  request, so a fix needs nothing but them: no analysis is redone. */
import { CodeActionKind, type CodeAction, type Diagnostic, type TextEdit } from "vscode-languageserver"

/** What `diagnostics` puts on a diagnostic that has a fix: text to write
 *  after what it points at, or in its place, and an edit anywhere in the file
 *  (an import), alone or along with it. */
export interface FixData {
    fix: { title: string; append?: string; replace?: string; edit?: TextEdit }
}

function fixOf(diagnostic: Diagnostic): FixData["fix"] | undefined {
    const data = diagnostic.data as Partial<FixData> | undefined
    const fix = data?.fix
    return fix && typeof fix.title === "string"
        && (typeof fix.append === "string" || typeof fix.replace === "string" || fix.edit !== undefined) ? fix : undefined
}

function editsOf(diagnostic: Diagnostic, fix: FixData["fix"]): TextEdit[] {
    const { start, end } = diagnostic.range
    return [
        ...(fix.edit ? [fix.edit] : []),
        ...(fix.replace !== undefined ? [{ range: { start, end }, newText: fix.replace }] : []),
        ...(fix.append !== undefined ? [{ range: { start: end, end }, newText: fix.append }] : []),
    ]
}

/** `all` is every diagnostic of the file, asked for only when a fix could
 *  answer several of them at once. */
export function quickFixes(uri: string, diagnostics: readonly Diagnostic[], all?: () => readonly Diagnostic[]): CodeAction[] {
    const actions: CodeAction[] = []
    const offered = new Set<string>()
    for (const diagnostic of diagnostics) {
        const fix = fixOf(diagnostic)
        if (!fix) continue
        actions.push({
            title: fix.title,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            isPreferred: true,
            edit: { changes: { [uri]: editsOf(diagnostic, fix) } },
        })

        const key = `${diagnostic.message}\n${fix.title}`
        if (!all || fix.replace === undefined || offered.has(key)) continue
        offered.add(key)
        const same = all().filter(d => d.message === diagnostic.message && fixOf(d)?.title === fix.title)
        if (same.length < 2) continue
        // Each would add the import they all need.
        const edits = new Map(same.flatMap(d => editsOf(d, fixOf(d)!)).map(edit => [JSON.stringify(edit), edit]))
        actions.push({
            title: `${fix.title} everywhere in this file`,
            kind: CodeActionKind.QuickFix,
            diagnostics: same,
            edit: { changes: { [uri]: [...edits.values()] } },
        })
    }
    return actions
}
