/**
 * Completions that write a line at the top of the file when picked:
 *
 * - a name another file of the project exports adds
 *   `import { name } from "./path"` (or joins an import of that file already
 *   there);
 * - a value a module library exports adds `import { z } from "zod"`;
 * - a Roblox service adds `const Players = game:GetService("Players")`.
 *
 * The inserted line is an `additionalTextEdits` of the item, so nothing
 * happens until the item is actually accepted.
 */
import { isLuauFile } from "@tilua/luau-interop"
import { readdirSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { CompletionItemKind, type CompletionItem, type Position, type TextEdit } from "vscode-languageserver"
import { isIdentifier, type ImportStatement, type TiluaConfig, type Statement } from "@tilua/parser"
import { pathOfUri, samePath, type Analysis, type Analyzer } from "../analysis.js"
import { luauFilesOf } from "../luau/files.js"
import { docItem, firstLineOf } from "./docs.js"
import { signaturesOf } from "./members.js"

/** Names exported by the project's other files, as completions that import
 *  them. `taken` are the names already in scope, which need no import. */
export function importItems(
    analyzer: Analyzer,
    analysis: Analysis,
    typePosition: boolean,
    taken: ReadonlySet<string>,
): CompletionItem[] {
    const from = pathOfUri(analysis.uri)
    if (!from) return []
    const config = analysis.project.config
    const items: CompletionItem[] = []
    for (const file of projectFiles(config?.directory ?? dirname(from), config, path => analyzer.readFile(path))) {
        if (samePath(file, from)) continue
        const exports = analyzer.listedExportsAt(file)
        if (!exports) continue
        const names = typePosition ? [...exports.types.keys()] : [...exports.values.keys()]
        const specifier = specifierFor(from, file, config)
        for (const name of names) {
            // A table of Luau's can have any string as a key.
            if (taken.has(name) || !isIdentifier(name)) continue
            const type = typePosition ? exports.types.get(name)?.type : exports.values.get(name)
            items.push({
                label: name,
                kind: typePosition
                    ? CompletionItemKind.Interface
                    : type && signaturesOf(type).length ? CompletionItemKind.Function : CompletionItemKind.Variable,
                // Two files can export the same name. Both are offered, each
                // saying which file it comes from — picking one for the author
                // would be a guess, and the wrong guess is silent.
                labelDetails: { description: specifier },
                detail: `import { ${name} } from "${specifier}"`,
                // Same name, different file: order by file so the list is
                // stable rather than however the directory was walked.
                sortText: `4${name} ${specifier}`,
                ...docItem(typePosition ? exports.types.get(name)?.docs : exports.docsOf?.(name)),
                additionalTextEdits: [importEdit(analyzer, analysis, file, name, specifier, typePosition)],
            })
        }
    }
    return items
}

/** The values the project's module libraries export, as completions that
 *  import them: `z` writes `import { z } from "zod"`. */
export function libraryItems(analysis: Analysis, taken: ReadonlySet<string>): CompletionItem[] {
    const items: CompletionItem[] = []
    for (const [name, specifier] of analysis.project.libraryExports ?? []) {
        if (taken.has(name)) continue
        items.push({
            label: name,
            kind: CompletionItemKind.Module,
            labelDetails: { description: specifier },
            detail: `import { ${name} } from "${specifier}"`,
            sortText: `4${name} ${specifier}`,
            additionalTextEdits: [libraryImportEdit(analysis, name, specifier)],
        })
    }
    return items
}

/** The edit that imports `name` from the module library `specifier`: into an
 *  import of that library already there, or on a line of its own. */
export function libraryImportEdit(analysis: Analysis, name: string, specifier: string): TextEdit {
    const modules = analysis.project.libraryModules
    const library = modules?.get(specifier)
    const existing = analysis.program.body.statements.find((s): s is ImportStatement =>
        s.type === "ImportStatement" && !s.namespaceImport && !s.isTypeOnly &&
        (s.source.value === specifier || (library !== undefined && modules?.get(s.source.value) === library)))
    const last = existing?.specifiers[existing.specifiers.length - 1]
    if (last) {
        const at = endOf(last)
        return { range: { start: at, end: at }, newText: `, ${name}` }
    }
    return newImportLine(analysis.program.body.statements, `import { ${name} } from "${specifier}"`)
}

/** Roblox's services, as completions that declare them. */
export function serviceItems(analysis: Analysis, taken: ReadonlySet<string>): CompletionItem[] {
    const services = analysis.types.aliases.get("Services")
    if (!services || services.kind !== "object") return []
    const at = serviceInsertion(analysis.program.body.statements)
    const items: CompletionItem[] = []
    for (const name of services.properties.keys()) {
        if (taken.has(name)) continue
        const line = `const ${name} = game:GetService("${name}")`
        items.push({
            label: name,
            kind: CompletionItemKind.Module,
            labelDetails: { description: "service" },
            detail: line,
            sortText: `5${name}`,
            additionalTextEdits: [{ range: { start: at.position, end: at.position }, newText: `${line}\n${at.gap}` }],
        })
    }
    return items
}

// ---------------------------------------------------------------- edits

function importEdit(
    analyzer: Analyzer,
    analysis: Analysis,
    file: string,
    name: string,
    specifier: string,
    typePosition: boolean,
): TextEdit {
    const statements = analysis.program.body.statements
    const imports = statements.filter((s): s is ImportStatement => s.type === "ImportStatement")

    // Join an import of the same file: `import { a } from "./m"` -> `{ a, name }`.
    const existing = imports.find(s =>
        !s.namespaceImport && (typePosition || !s.isTypeOnly) &&
        samePathOrUndefined(analyzer.resolveModulePath(analysis.uri, s.source.value), file))
    if (existing) {
        const last = existing.specifiers[existing.specifiers.length - 1]
        if (last) {
            const at = endOf(last)
            return { range: { start: at, end: at }, newText: `, ${name}` }
        }
        if (existing.defaultImport) {
            const at = endOf(existing.defaultImport)
            return { range: { start: at, end: at }, newText: `, { ${name} }` }
        }
    }

    return newImportLine(statements, `import { ${name} } from "${specifier}"`)
}

/** `line` as a new line after the last import, or before the first statement. */
function newImportLine(statements: readonly Statement[], line: string): TextEdit {
    const imports = statements.filter((s): s is ImportStatement => s.type === "ImportStatement")
    const lastImport = imports[imports.length - 1]
    if (lastImport) {
        const at = { line: lastImport.line.end, character: 0 }
        return { range: { start: at, end: at }, newText: `${line}\n` }
    }
    const first = statements[0]
    const at = { line: first ? firstLineOf(first) - 1 : 0, character: 0 }
    return { range: { start: at, end: at }, newText: first ? `${line}\n\n` : `${line}\n` }
}

/** Where a service declaration goes: after the imports and the services
 *  already declared at the top, or before the first statement. */
function serviceInsertion(statements: readonly Statement[]): { position: Position; gap: string } {
    let last: Statement | undefined
    for (const statement of statements) {
        if (statement.type !== "ImportStatement" && !isServiceDeclaration(statement)) break
        last = statement
    }
    if (last) return { position: { line: last.line.end, character: 0 }, gap: "" }
    // Nothing declared at the top yet: a blank line before the code.
    const first = statements[0]
    return first
        ? { position: { line: firstLineOf(first) - 1, character: 0 }, gap: "\n" }
        : { position: { line: 0, character: 0 }, gap: "" }
}

/** `const X = game:GetService("X")` */
function isServiceDeclaration(statement: Statement): boolean {
    if (statement.type !== "VariableDeclaration") return false
    const init = statement.init
    return init?.type === "MethodCallExpression" && init.method.name === "GetService" &&
        init.object.type === "Identifier" && init.object.name === "game"
}

function endOf(node: { line: { end: number }; column: { end: number } }): Position {
    return { line: node.line.end - 1, character: node.column.end - 1 }
}

function samePathOrUndefined(a: string | undefined, b: string): boolean {
    return a !== undefined && samePath(a, b)
}

// ---------------------------------------------------------------- paths

/** How `from` imports `target`: through a `paths` alias when the relative
 *  path would have to climb out of the folder, else relatively. */
function specifierFor(from: string, target: string, config: TiluaConfig | undefined): string {
    const withoutExtension = (path: string): string => {
        const bare = path.replace(/\\/g, "/").replace(/\.(?:tilua|luau?)$/, "")
        const folder = isLuauFile(path) ? "/init" : "/index"
        return bare.endsWith(folder) ? bare.slice(0, -folder.length) : bare
    }
    let relativePath = withoutExtension(relative(dirname(from), target))
    if (!relativePath.startsWith(".")) relativePath = `./${relativePath}`
    if (!relativePath.startsWith("../") || !config) return relativePath

    for (const [pattern, targets] of Object.entries(config.paths)) {
        const star = pattern.indexOf("*")
        if (star < 0) continue
        for (const targetPattern of targets) {
            const cut = targetPattern.indexOf("*")
            if (cut < 0) continue
            const head = resolve(config.baseUrl, targetPattern.slice(0, cut))
            const rest = relative(head, target)
            if (rest.startsWith("..") || resolve(head, rest) !== resolve(target)) continue
            return `${pattern.slice(0, star)}${withoutExtension(rest)}${pattern.slice(star + 1)}`
        }
    }
    return relativePath
}

const FILE_LIMIT = 2000
const LISTING_TTL = 3000
const listings = new Map<string, { at: number; files: string[] }>()

/** The project's modules, those in Luau after tilua's — not scripts, not definitions files, not
 *  `node_modules`, not hidden folders. Listed at most every few seconds. */
export function projectFiles(root: string, config: TiluaConfig | undefined, readFile: (path: string) => string | undefined): string[] {
    const cached = listings.get(root)
    if (cached && Date.now() - cached.at < LISTING_TTL) return cached.files
    const files: string[] = []
    const walk = (directory: string, depth: number): void => {
        if (files.length >= FILE_LIMIT || depth > 12) return
        let entries
        try {
            entries = readdirSync(directory, { withFileTypes: true })
        } catch {
            return
        }
        for (const entry of entries) {
            if (entry.name.startsWith(".") || entry.name === "node_modules") continue
            const path = join(directory, entry.name)
            if (entry.isDirectory()) walk(path, depth + 1)
            else if (entry.name.endsWith(".tilua") && !entry.name.endsWith(".d.tilua")) files.push(path)
            if (files.length >= FILE_LIMIT) return
        }
    }
    walk(root, 0)
    files.push(...luauFilesOf(config, readFile).filter(path => !/\.(?:server|client)\.luau?$/i.test(path)).slice(0, FILE_LIMIT - files.length))
    listings.set(root, { at: Date.now(), files })
    return files
}
