/**
 * Analysis cache, projects, and the module graph behind `import`.
 *
 * The three parser passes are cheap (single-digit milliseconds for a normal
 * file) but not free, and every LSP request wants the same result for the same
 * document version — so each document is analyzed once per version and the
 * result is reused by hover, definition, completion and the rest.
 *
 * Nothing is built in. A file belongs to the project of the nearest
 * `tilua.config.json`: the type libraries it names, its `paths` aliases, and
 * its sourcemap's instance tree. A file no config covers gets no types at all,
 * but for a Luau one, which always has those of Luau and Roblox.
 *
 * An import is resolved to a file, that file is analyzed the same way, and its
 * exports become the importing file's types. Open documents are read in
 * preference to disk, so an import sees unsaved edits. A cached result is only
 * reused while every file it read — its config, type libraries and sourcemap —
 * still has the text it was analyzed against, and every module it imports
 * still exports what it did.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
    parse, parseWithRecovery, analyzeScopes, analyzeTypes, analyzeModule as analyzeModuleTypes, getBinding, classesOf, exportsFingerprint,
    findConfig, resolveTypeLibraries, moduleCandidates, importExpressions, libraryDeclarations, type TypedModule,
    isModuleLibrary, moduleValue, libraryModuleIndex, libraryImportHints,
    type Program, type ScopeAnalysis, type TypeAnalysis, type ParseError, type ModuleExports,
    type Binding, type CallExpression, type Docs, type Identifier, type Type, type TiluaConfig, type ConfigProblem, type ProjectHost,
    type LibraryDeclarations, type Directives,
} from "@tilua/parser"
import type { TextDocument } from "vscode-languageserver-textdocument"
import { isLuauFile, LuauWorkspace, pathKey, tiluaRequires, type TiluaRequires } from "@tilua/luau-interop"
import { defaultLibraries, librariesFor } from "./luau/libraries.js"
import { openLuau, uriOfModule, type LuauDocument } from "./luau/workspace.js"

export interface Analysis {
    readonly uri: string
    readonly version: number
    readonly source: string
    readonly program: Program
    readonly parseErrors: readonly ParseError[]
    /** `--@tilua-nocheck` / `--@tilua-ignore` / `--@tilua-expect-error`. */
    readonly directives: Directives
    readonly scopes: ScopeAnalysis
    readonly types: TypeAnalysis
    /** Every file this analysis read other than a module — its config, type
     *  libraries, sourcemap — with the text it read, or `undefined` for a file
     *  it looked for and did not find (a module included). How a cached result
     *  tells that something changed, appeared or vanished under it. */
    readonly dependencies: ReadonlyMap<string, string | undefined>
    /** Each module it imports, by path, with the exports it read from it. A
     *  module's text can change without its exports changing — an edit inside
     *  a function body — and then this analysis is still good. */
    readonly imports: Map<string, ModuleExports>
    /** Everything the analysis rests on, however far down: `dependencies`, plus
     *  every module reached through an import, with the text it was read at.
     *  While these all still hold, nothing can have changed. */
    closure: Map<string, string | undefined>
    /** It is part of an import cycle, whose members share one `closure`. */
    cyclic: boolean
    /** The project the file belongs to. */
    readonly project: Project
}

export interface Project {
    /** The config that applies to the file, or `undefined` when none does. */
    readonly config?: TiluaConfig
    /** The types came from `AnalyzerOptions.libs`, not from a config. */
    readonly fixed: boolean
    /** What is wrong with the config, a type library it names, or its sourcemap. */
    readonly problems: readonly ConfigProblem[]
    /** The module libraries, by each name an import gives them, as their
     *  index in the libraries — `"zod"` and `"@tilua-types/zod"`. */
    readonly libraryModules?: ReadonlyMap<string, number>
    /** Each value a module library exports, with the name to import it
     *  from: `z` → `"zod"`. */
    readonly libraryExports?: ReadonlyMap<string, string>
    /** The definitions file of each type library, in the order they load. */
    readonly libraryFiles?: readonly string[]
}

export interface AnalyzerOptions {
    /** The type libraries that every Luau file has, by their `index.d.tilua`.
     *  Those of Luau and Roblox if absent. */
    readonly luauLibraries?: readonly string[]
    /** Analyze every file against these definitions instead of the ones its
     *  `tilua.config.json` names — for tests and for embedding the server. */
    libs?: readonly Program[]
    /** The open document for a file path, if there is one. */
    openDocument?: (path: string) => TextDocument | undefined
    /** Leave unanalyzed modules out of completion's import suggestions until
     *  `warmNext` has analyzed them, instead of analyzing them mid-request. */
    deferListing?: boolean
}

/** How a listing of a folder's files is keyed, apart from its folders'. */
const FILES = "\0files:"
/** How many modules may be analyzed inside each other: far from where the stack
 *  ends (some 400), and more than nearly any project has. */
const MAX_CHAIN = 100

/** Names a file may use undeclared: whatever the definitions declare — but a
 *  module library's, which a file imports. */
function globalsOf(libs: readonly Program[]): string[] {
    const names = new Set<string>()
    for (const lib of libs) {
        if (isModuleLibrary(lib)) continue
        for (const statement of lib.body.statements) {
            if (statement.type === "DeclareStatement") names.add(statement.name)
        }
    }
    return [...names]
}

/** Every type library installed under `@tilua-types`, from `directory` up, by
 *  its full name: those that are modules are loaded, to be imported. */
function installedOwnLibraries(directory: string, host: ProjectHost): string[] {
    const names = new Set<string>()
    let at = resolve(directory)
    for (;;) {
        for (const name of host.readDirectory?.(resolve(at, "node_modules", "@tilua-types")) ?? []) names.add(`@tilua-types/${name}`)
        const parent = dirname(at)
        if (parent === at) break
        at = parent
    }
    return [...names].sort()
}

/** The binding a node names, whether it *uses* the binding or *declares* it.
 *
 *  Scope analysis indexes the two differently: every use is in `bindingOf`,
 *  but a declaration only appears as its binding's `declarationNode`. Asking
 *  `bindingOf` alone is why hovering `const x` — as opposed to a later `x` —
 *  used to show nothing. A name documentation writes (`@param x`) is of the
 *  binding it names, too. */
