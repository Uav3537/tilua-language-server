/** Completion in a Luau file. The parser goes on past what is not finished, so
 *  the file is asked about as it is, and not a repaired copy of it. */
import { CompletionItemKind, CompletionItemTag, InsertTextFormat, type CompletionItem, type Position } from "vscode-languageserver"
import {
    docsOf, nodesAt, typeToString, unionOf,
    type BaseNode, type DeclarationFile, type Docs, type Expression, type Node, type Property, type StringLiteral, type TableExpression, type Type,
} from "luau-parser"
import { requirePathItems } from "../features/imports.js"
import type { Analyzer } from "../analysis.js"
import { requireItems, serviceItems } from "./autoRequire.js"
import { commentItems } from "./comments.js"
import { enumItems, namedStrings } from "./strings.js"
import { docsMarkdown, functionsOf, isFunctionType, toLuauPosition } from "./features.js"
import type { LuauDocument } from "./workspace.js"

const KEYWORDS = [
    "and", "break", "const", "continue", "do", "else", "elseif", "end", "false", "for", "function", "if", "in", "local", "nil", "not", "or",
    "repeat", "return", "then", "true", "until", "while", "type", "export",
]

const isName = (name: string): boolean => /^[A-Za-z_]\w*$/.test(name)

export function completion(analyzer: Analyzer, document: LuauDocument, position: Position, trigger?: string): CompletionItem[] {
    const { program, analysis } = document
    const at = toLuauPosition(position)
    const comment = program.comments?.find(c => isInComment(c, at))
    if (comment) return commentItems(document, comment, position)
    // This one only starts something in a comment.
    if (trigger === "!") return []

    const path = nodesAt(program, at)
    const node = path[path.length - 1]
    const parent: Node | undefined = path[path.length - 2]
    if (node.type === "StringLiteral") return stringItems(document, position, node, parent)
    // These only start something in a string.
    if (trigger && "\"'/@".includes(trigger)) return []

    if (parent?.type === "MemberExpression" && node === parent.property) return memberItems(document, parent.object, false, callOf(document, position, parent))
    if (parent?.type === "MethodCallExpression" && node === parent.method) return memberItems(document, parent.object, true, callOf(document, position))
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
    return [...keys, ...enumValues(document, node, parent), ...nameItems(analyzer, document, at)]
}

