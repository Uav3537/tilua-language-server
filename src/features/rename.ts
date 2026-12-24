/**
 * Rename and find-references of what goes from one file to others, in both
 * languages.
 *
 * What an export is, is where it is declared: `twice` of `import { twice }`,
 * of `lib.twice` and of a Luau module's `lib.twice` are one if the declaration
 * that each leads to is the same place. So a name is looked for in the files
 * that have it as text, and asked there where it leads.
 */
import { LSPErrorCodes, ResponseError, type Location, type Position, type Range, type TextEdit, type WorkspaceEdit } from "vscode-languageserver"
import { isIdentifier, type Binding, type ExportSpecifier, type Identifier, type ImportSpecifier } from "@tilua/parser"
import { isLuauFile } from "@tilua/luau-interop"
import { bindingOfNode, pathKey, pathOfUri, type Analysis, type Analyzer } from "../analysis.js"
import { children, isImplicit, pathAt, toRange, type Spanned } from "../ast-utils.js"
import { tiluaFilesOf } from "../luau/files.js"
import { isLuauName, luauSitesOf } from "../luau/references.js"
import { locationIn, moduleMemberDefinition } from "./imports.js"
import * as local from "./navigation.js"

/** A place that has a name. */
export interface Site extends Location {
    /** What to write there for a new name, where that is not all: `{ a }`
     *  keeps its key as `{ a: b }`. */
    readonly write?: (newName: string) => string
}

/** An export, by where it is declared. */
export interface Export {
    readonly name: string
    readonly declaration: Location
}

/** A name of one file: a value, a type, or both, which share it. */
interface FileName {
    readonly name: string
    readonly binding?: Binding
    readonly isType: boolean
}

type AnyNode = Spanned & Record<string, any>

export const refusal = (message: string) => new ResponseError(LSPErrorCodes.RequestFailed, message)

export const samePlace = (a: Location, b: Location): boolean =>
    a.range.start.line === b.range.start.line && a.range.start.character === b.range.start.character && keyOfUri(a.uri) === keyOfUri(b.uri)

const keyOfUri = (uri: string): string => { const path = pathOfUri(uri); return path ? pathKey(path) : uri }

const sameSpan = (a: Spanned, b: Spanned): boolean =>
    a.line.start === b.line.start && a.column.start === b.column.start && a.line.end === b.line.end && a.column.end === b.column.end

// ------------------------------------------------------------
// Where names lead
// ------------------------------------------------------------

/** Where the export `name` of the module at `path` is declared, through every
 *  module that only passes it on under the same name. */
export function resolveExport(analyzer: Analyzer, path: string, name: string, depth = 0): Location | undefined {
    const found = locationIn(analyzer, path, name)
    // The start of the file stands for what was not found.
    if (isEmpty(found.range) || depth > 16) return undefined
    const at = pathOfUri(found.uri)
    if (!at || isLuauFile(at)) return found
    const module = analyzer.moduleAt(at)
    for (const statement of module?.program.body.statements ?? []) {
        if (statement.type !== "ImportStatement") continue
        for (const { imported, local } of statement.specifiers) {
            if (imported.name !== name || toRange(local as Spanned).start.line !== found.range.start.line
                || toRange(local as Spanned).start.character !== found.range.start.character) continue
            const target = analyzer.resolveModulePath(module!.uri, statement.source.value)
            return target && resolveExport(analyzer, target, name, depth + 1) || found
        }
    }
    return found
}

const isEmpty = ({ start, end }: Range): boolean => start.line === end.line && start.character === end.character

/** Whether what is there is the project's own, and not a type library's. */
function isOwn({ uri }: Location): boolean {
    return !/\/node_modules\//.test(uri) && !/\.d\.(?:tilua|luau?)$/i.test(uri)
}

/** What a specifier of `import { }` or `export { } from` takes from the other module. */
function specifierTarget(analyzer: Analyzer, analysis: Analysis, statement: AnyNode, name: string): Location | undefined {
    const target = analyzer.resolveModulePath(analysis.uri, statement.source.value)
    return target ? resolveExport(analyzer, target, name) : undefined
}

/** The module that `namespace` of a type `namespace.T` is. */
function namespaceTarget(analyzer: Analyzer, analysis: Analysis, namespace: string): string | undefined {
    for (const s of analysis.program.body.statements) {
        if (s.type === "ImportStatement" && s.namespaceImport?.name === namespace) return analyzer.resolveModulePath(analysis.uri, s.source.value)
    }
    return undefined
}

