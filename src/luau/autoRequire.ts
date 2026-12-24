/**
 * Completions of a Luau file that write a line at its top when picked:
 *
 * - a module of the project adds `local Shop = require("./Shop")`, or in a file
 *   that requires by instance, `local Shop = require(script.Parent.Shop)`;
 * - a Roblox service adds `local Players = game:GetService("Players")`.
 */
import { CompletionItemKind, type CompletionItem, type TextEdit } from "vscode-languageserver"
import type { DeclarationFile, Expression, Program, Statement } from "luau-parser"
import { luauRequires, requireArgumentFor } from "@tilua/luau-interop"
import { pathKey, pathOfUri, type Analyzer } from "../analysis.js"
import { projectFiles } from "../features/autoImport.js"
import { isLuauName } from "./references.js"
import type { LuauDocument } from "./workspace.js"

/** The modules of the project. `taken` are the names that are in scope. */
export function requireItems(analyzer: Analyzer, { uri, program, project, analysis }: LuauDocument, taken: ReadonlySet<string>): CompletionItem[] {
    const from = pathOfUri(uri)
    const { config } = project
    if (!from || !config) return []
    const { calls } = luauRequires(from, program)
    const required = new Set(calls.flatMap(call => { const path = project.targetOf(analysis.id, call); return path ? [pathKey(path)] : [] }))
    const asInstance = calls.length > 0 && !calls.some(call => call.arguments[0].type === "StringLiteral")
    const readFile = (path: string): string | undefined => analyzer.readFile(path)

    const items: CompletionItem[] = []
    for (const file of projectFiles(config.directory, config, readFile)) {
        const name = nameOfModule(file)
        if (taken.has(name) || !isLuauName(name) || required.has(pathKey(file)) || pathKey(file) === pathKey(from)) continue
        const argument = requireArgumentFor(from, file, asInstance, config, readFile)
        if (!argument) continue
        const line = `local ${name} = require(${argument})`
        items.push({
            label: name,
            kind: CompletionItemKind.Module,
            labelDetails: { description: argument },
            detail: line,
            sortText: `4${name} ${argument}`,
            additionalTextEdits: [lineAtTop(program, line, s => isRequire(s) || isService(s))],
        })
    }
    return items
}

/** `folder/init.luau` is the folder, and `my-shop` is `myShop`. */
function nameOfModule(path: string): string {
    const parts = path.replace(/\.(?:tilua|luau?)$/i, "").split(/[\\/]/)
    const name = parts.at(-1) === "init" ? parts.at(-2)! : parts.at(-1)!
    return name.replace(/[^A-Za-z0-9_]+(\w?)/g, (_, next: string) => next.toUpperCase())
}

/** Roblox's services, where the definitions list them. */
export function serviceItems({ program, project }: LuauDocument, taken: ReadonlySet<string>): CompletionItem[] {
    if (!project.checker.globalType("game")) return []
    return project.definitions.flatMap(servicesOf).filter(name => !taken.has(name) && project.checker.namedType(name)).map(name => {
        const line = `local ${name} = game:GetService("${name}")`
        return {
            label: name,
            kind: CompletionItemKind.Module,
            labelDetails: { description: "service" },
            detail: line,
            sortText: `5${name}`,
            additionalTextEdits: [lineAtTop(program, line, isService)],
        }
    })
}

const services = new WeakMap<DeclarationFile, readonly string[]>()

/** From the `--#METADATA#{ ... }` that Roblox's definitions start with. */
function servicesOf(file: DeclarationFile): readonly string[] {
    let found = services.get(file)
    if (!found) {
        found = []
        const metadata = file.comments?.find(c => c.value.startsWith("#METADATA#"))
        try {
            const { SERVICES } = JSON.parse(metadata?.value.slice("#METADATA#".length) ?? "{}") as { SERVICES?: unknown }
            if (Array.isArray(SERVICES)) found = SERVICES.filter((name): name is string => typeof name === "string")
        } catch {
            // Without services, then.
        }
        services.set(file, found)
    }
    return found
}

// ------------------------------------------------------------
// Where the line goes
// ------------------------------------------------------------

function initOf(statement: Statement): Expression | undefined {
    const init = statement.type === "LocalStatement" && statement.init.length === 1 ? statement.init[0] : undefined
    return init?.type === "TypeAssertionExpression" ? init.expression : init
}

function isRequire(statement: Statement): boolean {
    const init = initOf(statement)
    return init?.type === "CallExpression" && init.callee.type === "Identifier" && init.callee.name === "require"
}

function isService(statement: Statement): boolean {
    const init = initOf(statement)
    return init?.type === "MethodCallExpression" && init.method.name === "GetService"
        && init.object.type === "Identifier" && init.object.name === "game"
}

/** `line` after the last statement of its kind among those that a file starts
 *  with, or before the first statement and the comments that belong to it. */
function lineAtTop(program: Program, line: string, isKind: (s: Statement) => boolean): TextEdit {
    const { statements } = program.body
    let last: Statement | undefined
    for (const statement of statements) {
        // Such as `local folder = script.Parent`, which a `require` can use.
        if (statement.type !== "LocalStatement") break
        if (isKind(statement)) last = statement
    }
    const at = (after: number, newText: string): TextEdit =>
        ({ range: { start: { line: after, character: 0 }, end: { line: after, character: 0 } }, newText })
    if (last) return at(last.line.end, `${line}\n`)

    const first = statements[0]
    if (!first) return at(0, `${line}\n`)
    let top = first.line.start
    for (const comment of [...program.comments ?? []].reverse()) {
        if (comment.line.end === top - 1 && !comment.value.startsWith("!")) top = comment.line.start
    }
    return at(top - 1, `${line}\n${first === statements.at(-1) && first.type === "ErrorStatement" ? "" : "\n"}`)
}