export function bindingOfNode(analysis: Analysis, node: object): Binding | undefined {
    const used = getBinding(analysis.scopes, node as Identifier)
    if (used) return used
    const documented = analysis.scopes.docBindingOf.get(node as Identifier)
    if (documented !== undefined) return analysis.scopes.bindings.get(documented)
    return declarationIndex(analysis).get(node)
}

const declarationIndexes = new WeakMap<Analysis, Map<object, Binding>>()

function declarationIndex(analysis: Analysis): Map<object, Binding> {
    let index = declarationIndexes.get(analysis)
    if (!index) {
        index = new Map()
        for (const binding of analysis.scopes.bindings.values()) {
            if (binding.declarationNode) index.set(binding.declarationNode, binding)
        }
        declarationIndexes.set(analysis, index)
    }
    return index
}

// --------------------------------------------------------------------------
// Paths
// --------------------------------------------------------------------------

// Both conversions below are asked for the same few hundred strings over and
// over — once per dependency per freshness check — and neither is cheap:
// `fileURLToPath` and `resolve` together were a third of a keystroke's time.
// The answers never change, so each string is converted once.
const pathsOfUris = new Map<string, string | undefined>()

/** A file URI's path, or `undefined` for anything that is not a file. */
export function pathOfUri(uri: string): string | undefined {
    if (pathsOfUris.has(uri)) return pathsOfUris.get(uri)
    let path: string | undefined
    if (uri.startsWith("file:")) {
        try {
            path = fileURLToPath(uri)
        } catch {
            path = undefined
        }
    }
    pathsOfUris.set(uri, path)
    return path
}

export function uriOfPath(path: string): string {
    return pathToFileURL(path).href
}

/** Paths compare case-insensitively on Windows, where editors and the file
 *  system disagree about drive-letter case. */
export function samePath(a: string, b: string): boolean {
    return pathKey(a) === pathKey(b)
}

export { pathKey }

/** One request's checks: the modules it checked, and the cycles it met. */
interface Request {
    /** The latest analysis of each module the request checked. */
    readonly latest: Map<string, Analysis>
    /** Analyses that read a module still being checked, with what they read
     *  (by key, the path it was read at). */
    readonly cyclic: Map<Analysis, Map<string, string>>
    /** The modules being checked now, by key: what an import back into one
     *  of them reads. */
    readonly building: Map<string, { module: TypedModule; speculative: boolean }>
    /** Modules that read a speculative copy, however indirectly: kept only
     *  for the request (`unkept`), never as the module. */
    readonly tainted: Set<string>
    readonly unkept: Map<string, ModuleExports>
    /** Modules an import reached in the middle of another module's types,
     *  started but not checked yet, by key (see `startModule`). */
    readonly pending: Map<string, { path: string; exports: ModuleExports; finish: () => Analysis }>
}

// --------------------------------------------------------------------------
// Analyzer
// --------------------------------------------------------------------------

interface Module {
    analysis: Analysis
    exports: ModuleExports
    /** What `exports` says, in a form two analyses can be compared by — see
     *  `exportsFingerprint`. `undefined` when it cannot be compared. */
    fingerprint: string | undefined
}

/** Everything a folder's files are analyzed with. */
interface Context {
    readonly project: Project
    /** The type libraries, then what they declare for the project (Roblox's
     *  instance tree). */
    readonly libs: readonly Program[]
    readonly globals: readonly string[]
    /** What the libraries declare for the project, a file's own included. */
    readonly declared?: LibraryDeclarations
    /** The classes the libraries declare. */
    readonly libraryClasses: ReadonlySet<string>
    /** Every file read to build this, with what it held. */
    readonly reads: ReadonlyMap<string, string | undefined>
    /** Every folder listed to build this — a `"@tilua-types/*"` in `types` —
     *  with the names it held, so installing a library is noticed. */
    readonly listings: ReadonlyMap<string, string | undefined>
}

const NO_PROJECT: Context = {
    project: { fixed: false, problems: [] }, libs: [], globals: [], libraryClasses: new Set(), reads: new Map(),
    listings: new Map(),
}

export class Analyzer {
    private readonly fixed?: Context
    private readonly openDocument?: (path: string) => TextDocument | undefined
    private readonly deferListing: boolean
    private readonly luauLibraries?: readonly string[]
    private readonly cache = new Map<string, Analysis>()
    /** Imported modules, by path key. */
    private readonly modules = new Map<string, Module>()
    /** Project contexts, by folder. */
    private readonly contexts = new Map<string, Context>()
    /** The latest context built for each config, by its path key: what the
     *  other folders under that config share. */
    private readonly projects = new Map<string, Context>()
    /** Parsed type libraries, by path — reparsed only when the text changes. */
    private readonly libraries = new Map<string, { source: string; program?: Program; problem?: ConfigProblem }>()
    /** The request in progress, if any. */
    private request: Request | undefined
    /** The project's Luau modules, which import tilua's and the other way. */
    private readonly luau = new LuauWorkspace(((analyzer: Analyzer) => ({
        readFile: path => analyzer.readFile(path),
        contextOf: path => {
            const { project, libs } = analyzer.contextFor(path)
            return { config: project.config, libraryFiles: librariesFor(analyzer.luauLibraries ?? defaultLibraries(), project.libraryFiles), libs, noLib: project.config?.noLib ?? false }
        },
        exportsAt: path => analyzer.exportsAt(path),
        closureOf: path => analyzer.modules.get(pathKey(path))?.analysis.closure ?? new Map(),
        linksOf: path => analyzer.linksOf(path),
        get sweepKey() { return analyzer.stampsThisSweep },
    }))(this))

    constructor(options: AnalyzerOptions = {}) {
        this.openDocument = options.openDocument
        this.deferListing = options.deferListing ?? false
        this.luauLibraries = options.luauLibraries
        if (options.libs) {
            this.fixed = {
                project: { fixed: true, problems: [] },
                libs: options.libs,
                globals: globalsOf(options.libs),
                libraryClasses: classesOf(options.libs),
                reads: new Map(),
                listings: new Map(),
            }
        }
    }