/** The members of an enum, where a value of it is wanted or compared with. */
function enumValues(document: LuauDocument, node: Node, parent: Node | undefined): CompletionItem[] {
    const { analysis } = document
    let wanted = analysis.expectedTypeOf(node)
    if (parent?.type === "BinaryExpression" && (parent.operator === "==" || parent.operator === "~=")) {
        wanted = analysis.typeOf(parent.left === node ? parent.right : parent.left)
    } else if (parent?.type === "AssignmentStatement") {
        const target = parent.targets[parent.values.indexOf(node as Expression)]
        if (target) wanted ??= analysis.typeOf(target)
    } else if ((node.type === "CallExpression" || node.type === "MethodCallExpression") && node.arguments.length === 0) {
        // In `f()` there is no argument yet to ask about.
        const callee = analysis.typeOf(node.type === "CallExpression" ? node.callee : node.method)
        const types = functionsOf(callee).flatMap(f => f.parameters[node.type === "CallExpression" ? 0 : 1]?.type ?? [])
        if (types.length > 0) wanted = unionOf(types)
    }
    return wanted ? enumItems(document, wanted) : []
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

/** Whether the `()` of a call is to be written after the name of a function: not
 *  where it is already, nor where the function itself is wanted. */
function callOf({ source, analysis }: LuauDocument, { line, character }: Position, value?: Node): boolean {
    if (/^\w*\s*[({"'\[`]/.test(source.split("\n")[line].slice(character))) return false
    const wanted = value && analysis.expectedTypeOf(value)
    return !wanted || !isFunctionType(withoutNil(wanted))
}

const docItem = (docs: Docs | undefined): Pick<CompletionItem, "documentation" | "tags"> => {
    const value = docsMarkdown(docs)
    return { ...value && { documentation: { kind: "markdown", value } }, ...docs?.deprecated && { tags: [CompletionItemTag.Deprecated] } }
}

function item(label: string, type: Type, docs: Docs | undefined, isField = false): CompletionItem {
    const isFunction = isFunctionType(type)
    return {
        label,
        kind: isFunction ? isField ? CompletionItemKind.Method : CompletionItemKind.Function
            : isField ? CompletionItemKind.Field : CompletionItemKind.Variable,
        detail: typeToString(type),
        ...docItem(docs),
    }
}

export const withoutNil = (type: Type): Type =>
    type.kind === "union" ? unionOf(type.types.filter(t => !(t.kind === "primitive" && t.name === "nil"))) : type

const takesSelf = (property: Property): boolean => functionsOf(property.type).some(f => f.parameters[0]?.name === "self")

function memberItems({ analysis, project }: LuauDocument, object: Expression, isMethod: boolean, isCall: boolean): CompletionItem[] {
    const { checker } = project
    const items: CompletionItem[] = []
    const type = withoutNil(analysis.typeOf(object))
    const children = type.kind === "extern" ? type.children : undefined
    for (const [name, property] of checker.propertiesOf(type)) {
        if (!isName(name) || name.startsWith("__")) continue
        const isCalled = takesSelf(property)
        const isFunction = isFunctionType(property.type)
        if (isMethod && !isFunction) continue
        items.push({
            ...item(name, property.type, checker.docsOf(property), true),
            ...isFunction && isCall && { insertText: `${name}($0)`, insertTextFormat: InsertTextFormat.Snippet },
            // What is in an instance comes before what every one of its class
            // has, and what is meant for the other of `.` and `:` last.
            sortText: `${isCalled !== isMethod ? 2 : children?.has(name) ? 0 : 1}${name}`,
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
        .map(([name, p]) => ({ ...item(name, p.type, project.checker.docsOf(p), true), sortText: `0${name}` }))
}

const docsOfGlobals = new WeakMap<object, Map<string, Docs>>()

/** What the definition files say of the globals they declare. */
function globalDocs(definitions: readonly DeclarationFile[]): Map<string, Docs> {
    let found = docsOfGlobals.get(definitions)
    if (found) return found
    docsOfGlobals.set(definitions, found = new Map())
    for (const file of definitions) {
        for (const s of file.statements) {
            if (s.type !== "DeclareFunctionStatement" && s.type !== "DeclareGlobalStatement") continue
            const docs = docsOf(s, file)
            if (docs) found.set(s.name.name, docs)
        }
    }
    return found
}

function nameItems(analyzer: Analyzer, document: LuauDocument, at: { line: number; column: number }): CompletionItem[] {
    const { analysis, project } = document
    const items = new Map<string, CompletionItem>()
    for (const [name, node] of analysis.variablesAt(at)) {
        items.set(name, { ...item(name, analysis.typeOf(node), analysis.docsOf(node)), sortText: `1${name}` })
    }
    const docs = globalDocs(project.definitions)
    for (const name of project.checker.globalNames) {
        if (!items.has(name)) items.set(name, { ...item(name, project.checker.globalType(name)!, docs.get(name)), sortText: `2${name}` })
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
    if (parent?.type === "IndexExpression" && parent.index === node) {
        const { checker } = document.project
        return [...checker.propertiesOf(withoutNil(analysis.typeOf(parent.object)))].filter(([name]) => !/["'\\\n]/.test(name))
            .map(([name, property]) => item(name, property.type, checker.docsOf(property), true))
    }
    const compared = parent?.type === "BinaryExpression" && (parent.operator === "==" || parent.operator === "~=")
        ? analysis.typeOf(parent.left === node ? parent.right : parent.left) : undefined
    const wanted = compared ?? analysis.expectedTypeOf(node)
    const values = wanted?.kind === "union" ? wanted.types : wanted ? [wanted] : []
    const literals = values.flatMap(t => t.kind === "literal" && typeof t.value === "string"
        ? [{ label: t.value, kind: CompletionItemKind.EnumMember }] : [])
    return literals.length > 0 ? literals : namedStrings(document, node, parent)
}
