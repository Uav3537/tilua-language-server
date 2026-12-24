/** Hover in a Luau file: what the name under the cursor is, as Luau would write
 *  it, with the label tilua's hover has for the same thing. */
import type { Position, Range } from "vscode-languageserver"
import {
    createTypeChecker, docsOf, getBinding, nodesAt, packToString, typeToString,
    type BaseNode, type CallExpression, type DeclarationFile, type ExternType, type FunctionBody, type FunctionType, type Identifier, type LocalStatement, type Node, type Property, type Type,
    type TypeChecker,
} from "luau-parser"
import { relative, sep } from "node:path"
import { toRange } from "../ast-utils.js"
import type { DetailedHover } from "../features/hover.js"
import { docsMarkdown, functionsOf, nameAt, nameOf, nameRange, requiredAt, toLuauPosition } from "./features.js"
import { whyMissing } from "./missing.js"
import { scopesOf, type LuauDocument } from "./workspace.js"

// ------------------------------------------------------------
// Text
// ------------------------------------------------------------

/** Longer types than this are written on several lines. */
const MAX_LINE = 80

/** The type with what its alias stands for in place of the alias's name. */
const opened = (type: Type): Type => "alias" in type && type.alias ? Object.create(type, { alias: { value: undefined } }) as Type : type

/** A type, with aliases opened `depth` levels. */
function typeText(type: Type, depth: number): string {
    if (depth === 0) return typeToString(type)
    return depth === 1 ? typeToString(opened(type)) : typeToString(type, { expandAliases: true, maxDepth: depth })
}

/** Puts each field of a long table on its own line. */
function wrapped(text: string): string {
    const at = text.indexOf("{ ")
    if (text.length <= MAX_LINE || at < 0 || !text.endsWith(" }")) return text
    const fields: string[] = []
    let depth = 0
    let start = at + 2
    for (let i = start; i < text.length - 2; i++) {
        const c = text[i]
        if (c === '"') { while (text[++i] !== '"' && i < text.length) if (text[i] === "\\") i++ }
        else if ("({[<".includes(c)) depth++
        else if (")}]".includes(c) || c === ">" && text[i - 1] !== "-") depth--
        else if (c === "," && depth === 0) { fields.push(text.slice(start, i)); start = i + 2 }
        // Two tables beside each other: not one that can be split.
        if (depth < 0) return text
    }
    fields.push(text.slice(start, -2))
    return `${text.slice(0, at)}{\n${fields.map(f => `    ${f},\n`).join("")}}`
}

/** `function name(a: number): string`. A method, called with `:`, is without its `self`. */
function functionText(name: string, type: FunctionType, isMethod: boolean): string {
    const parameters = typeToString({
        kind: "function", generics: type.generics, parameters: type.parameters.slice(isMethod ? 1 : 0), variadic: type.variadic, returns: { types: [] },
    }).replace(/ -> \(\)$/, "")
    const { types, tail } = type.returns
    const returns = types.length === 1 && !tail ? typeToString(types[0]) : packToString(type.returns)
    return `function ${name}${parameters}: ${returns}`
}

/** A class and the members it adds, as a definition file declares one. What it
 *  inherits is a hover away, on the class it extends. */
function classText({ name, parent, properties }: ExternType): string {
    const head = `class ${name}${parent ? ` extends ${parent.name}` : ""}`
    const members = [...properties].flatMap(([key, { type, access }]) => {
        const functions = "alias" in type && type.alias ? [] : functionsOf(type)
        if (functions.length > 0) return functions.map(f => functionText(key, f, f.parameters[0]?.name === "self"))
        return `${access ? `${access} ` : ""}${/^[A-Za-z_]\w*$/.test(key) ? key : `[${JSON.stringify(key)}]`}: ${typeToString(type)}`
    })
    return members.length > 0 ? `${head}\n${members.map(m => `    ${m}\n`).join("")}end` : head
}

/** A name that stands for a value: a function as it is declared. */
function valueText(label: string, name: string, type: Type, depth: number, isMethod = false): string {
    const functions = functionsOf(type)
    const isAlias = "alias" in type && type.alias && depth === 0
    if (functions.length > 0 && !isAlias) return functions.map(f => functionText(name, f, isMethod)).join("\n")
    return `${label} ${name}: ${typeText(type, depth)}`
}

const propertyLabel = (access: Property["access"]): string => `(property)${access ? ` ${access}` : ""}`

// ------------------------------------------------------------
// Hover
// ------------------------------------------------------------

export function hover(document: LuauDocument, position: Position, depth = 0): DetailedHover | null {
    if (document.declarations) return declaredHover(document.declarations, position, depth)
    const at = nameAt(document, position)
    const lost = at && missingBehind(document, at.node)
    if (lost) return hoverOf(() => `${labelOf(document, at.node)} ${nameOf(at.node)}`, nameRange(at.node), depth, lost)
    if (at) return hoverOf(level => hoverText(document, at.node, at.parent, level), nameRange(at.node), depth, docsMarkdown(document.analysis.docsOf(at.node)))
    return requireHover(document, position, depth) ?? varargHover(document, position, depth)
}