    /** Analyze `document`, reusing the previous result while neither it nor
     *  anything it read has changed. */
    get(document: TextDocument): Analysis {
        return this.sweep(() => this.getNow(document))
    }

    private getNow(document: TextDocument): Analysis {
        this.shorten(pathOfUri(document.uri))
        const cached = this.cache.get(document.uri)
        const source = document.getText()
        const same = cached?.version === document.version && cached.source === source
        if (cached && same && this.isFresh(cached)) return cached
        const analysis = this.asModule(document, source) ?? this.analyze(document.uri, document.version, source)
        this.cache.set(document.uri, analysis)
        return analysis
    }

    /** The analysis another file's import already made of this text, as the
     *  document's own — so a module opened after something imported it, or
     *  imported after it was opened, is analyzed once rather than once each
     *  way. `undefined` when there is none, or it is out of date. */
    private asModule(document: TextDocument, source: string): Analysis | undefined {
        const path = pathOfUri(document.uri)
        const module = path ? this.modules.get(pathKey(path)) : undefined
        if (!module || module.analysis.source !== source || !this.isFresh(module.analysis)) return undefined
        // The URI the editor spells the file with, which is what every answer
        // about the document is sent back with.
        const analysis = { ...module.analysis, uri: document.uri, version: document.version }
        exportsByAnalysis.set(analysis, module.exports)
        return analysis
    }

    /** The document analysis `get` made of `path`'s text, if it is still good. */
    private asDocument(path: string, source: string): Analysis | undefined {
        const open = this.openDocument?.(path)
        const analysis = open ? this.cache.get(open.uri) : undefined
        if (!analysis || analysis.source !== source || !this.isFresh(analysis)) return undefined
        return analysis
    }

    /** Analyze source text that is not a tracked document — used by
     *  completion, which analyzes a speculatively edited copy of the file.
     *  `copy` says the text is a copy even when it is what the file holds:
     *  the rest of a cycle is then read as it stands, not settled again. */
    analyze(uri: string, version: number, source: string, copy = false): Analysis {
        return this.sweep(() => this.analyzeNow(uri, version, source, copy))
    }

    private analyzeNow(uri: string, version: number, source: string, copy: boolean): Analysis {
        const path = pathOfUri(uri)
        const speculative = copy || (path !== undefined && this.readFile(path) !== source)
        return this.inRequest(() => {
            const analysis = this.analyzeModule(uri, version, source, speculative)
            // What the file holds, analyzed: the module too, for whatever
            // imports it — and something an edit to it has to compare with.
            if (path && !speculative) this.keep(path, analysis)
            return analysis
        })
    }

    /** Analyze a Luau document. What it answers with is good until the sweep
     *  ends, so whoever asks has to be in one. */
    getLuau(document: TextDocument): LuauDocument {
        return this.sweep(() => {
            this.shorten(pathOfUri(document.uri))
            return openLuau(this.luau, document)
        })
    }

    /** The Luau file at `path`, open or not, if there is one. */
    getLuauAt(path: string): LuauDocument | undefined {
        const text = this.readFile(path)
        if (text === undefined) return undefined
        return this.sweep(() => {
            this.shorten(path)
            return openLuau(this.luau, { uri: uriOfPath(path), getText: () => text })
        })
    }

    /** The analysis of the Luau module at `path`. */
    luauModuleAt(path: string) {
        return this.sweep(() => {
            this.shorten(path)
            return this.luau.projectOf(path).analysisAt(path)
        })
    }

    /** The globals that the type libraries of the file at `path` declare, some
     *  of which have no definitions for Luau. */
    globalsAt(path: string | undefined): readonly string[] {
        return this.sweep(() => this.contextFor(path).globals)
    }

    /** Where the Luau module `id`, which the one at `path` reaches, is. */
    luauUriOf(path: string, id: string): string | undefined {
        return this.sweep(() => uriOfModule(this.luau.projectOf(path), id))
    }

    forget(uri: string): void {
        this.cache.delete(uri)
    }

    /** The project a file belongs to. */
    projectOf(uri: string): Project {
        return this.sweep(() => this.contextFor(pathOfUri(uri)).project)
    }

    /** The file an import in `fromUri` names: a relative path, or a `paths`
     *  alias from the file's config. */
    resolveModulePath(fromUri: string, specifier: string): string | undefined {
        const from = pathOfUri(fromUri)
        if (!from) return undefined
        return this.sweep(() => this.candidatesFor(from, specifier).find(candidate => this.readFile(candidate) !== undefined))
    }

    /** What the module at `path` exports, analyzing it if need be. */
    exportsAt(path: string): ModuleExports | undefined {
        return this.sweep(() => {
            this.shorten(path)
            return this.inRequest(() => this.exportsOf(path))
        })
    }

    /** Modules completion wanted the exports of and had no time to analyze. */
    private readonly warming = new Set<string>()

    /** Whether `warmNext` has anything left to do. */
    get warmPending(): boolean {
        return this.warming.size > 0
    }

    /** What the module at `path` exports, to list the names it offers: what
     *  was last analyzed, however old — a name a keystroke behind is still the
     *  right name to offer.
     *
     *  Completion lists every module's exports on every keystroke, and a
     *  module nobody has analyzed yet, or one only a speculative copy read,
     *  costs a whole analysis — seconds in a project that imports a
     *  lot, during which an editor's server answers nothing at all. With
     *  `deferListing` such a module is left for `warmNext` to do between
     *  requests, and `warmPending` says the list is missing some. */
    listedExportsAt(path: string): ModuleExports | undefined {
        if (isLuauFile(path)) {
            const { exports, isCurrent } = this.sweep(() => this.luau.listedExportsOf(path))
            if (!isCurrent) this.warming.add(path)
            if (isCurrent || exports || this.deferListing) return exports
            return this.exportsAt(path)
        }
        const cached = this.modules.get(pathKey(path))
        if (cached) return cached.exports
        if (this.deferListing) {
            this.warming.add(path)
            return undefined
        }
        return this.exportsAt(path)
    }

    /** Analyze one module completion skipped. Returns whether more wait. */
    warmNext(): boolean {
        const [path] = this.warming
        if (path === undefined) return false
        this.warming.delete(path)
        if (isLuauFile(path) || !this.modules.has(pathKey(path))) this.exportsAt(path)
        return this.warming.size > 0
    }