// ------------------------------------------------------------
// The names of one file
// ------------------------------------------------------------

function visit(root: Spanned, f: (node: AnyNode, path: readonly AnyNode[]) => void): void {
    const path: AnyNode[] = []
    const walk = (node: AnyNode): void => {
        path.push(node)
        f(node, path)
        for (const child of children(node)) walk(child as AnyNode)
        path.pop()
    }
    walk(root as AnyNode)
}

function isGenericIn(path: readonly AnyNode[], name: string): boolean {
    return path.some(n => [...n.generics ?? [], ...n.typeParams ?? []].some((g: { name: string }) => g.name === name)
        || n.type === "MappedTypeNode" && n.parameter === name)
}

/** The nodes at the top of a file that give `name` to a value or a type. */
function declarationsAtTop(analysis: Analysis, name: string): { value?: object; isType: boolean } {
    let value: object | undefined
    let isType = false
    for (const statement of analysis.program.body.statements as unknown as AnyNode[]) {
        const s: AnyNode = statement.type === "ExportStatement" ? statement.declaration
            : statement.type === "ExportTypeAliasStatement" ? statement.alias : statement
        switch (s.type) {
            case "TypeAliasStatement":
                if (s.name.name === name) isType = true
                break
            case "ClassDeclaration":
                if (s.name.name === name) { value ??= s.name; isType = true }
                break
            case "FunctionDeclaration":
                if (s.name.name === name) value ??= s.name
                break
            case "ImportStatement":
                for (const { local } of s.specifiers) if (local.name === name) { value ??= local; isType = true }
                if (s.namespaceImport?.name === name) { value ??= s.namespaceImport; isType = true }
                if (s.defaultImport?.name === name) { value ??= s.defaultImport; isType = true }
                break
            case "VariableDeclaration":
                visit(s.name, n => { if (n.type === "IdentifierPattern" && n.name === name) value ??= n })
        }
    }
    return { value, isType }
}

/** What `name` is at the top of a file. */
function nameAtTop(analysis: Analysis, name: string): FileName | undefined {
    const { value, isType } = declarationsAtTop(analysis, name)
    const binding = value && bindingOfNode(analysis, value)
    return binding || isType ? { name, binding, isType } : undefined
}

/** A type reference has one span for all of it. */
function typeNameRange(analysis: Analysis, node: AnyNode, part: "base" | "namespace"): Range | undefined {
    const { start } = toRange(node)
    const before = part === "base" && node.namespace ? node.namespace.length + 1 : 0
    const name = node[part] as string
    const range = { start: { line: start.line, character: start.character + before }, end: { line: start.line, character: start.character + before + name.length } }
    const text = analysis.source.split(/\r?\n/)[start.line]?.slice(range.start.character, range.end.character)
    return text === name ? range : undefined
}

/** Every place in the file that has the name. `isExport` for one that is
 *  renamed with the export it was imported from: `{ a }` is then all of it. */
function sitesInFile(analysis: Analysis, { name, binding, isType }: FileName, isExport: boolean): Site[] {
    const found: Site[] = []
    const at = (range: Range, write?: Site["write"]): void => void found.push({ uri: analysis.uri, range, write })
    const names = new Set<object>(binding ? [...binding.references, ...binding.docReferences ?? []] : [])
    if (binding?.declarationNode && !isImplicit(binding.declarationNode)) names.add(binding.declarationNode)
    visit(analysis.program as Spanned, (node, path) => {
        const parent = path[path.length - 2]
        switch (node.type) {
            case "ImportSpecifier":
                if (node.local.name !== name || !names.has(node.local) && !isType) return
                if (!names.has(node.local) && path.length > 3) return
                names.delete(node.local)
                return at(toRange(node.local), !isExport && sameSpan(node.imported, node.local) ? to => `${name} as ${to}` : undefined)
            case "ObjectPatternProperty":
                if (!node.shorthand || !names.has(node.value)) return
                names.delete(node.value)
                return at(toRange(node.key), to => `${name}: ${to}`)
            case "TableExpression":
                for (const field of node.fields) {
                    if (field.type !== "TableFieldShorthand" || !names.has(field.name)) continue
                    names.delete(field.name)
                    at(toRange(field.name), to => `${name}: ${to}`)
                }
                return
            case "ExportNamedStatement":
                if (node.source || !isType) return
                for (const s of node.specifiers) if (s.local.name === name) { names.delete(s.local); at(toRange(s.local)) }
                return
            case "Identifier":
                if (isType && node.name === name && (parent?.type === "TypeAliasStatement" || parent?.type === "ClassDeclaration") && parent.name === node) {
                    names.delete(node)
                    at(toRange(node))
                }
                return
            case "TypeReference":
                if (!isType) return
                if (node.namespace === name || !node.namespace && node.base === name && !isGenericIn(path, name)) {
                    const range = typeNameRange(analysis, node, node.namespace ? "namespace" : "base")
                    if (range) at(range)
                }
        }
    })
    for (const node of names) at(toRange(node as Spanned))
    return unique(found)
}

