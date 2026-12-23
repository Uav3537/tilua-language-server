/** Syntax errors, scope errors and type errors, as one list. */
import { DiagnosticSeverity, DiagnosticTag, type Diagnostic } from "vscode-languageserver"
import { applyDirectives, UNUSED_EXPECT_ERROR, UNUSED_EXPECT_WARNING, unusedNames, type Directive, type TypeDiagnostic } from "@tilua/parser"
import type { Analysis } from "../analysis.js"
import { toRange, toPosition } from "../ast-utils.js"
import { libraryImportEdit } from "./autoImport.js"
import type { FixData } from "./quickFixes.js"

/** A name a module library has, used where nothing imports it: the analysis
 *  says where to import it from, which the fix writes. */
const LIBRARY_HINT = /— import \{ ([\w$]+) \} from "([^"]+)"$/

function importFix(analysis: Analysis, message: string): { data: { fix: { title: string; edit: ReturnType<typeof libraryImportEdit> } } } | {} {
    const match = LIBRARY_HINT.exec(message)
    if (!match) return {}
    const [, name, specifier] = match
    return { data: { fix: { title: `Import ${name} from "${specifier}"`, edit: libraryImportEdit(analysis, name, specifier) } } }
}

/** The fix the analysis gives, with the import it needs written out. */
function typeFix(analysis: Analysis, fix: NonNullable<TypeDiagnostic["fix"]>): { data: FixData } {
    if (!("replace" in fix)) return { data: { fix } }
    const edit = fix.import && libraryImportEdit(analysis, fix.import.name, fix.import.from)
    return { data: { fix: { title: fix.title, replace: fix.replace, ...(edit ? { edit } : {}) } } }
}

export function diagnostics(analysis: Analysis): Diagnostic[] {
    const out: Diagnostic[] = []

    // Syntax errors are always shown: no directive makes broken code compile.
    for (const error of analysis.parseErrors) {
        // A parse error points at a token, not a span; highlight to the end of
        // the word under it so the squiggle is visible.
        const start = toPosition(error.line, error.column)
        out.push({
            range: { start, end: { line: start.line, character: start.character + 1 } },
            severity: DiagnosticSeverity.Error,
            source: "tilua",
            code: "syntax",
            // The parser appends `(line:column)`; the range already says that.
            message: error.message.replace(/\s*\(\d+:\d+\)$/, ""),
        })
    }

    const semantic: Diagnostic[] = [
        ...analysis.scopes.diagnostics.map(d => ({
            range: toRange(d.node),
            severity: DiagnosticSeverity.Error,
            source: "tilua",
            code: d.kind,
            message: d.message,
            ...importFix(analysis, d.message),
        })),
        ...analysis.types.diagnostics.map(d => ({
            range: toRange(d.node),
            severity: d.severity === "warning" ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
            source: "tilua",
            code: "type",
            message: d.message,
            // A change that answers it, offered as a quick fix (`quickFixes`).
            ...(d.fix ? typeFix(analysis, d.fix) : importFix(analysis, d.message)),
            ...(d.deprecated ? { tags: [DiagnosticTag.Deprecated] } : {}),
            ...(d.unnecessary ? { tags: [DiagnosticTag.Unnecessary] } : {}),
        })),
    ]

    // `--@tilua-nocheck`, `--@tilua-ignore`, `--@tilua-expect-error`,
    // `--@tilua-expect-warning`.
    const { kept, unusedExpectErrors, unusedExpectWarnings } = applyDirectives(analysis.directives, semantic,
        d => d.range.start.line + 1, d => d.severity === DiagnosticSeverity.Warning)
    out.push(...kept)
    const unused = (directive: Directive, severity: DiagnosticSeverity, message: string): void => {
        const start = toPosition(directive.line, directive.column)
        out.push({
            range: { start, end: { line: start.line, character: start.character + `--@tilua-${directive.kind}`.length } },
            severity,
            source: "tilua",
            code: "directive",
            message,
        })
    }
    for (const directive of unusedExpectErrors) unused(directive, DiagnosticSeverity.Error, UNUSED_EXPECT_ERROR)
    for (const directive of unusedExpectWarnings) unused(directive, DiagnosticSeverity.Warning, UNUSED_EXPECT_WARNING)

    // What the project's `typechecks` make an error is dimmed by the error.
    const place = ({ start }: Diagnostic["range"]): string => `${start.line}:${start.character}`
    const dimmed = new Set(kept.filter(d => d.tags?.includes(DiagnosticTag.Unnecessary)).map(d => place(d.range)))
    const dim = (range: Diagnostic["range"], code: string, message: string): void => {
        if (dimmed.has(place(range))) return
        out.push({ range, severity: DiagnosticSeverity.Hint, tags: [DiagnosticTag.Unnecessary], source: "tilua", code, message })
    }

    // Code after a `return`, `break` or `continue` — or a call that never
    // returns — is no error, as in TypeScript: it is shown dimmed.
    for (const { from, to } of analysis.types.unreachable) {
        dim({ start: toRange(from).start, end: toRange(to).end }, "unreachable", "Unreachable code detected")
    }

    // Dimmed too. Not while the file has a syntax error: what uses a name may
    // be in the part that did not parse. A definitions file is all for others.
    if (!analysis.parseErrors.length && !analysis.uri.endsWith(".d.tilua")) {
        for (const { node, message } of unusedNames(analysis.program, analysis.scopes)) {
            dim(toRange(node), "unused", message)
        }
    }

    return out
}