    /** The analysis of the module at `path`, analyzing it if need be. */
    moduleAt(path: string): Analysis | undefined {
        return this.sweep(() => {
            this.exportsAt(path)
            return this.modules.get(pathKey(path))?.analysis
        })
    }

    /** What was read from a path last time, and what the file system said
     *  about it then. A missing file is remembered too, as the `-1` stamp. */
    private readonly files = new Map<string, { mtimeMs: number; size: number; text: string | undefined }>()

    /** What the file system said about each path during the sweep going on
     *  now, or `undefined` outside one. */
    private stampsThisSweep?: Map<string, { mtimeMs: number; size: number }>

    /** Whether each analysis was found fresh during the sweep going on now. */
    private freshThisSweep?: Map<Analysis, boolean>

    /** What each folder held during the sweep going on now. */
    private listingsThisSweep?: Map<string, string[] | undefined>

    /** Runs one sweep over the open files — or one request about one of them
     *  — during which each path is `stat`ed at most once and each analysis is
     *  checked for freshness at most once.
     *
     *  Re-checking every open file asks about the same handful of type
     *  libraries and modules once per file — thousands of `stat` calls over a
     *  project of any size — and completion asks for every module of the
     *  project to list what could be imported. A sweep is synchronous, so
     *  nothing on disk or in the editor can move in the middle of one and the
     *  first answer stands for the rest of it. Between two sweeps every path
     *  is read afresh, so a file written and then asked about is seen.
     *
     *  Every public entry point (`get`, `analyze`, `exportsAt`, ...) opens a
     *  sweep of its own when called outside one. Without that, a caller that
     *  never called `sweep` — a script, a test, an embedder — had every
     *  module resolution re-`stat` the config, type libraries and sourcemap:
     *  hundreds of thousands of calls, most of a cold analysis's time. */
    sweep<T>(run: () => T): T {
        // A nested call belongs to the sweep already running.
        if (this.stampsThisSweep) return run()
        this.stampsThisSweep = new Map()
        this.freshThisSweep = new Map()
        this.listingsThisSweep = new Map()
        try {
            return run()
        } finally {
            this.stampsThisSweep = undefined
            this.freshThisSweep = undefined
            this.listingsThisSweep = undefined
            this.heightsThisSweep = undefined
        }
    }

    /** How many modules, one importing the next, are left to analyze under each
     *  that was looked at during the sweep going on now. */
    private heightsThisSweep?: Map<string, number>

    /** A module is analyzed inside the analysis of what imports it, so a long
     *  enough chain of imports would run out of stack. Before the one at `path`
     *  is analyzed, this does it for some along the way, deepest first, so that
     *  no more than `MAX_CHAIN` are ever inside each other. */
    private shorten(path: string | undefined): void {
        if (path === undefined || this.request) return
        const heights = this.heightsThisSweep ??= new Map()
        if (heights.has(pathKey(path))) return
        const open = [this.stepInto(path, heights)]
        while (open.length > 0) {
            const at = open[open.length - 1]
            const next = at.links.pop()
            if (next !== undefined) {
                const known = heights.get(pathKey(next))
                if (known === undefined) open.push(this.stepInto(next, heights))
                else at.height = Math.max(at.height, known + 1)
                continue
            }
            open.pop()
            if (at.height >= MAX_CHAIN) {
                this.inRequest(() => this.exportsOf(at.path))
                at.height = 0
            }
            heights.set(at.key, at.height)
            const parent = open.at(-1)
            if (parent) parent.height = Math.max(parent.height, at.height + 1)
        }
    }

    private stepInto(path: string, heights: Map<string, number>): { path: string; key: string; links: string[]; height: number } {
        const key = pathKey(path)
        // Where it is met again, in a circle, it counts for nothing.
        heights.set(key, 0)
        const module = this.modules.get(key)
        const isReady = module && module.analysis.source === this.readFile(path)
            && this.contextFor(path).project === module.analysis.project && this.unchanged(module.analysis.closure)
        const links = isReady ? [] : isLuauFile(path) ? [...this.luau.projectOf(path).linksOf(path)] : this.linksOf(path)
        return { path, key, links, height: 0 }
    }

    private stamp(path: string): { mtimeMs: number; size: number } {
        const known = this.stampsThisSweep?.get(path)
        if (known) return known
        // `-1` stands for "not a file we can read" — missing, or a directory.
        let stamp = { mtimeMs: -1, size: -1 }
        try {
            const stats = statSync(path)
            if (stats.isFile()) stamp = { mtimeMs: stats.mtimeMs, size: stats.size }
        } catch {
            // Not there; the -1 stamp says so.
        }
        this.stampsThisSweep?.set(path, stamp)
        return stamp
    }

    /** A file's text: the open document if there is one, else the disk.
     *
     *  Freshness is checked against every dependency of every open file on
     *  every keystroke, so this is on the hot path — and a project's type
     *  library is a megabyte. Re-reading that each time, and then comparing it
     *  character by character, was most of what made a real project slow. The
     *  file is only read again when its size or mtime moves, and until then
     *  the *same string* comes back, so the comparison in `isFresh` is a
     *  pointer test rather than a scan of a megabyte. */
    readFile(path: string): string | undefined {
        const open = this.openDocument?.(path)
        if (open) return open.getText()

        const { mtimeMs, size } = this.stamp(path)
        const cached = this.files.get(path)
        if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.text

        let text: string | undefined
        if (mtimeMs >= 0) {
            try {
                text = readFileSync(path, "utf8")
            } catch {
                text = undefined
            }
        }
        this.files.set(path, { mtimeMs, size, text })
        return text
    }

    private candidatesFor(from: string, specifier: string): string[] {
        return moduleCandidates(from, specifier, this.contextFor(from).project.config, { luau: true })
    }

    // ---------------------------------------------------------------- projects

    private contextFor(path: string | undefined): Context {
        if (this.fixed) return this.fixed
        if (!path) return NO_PROJECT
        const key = pathKey(dirname(path))
        const cached = this.contexts.get(key)
        if (cached && this.unchanged(cached.reads) && this.sameListings(cached.listings)) return cached
        const context = this.buildContext(path)
        this.contexts.set(key, context)
        return context
    }

