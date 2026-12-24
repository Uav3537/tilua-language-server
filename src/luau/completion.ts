/** Completion in a Luau file. The parser goes on past what is not finished, so
 *  the file is asked about as it is, and not a repaired copy of it. */
import { CompletionItemKind, type CompletionItem, type Position } from "vscode-languageserver"
import {
    nodesAt, typeToString, unionOf,
    type BaseNode, type Expression, type Node, type Property, type StringLiteral, type TableExpression, type Type,
} from "luau-parser"
import { requirePathItems } from "../features/imports.js"
import type { Analyzer } from "../analysis.js"
import { requireItems, serviceItems } from "./autoRequire.js"
import { docsMarkdown, functionsOf, isFunctionType, toLuauPosition } from "./features.js"
import type { LuauDocument } from "./workspace.js"

const KEYWORDS = [
    "and", "break", "continue", "do", "else", "elseif", "end", "false", "for", "function", "if", "in", "local", "nil", "not", "or",
    "repeat", "return", "then", "true", "until", "while", "type", "export",
]

const isName = (name: string): boolean => /^[A-Za-z_]\w*$/.test(name)

export function completion(analyzer: Analyzer, document: LuauDocument, position: Position, trigger?: string): CompletionItem[] {
    const { program, analysis } = document
    const at = toLuauPosition(position)
    if (program.comments?.some(c => isInComment(c, at))) return []

    const path = nodesAt(program, at)
    const node = path[path.length - 1]
    const parent: Node | undefined = path[path.length - 2]
    if (node.type === "StringLiteral") return stringItems(document, position, node, parent)
    // These only start something in a string.
    if (trigger && "\"'/@".includes(trigger)) return []

    if (parent?.type === "MemberExpression" && node === parent.property) return memberItems(document, parent.object, false)
    if (parent?.type === "MethodCallExpression" && node === parent.method) return memberItems(document, parent.object, true)
    if (node.type === "TypeReference" || node.type === "ErrorTypeNode") {
        return typeItems(document, position, node.type === "TypeReference" ? node.namespace : undefined)
    }
    if (trigger === "." || trigger === ":") return []
    const line = document.source.split("\n")[position.line].slice(0, position.character)
    if (isNewName(node, parent) || /\b(?:local|const|for|function|type)\s+\w*$/.test(line)) return []

    const table = path.findLast((n): n is TableExpression => n.type === "TableExpression")
    const isKey = table && (node === table || parent?.type === "TableFieldNamed" && parent.name === node
        || parent?.type === "TableFieldPositional" && parent.value === node)
    const keys = isKey ? keyItems(document, table, node) : []
    if (parent?.type === "TableFieldNamed" && parent.name === node) return keys
    return [...keys, ...nameItems(analyzer, document, at)]
}

