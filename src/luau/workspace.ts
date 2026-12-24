/** An open Luau document. How modules find each other, and what types they give,
 *  is `@tilua/luau-interop`'s, which the compiler asks too. */
import type { LuauEntry, LuauProject, LuauWorkspace } from "@tilua/luau-interop"
import { isLuauFile } from "@tilua/luau-interop"
import type { TypeAnalysis } from "luau-parser"
import type { TextDocument } from "vscode-languageserver-textdocument"
import { pathOfUri, uriOfPath } from "../analysis.js"

/** An open Luau document, analyzed. */
export interface LuauDocument extends Pick<LuauEntry, "source" | "program" | "errors"> {
    readonly uri: string
    readonly analysis: TypeAnalysis
    readonly project: LuauProject
}

/** Whether a document is Luau, by what the editor says or by its name. */
export const isLuauDocument = (document: TextDocument): boolean =>
    document.languageId === "luau" || document.languageId === "lua" || isLuauFile(document.uri)

export function openLuau(workspace: LuauWorkspace, document: TextDocument): LuauDocument {
    const path = pathOfUri(document.uri)
    const project = workspace.projectOf(path)
    // One that is no file is known by its URI.
    const entry = path ? project.entryAt(path)! : project.entryAt(document.uri, document.getText())
    return { uri: document.uri, source: entry.source, program: entry.program, errors: entry.errors, analysis: project.analyze(entry), project }
}

/** Where the module that `project` knows by `id` is. */
export function uriOfModule(project: LuauProject, id: string): string | undefined {
    const path = project.pathOf(id)
    if (path === undefined) return undefined
    return /^[a-z][\w+.-]+:/i.test(path) ? path : uriOfPath(path)
}