function hoverOf(textAt: (depth: number) => string, range: Range, depth: number, docs?: string): DetailedHover {
    const code = wrapped(textAt(depth))
    return {
        // Not `luau`: VS Code colours the code of a hover with a grammar only, and
        // that of the editor leaves names and types to the semantic tokens.
        contents: { kind: "markdown", value: `\`\`\`luau-hover\n${code}\n\`\`\`${docs ? `\n\n${docs}` : ""}` },
        range,
        depth,
        canExpand: wrapped(textAt(depth + 1)) !== code,
    }
}

/** On the path of a `require`: the file, and what it gives. */
function requireHover(document: LuauDocument, position: Position, depth: number): DetailedHover | null {
    const required = requiredAt(document, position)
    const path = nodesAt(document.program, toLuauPosition(position))
    const call = path.findLast((n): n is CallExpression => n.type === "CallExpression")
    if (!call) return null
    if (!required) {
        const last = path[path.length - 1]
        const why = last === call.arguments[0] && last.type === "StringLiteral" ? whyMissing(document, call) : undefined
        return why ? hoverOf(() => "module", toRange(last as BaseNode), depth, why.text) : null
    }
    const { config } = document.project
    const file = config ? relative(config.directory, required).split(sep).join("/") : required
    const type = document.analysis.typeOf(call)
    return hoverOf(level => `module: ${typeText(type, level)}`, toRange(path[path.length - 1] as BaseNode), depth, `\`${file}\``)
}

/** On `...`, where it is used or among the parameters. */
function varargHover(document: LuauDocument, position: Position, depth: number): DetailedHover | null {
    const path = nodesAt(document.program, toLuauPosition(position))
    const node = path[path.length - 1]
    const func = path.findLast((n): n is FunctionBody => n.type === "FunctionBody")
    if (node.type === "VarargExpression") {
        // Of the file itself they are what it was run with.
        const type = func?.varargTypeAnnotation ? document.analysis.typeOf(func.varargTypeAnnotation) : undefined
        return hoverOf(level => `(parameter) ...: ${type ? typeText(type, level) : "any"}`, toRange(node), depth)
    }
    if (node !== func || !func.hasVarargs) return null
    const line = document.source.split(/\r?\n/)[position.line]
    const start = [position.character, position.character - 1, position.character - 2, position.character - 3].find(at => at >= 0 && line.startsWith("...", at))
    if (start === undefined) return null
    const type = func.varargTypeAnnotation ? document.analysis.typeOf(func.varargTypeAnnotation) : undefined
    const range = { start: { line: position.line, character: start }, end: { line: position.line, character: start + 3 } }
    return hoverOf(level => `(parameter) ...: ${type ? typeText(type, level) : "any"}`, range, depth)
}

function hoverText(document: LuauDocument, node: Node, parent: Node | undefined, depth: number): string {
    const { analysis } = document
    const name = nameOf(node)!
    // The checker has no type for the property itself, only for what is written.
    const type = analysis.typeOf(node.type === "TableTypeProperty" || node.type === "ExternTypeProperty" ? node.valueType : node)
    if (node.type === "GenericTypeParameter") return `(type parameter) ${name}${node.isPack ? "..." : ""}`
    if (node.type === "TypeReference" || parent?.type === "TypeAliasStatement") {
        if (type.kind === "generic" && node.type === "TypeReference" && type.parameter.name === name) return `(type parameter) ${name}`
        if (type.kind === "extern") return classText(type)
        // One of the language's own, which stands for nothing else.
        if (type.kind === "primitive" && type.name === name) return `type ${name}`
        if (type.kind === name) return `type ${name}`
        const generics = parent?.type === "TypeAliasStatement" ? parent.generics.map(g => g.name + (g.isPack ? "..." : ""))
            : node.type === "TypeReference" && "alias" in type && type.alias
                ? type.alias.arguments.map(a => "kind" in a ? typeToString(a) : packToString(a)) : []
        return `type ${name}${generics.length > 0 ? `<${generics.join(", ")}>` : ""} = ${typeText(type, depth + 1)}`
    }
    if (node.type === "TableTypeProperty" || node.type === "ExternTypeProperty") return valueText(propertyLabel(node.access), name, type, depth)
    const isMethod = parent?.type === "MethodCallExpression" && parent.method === node || parent?.type === "FunctionName" && parent.method === node
    return valueText(isMember(node, parent) ? "(property)" : labelOf(document, node), name, type, depth, isMethod)
}

/** Whether a name is that of a field: the `b` of `a.b`, `a:b()` and `{ b = 1 }`. */
export function isMember(node: Node, parent: Node | undefined): boolean {
    switch (parent?.type) {
        case "MemberExpression": return parent.property === node
        case "MethodCallExpression": return parent.method === node
        case "TableFieldNamed": return parent.name === node
        case "FunctionName": return parent.base !== node
        default: return false
    }
}

