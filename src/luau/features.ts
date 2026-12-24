/**
 * What the editor asks about a Luau file: definitions, references, rename,
 * signature help, the outline and errors. Hover and completion are next door. The
 * types, and what is wrong with them, are `luau-parser`'s.
 */
import {
    DiagnosticSeverity, DocumentHighlightKind, SymbolKind,
    type Diagnostic, type DocumentHighlight, type DocumentSymbol, type Location, type MarkupContent, type Position, type Range,
    type SignatureHelp, type WorkspaceEdit,
} from "vscode-languageserver"
import {
    nodesAt, packToString, typeToString,
    type BaseNode, type CallExpression, type DeclarationFile, type Docs, type ExternalDeclaration, type FunctionType, type Location as LuauLocation,
    type MethodCallExpression, type Node, type Position as LuauPosition, type Program, type Statement, type Type,
} from "luau-parser"
import { definitionPathOf, InstanceDeclaration, isLuauFile, type TiluaDeclaration } from "@tilua/luau-interop"
import { isIdentifier } from "@tilua/parser"
import { relative, sep } from "node:path"
import { pathKey, pathOfUri, uriOfPath, type Analyzer } from "../analysis.js"
import { toRange } from "../ast-utils.js"
import { exportDeclaration } from "../features/imports.js"
import { editsOf, refusal, resolveExport, samePlace, sitesOfExport, type Export } from "../features/rename.js"
import { isLuauName } from "./references.js"
import { declarationOf } from "./hover.js"
import { deprecatedUses } from "./deprecated.js"
import { luauFilesOf, tiluaFilesOf } from "./files.js"
import { unreachableCode } from "./unreachable.js"
import { missingModules } from "./missing.js"
import { spellingFix, unknownGlobals, unusedNames } from "./names.js"
import { uriOfModule, type LuauDocument } from "./workspace.js"

export const toLuauPosition = ({ line, character }: Position): LuauPosition => ({ line: line + 1, column: character + 1 })

const FILE_START: Range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }

// ------------------------------------------------------------
// Text
// ------------------------------------------------------------

export const isFunctionType = (type: Type): boolean => functionsOf(type).length > 0

/** The overloads of what can be called. */
export function functionsOf(type: Type | undefined): FunctionType[] {
    if (type?.kind === "function") return [type]
    return type?.kind === "intersection" ? type.types.flatMap(functionsOf) : []
}