    private buildContext(path: string): Context {
        const reads = new Map<string, string | undefined>()
        const listings = new Map<string, string | undefined>()
        const host: ProjectHost = {
            readFile: file => {
                const text = this.readFile(file)
                reads.set(file, text)
                return text
            },
            readDirectory: directory => {
                const names = this.listDirectory(directory)
                listings.set(directory, names?.join("\n"))
                return names
            },
            // A Rojo project's tree is its folders' files: one added, removed
            // or renamed is a different tree.
            listFiles: directory => {
                const names = this.listDirectory(directory, true)
                listings.set(FILES + directory, names?.join("\n"))
                return names
            },
        }

        const lookup = findConfig(path, host)
        const problems: ConfigProblem[] = [...lookup.problems]
        const config = lookup.config
        if (!config) return { ...NO_PROJECT, project: { fixed: false, problems }, reads, listings }

        // Every folder under one config is the same project: built once and
        // shared, not once a folder. Each build parses the project's
        // declarations (Roblox's instance tree) anew, so a project of thirty
        // folders held thirty copies of them — most of the server's memory.
        const configKey = pathKey(config.path)
        const shared = this.projects.get(configKey)
        if (shared && this.unchanged(shared.reads) && this.sameListings(shared.listings)) {
            return {
                ...shared,
                reads: new Map([...reads, ...shared.reads]),
                listings: new Map([...listings, ...shared.listings]),
            }
        }
        const built = this.buildProject(config, problems, host, reads, listings)
        this.projects.set(configKey, built)
        return built
    }

    /** The project of `config`: its type libraries and what they declare.
     *  `reads` and `listings` already hold what finding the config read. */
    private buildProject(
        config: TiluaConfig,
        problems: ConfigProblem[],
        host: ProjectHost,
        reads: ReadonlyMap<string, string | undefined>,
        listings: ReadonlyMap<string, string | undefined>,
    ): Context {

        // The module libraries installed under `@tilua-types` are there to
        // import, as are those the project's package.json depends on.
        const libraries = resolveTypeLibraries(config, host, installedOwnLibraries(config.directory, host))
        problems.push(...libraries.problems)
        const libs: Program[] = []
        for (const file of libraries.files) {
            const program = this.library(file, host, problems)
            if (program) libs.push(program)
        }

        // What the libraries declare for the project — Roblox's instance tree,
        // read off the sourcemap or Rojo project. Everything it reads goes
        // through `host`, so a change to any of it is noticed.
        const declared = libraryDeclarations(config, libraries, libs, host)
        problems.push(...declared.problems)
        // A new array: the one the libraries were handed stays as it was.
        const all = [...libs, ...declared.programs]

        return {
            project: {
                config, fixed: false, problems,
                libraryModules: libraryModuleIndex(libraries),
                libraryExports: libraryImportHints(libraries, all),
                libraryFiles: libraries.files,
            },
            libs: all, globals: globalsOf(all), libraryClasses: classesOf(all), declared, reads, listings,
        }
    }

    /** A type library's definitions, parsed once per text. */
    private library(file: string, host: ProjectHost, problems: ConfigProblem[]): Program | undefined {
        const source = host.readFile(file)
        if (source === undefined) return undefined
        const key = pathKey(file)
        let entry = this.libraries.get(key)
        if (!entry || entry.source !== source) {
            try {
                entry = { source, program: parse(source) }
            } catch (error) {
                const { message, line, column } = error as { message: string; line?: number; column?: number }
                entry = {
                    source,
                    problem: { file, message: `Syntax error in type library: ${message.replace(/\s*\(\d+:\d+\)$/, "")}`, line, column },
                }
            }
            this.libraries.set(key, entry)
        }
        if (entry.problem) problems.push(entry.problem)
        return entry.program
    }

    /** Does every folder still hold the names it did? */
    private sameListings(listings: ReadonlyMap<string, string | undefined>): boolean {
        for (const [key, names] of listings) {
            const files = key.startsWith(FILES)
            if (this.listDirectory(files ? key.slice(FILES.length) : key, files)?.join("\n") !== names) return false
        }
        return true
    }

    /** The folders in a folder — or its files — listed at most once a
     *  sweep, like `stamp`. */
    private listDirectory(directory: string, files = false): string[] | undefined {
        const key = files ? FILES + directory : directory
        const known = this.listingsThisSweep?.get(key)
        if (known !== undefined || this.listingsThisSweep?.has(key)) return known
        let names: string[] | undefined
        try {
            names = readdirSync(directory, { withFileTypes: true })
                .filter(entry => (files ? entry.isFile() : entry.isDirectory() || entry.isSymbolicLink()))
                .map(entry => entry.name)
                .sort()
        } catch {
            names = undefined
        }
        this.listingsThisSweep?.set(key, names)
        return names
    }

    private unchanged(reads: ReadonlyMap<string, string | undefined>): boolean {
        for (const [file, text] of reads) if (this.readFile(file) !== text) return false
        return true
    }

    // ----------------------------------------------------------------- modules
    //
    // A module is checked once, after the modules it imports, so that it reads
    // what their checks found. An import cycle needs no second pass: a module
    // reached again while its own check is still going on further up reads as
    // its declarations say (see `analyzeModule` in the parser).

    /** Run `body` as one request: the modules it checks, and the cycles it
     *  meets. A call made while one is going on is part of it. */
    private inRequest<T>(body: () => T): T {
        if (this.request) return body()
        const request: Request = {
            latest: new Map(), cyclic: new Map(), building: new Map(), tainted: new Set(), unkept: new Map(), pending: new Map(),
        }
        this.request = request
        try {
            const result = body()
            // A module started and never reached by the walk of imports: checked
            // now, so that it is kept as its check finds it.
            for (const [, pending] of request.pending) this.exportsOf(pending.path)
            return result
        } finally {
            this.request = undefined
            this.settleCycles(request)
        }
    }