/** An `interface` has its bases twice in the tree, and other nodes share a place. */
function unique(sites: readonly Site[]): Site[] {
    const found = new Map<string, Site>()
    for (const site of sites) {
        const { start } = site.range
        const key = `${keyOfUri(site.uri)}:${start.line}:${start.character}`
        if (!found.get(key)?.write) found.set(key, site)
    }
    return [...found.values()]
}

/** Whether something of the file has the name already. */
function isTaken(analysis: Analysis, name: string): boolean {
    for (const binding of analysis.scopes.bindings.values()) {
        if (binding.name === name && (!binding.isBuiltin || binding.references.length > 0)) return true
    }
    let taken = false
    visit(analysis.program as Spanned, n => {
        if (n.type === "TypeReference" && !n.namespace && n.base === name || n.type === "TypeAliasStatement" && n.name.name === name) taken = true
    })
    return taken
}

// ------------------------------------------------------------
// The files of the project
// ------------------------------------------------------------

/** What a tilua file has of an export that another module declares. */
function sitesOfImport(analyzer: Analyzer, analysis: Analysis, { name, declaration }: Export): { sites: Site[]; isImported: boolean } {
    const sites: Site[] = []
    let isImported = false
    const isIt = (location: Location | null | undefined): boolean => !!location && samePlace(location, declaration)
    const at = (range: Range, write?: Site["write"]): void => void sites.push({ uri: analysis.uri, range, write })
    visit(analysis.program as Spanned, (node, path) => {
        const parent = path[path.length - 2]
        if (node.type === "ImportSpecifier" && node.imported.name === name && isIt(specifierTarget(analyzer, analysis, parent, name))) {
            if (!sameSpan(node.imported, node.local)) return at(toRange(node.imported))
            const top = nameAtTop(analysis, name)
            if (!top) return at(toRange(node.imported))
            isImported = true
            sites.push(...sitesInFile(analysis, top, true))
        } else if (node.type === "ExportSpecifier" && parent.source && node.local.name === name && isIt(specifierTarget(analyzer, analysis, parent, name))) {
            at(toRange(node.local))
        } else if (node.type === "TypeReference" && node.namespace && node.base === name) {
            const target = namespaceTarget(analyzer, analysis, node.namespace)
            const range = target && isIt(resolveExport(analyzer, target, name)) && typeNameRange(analysis, node, "base")
            if (range) at(range)
        } else if (node.type === "Identifier" && node.name === name || node.type === "ObjectPatternProperty" && node.shorthand && node.key.name === name) {
            const isShorthand = node.type === "ObjectPatternProperty"
            // Both are a member only as part of these.
            if (!isShorthand && !["MemberExpression", "MethodCallExpression", "ObjectPatternProperty"].includes(parent?.type ?? "")) return
            if (!isShorthand && parent.type === "ObjectPatternProperty" && parent.shorthand) return
            const found = memberDeclaration(analyzer, analysis, isShorthand ? [...path, node.key] : path)
            if (isIt(found)) at(toRange(isShorthand ? node.key : node), isShorthand ? to => `${to}: ${name}` : undefined)
        }
    })
    return { sites: unique(sites), isImported }
}

/** Where the member of a module that a path ends in is declared. */
function memberDeclaration(analyzer: Analyzer, analysis: Analysis, path: readonly Spanned[]): Location | undefined {
    const found = moduleMemberDefinition(analyzer, analysis, path)
    const at = found && !isEmpty(found.range) && pathOfUri(found.uri)
    if (!at) return undefined
    if (isLuauFile(at)) return found
    // It can be an import that the module only passes on.
    return resolveExport(analyzer, at, (path[path.length - 1] as unknown as Identifier).name) ?? found
}

