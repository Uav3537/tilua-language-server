/** Completion in the comments of a Luau file: the `--!strict` at its top, and the
 *  tags of a doc comment. */
import { CompletionItemKind, InsertTextFormat, type Command, type CompletionItem, type Position } from "vscode-languageserver"
import { docsOf, type BaseNode, type Comment, type FunctionBody, type Node, type Program } from "luau-parser"
import { walk } from "@tilua/luau-interop"
import { toRange } from "../ast-utils.js"
import type { LuauDocument } from "./workspace.js"

const SUGGEST_AGAIN: Command = { title: "Suggest", command: "editor.action.triggerSuggest" }

const DIRECTIVES = [
    ["strict", "Type errors are errors"],
    ["nonstrict", "Type errors are warnings"],
    ["nocheck", "No type errors in this file"],
    ["native", "Compiles the file to native code"],
    ["optimize", "How much the compiler optimizes: 0, 1 or 2"],
] as const

/** Moonwave's, which is what `luau-parser` reads. `$0` is the cursor. */
const TAGS = [
    ["param", "What a parameter is", "param $0"],
    ["return", "What the function returns", "return $1 -- $0"],
    ["error", "What the function throws", "error $1 -- $0"],
    ["deprecated", "Warns where this is used: since which version, and why", "deprecated $1 -- $0"],
    ["yields", "The function waits", "yields"],
    ["since", "The version this was added in", "since $0"],
    ["private", "Not for others to use", "private"],
    ["readonly", "Not to be assigned to", "readonly"],
    ["server", "Only on the server", "server"],
    ["client", "Only on the client", "client"],
    ["plugin", "Only in a plugin", "plugin"],
    ["within", "The class this is a member of", "within $0"],
    ["class", "The comment is about a class", "class $0"],
    ["interface", "The comment is about an interface", "interface $0"],
    ["field", "A field of the interface", "field $1 $2 -- $0"],
    ["type", "The comment is about a type", "type $1 $0"],
    ["prop", "The comment is about a property", "prop $1 $0"],
    ["function", "The comment is about a function", "function $0"],
    ["method", "The comment is about a method", "method $0"],
    ["tag", "A label", "tag $0"],
    ["external", "A type documented elsewhere", "external $1 $0"],
    ["unreleased", "Not in a version yet", "unreleased"],
    ["ignore", "Left out of the documentation", "ignore"],
] as const

/** Said once, however often it is written. */
const ONCE = new Set(["deprecated", "yields", "since", "private", "readonly", "within", "unreleased", "ignore"])
/** Only of a function. */
const OF_FUNCTION = new Set(["param", "return", "error", "yields"])

/** Whether a space just typed is one that a parameter's name goes after. */
export function spaceAsksForLuauParam(source: string, { line, character }: Position): boolean {
    return /^\s*(?:---)?\s*@param[^\S\n]+$/.test((source.split("\n")[line] ?? "").slice(0, character))
}

export function commentItems({ source, program }: LuauDocument, comment: Comment, position: Position): CompletionItem[] {
    const line = source.split("\n")[position.line].replace(/\r$/, "")
    const before = line.slice(0, position.character)
    const after = line.slice(position.character)
    const rest = /^\w*(.*)$/.exec(after)![1]
    const replaced = (typed: string, newText: string) => ({
        newText,
        range: {
            start: { line: position.line, character: position.character - typed.length },
            end: { line: position.line, character: position.character + after.length - rest.length },
        },
    })

    const directive = /^\s*--!(\w*)$/.exec(before)
    if (directive) {
        const first = program.body.statements[0]
        if (first && first.line.start <= comment.line.start) return []
        const written = new Set(program.comments?.flatMap(c => c !== comment && /^--!(\w+)/.exec(c.raw)?.[1] || []))
        const isMode = (name: string): boolean => /^(?:strict|nonstrict|nocheck)$/.test(name)
        const hasMode = [...written].some(isMode)
        return DIRECTIVES.filter(([name]) => !written.has(name) && !(hasMode && isMode(name))).map(([name, detail], i) => ({
            label: `--!${name}`, filterText: name, kind: CompletionItemKind.Keyword, detail, sortText: String(i),
            textEdit: replaced(directive[1], name === "optimize" && !rest.trim() ? "optimize 2" : name),
        }))
    }

    const isBlock = comment.raw.startsWith("--[=[")
    if (!isBlock && !comment.raw.startsWith("---")) return []
    const tag = (isBlock ? /^\s*@(?:(\w*)|param[^\S\n]+(\w*))$/ : /^\s*---\s*@(?:(\w*)|param[^\S\n]+(\w*))$/).exec(before)
    if (!tag) return []
    const target = documentedBy(program, comment)
    const docs = target && docsOf(target.node, program)
    if (tag[2] !== undefined) {
        const documented = new Set(docs?.params.map(p => p.name))
        const names = target?.func ? [...target.func.params.map(p => p.name).filter(n => n !== "self"), ...target.func.hasVarargs ? ["..."] : []] : []
        return names.filter(name => !documented.has(name) || name === tag[2] + /^\w*/.exec(after)![0]).map((name, i) => ({
            label: name, kind: CompletionItemKind.Variable, detail: "parameter", sortText: String(i).padStart(3, "0"),
            textEdit: replaced(tag[2], /^\s*--/.test(rest) ? name : `${name} -- `),
        }))
    }
    const written = new Set(docs?.comments.flatMap(c => [...c.raw.matchAll(/^\s*(?:---)?\s*@(\w+)/gm)].map(m => m[1])))
    return TAGS.filter(([name]) => !(target && !target.func && OF_FUNCTION.has(name)) && !(ONCE.has(name) && written.has(name)))
        .map(([name, detail, insert], i) => ({
            label: `@${name}`, filterText: name, kind: CompletionItemKind.Keyword, detail, sortText: String(i).padStart(3, "0"),
            // What follows the word is already there when one is replaced.
            ...rest.trim() ? { textEdit: replaced(tag[1], name) } : {
                textEdit: replaced(tag[1], insert), insertTextFormat: InsertTextFormat.Snippet,
                ...name === "param" && { command: SUGGEST_AGAIN },
            },
        }))
}

/** What is declared below a comment, and the function if it is one. */
function documentedBy(program: Program, { line }: Comment): { node: Node; func?: FunctionBody } | undefined {
    let next: Node | undefined
    let first: Position | undefined
    walk(program.body, visited => {
        const node = visited as Node
        // The first after it, and of those that start there the outermost.
        if (node.type === "Block" || !node.line || node.line.start <= line.end) return
        const { start } = toRange(node as BaseNode)
        if (!first || start.line < first.line || start.line === first.line && start.character < first.character) [next, first] = [node, start]
    })
    switch (next?.type) {
        case "LocalFunctionStatement":
        case "FunctionDeclarationStatement": return { node: next, func: next.func }
        case "LocalStatement": return { node: next, func: functionIn(next.init[0]) }
        case "AssignmentStatement": return { node: next, func: functionIn(next.values[0]) }
        case "TableFieldNamed": return { node: next, func: functionIn(next.value) }
        default: return next && { node: next }
    }
}

const functionIn = (value: Node | undefined): FunctionBody | undefined => value?.type === "FunctionExpression" ? value.func : undefined