function isInComment({ raw, line, column }: { raw: string } & BaseNode, at: { line: number; column: number }): boolean {
    if (at.line < line.start || at.line === line.start && at.column <= column.start) return false
    // A line comment goes on to the end of its line, and a block does not.
    const isBlock = /^--\[=*\[/.test(raw)
    return at.line < line.end || at.line === line.end && (isBlock ? at.column < column.end : at.column <= column.end)
}

/** Whether a name is only being given here. */
function isNewName(node: Node, parent: Node | undefined): boolean {
    switch (node.type) {
        case "TypedIdentifier":
        case "FunctionParameter":
        case "GenericTypeParameter":
        case "NumberLiteral":
        case "TableTypeProperty": return true
        case "Identifier":
            return parent?.type === "LocalFunctionStatement" || parent?.type === "TypeAliasStatement"
                || parent?.type === "TypeFunctionStatement"
        default: return false
    }
}

function item(label: string, type: Type, docs: string | undefined, isField = false): CompletionItem {
    const isFunction = isFunctionType(type)
    return {
        label,
        kind: isFunction ? isField ? CompletionItemKind.Method : CompletionItemKind.Function
            : isField ? CompletionItemKind.Field : CompletionItemKind.Variable,
        detail: typeToString(type),
        ...docs && { documentation: { kind: "markdown", value: docs } },
    }
}

const withoutNil = (type: Type): Type =>
    type.kind === "union" ? unionOf(type.types.filter(t => !(t.kind === "primitive" && t.name === "nil"))) : type

const takesSelf = (property: Property): boolean => functionsOf(property.type).some(f => f.parameters[0]?.name === "self")

function memberItems({ analysis, project }: LuauDocument, object: Expression, isMethod: boolean): CompletionItem[] {
    const { checker } = project
    const items: CompletionItem[] = []
    for (const [name, property] of checker.propertiesOf(withoutNil(analysis.typeOf(object)))) {
        if (!isName(name) || name.startsWith("__")) continue
        const isCalled = takesSelf(property)
        if (isMethod && !isFunctionType(property.type)) continue
        items.push({
            ...item(name, property.type, docsMarkdown(checker.docsOf(property)), true),
            // What is meant for the other of `.` and `:` comes last.
            sortText: `${isCalled === isMethod ? 0 : 1}${name}`,
        })
    }
    return items
}

function typeItems({ analysis }: LuauDocument, position: Position, namespace: string | undefined): CompletionItem[] {
    const items: CompletionItem[] = []
    const prefix = namespace === undefined ? "" : `${namespace}.`
    for (const [name, type] of analysis.typesAt(toLuauPosition(position))) {
        if (!name.startsWith(prefix)) continue
        items.push({
            label: name.slice(prefix.length),
            kind: type.kind === "class" ? CompletionItemKind.Class
                : type.kind === "generic" || type.kind === "pack" ? CompletionItemKind.TypeParameter
                : type.kind === "primitive" ? CompletionItemKind.Keyword : CompletionItemKind.Interface,
            ...type.kind === "alias" && { detail: `type ${name}${type.generics.length ? `<${type.generics.map(g => g.name).join(", ")}>` : ""}` },
        })
    }
    return items
}

/** Fields that the type of a table asks for, and it does not have yet. */
function keyItems({ analysis, project }: LuauDocument, table: TableExpression, node: Node): CompletionItem[] {
    const expected = analysis.expectedTypeOf(table)
    if (!expected) return []
    const written = new Set(table.fields.flatMap(f => f.type === "TableFieldNamed" && f.name !== node ? [f.name.name] : []))
    return [...project.checker.propertiesOf(withoutNil(expected))].filter(([name]) => isName(name) && !written.has(name))
        .map(([name, p]) => ({ ...item(name, p.type, docsMarkdown(project.checker.docsOf(p)), true), sortText: `0${name}` }))
}

function nameItems(analyzer: Analyzer, document: LuauDocument, at: { line: number; column: number }): CompletionItem[] {
    const { analysis, project } = document
    const items = new Map<string, CompletionItem>()
    for (const [name, node] of analysis.variablesAt(at)) {
        items.set(name, { ...item(name, analysis.typeOf(node), docsMarkdown(analysis.docsOf(node))), sortText: `1${name}` })
    }
    for (const name of project.checker.globalNames) {
        if (!items.has(name)) items.set(name, { ...item(name, project.checker.globalType(name)!, undefined), sortText: `2${name}` })
    }
    const taken = new Set(items.keys())
    const added = [...requireItems(analyzer, document, taken), ...serviceItems(document, taken)]
    for (const word of KEYWORDS) if (!items.has(word)) items.set(word, { label: word, kind: CompletionItemKind.Keyword, sortText: `3${word}` })
    return [...items.values(), ...added]
}

/** The module path of a `require`, or the strings that fit. */
function stringItems(document: LuauDocument, position: Position, node: StringLiteral, parent: Node | undefined): CompletionItem[] {
    const { analysis } = document
    const start = node.column.start
    if (node.line.start !== node.line.end || position.character + 1 <= start) return []
    // After the closing quote it is no longer in the string.
    if (node.raw.length > 1 && node.raw.endsWith(node.raw[0]) && position.character + 1 >= node.column.end) return []

    if (parent?.type === "CallExpression" && parent.callee.type === "Identifier" && parent.callee.name === "require") {
        const line = document.source.split("\n")[position.line]
        return requirePathItems(document.uri, position, line.slice(start, position.character))
    }
    const compared = parent?.type === "BinaryExpression" && (parent.operator === "==" || parent.operator === "~=")
        ? analysis.typeOf(parent.left === node ? parent.right : parent.left) : undefined
    const wanted = compared ?? analysis.expectedTypeOf(node)
    const values = wanted?.kind === "union" ? wanted.types : wanted ? [wanted] : []
    return values.flatMap(t => t.kind === "literal" && typeof t.value === "string"
        ? [{ label: t.value, kind: CompletionItemKind.EnumMember }] : [])
}