/** Every place in the project that has an export's name, for it. With
 *  `newName`, throws where that would not do. */
export function sitesOfExport(analyzer: Analyzer, target: Export, from: string, newName?: string): Site[] {
    const { name, declaration } = target
    const declaring = pathOfUri(declaration.uri)!
    const config = analyzer.projectOf(from).config
    const sites: Site[] = []
    // Under the names that the disk has, which the editor opens them by.
    const files = new Map([...isLuauFile(declaring) ? [] : [declaring],
        ...tiluaFilesOf(config, path => analyzer.readFile(path)).filter(path => !/\.d\.tilua$/i.test(path))].map(path => [pathKey(path), path]))
    for (const [key, file] of files) {
        if (!analyzer.readFile(file)?.includes(name)) continue
        const analysis = analyzer.moduleAt(file)
        if (!analysis) continue
        if (newName !== undefined && analysis.parseErrors.length > 0) {
            throw refusal(`${fileName(file)} has a syntax error, so what it uses is not known`)
        }
        const { sites: used, isImported } = sitesOfImport(analyzer, analysis, target)
        const top = key === pathKey(declaring) ? nameAtTop(analysis, name) : undefined
        const own = top ? sitesInFile(analysis, top, true) : []
        if (newName !== undefined && (top || isImported) && isTaken(analysis, newName)) {
            throw refusal(`'${newName}' is already a name in ${fileName(file)}`)
        }
        sites.push(...own, ...used)
    }
    const luau = luauSitesOf(analyzer, target, from)
    if (newName !== undefined && luau.length > 0 && !isLuauName(newName)) throw refusal(`'${newName}' is not a name in Luau`)
    return unique([...sites, ...luau])
}

const fileName = (path: string): string => path.split(/[\\/]/).pop()!

// ------------------------------------------------------------
// From a position in a tilua file
// ------------------------------------------------------------

type Named = { export: Export; range: Range; local?: FileName } | { local: FileName; range: Range; export?: undefined }