export function docsMarkdown(docs: Docs | undefined): string | undefined {
    if (!docs) return undefined
    const parts: string[] = []
    if (docs.deprecated) {
        const { use, description } = docs.deprecated
        parts.push(["**Deprecated**", use && `use \`${use}\``, description].filter(Boolean).join(" — "))
    }
    if (docs.description) parts.push(docs.description)
    const fields = [
        ...docs.params.filter(p => p.description).map(p => `- \`${p.name}\` — ${p.description}`),
        ...docs.returns.filter(r => r.description).map(r => `- **returns** ${r.description}`),
        ...docs.errors.map(e => `- **errors** ${[e.type && `\`${e.type}\``, e.description].filter(Boolean).join(" — ")}`),
    ]
    if (fields.length > 0) parts.push(fields.join("\n"))
    return parts.join("\n\n") || undefined
}

const markdown = (value: string | undefined): MarkupContent | undefined => value ? { kind: "markdown", value } : undefined

// ------------------------------------------------------------
// Names
// ------------------------------------------------------------

/** Nodes that are a name: what there is something to say about. */
const NAMES = new Set([
    "Identifier", "TypedIdentifier", "FunctionParameter", "TypeReference", "GenericTypeParameter", "TableTypeProperty",
    "ExternTypeProperty", "ExternTypeMethod",
])

export function nameOf(node: Node): string | undefined {
    if (node.type === "TypeReference") return node.namespace ? `${node.namespace}.${node.base}` : node.base
    return "name" in node && typeof node.name === "string" ? node.name : undefined
}

const simpleNameOf = (node: Node): string | undefined => node.type === "TypeReference" ? node.base : nameOf(node)

/** Where the name of a node is, without its annotation or its arguments. */
export function nameRange(node: Node): Range {
    if ("nameSpan" in node && node.nameSpan) return toRange(node.nameSpan)
    const { start } = toRange(node as BaseNode)
    const name = nameOf(node)
    return name === undefined ? toRange(node as BaseNode) : { start, end: { line: start.line, character: start.character + name.length } }
}

/** The name at a position, and what it is part of. */
export function nameAt(document: { readonly program: Program | DeclarationFile }, position: Position): { node: Node; parent: Node | undefined } | undefined {
    const path = nodesAt(document.program, toLuauPosition(position))
    const node = path[path.length - 1]
    if (!NAMES.has(node.type) || !nameOf(node)) return undefined
    // Past the name of `a: T` is its `:`.
    const { end } = nameRange(node)
    if (position.line > end.line || position.line === end.line && position.character > end.character) return undefined
    return { node, parent: path[path.length - 2] }
}

// ------------------------------------------------------------
// Definitions and references
// ------------------------------------------------------------

export function definition(analyzer: Analyzer, document: LuauDocument, position: Position): Location | null {
    const required = requiredAt(document, position)
    if (required) return { uri: uriOfPath(required), range: FILE_START }
    if (document.declarations) {
        const type = nameAt({ program: document.declarations }, position)?.node
        const declared = type?.type === "TypeReference" ? declarationOf(document.declarations, type.base) : undefined
        return declared ? { uri: document.uri, range: nameRange(declared) } : null
    }
    const at = nameAt(document, position)
    const found = at && document.analysis.definitionOf(at.node)
    if (!found) return null
    return "external" in found ? tiluaLocation(analyzer, found) : locationOf(document, found)
}

/** The module a `require` loads, where a position is on what names it. */
export function requiredAt(document: LuauDocument, position: Position): string | undefined {
    const path = nodesAt(document.program, toLuauPosition(position))
    const call = path.findLast((n): n is CallExpression => n.type === "CallExpression")
    const argument = call?.arguments[0]
    const last = path[path.length - 1]
    if (!argument || last !== argument && !(argument.type === "MemberExpression" && last === argument.property)) return undefined
    return document.project.targetOf(document.analysis.id, call)
}

/** Where tilua declares it, or for an instance of the sourcemap, its script. */
function tiluaLocation(analyzer: Analyzer, declaration: ExternalDeclaration): Location | null {
    if (declaration.external instanceof InstanceDeclaration) {
        const { file } = declaration.external
        const path = file && [".tilua", ".luau", ".lua"].map(extension => file + extension).find(p => analyzer.readFile(p) !== undefined)
        return path ? { uri: uriOfPath(path), range: FILE_START } : null
    }
    const { path, name } = declaration.external as TiluaDeclaration
    const module = analyzer.moduleAt(path)
    const found = module && exportDeclaration(analyzer, module, name)
    return found ? { uri: found.uri, range: toRange(found.node) } : { uri: uriOfPath(path), range: FILE_START }
}

export function locationOf(document: LuauDocument, { id, file, node, nameSpan }: LuauLocation): Location | null {
    const definitions = definitionPathOf(file)
    const uri = id === document.analysis.id ? document.uri
        : id !== undefined ? uriOfModule(document.project, id)
        : definitions && uriOfPath(definitions)
    if (!uri || !("line" in node)) return null
    return { uri, range: toRange(nameSpan ?? node as BaseNode) }
}

/** Where an export of a Luau module is declared: what tilua's `import` names. */
export function luauExportLocation(analyzer: Analyzer, path: string, name: string): Location | undefined {
    const analysis = analyzer.luauModuleAt(path)
    if (!analysis) return undefined
    const { returnType, exportedTypes } = analysis
    const declaration = (returnType.kind === "table" ? returnType.properties.get(name)?.declaration : undefined)
        ?? exportedTypes.get(name)?.declaration
    if (!declaration) return undefined
    if ("external" in declaration) return tiluaLocation(analyzer, declaration) ?? undefined
    const found = analysis.definitionOf(declaration.node)
    if (!found || "external" in found || !found.nameSpan) return undefined
    // By its file: the field may be one of a module that this one requires.
    const uri = found.id === undefined ? undefined : analyzer.luauUriOf(path, found.id)
    return uri ? { uri, range: toRange(found.nameSpan) } : undefined
}

/** Every place in the project's Luau files that has what is at a position. */
export function sitesOf(analyzer: Analyzer, document: LuauDocument, node: Node): LuauLocation[] {
    document.project.load(luauFilesOf(document.project.config, path => analyzer.readFile(path)))
    return document.analysis.referencesTo(node)
}

export function references(analyzer: Analyzer, document: LuauDocument, position: Position, includeDeclaration: boolean): Location[] {
    const at = nameAt(document, position)
    if (!at) return []
    const target = document.analysis.definitionOf(at.node)
    const exported = target && exportOf(analyzer, document, target, simpleNameOf(at.node))
    if (exported) {
        return sitesOfExport(analyzer, exported, document.uri).filter(s => includeDeclaration || !samePlace(s, exported.declaration))
            .map(({ uri, range }) => ({ uri, range }))
    }
    const found = sitesOf(analyzer, document, at.node).filter(s => includeDeclaration || !target || "external" in target || s.node !== target.node)
        .flatMap(s => locationOf(document, s) ?? [])
    const declared = includeDeclaration && target && "external" in target && !(target.external instanceof InstanceDeclaration) ? tiluaLocation(analyzer, target) : null
    return declared ? [declared, ...found] : found
}

/** What a name in a Luau file is to tilua, if a tilua file declares it, or
 *  imports the module that does. */
function exportOf(analyzer: Analyzer, document: LuauDocument, target: LuauLocation | ExternalDeclaration, name: string | undefined): Export | undefined {
    if ("external" in target) {
        if (target.external instanceof InstanceDeclaration) return undefined
        const { path, name: exported } = target.external as TiluaDeclaration
        const declaration = exported === "default" ? undefined : resolveExport(analyzer, path, exported)
        return declaration && { name: exported, declaration }
    }
    const declaration = target.id !== undefined && name !== undefined && !isLocal(target) ? locationOf(document, target) : null
    if (!declaration) return undefined
    for (const { module } of importsOfTilua(analyzer, document)) {
        const location = luauExportLocation(analyzer, module, name!)
        if (location && samePlace(location, declaration)) return { name: name!, declaration: location }
    }
    return undefined
}

export function highlights(document: LuauDocument, position: Position): DocumentHighlight[] {
    const at = nameAt(document, position)
    if (!at) return []
    const target = document.analysis.definitionOf(at.node)
    return document.analysis.referencesTo(at.node).filter(s => s.id === document.analysis.id && s.nameSpan).map(s => ({
        range: toRange(s.nameSpan!),
        kind: target && "node" in target && s.node === target.node ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
    }))
}

// ------------------------------------------------------------
// Rename
// ------------------------------------------------------------

/** What can be renamed at a position. Not what a type library declares, or an
 *  instance of the sourcemap: the declaration would keep its name. */
function renamableAt(document: LuauDocument, position: Position) {
    const at = nameAt(document, position)
    const target = at && document.analysis.definitionOf(at.node)
    if (!at || !target) return undefined
    if ("external" in target) {
        if (target.external instanceof InstanceDeclaration) return undefined
        const { path, name } = target.external as TiluaDeclaration
        if (name === "default") throw refusal("A default export has no name to change")
        if (/[\\/]node_modules[\\/]|\.d\.tilua$/i.test(path)) return undefined
        return { node: at.node, target }
    }
    return target.id === undefined ? undefined : { node: at.node, target }
}

export function prepareRename(document: LuauDocument, position: Position): { range: Range; placeholder: string } | null {
    const found = renamableAt(document, position)
    if (!found) return null
    return { range: nameRange(found.node), placeholder: simpleNameOf(found.node)! }
}

export function rename(analyzer: Analyzer, document: LuauDocument, position: Position, newName: string): WorkspaceEdit | null {
    const found = renamableAt(document, position)
    if (!found) return null
    if (!isLuauName(newName)) throw refusal(`'${newName}' is not a name in Luau`)
    const { target } = found
    const exported = exportOf(analyzer, document, target, simpleNameOf(found.node))
    if (exported) {
        if (!isIdentifier(newName)) throw refusal(`'${newName}' is not a name in tilua`)
        return editsOf(sitesOfExport(analyzer, exported, document.uri, newName), newName, document.uri)
    }
    if ("external" in target) throw refusal("Where tilua declares this was not found")
    if (!isLocal(target)) {
        // Such as a field of a type: what tilua does with one is not looked for.
        const importer = importsOfTilua(analyzer, document).find(({ module }) => pathKey(module) === target.id)
        if (importer) throw refusal(`${relative(document.project.config!.rootDir, importer.file)} imports the module that declares this, which it does not export by this name`)
    }
    const sites = sitesOf(analyzer, document, found.node).flatMap(s => s.nameSpan ? locationOf(document, s) ?? [] : [])
    return editsOf(sites, newName, document.uri)
}

/** Whether nothing outside of the file can have the name. */
function isLocal({ node, file }: LuauLocation): boolean {
    if (node.type === "FunctionParameter" || node.type === "GenericTypeParameter") return true
    if (node.type !== "TypedIdentifier" && node.type !== "Identifier") return false
    const { line, column } = node
    const path = nodesAt(file, { line: line.start, column: column.start })
    const parent = path[path.indexOf(node) - 1]
    if (node.type === "TypedIdentifier") return !(parent?.type === "LocalStatement" && parent.isExported)
    return parent?.type === "LocalFunctionStatement" && !parent.isExported
}

/** The Luau modules that tilua files import, each with one that does. */
function importsOfTilua(analyzer: Analyzer, { project }: LuauDocument): { module: string; file: string }[] {
    const found = new Map<string, { module: string; file: string }>()
    for (const file of tiluaFilesOf(project.config, path => analyzer.readFile(path))) {
        for (const module of project.linksOf(file)) if (isLuauFile(module) && !found.has(pathKey(module))) found.set(pathKey(module), { module, file })
    }
    return [...found.values()]
}

// ------------------------------------------------------------
// Signature help
// ------------------------------------------------------------

export function signatureHelp(document: LuauDocument, position: Position): SignatureHelp | null {
    const at = toLuauPosition(position)
    const isBefore = (line: number, column: number): boolean => line < at.line || line === at.line && column < at.column
    const call = nodesAt(document.program, at).findLast((n): n is CallExpression | MethodCallExpression => {
        if (n.type !== "CallExpression" && n.type !== "MethodCallExpression") return false
        // In its parentheses: past what is called, and not past the `)`.
        const name = n.type === "CallExpression" ? n.callee : n.method
        if (!isBefore(name.line.end, name.column.end)) return false
        const isClosed = document.source.split("\n")[n.line.end - 1]?.[n.column.end - 2] === ")"
        return !(isClosed && at.line === n.line.end && at.column >= n.column.end)
    })
    if (!call) return null
    const callee = call.type === "CallExpression" ? call.callee : call.method
    const functions = functionsOf(document.analysis.typeOf(callee))
    if (functions.length === 0) return null

    // What ends before the position is followed by a comma, or is what is written now.
    const place = call.arguments.filter(a => {
        const { line, column } = a
        const text = document.source.split("\n").slice(line.end - 1, at.line)
        if (text.length === 0 || !isBefore(line.end, column.end) && !(line.end === at.line && column.end === at.column)) return false
        text[text.length - 1] = text[text.length - 1].slice(0, at.column - 1)
        text[0] = text[0].slice(column.end - 1)
        return text.join("\n").includes(",")
    }).length
    const docs = document.analysis.docsOf(callee)
    const self = call.type === "MethodCallExpression" ? 1 : 0
    const wanted = place + self + 1
    const active = functions.findIndex(f => f.parameters.length >= wanted || f.variadic)
    return {
        signatures: functions.map(f => {
            const names = f.parameters.slice(self).map(p => (p.name ? `${p.name}: ` : "") + typeToString(p.type))
            if (f.variadic) names.push(`...${f.variadic.kind === "variadic" ? typeToString(f.variadic.type) : f.variadic.parameter.name}`)
            const { types, tail } = f.returns
            const returns = types.length === 1 && !tail ? typeToString(types[0]) : packToString(f.returns)
            const documentation = markdown(docs && docsMarkdown({ ...docs, params: [] }))
            return {
                label: `(${names.join(", ")}): ${returns}`,
                ...documentation && { documentation },
                parameters: names.map((label, i) => {
                    const said = markdown(docs?.params.find(d => d.name === (f.parameters[i + self]?.name ?? "..."))?.description)
                    return { label, ...said && { documentation: said } }
                }),
                activeParameter: Math.min(place, Math.max(0, names.length - 1)),
            }
        }),
        activeSignature: Math.max(0, active),
        activeParameter: place,
    }
}

// ------------------------------------------------------------
// Outline and errors
// ------------------------------------------------------------

export function documentSymbols({ program, analysis, declarations }: LuauDocument): DocumentSymbol[] {
    const symbol = (name: string, kind: SymbolKind, node: BaseNode, at: BaseNode, children?: DocumentSymbol[], detail?: string): DocumentSymbol =>
        ({ name: name || "?", ...detail && { detail }, kind, range: toRange(node), selectionRange: toRange(at), ...children?.length && { children } })
    /** The type of a function, or what an alias stands for. */
    const typeOf = (node: Node): string => typeToString(analysis.typeOf(node))
    if (declarations) return declaredSymbols(declarations, symbol)
    const inside = (statements: readonly Statement[], isTop: boolean): DocumentSymbol[] => statements.flatMap(s => {
        switch (s.type) {
            case "LocalFunctionStatement": return symbol(s.name.name, SymbolKind.Function, s, s.name, inside(s.func.body.statements, false), typeOf(s.name))
            case "FunctionDeclarationStatement": {
                const { base, path, method } = s.target
                const name = [base, ...path].map(p => p.name).join(".") + (method ? `:${method.name}` : "")
                return symbol(name, s.isMethod ? SymbolKind.Method : SymbolKind.Function, s, s.target, inside(s.func.body.statements, false), typeOf(method ?? path.at(-1) ?? base))
            }
            case "ExportTypeAliasStatement": return symbol(s.alias.name.name, SymbolKind.Interface, s, s.alias.name, undefined, typeOf(s.alias.definition))
            case "TypeAliasStatement": return symbol(s.name.name, SymbolKind.Interface, s, s.name, undefined, typeOf(s.definition))
            case "TypeFunctionStatement": return symbol(s.name.name, SymbolKind.Interface, s, s.name)
            case "LocalStatement":
                return isTop ? s.names.map(n => symbol(n.name, isFunctionType(analysis.typeOf(n)) ? SymbolKind.Function : SymbolKind.Variable, n, n)) : []
            default: return []
        }
    })
    return inside(program.body.statements, true)
}

function declaredSymbols(
    file: DeclarationFile, symbol: (name: string, kind: SymbolKind, node: BaseNode, at: BaseNode, children?: DocumentSymbol[], detail?: string) => DocumentSymbol,
): DocumentSymbol[] {
    return file.statements.flatMap(s => {
        switch (s.type) {
            case "DeclareFunctionStatement": return symbol(s.name.name, SymbolKind.Function, s, s.name)
            case "DeclareGlobalStatement": return symbol(s.name.name, SymbolKind.Variable, s, s.name)
            case "TypeAliasStatement": return symbol(s.name.name, SymbolKind.Interface, s, s.name)
            case "ExportTypeAliasStatement": return symbol(s.alias.name.name, SymbolKind.Interface, s, s.alias.name)
            case "DeclareExternTypeStatement": {
                const members = s.members.flatMap(m => m.type === "ExternTypeIndexer" ? []
                    : symbol(m.name, m.type === "ExternTypeMethod" ? SymbolKind.Method : SymbolKind.Property, m, m.nameSpan ?? m))
                return symbol(s.name.name, SymbolKind.Class, s, s.name, members, s.superType && `extends ${s.superType.name}`)
            }
            default: return []
        }
    })
}

/** Whether the file starts with `--!strict` or the like. */
function hasMode({ body, comments }: Program, mode: "strict" | "nocheck"): boolean {
    const first = body.statements[0]
    return comments?.some(c => c.value.trim() === `!${mode}` && (!first || c.line.start < first.line.start)) ?? false
}

/** Whether a build wrote the file: what is wrong is said where it came from. */
function isOutput({ uri, project: { config } }: LuauDocument): boolean {
    const path = pathOfUri(uri)
    if (!path || config?.output !== "files" || pathKey(config.outDir) === pathKey(config.rootDir)) return false
    return pathKey(path).startsWith(pathKey(config.outDir) + sep)
}

export function diagnostics(analyzer: Analyzer, document: LuauDocument): Diagnostic[] {
    const { program, errors, analysis, project, declarations } = document
    const syntax = errors.map(({ text, line, column, end }) => {
        const range = toRange({ line: { start: line, end: end.line }, column: { start: column, end: end.column } })
        if (range.start.line === range.end.line && range.start.character >= range.end.character) range.end.character = range.start.character + 1
        return { range, severity: DiagnosticSeverity.Error, source: "luau", code: "syntax", message: text }
    })
    if (declarations || hasMode(program, "nocheck") || isOutput(document)) return syntax
    // Luau itself asks for less in a file that does not say `--!strict`.
    const severity = hasMode(program, "strict") ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning
    const types = analysis.errors.flatMap((problem): Diagnostic[] => {
        const { code, message, node } = problem
        // Without the definitions of a host, any type can be one of its.
        if (!node.line || code === "unknown-type" && project.definitions.length === 0) return []
        const data = spellingFix(document, problem)
        return [{ range: toRange(node as BaseNode), severity, source: "luau", code, message, ...data && { data } }]
    })
    // What uses a name, or declares it, may be in what could not be read.
    const names = errors.length > 0 ? [] : [...unknownGlobals(analyzer, document), ...unusedNames(program)]
    return [...syntax, ...types, ...missingModules(document, severity), ...deprecatedUses(document), ...unreachableCode(document), ...names]
}
