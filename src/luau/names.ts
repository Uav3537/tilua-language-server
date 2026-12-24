/** What is said about the names of a Luau file: those that nothing uses, those
 *  that nothing declares, and what a misspelled one was meant to be. */
import { DiagnosticSeverity, DiagnosticTag, type Diagnostic } from "vscode-languageserver"
import { dirname, join } from "node:path"
import type { BaseNode, Identifier, Node, Program, Statement, TypeAliasStatement, TypeProblem } from "luau-parser"
import { stripJsonComments } from "@tilua/parser"
import { walk } from "@tilua/luau-interop"
import { pathOfUri, type Analyzer } from "../analysis.js"
import { toRange } from "../ast-utils.js"
import type { FixData } from "../features/quickFixes.js"
import { requireItems, serviceItems } from "./autoRequire.js"
import { toLuauPosition } from "./features.js"
import { scopesOf, type LuauDocument } from "./workspace.js"

/** More fixes than this for one name are no help. */
const MAX_NAMES = 50

const rangeOfName = (node: BaseNode & { name: string }) => {
    const { start } = toRange(node)
    return { start, end: { line: start.line, character: start.character + node.name.length } }
}

/** Dimmed, as in tilua files. */
export function unusedNames(program: Program): Diagnostic[] {
    const exported = new Set<object>()
    const visit = (statement: Statement): void => {
        if (statement.type === "LocalStatement" && statement.isExported) statement.names.forEach(n => exported.add(n))
        if (statement.type === "LocalFunctionStatement" && statement.isExported) exported.add(statement.name)
    }
    program.body.statements.forEach(visit)
    // `typeof(x)` in a type, and `lib.T`, use a name that no expression does.
    const inTypes = new Set<string>()
    const aliases: TypeAliasStatement[] = []
    const typesUsed = new Set<string>()
    walk(program.body, visited => {
        const node = visited as Node
        if (node.type === "ExportTypeAliasStatement") exported.add(node.alias)
        if (node.type === "TypeAliasStatement") aliases.push(node)
        if (node.type === "TypeReference" && node.namespace) inTypes.add(node.namespace)
        if (node.type === "TypeReference" && !node.namespace) typesUsed.add(node.base)
        if (node.type === "TypeofTypeNode") walk(node, inner => { if ((inner as Node).type === "Identifier") inTypes.add((inner as Identifier).name) })
    })

    const found: Diagnostic[] = []
    const unused = (node: BaseNode & { name: string }): void => {
        found.push({
            range: rangeOfName(node), severity: DiagnosticSeverity.Hint, tags: [DiagnosticTag.Unnecessary],
            source: "luau", code: "unused", message: `'${node.name}' is declared but never used`,
        })
    }
    for (const { kind, name, declarationNode, references } of scopesOf(program).bindings.values()) {
        if (kind === "global" || kind === "self" || !declarationNode || references.length > 0) continue
        if (!name || name.startsWith("_") || exported.has(declarationNode) || inTypes.has(name)) continue
        unused(declarationNode)
    }
    for (const alias of aliases) {
        if (!alias.name.name.startsWith("_") && !exported.has(alias) && !typesUsed.has(alias.name.name)) unused(alias.name)
    }
    return found
}

/** Names that neither the file, its host nor a `.luaurc` declares. Nothing
 *  without the definitions of a host, whose globals are then not known. */
export function unknownGlobals(analyzer: Analyzer, document: LuauDocument): Diagnostic[] {
    const { program, project, uri } = document
    if (project.definitions.length === 0) return []
    const known = new Set([...project.checker.globalNames, ...analyzer.globalsAt(pathOfUri(uri)), ...luaurcGlobals(analyzer, pathOfUri(uri))])
    const unknown = [...scopesOf(program).bindings.values()]
        .filter(b => b.kind === "global" && !b.declarationNode && b.name && !known.has(b.name))
    if (unknown.length === 0) return []

    const none = new Set<string>()
    const additions = unknown.length > MAX_NAMES ? [] : [...serviceItems(document, none), ...requireItems(analyzer, document, none)]
    return unknown.flatMap(({ name, references }) => {
        const added = additions.find(i => i.label === name)
        return references.map((node): Diagnostic => {
            const meant = added || unknown.length > MAX_NAMES ? undefined
                : closest(name, [...document.analysis.variablesAt(toLuauPosition(toRange(node).start)).keys(), ...known])
            const data: FixData | undefined = added
                ? { fix: { title: `Add \`${added.detail}\``, edit: added.additionalTextEdits![0] as NonNullable<FixData["fix"]["edit"]> } }
                : meant ? spelling(meant) : undefined
            return {
                range: rangeOfName(node), severity: DiagnosticSeverity.Warning, source: "luau", code: "unknown-global",
                message: `'${name}' is not declared${meant ? `. Did you mean '${meant}'?` : ""}`,
                ...data && { data },
            }
        })
    })
}

const spelling = (name: string): FixData => ({ fix: { title: `Change spelling to '${name}'`, replace: name } })

/** The fix for a field that is not there, if it has the name of one but for a typo. */
export function spellingFix({ program, analysis, project }: LuauDocument, { code, node }: TypeProblem): FixData | undefined {
    if (code !== "unknown-property" || node.type !== "Identifier") return undefined
    let object: Node | undefined
    walk(program.body, visited => {
        const parent = visited as Node
        if (parent.type === "MemberExpression" && parent.property === node || parent.type === "MethodCallExpression" && parent.method === node) object = parent.object
    })
    const meant = object && closest(node.name, project.checker.propertiesOf(analysis.typeOf(object)).keys())
    return meant ? spelling(meant) : undefined
}

/** The name that is the fewest edits away, if that is few for its length. */
function closest(name: string, names: Iterable<string>): string | undefined {
    let best: string | undefined
    let least = Math.floor(name.length * 0.34) + 1
    for (const other of names) {
        if (other === name || Math.abs(other.length - name.length) >= least) continue
        const distance = other.toLowerCase() === name.toLowerCase() ? 0.5 : editDistance(name, other)
        if (distance < least) [best, least] = [other, distance]
    }
    return best
}

/** Two letters that changed places count as one edit. */
function editDistance(a: string, b: string): number {
    let [before, last]: number[][] = [[], Array.from({ length: b.length + 1 }, (_, i) => i)]
    for (let i = 1; i <= a.length; i++) {
        const row = [i]
        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1)
        }
        [before, last] = [last, row]
    }
    return last[b.length]
}

/** The `globals` of the nearest `.luaurc` files, all the way up. */
function luaurcGlobals(analyzer: Analyzer, path: string | undefined): string[] {
    const found: string[] = []
    for (let at = path && dirname(path); at; at = dirname(at)) {
        const text = analyzer.readFile(join(at, ".luaurc"))
        if (text !== undefined) {
            try {
                const { globals } = JSON.parse(stripJsonComments(text).replace(/,(\s*[}\]])/g, "$1")) as { globals?: unknown }
                if (Array.isArray(globals)) found.push(...globals.filter((g): g is string => typeof g === "string"))
            } catch {
                // Being written: as if it were not there.
            }
        }
        if (dirname(at) === at) break
    }
    return found
}
