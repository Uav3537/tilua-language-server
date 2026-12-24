/** The `require`s that load nothing, where the project's sourcemap can tell. */
import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver"
import type { BaseNode, CallExpression } from "luau-parser"
import { relative, sep } from "node:path"
import { toRange } from "../ast-utils.js"
import type { LuauDocument } from "./workspace.js"

/** As it is written, on one line. */
function textOf(source: string, { line, column }: BaseNode): string {
    const lines = source.split(/\r?\n/).slice(line.start - 1, line.end)
    lines[lines.length - 1] = lines[lines.length - 1].slice(0, column.end - 1)
    lines[0] = lines[0].slice(column.start - 1)
    return lines.map(l => l.trim()).join("")
}

/** Why the module of a `require` has no type. */
export function whyMissing({ source, analysis, project }: LuauDocument, call: CallExpression): { isProblem: boolean; text: string } | undefined {
    const missing = project.missingOf(analysis.id, call)
    if (!missing) return undefined
    const [argument] = call.arguments
    const name = argument.type === "StringLiteral" ? argument.value : textOf(source, argument as BaseNode)
    if (missing.kind === "path") {
        // A path from a file, or by an alias, can be one of folders only.
        const isOfFiles = argument.type === "StringLiteral" && !name.startsWith("@game")
        return { isProblem: true, text: `'${name}' does not exist${isOfFiles ? "" : " in the sourcemap"}` }
    }
    const { config } = project
    const file = config ? relative(config.directory, missing.file).split(sep).join("/") : missing.file
    // It can be there when this runs, as what `tilua-sync` builds is.
    return { isProblem: false, text: `'${name}' is in the sourcemap, but its file '${file}' does not exist` }
}

export function missingModules(document: LuauDocument, severity: DiagnosticSeverity): Diagnostic[] {
    return document.analysis.requires.flatMap(({ call }) => {
        const why = whyMissing(document, call)
        return why?.isProblem ? [{ range: toRange(call.arguments[0] as BaseNode), severity, source: "luau", code: "missing-module", message: why.text }] : []
    })
}