/** What the name at a position is of. */
function namedAt(analyzer: Analyzer, analysis: Analysis, position: Position): Named | undefined {
    const path = pathAt(analysis.program as Spanned, position, true) as AnyNode[]
    const node = path[path.length - 1]
    const parent = path[path.length - 2]
    if (!node) return undefined
    const isIn = (range: Range): boolean => range.start.line === position.line && range.start.character <= position.character && position.character <= range.end.character
    const exported = (name: string, declaration: Location | undefined, range: Range, own?: FileName): Named | undefined =>
        declaration && isOwn(declaration) ? { export: { name, declaration }, range, local: own } : own && { local: own, range }

    if (node.type === "TypeReference") {
        const base = typeNameRange(analysis, node, "base")
        if (node.namespace) {
            const target = base && isIn(base) ? namespaceTarget(analyzer, analysis, node.namespace) : undefined
            if (target) return exported(node.base, resolveExport(analyzer, target, node.base), base!)
            const range = typeNameRange(analysis, node, "namespace")
            return range && isIn(range) ? ofFile(node.namespace, range) : undefined
        }
        return base && isIn(base) && !isGenericIn(path, node.base) ? ofFile(node.base, base) : undefined
    }
    if (node.type !== "Identifier" && node.type !== "IdentifierPattern" && node.type !== "FunctionParameter" && node.type !== "TypedIdentifier"
        && node.type !== "ImportSpecifier" && node.type !== "ExportSpecifier" && node.type !== "ObjectPatternProperty") return undefined

    // `{ a }`: the specifier, its two names and what it binds have one place.
    const specifier = [node, parent].find(n => n?.type === "ImportSpecifier" || n?.type === "ExportSpecifier") as AnyNode & (ImportSpecifier | ExportSpecifier) | undefined
    if (specifier) {
        const statement = path[path.indexOf(specifier) - 1]
        const [theirs, ours]: AnyNode[] = specifier.type === "ImportSpecifier" ? [specifier.imported, specifier.local] as any : [specifier.local, specifier.exported] as any
        const isShorthand = sameSpan(theirs, ours)
        if (isIn(toRange(theirs)) && statement.source) {
            return exported(theirs.name, specifierTarget(analyzer, analysis, statement, theirs.name), toRange(theirs),
                isShorthand && specifier.type === "ImportSpecifier" ? nameAtTop(analysis, theirs.name) : undefined)
        }
        if (specifier.type === "ExportSpecifier" && !isShorthand && !isIn(toRange(theirs))) return undefined
        const own = specifier.type === "ImportSpecifier" ? ours : theirs
        return ofFile(own.name, toRange(own))
    }

    const member = memberDeclaration(analyzer, analysis, path)
    const shorthand = [node, parent].find(n => n?.type === "ObjectPatternProperty" && n.shorthand)
    if (member && !shorthand && node.type === "Identifier") return exported(node.name, member, toRange(node))
    if (parent?.type === "TypeAliasStatement" && parent.name === node) return ofFile(node.name, toRange(node))

    const binding = shorthand ? bindingOfNode(analysis, shorthand.value) : local.bindingAt(analysis, position)
    if (!binding || !local.renamable(binding)) return undefined
    const range = toRange(shorthand ? shorthand.key : node)
    const top = nameAtTop(analysis, binding.name)
    if (top?.binding === binding) return ofFile(binding.name, range)
    return { local: { name: binding.name, binding, isType: false }, range }

    /** A name at the top of the file, which others can import, or it has imported. */
    function ofFile(name: string, range: Range): Named | undefined {
        const own = nameAtTop(analysis, name)
        const here = pathOfUri(analysis.uri)
        if (!own) return undefined
        for (const s of analysis.program.body.statements) {
            const from = s.type === "ImportStatement" && s.specifiers.find(i => i.local.name === name)
            if (!from) continue
            return from.imported.name === name && sameSpan(from.imported as Spanned, from.local as Spanned)
                ? exported(name, specifierTarget(analyzer, analysis, s as unknown as AnyNode, name), range, own) : { local: own, range }
        }
        const declaration = here && isOwn({ uri: analysis.uri, range }) ? resolveExport(analyzer, here, name) : undefined
        // One of the same name can be exported from another file.
        return declaration && keyOfUri(declaration.uri) === keyOfUri(analysis.uri) ? exported(name, declaration, range, own) : { local: own, range }
    }
}

export function prepareRename(analyzer: Analyzer, analysis: Analysis, position: Position): { range: Range; placeholder: string } | null {
    const named = namedAt(analyzer, analysis, position)
    return named ? { range: named.range, placeholder: (named.export ?? named.local).name } : null
}

export function rename(analyzer: Analyzer, analysis: Analysis, position: Position, newName: string): WorkspaceEdit | null {
    const named = namedAt(analyzer, analysis, position)
    if (!named) return null
    if (!isIdentifier(newName)) throw refusal(`'${newName}' is not a name in tilua`)
    if (newName === (named.export ?? named.local).name) return { changes: {} }
    return editsOf(named.export ? sitesOfExport(analyzer, named.export, analysis.uri, newName) : sitesInFile(analysis, named.local, false), newName, analysis.uri)
}

/** `own` is the document that was asked from, by the URI its editor gives it. */
export function editsOf(sites: readonly Site[], newName: string, own: string): WorkspaceEdit {
    const changes: Record<string, TextEdit[]> = {}
    for (const { uri, range, write } of unique(sites)) {
        (changes[keyOfUri(uri) === keyOfUri(own) ? own : uri] ??= []).push({ range, newText: write ? write(newName) : newName })
    }
    return { changes }
}

export function references(analyzer: Analyzer, analysis: Analysis, position: Position, includeDeclaration: boolean): Location[] {
    const named = namedAt(analyzer, analysis, position)
    if (!named) return local.references(analysis, position, includeDeclaration)
    const { binding } = named.local ?? {}
    const declared: Location | undefined = named.export?.declaration
        ?? (binding?.declarationNode && { uri: analysis.uri, range: toRange(binding.declarationNode as Spanned) })
    const sites = named.export ? sitesOfExport(analyzer, named.export, analysis.uri) : sitesInFile(analysis, named.local, false)
    return sites.filter(site => includeDeclaration || !declared || !samePlace(site, declared))
        .map(({ uri, range }) => ({ uri: keyOfUri(uri) === keyOfUri(analysis.uri) ? analysis.uri : uri, range }))
}