    /** Give every member of the request's cycles the same closure, the union
     *  of theirs: each of them read the others part way through, so what one
     *  rests on, all do. And what a member read of one still being checked is
     *  now that module's exports as kept, which is what a later freshness
     *  check compares with. */
    private settleCycles(request: Request): void {
        if (!request.cyclic.size) return
        const cycle = new Set<string>()
        for (const read of request.cyclic.values()) for (const key of read.keys()) cycle.add(key)
        for (const [analysis, read] of request.cyclic) {
            for (const [key, path] of read) {
                const kept = this.modules.get(key)?.exports ?? request.unkept.get(key)
                if (kept) analysis.imports.set(path, kept)
            }
        }
        const members = [...request.latest].filter(([key, analysis]) =>
            cycle.has(key) || [...analysis.closure.keys()].some(file => cycle.has(pathKey(file))))
        const closure = new Map<string, string | undefined>()
        for (const [, analysis] of members) for (const [file, text] of analysis.closure) closure.set(file, text)
        for (const [, analysis] of members) {
            analysis.closure = closure
            analysis.cyclic = true
        }
    }

    /** Record that `closure`'s analysis read the module at `target`, and so
     *  rests on whatever that module does — as its files are now, which is
     *  what the module was found good against. A module still being checked
     *  has no closure yet: the cycle's members get each other's once the
     *  request is done (`settleCycles`). */
    private restOn(closure: Map<string, string | undefined>, target: string): void {
        closure.set(target, this.readFile(target))
        if (isLuauFile(target)) {
            for (const [file, text] of this.luau.closureOf(target)) closure.set(file, text)
            return
        }
        const key = pathKey(target)
        if (this.request?.building.has(key)) return
        const module = this.modules.get(key)
        if (module) for (const file of module.analysis.closure.keys()) closure.set(file, this.readFile(file))
    }

    /** What analyzing a file of `path` starts from: its project, the
     *  definitions and global names it sees, and how undeclared names count. */
    private setupFor(path: string | undefined) {
        const context = this.contextFor(path)
        // What only this file sees: its own `script`, where the tree maps it.
        const config = context.project.config
        const own = path ? context.declared?.fileDeclarations(path) ?? [] : []
        const libs = own.length ? [...context.libs, ...own] : context.libs
        const globals = own.length ? [...context.globals, ...globalsOf(own)] : context.globals
        // Lua's standard library is always there, so a name nothing declares
        // is an error — unless the project left it out (`noLib`) and named no
        // library either: then `print` itself is undeclared.
        const noLib = config?.noLib ?? false
        const reportUndeclared = context.libs.length > 0 || !noLib
        const libraryModules = context.project.libraryModules
        const libraryExports = context.project.libraryExports
        return { context, libs, globals, noLib, reportUndeclared, libraryModules, libraryExports }
    }

    /** The scopes of `source` alone, without its types: names in scope are
     *  all a plain word being completed needs, and they cost a fraction of
     *  the types. `undefined` when the file was never analyzed, which has
     *  nothing to stand in for the types. */
    scopesOnly(uri: string, source: string): { analysis: Analysis; known: ReadonlyMap<string, Type>; docs: ReadonlyMap<string, Docs> } | undefined {
        const last = this.cache.get(uri)
        if (!last) return undefined
        const { globals, noLib, reportUndeclared, libraryExports } = this.setupFor(pathOfUri(uri))
        const { program, errors, directives } = parseWithRecovery(source)
        const scopes = analyzeScopes(program, { builtinGlobals: [...globals], reportUndeclared, noLib, libraryExports })
        // The types of the last full analysis, by name: a keystroke behind,
        // which is right for every name the keystroke did not declare.
        const known = new Map<string, Type>()
        const docs = new Map<string, Docs>()
        for (const binding of last.scopes.bindings.values()) {
            const type = last.types.bindingType.get(binding.id)
            if (type) known.set(binding.name, type)
            const said = last.types.docsOf(binding.id)
            if (said) docs.set(binding.name, said)
        }
        return { analysis: { ...last, uri, version: -1, source, program, parseErrors: errors, directives, scopes }, known, docs }
    }

    /** The `require`s of each file, to find circles by. */
    private readonly requires = new Map<string, { source: string; requires: TiluaRequires }>()