/** Of a variable that is a module which was not found, why that is so. */
function missingBehind(document: LuauDocument, node: Node): string | undefined {
    const { program, analysis } = document
    if (node.type !== "Identifier" && node.type !== "TypedIdentifier" || analysis.typeOf(node).kind !== "unknown") return undefined
    const declaration = node.type === "Identifier" ? getBinding(scopesOf(program), node)?.declarationNode : node
    if (declaration?.type !== "TypedIdentifier") return undefined
    const { line, column } = declaration as BaseNode
    const statement = nodesAt(program, { line: line.start, column: column.start }).findLast((n): n is LocalStatement => n.type === "LocalStatement")
    const value = statement?.init[statement.names.indexOf(declaration)]
    return value?.type === "CallExpression" ? whyMissing(document, value)?.text : undefined
}

/** What declares a variable: `local`, `const`, `(parameter)` and so on. */
function labelOf(document: LuauDocument, node: Node): string {
    const { program, analysis } = document
    const scopes = scopesOf(program)
    const binding = node.type === "Identifier" ? getBinding(scopes, node) : undefined
    let declaration: Node | undefined = binding ? binding.declarationNode : node
    if (!binding && node.type === "Identifier") {
        // In a `typeof` type, which the scopes leave out.
        const found = analysis.definitionOf(node)
        declaration = found && "node" in found && found.id === analysis.id ? found.node : undefined
    }
    if (binding?.kind === "global" || !declaration) return "(global)"
    if (binding?.kind === "param" || binding?.kind === "self" || declaration.type === "FunctionParameter") return "(parameter)"
    if (binding?.kind.startsWith("for-")) return "(loop variable)"
    const { line, column } = declaration as Identifier
    const path = nodesAt(program, { line: line.start, column: column.start })
    const parent = path[path.indexOf(declaration) - 1]
    switch (parent?.type) {
        case "NumericForStatement":
        case "GenericForStatement": return "(loop variable)"
        case "IfElseExpression": return parent.clauses.find(c => c.binding === declaration)?.isConst ? "const" : "local"
        case "LocalStatement":
        case "LocalFunctionStatement":
        case "WhileStatement":
        case "IfClause": return parent.isConst ? "const" : "local"
        default: return "local"
    }
}

// ------------------------------------------------------------
// Definition files
// ------------------------------------------------------------

/** Of one file by itself, so that what it says of a name is what is shown, and
 *  not what a library that the project uses does. */
const checkers = new WeakMap<DeclarationFile, TypeChecker>()

function checkerOf(file: DeclarationFile): TypeChecker {
    let checker = checkers.get(file)
    if (!checker) checkers.set(file, checker = createTypeChecker({ definitions: [file] }))
    return checker
}

/** In a `.d.luau`, whose nodes no analysis has the types of. */
function declaredHover(file: DeclarationFile, position: Position, depth: number): DetailedHover | null {
    const at = nameAt({ program: file }, position)
    if (!at) return null
    const { node, parent } = at
    const name = nameOf(node)!
    const checker = checkerOf(file)
    const named = (text: string): string | undefined => {
        const type = checker.namedType(text)
        return type && (type.kind === "extern" ? classText(type) : type.kind === "primitive" && type.name === text || type.kind === text ? `type ${text}` : undefined)
    }
    const textAt = (level: number): string | undefined => {
        if (node.type === "GenericTypeParameter") return `(type parameter) ${name}${node.isPack ? "..." : ""}`
        if (node.type === "TypeReference") {
            const path = nodesAt(file, toLuauPosition(position))
            if (path.some(n => "generics" in n && n.generics.some(g => g.name === name))) return `(type parameter) ${name}`
        }
        if (node.type === "TypeReference" || parent?.type === "DeclareExternTypeStatement" && node.type === "Identifier" || parent?.type === "TypeAliasStatement") {
            const type = checker.namedType(name)
            return named(name) ?? (type && `type ${name} = ${typeText(type, level + 1)}`)
        }
        if (parent?.type === "DeclareExternTypeStatement" && (node.type === "ExternTypeProperty" || node.type === "ExternTypeMethod")) {
            const owner = checker.namedType(parent.name.name)
            const property = owner?.kind === "extern" ? owner.properties.get(name) : undefined
            return property && valueText(propertyLabel(property.access), name, property.type, level, node.type === "ExternTypeMethod")
        }
        if (parent?.type !== "DeclareFunctionStatement" && parent?.type !== "DeclareGlobalStatement") return undefined
        const type = checker.globalType(name)
        return type && valueText("(global)", name, type, level)
    }
    if (textAt(depth) === undefined) return null
    const declaration = node.type === "TypeReference" ? declarationOf(file, name) : node
    return hoverOf(level => textAt(level)!, nameRange(node), depth, docsMarkdown(declaration && docsOf(declaration, file)))
}

/** The name of a type, where a definition file declares it. */
export function declarationOf(file: DeclarationFile, name: string): Identifier | undefined {
    for (const s of file.statements) {
        const declared = s.type === "ExportTypeAliasStatement" ? s.alias : s
        if ((declared.type === "TypeAliasStatement" || declared.type === "DeclareExternTypeStatement") && declared.name.name === name) return declared.name
    }
    return undefined
}
