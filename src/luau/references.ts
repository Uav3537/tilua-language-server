/** What Luau files have of an export, of a module in either language. */
import { nodesAt, tokenize, type Node } from "luau-parser"
import { InstanceDeclaration, isLuauFile, walk, type TiluaDeclaration } from "@tilua/luau-interop"
import { pathOfUri, type Analyzer } from "../analysis.js"
import { resolveExport, samePlace, type Export, type Site } from "../features/rename.js"
import { locationOf, sitesOf } from "./features.js"
import { luauFilesOf } from "./files.js"

export function isLuauName(name: string): boolean {
    try {
        const [token, ...rest] = tokenize(name)
        return token.type === "Identifier" && rest.every(t => t.type === "EOF") && token.value === name
    } catch {
        return false
    }
}

/** `from` is a file of the project. */
export function luauSitesOf(analyzer: Analyzer, target: Export, from: string): Site[] {
    const { name, declaration: { uri, range } } = target
    const path = pathOfUri(uri)!
    if (isLuauFile(path)) {
        const document = analyzer.getLuauAt(path)
        // At its end, the name is what comes before.
        const node = document && nodesAt(document.program, { line: range.end.line + 1, column: range.end.character + 1 }).at(-1)
        return node ? sitesOf(analyzer, document, node).flatMap(s => s.nameSpan ? locationOf(document, s) ?? [] : []) : []
    }

    const files = luauFilesOf(analyzer.projectOf(from).config, file => analyzer.readFile(file)).filter(file => analyzer.readFile(file)?.includes(name))
    const found: Site[] = []
    const asked = new Set<object>()
    for (const file of files) {
        const document = analyzer.getLuauAt(file)
        if (!document) continue
        const { analysis, project } = document
        walk(document.program.body, visited => {
            const node = visited as Node
            const written = node.type === "Identifier" ? node.name : node.type === "TypeReference" ? node.base
                : node.type === "StringLiteral" ? node.value : undefined
            const declared = written === name ? analysis.definitionOf(node) : undefined
            if (!declared || !("external" in declared) || asked.has(declared.external)) return
            asked.add(declared.external)
            if (declared.external instanceof InstanceDeclaration) return
            const { path: module, name: exported } = declared.external as TiluaDeclaration
            const location = exported === name && resolveExport(analyzer, module, name)
            if (!location || !samePlace(location, target.declaration)) return
            // All of them, so that none is looked for in a file that was not read.
            project.load(files)
            for (const s of project.checker.referencesTo(declared, name)) {
                const at = s.nameSpan && locationOf(document, s)
                if (at) found.push(at)
            }
        })
    }
    return found
}