    /** The files that the tilua module at `path` imports or requires. */
    private linksOf(path: string): string[] {
        const source = this.readFile(path)
        if (source === undefined) return []
        // Only read, not parsed: one too many makes a type `unknown` at worst.
        const links = [...source.matchAll(/\b(?:from|import)\s*\(?\s*(["'])([^"'\n]+)\1/g)]
            .flatMap(([, , specifier]) => this.importTarget(path, specifier).target ?? [])
        if (!/\brequire\b/.test(source)) return links
        const key = pathKey(path)
        let known = this.requires.get(key)
        if (known?.source !== source) {
            const { program } = parseWithRecovery(source)
            known = { source, requires: tiluaRequires(path, source, program, () => analyzeScopes(program)) }
            this.requires.set(key, known)
        }
        for (const call of known.requires.calls) {
            const { target } = this.requireTarget(known.requires, call, path)
            if (target) links.push(target)
        }
        return links
    }

    /** The file a `require` in the file at `path` loads, if it was found, and
     *  every other file that this was told from. */
    private requireTarget(requires: TiluaRequires, call: CallExpression, path: string): { target?: string; read: Map<string, string | undefined> } {
        const read = new Map<string, string | undefined>()
        const { path: target } = requires.resolve(call, this.contextFor(path).project.config, file => {
            const text = this.readFile(file)
            read.set(file, text)
            return text
        })
        if (target) read.delete(target)
        return { target, read }
    }

    /** The file that the `require` `call` of an analyzed module loads. */
    requiredBy(analysis: Analysis, call: CallExpression): string | undefined {
        const path = pathOfUri(analysis.uri)
        if (!path) return undefined
        const requires = tiluaRequires(path, analysis.source, analysis.program, () => analysis.scopes)
        return requires.calls.includes(call) ? this.sweep(() => this.requireTarget(requires, call, path).target) : undefined
    }

    /** The file an import in the file at `path` names, if there is one —
     *  and, when there is not, every place it was looked for. */
    private importTarget(path: string, specifier: string): { target?: string; candidates: string[] } {
        const candidates = this.candidatesFor(path, specifier)
        return { target: candidates.find(candidate => this.readFile(candidate) !== undefined), candidates }
    }

    /** Check one module. What it imports is checked first, unless it is
     *  further up the chain being checked now — a cycle, which reads it as its
     *  declarations say. `quiet`: nobody will read this analysis's diagnostics
     *  (a completion's speculative copy), so the checks that only produce
     *  them are skipped; nothing it leads to is kept either. */
    private analyzeModule(uri: string, version: number, source: string, quiet = false): Analysis {
        return this.inRequest(() => this.startModule(uri, version, source, quiet).finish())
    }

    /** Set a module up without checking it: its exports can be read, as its
     *  declarations say, until `finish` checks it. A module an import reaches
     *  in the middle of another's types is only started: checking it there
     *  would run its whole check while that module's own types are half
     *  worked out, and keep what it found then — `unknown` wherever it read
     *  one of them. It is checked when the walk of imports reaches it. */
    private startModule(uri: string, version: number, source: string, quiet: boolean): { exports: ModuleExports; finish: () => Analysis } {
        {
            const request = this.request!
            const path = pathOfUri(uri)
            const key = path ? pathKey(path) : undefined
            const { context, libs, globals, noLib, reportUndeclared, libraryModules, libraryExports } = this.setupFor(path)

            const { program, errors, directives } = parseWithRecovery(source)
            const scopes = analyzeScopes(program, { builtinGlobals: [...globals], reportUndeclared, noLib, libraryExports })
            const requires = tiluaRequires(path, source, program, () => scopes)
            const dependencies = new Map(context.reads)
            const imports = new Map<string, ModuleExports>()
            const closure = new Map(context.reads)
            /** Modules still being checked that this one read, by key. */
            const inCycle = new Map<string, string>()
            // A name is not called unused while what uses it may be in the
            // part that did not parse, nor in a definitions file, which is
            // all for others.
            const configured = context.project.config?.typechecks
            const typechecks = errors.length || uri.endsWith(".d.tilua")
                ? { ...configured, noUnusedLocals: false, noUnusedParameters: false }
                : configured
            const exportsFrom = (target: string): ModuleExports | undefined => {
                const targetKey = pathKey(target)
                const building = request.building.get(targetKey)
                let exports: ModuleExports | undefined
                if (isLuauFile(target)) {
                    exports = this.luau.exportsOf(target)
                } else if (building) {
                    // Up the chain: read as its declarations say.
                    inCycle.set(targetKey, target)
                    if (building.speculative && key) request.tainted.add(key)
                    exports = building.module.exports
                } else {
                    // Asked for in the middle of this module's types: what
                    // is there already, or the module started but not
                    // checked, read as its declarations say until it is.
                    exports = this.readyExports(target)
                    if (exports === undefined) {
                        exports = this.pendingExports(target)
                        if (exports) inCycle.set(targetKey, target)
                    }
                    if (key && request.tainted.has(targetKey)) request.tainted.add(key)
                }
                if (exports) imports.set(target, exports)
                this.restOn(closure, target)
                return exports
            }
            const typed = analyzeModuleTypes(program, scopes, {
                libs,
                noLib,
                libraryModules,
                typechecks,
                diagnostics: !quiet,
                reportUnknownTypes: reportUndeclared,
                resolveModule: specifier => {
                    if (!path) return undefined
                    const { target, candidates } = this.importTarget(path, specifier)
                    if (!target) {
                        // Remember where it was looked for. Otherwise creating the
                        // file later would leave this module's "Cannot find module"
                        // — and its unresolved types — cached until its own text
                        // changed.
                        for (const candidate of candidates) {
                            dependencies.set(candidate, undefined)
                            closure.set(candidate, undefined)
                        }
                        return undefined
                    }
                    return exportsFrom(target)
                },
                resolveRequire: call => {
                    if (!path) return undefined
                    const { target, read } = this.requireTarget(requires, call, path)
                    for (const [file, text] of read) {
                        dependencies.set(file, text)
                        closure.set(file, text)
                    }
                    const exports = target && exportsFrom(target)
                    if (!exports) return undefined
                    // What a Luau module returns is all in its `default`.
                    return isLuauFile(target) ? exports.default : moduleValue(exports)
                },
            })
            const finish = (): Analysis => {
                if (key) request.building.set(key, { module: typed, speculative: quiet })
                try {
                    // What it imports first — any order is right for the types; this
                    // one has each import read what its check found, not what its
                    // declarations say.
                    if (path) {
                        const specifiers = [
                            ...importedSpecifiers(program),
                            ...importExpressions(program).flatMap(e => (e.source.type === "StringLiteral" ? [e.source.value] : [])),
                        ]
                        const targets = [
                            ...specifiers.map(specifier => this.importTarget(path, specifier).target),
                            ...requires.calls.map(call => this.requireTarget(requires, call, path).target),
                        ]
                        for (const target of targets) {
                            if (target && !request.building.has(pathKey(target))) this.exportsOf(target)
                        }
                    }
                    const types = typed.check()
                    const analysis: Analysis = {
                        uri, version, source, program, parseErrors: errors, directives, scopes, types,
                        dependencies, imports, closure, cyclic: false, project: context.project,
                    }
                    exportsByAnalysis.set(analysis, typed.exports)
                    if (key) request.latest.set(key, analysis)
                    if (inCycle.size) request.cyclic.set(analysis, inCycle)
                    return analysis
                } finally {
                    if (key) request.building.delete(key)
                }
            }
            return { exports: typed.exports, finish }
        }
    }

    /** What the module at `path` exports, checking it if it has to be. */
    private exportsOf(path: string): ModuleExports | undefined {
        if (isLuauFile(path)) return this.luau.exportsOf(path)
        const key = pathKey(path)
        const request = this.request
        const building = request?.building.get(key)
        if (building) return building.module.exports
        const pending = request?.pending.get(key)
        if (pending) {
            request!.pending.delete(key)
            return this.keep(path, pending.finish())
        }
        const ready = this.readyExports(path)
        if (ready) return ready
        const source = this.readFile(path)
        if (source === undefined) return undefined
        return this.inRequest(() => this.keep(path, this.analyzeModule(uriOfPath(path), -1, source)))
    }

    /** What the module at `path` exports without checking it: as kept, or as
     *  the open document's analysis has it. `undefined` when it needs a check. */
    private readyExports(path: string): ModuleExports | undefined {
        const key = pathKey(path)
        const request = this.request
        const source = this.readFile(path)
        if (source === undefined) return undefined
        const cached = this.modules.get(key)
        if (cached && cached.analysis.source === source && (this.vouching.has(key) || this.isFresh(cached.analysis))) {
            return cached.exports
        }
        const unkept = request?.unkept.get(key)
        if (unkept) return unkept
        const document = this.asDocument(path, source)
        return document ? this.inRequest(() => this.keep(path, document)) : undefined
    }

    /** The module at `path` started for this request and not checked yet
     *  (`startModule`): checked when the walk of imports reaches it, or at the
     *  end of the request. */
    private pendingExports(path: string): ModuleExports | undefined {
        const request = this.request!
        const key = pathKey(path)
        const pending = request.pending.get(key)
        if (pending) return pending.exports
        const source = this.readFile(path)
        if (source === undefined) return undefined
        const started = this.startModule(uriOfPath(path), -1, source, false)
        request.pending.set(key, { path, ...started })
        return started.exports
    }

    /** Keep `analysis` as the module at `path`, and hand back its exports —
     *  the ones kept before, when they say exactly the same: whatever read
     *  those still reads what it would now. What read a speculative copy is
     *  kept only for the request. */
    private keep(path: string, analysis: Analysis): ModuleExports {
        const key = pathKey(path)
        let exports = exportsByAnalysis.get(analysis)!
        if (this.request?.tainted.has(key)) {
            this.request.unkept.set(key, exports)
            return exports
        }
        const cached = this.modules.get(key)
        const fingerprint = exportsFingerprint(exports, this.contextFor(path).libraryClasses)
        // Only within the same project: a project anew (a sourcemap or type
        // library changed) has every module checked again anyway, and the old
        // exports' types would hold on to the old project's whole check — every
        // module's, each time, until the server ran out of memory.
        if (fingerprint !== undefined && cached?.fingerprint === fingerprint && cached.analysis.project === analysis.project) {
            exports = cached.exports
        }
        this.modules.set(key, { analysis, exports, fingerprint })
        return exports
    }

    /** Modules whose freshness is being decided further up: taken as they
     *  are by what is checked in the meantime, which is what that decision
     *  waits on. */
    private readonly vouching = new Set<string>()

    /** Does every file `analysis` read — and everything the modules it
     *  imported read — still have the text it was analyzed against? */
    private isFresh(analysis: Analysis): boolean {
        const known = this.freshThisSweep?.get(analysis)
        if (known !== undefined) return known
        const seen = new Set<Analysis>()
        const fresh = this.isFreshWalk(analysis, seen)
        // Every module the walk reached was checked in full, so a fresh root
        // vouches for all of them. A stale one says nothing about the modules
        // visited before it was found — only about itself.
        if (fresh) for (const visited of seen) this.freshThisSweep?.set(visited, true)
        else this.freshThisSweep?.set(analysis, false)
        return fresh
    }

    /** A module met again on the way is assumed fresh — it is being checked
     *  further up — which is why only the root's verdict is kept. */
    private isFreshWalk(analysis: Analysis, seen: Set<Analysis>): boolean {
        if (seen.has(analysis)) return true
        const known = this.freshThisSweep?.get(analysis)
        if (known !== undefined) return known
        seen.add(analysis)
        // A project whose folders now hold something else — a type library
        // installed — is a project anew, whatever files the analysis read.
        const path = pathOfUri(analysis.uri)
        if (this.contextFor(path).project !== analysis.project) return false
        // Nothing it rests on has moved, which is nearly always: the end of it.
        if (this.unchanged(analysis.closure)) return true
        for (const [file, source] of analysis.dependencies) {
            if (this.readFile(file) !== source) return false
        }
        // Something moved. The modules it imports may still export what they
        // did — an edit inside a function body — and then it is still good.
        const key = path ? pathKey(path) : undefined
        const vouched = key !== undefined && !this.vouching.has(key)
        if (vouched) this.vouching.add(key)
        try {
            for (const [imported, exports] of analysis.imports) {
                if (this.currentExports(imported, seen) !== exports) return false
            }
        } finally {
            if (vouched) this.vouching.delete(key!)
        }
        // Good as it is, against the files as they are now: what it rests on
        // is those, and the next check need look no further.
        for (const file of analysis.closure.keys()) analysis.closure.set(file, this.readFile(file))
        // A Luau module can require others now, and still export the same.
        for (const imported of analysis.imports.keys()) if (isLuauFile(imported)) this.restOn(analysis.closure, imported)
        return true
    }

    /** What the module at `path` exports now, as far as a freshness check can
     *  tell. A module whose own text or imports changed is checked again —
     *  its exports may well have come out the same, and if so everything that
     *  imports it is still good. Inside a request that is left to the
     *  request, which is checking whatever is out of date already; a changed
     *  module then reads as `undefined`, which no recorded export equals. */
    private currentExports(path: string, seen: Set<Analysis>): ModuleExports | undefined {
        if (isLuauFile(path)) return this.luau.exportsOf(path)
        const key = pathKey(path)
        const module = this.modules.get(key)
        if (module && module.analysis.source === this.readFile(path) && this.isFreshWalk(module.analysis, seen)) {
            return module.exports
        }
        if (this.request) return undefined
        return this.exportsAt(path)
    }
}

/** The exports of each analysis's module, as its check left them. */
const exportsByAnalysis = new WeakMap<Analysis, ModuleExports>()

/** The modules a file imports, as written. */
function importedSpecifiers(program: Program): string[] {
    return program.body.statements.flatMap(s =>
        s.type === "ImportStatement" || s.type === "ExportAllStatement" || (s.type === "ExportNamedStatement" && s.source)
            ? [(s as { source: { value: string } }).source.value]
            : [])
}

/** Where an option is written in a config, to point a problem at it. */
export function optionPosition(config: TiluaConfig, key: string): { line?: number; column?: number } {
    const offset = config.source.indexOf(JSON.stringify(key))
    if (offset < 0) return { line: 1, column: 1 }
    const before = config.source.slice(0, offset)
    return { line: before.split("\n").length, column: offset - before.lastIndexOf("\n") }
}
