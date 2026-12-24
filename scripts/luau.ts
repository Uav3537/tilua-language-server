/**
 * Tests of Luau files, and of the types that go between them and tilua's.
 *
 * Every case is a project in a folder of its own. `‸` is the cursor.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import type { Location, Position, Range, WorkspaceEdit } from "vscode-languageserver"
import { TextDocument } from "vscode-languageserver-textdocument"
import { Analyzer, pathKey, pathOfUri } from "../src/analysis.js"
import { diagnostics as tiluaDiagnostics } from "../src/features/diagnostics.js"
import { hover as tiluaHover } from "../src/features/hover.js"
import { importCompletion, importDefinition } from "../src/features/imports.js"
import { completion as tiluaCompletion } from "../src/features/completion.js"
import { completion } from "../src/luau/completion.js"
import { hover } from "../src/luau/hover.js"
import { defaultLibraries } from "../src/luau/libraries.js"
import { inlayHints } from "../src/luau/inlayHints.js"
import { quickFixes } from "../src/features/quickFixes.js"
import { prepareRename as tiluaPrepareRename, references as tiluaReferences, rename as tiluaRename } from "../src/features/rename.js"
import { semanticTokens } from "../src/luau/semanticTokens.js"
import { semanticTokensLegend } from "../src/features/semanticTokens.js"
import { definition, diagnostics, documentSymbols, highlights, prepareRename, references, rename, signatureHelp } from "../src/luau/features.js"

let passed = 0
const failures: string[] = []
function check(name: string, actual: unknown, expected: unknown): void {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)]
    if (a === b) { passed++; return }
    failures.push(`${name}\n    expected ${b}\n    actual   ${a}`)
}

const root = mkdtempSync(join(tmpdir(), "tilua-luau-"))
let count = 0

const HOST = {
    "node_modules/@tilua-types/host/package.json": JSON.stringify({ name: "@tilua-types/host", version: "1.0.0", tilua: { types: "index.d.tilua" } }),
    "node_modules/@tilua-types/host/index.d.tilua": "declare class Part { Name: string; function Destroy(): void }\ndeclare function newPart(): Part\n",
    "node_modules/@tilua-types/host/index.d.luau": "declare extern type Part with\n    Name: string\n    function Destroy(self): ()\nend\n--[=[\n    Makes a part.\n]=]\ndeclare function newPart(): Part\n",
}

/** A project of files, and the open document that has the cursor. */
function project(files: Record<string, string>, config: Record<string, unknown> = {}, luauLibraries: readonly string[] = []) {
    const folder = join(root, String(count++))
    const open = new Map<string, TextDocument>()
    let cursor: Position = { line: 0, character: 0 }
    let main!: TextDocument
    const document = (path: string, text: string, version = 1): TextDocument => {
        const made = TextDocument.create(pathToFileURL(join(folder, path)).href, path.endsWith(".tilua") ? "tilua" : "luau", version, text)
        open.set(pathKey(join(folder, path)), made)
        return made
    }
    const write = (path: string, text: string): void => {
        mkdirSync(dirname(join(folder, path)), { recursive: true })
        writeFileSync(join(folder, path), text)
    }
    const all = { "tilua.config.json": JSON.stringify({ types: ["host"], paths: {}, ...config }), ...HOST, ...files }
    for (const [path, marked] of Object.entries(all)) {
        const at = marked.indexOf("‸")
        const text = marked.replace("‸", "")
        write(path, text)
        if (at < 0) continue
        main = document(path, text)
        cursor = main.positionAt(at)
    }
    const analyzer = new Analyzer({ openDocument: path => open.get(pathKey(path)), luauLibraries })
    const ask = <T>(f: () => T): T => analyzer.sweep(f)
    const place = (l: Location): string => {
        const path = pathOfUri(l.uri)!
        const text = open.get(pathKey(path))?.getText() ?? readFileSync(path, "utf8")
        const { start, end } = l.range
        return `${relative(folder, path).replace(/\\/g, "/")}:${start.line + 1}:${text.split(/\r?\n/)[start.line].slice(start.character, end.character)}`
    }
    return {
        analyzer, folder, main, cursor, document, write, place,
        hover: (depth = 0) => ask(() => hover(analyzer.getLuau(main), cursor, depth)),
        hoverText: (depth = 0) => ask(() => (hover(analyzer.getLuau(main), cursor, depth)?.contents as { value: string } | undefined)?.value)
            ?.replace(/^```luau-hover\n|\n```(?=\n|$)/g, ""),
        definition: () => ask(() => { const d = definition(analyzer, analyzer.getLuau(main), cursor); return d && place(d) }),
        references: (declaration = true) => ask(() => references(analyzer, analyzer.getLuau(main), cursor, declaration).map(place).sort()),
        rename: (name: string) => ask((): Record<string, string> | string | null => {
            let edit: WorkspaceEdit | null
            try { edit = rename(analyzer, analyzer.getLuau(main), cursor, name) } catch (e) { return (e as Error).message }
            return edit && Object.fromEntries(Object.entries(edit.changes!).map(([uri, edits]) => {
                const path = pathOfUri(uri)!
                const text = open.get(pathKey(path))?.getText() ?? readFileSync(path, "utf8")
                return [relative(folder, path), TextDocument.applyEdits(TextDocument.create(uri, "luau", 1, text), edits)]
            }).sort())
        }),
        labels: (trigger?: string) => ask(() => completion(analyzer, analyzer.getLuau(main), cursor, trigger).map(i => i.label)),
        signature: () => ask(() => signatureHelp(analyzer.getLuau(main), cursor)),
        problems: (d: TextDocument) => ask(() => tiluaDiagnostics(analyzer.get(d)).filter(p => p.code !== "unused").map(p => p.message)),
        tiluaHover: (d: TextDocument, line: number, character: number) =>
            ask(() => (tiluaHover(analyzer.get(d), { line, character })?.contents as { value: string } | undefined)?.value.replace(/^```tilua-hover\n|\n```(?=\n|$)/g, "")),
    }
}

const one = (source: string, files: Record<string, string> = {}) => project({ "main.luau": source, ...files })

// ------------------------------------------------------------
// One file
// ------------------------------------------------------------

check("hover: a local", one("local answer = 42\nprint(ans‸wer)").hoverText(), "local answer: number")
check("hover: where it is declared", one("local ans‸wer: number = 42").hoverText(), "local answer: number")
check("hover: a narrowed type", one("local a: string? = nil\nif a then print(‸a) end").hoverText(), "local a: string")
check("hover: a function and its docs", one("--- Adds.\n--- @param a -- first\nlocal function add(a: number, b: number): number return a + b end\nad‸d(1, 2)").hoverText(),
    "function add(a: number, b: number): number\n\nAdds.\n\n- `a` — first")
check("hover: an alias, and what it stands for", (() => {
    const p = one("type Point = { x: number }\nlocal p‸: Point = { x = 1 }")
    return [p.hoverText(), p.hover()!.canExpand, p.hoverText(1), p.hover(1)!.canExpand]
})(), ["local p: Point", true, "local p: { x: number }", false])
check("hover: a type", one("type Point = { x: number }\nlocal p: Poi‸nt").hoverText(), "type Point = { x: number }")
check("hover: a class of the host", one("local p: Pa‸rt").hoverText(), "class Part\n    Name: string\n    function Destroy(): ()\nend")
check("hover: a global of the host", one("local p = new‸Part()").hoverText(), "function newPart(): Part\n\nMakes a part.")
check("hover: nothing on an operator or a gap", [one("local a = 1 ‸+ 2").hover(), one("local a: ‸ number").hover()], [null, null])

check("definition: a local", one("local a = 1\nprint(‸a)").definition(), "main.luau:1:a")
check("definition: a field", one("local t = { value = 1 }\nprint(t.val‸ue)").definition(), "main.luau:1:value")
check("definition: a member of the host", one("print(newPart().Na‸me)").definition(), "node_modules/@tilua-types/host/index.d.luau:2:Name")
check("definition: a global that is built in", one("pri‸nt(1)").definition(), null)
check("highlights", (() => { const p = one("local a = 1\nlocal b = a + ‸a"); return p.analyzer.sweep(() => highlights(p.analyzer.getLuau(p.main), p.cursor).map(h => [h.range.start.line, h.kind])) })(), [[0, 3], [1, 2], [1, 2]])
check("references: a local", one("local a = 1\nlocal b = a + ‸a").references(), ["main.luau:1:a", "main.luau:2:a", "main.luau:2:a"])
check("references: without the declaration", one("local ‸a = 1\nlocal b = a").references(false), ["main.luau:2:a"])

check("rename: a local", one("local a = 1\nlocal t = { a = ‸a }").rename("b"), { "main.luau": "local b = 1\nlocal t = { a = b }" })
check("rename: not to a keyword", one("local ‸a = 1").rename("end"), "'end' is not a name in Luau")
check("rename: nothing of the host", (() => { const p = one("new‸Part()"); return [p.rename("b"), p.analyzer.sweep(() => prepareRename(p.analyzer.getLuau(p.main), p.cursor))] })(), [null, null])

check("completion: members", one("local t = { value = 1, other = 2 }\nt.‸").labels("."), ["value", "other"])
check("completion: in the middle of a file that goes on", one("local t = { value = 1 }\nt.‸\nlocal b = 1").labels("."), ["value"])
check("completion: methods only after `:`", one("local p = newPart()\np:‸").labels(":"), ["Destroy"])
check("completion: a value that can be nil", one("local p: { x: number }? = nil\nprint(p.‸)").labels("."), ["x"])
check("completion: names in scope", (() => { const l = one("local first = 1\ndo local hidden = 1 end\n‸\nlocal later = 1").labels(); return ["first", "hidden", "later", "newPart", "print", "while"].map(n => l.includes(n)) })(), [true, false, false, true, true, true])
check("completion: types", (() => { const l = one("type Point = {}\nlocal p: P‸").labels(); return ["Point", "Part", "number", "print"].map(n => l.includes(n)) })(), [true, true, true, false])
check("completion: fields of the expected type", one("type P = { x: number, y: number }\nlocal p: P = { x = 1, ‸ }").labels().slice(0, 1), ["y"])
check("completion: strings that fit", one('local mode: "on" | "off" = "‸"').labels('"'), ["on", "off"])
check("completion: nothing in comments, text, or new names",
    [one("-- a.‸").labels("."), one('print("a.‸")').labels("."), one("local ‸").labels(), one("local x = 1 /‸").labels("/")], [[], [], [], []])

const signature = (source: string) => { const s = one(source).signature(); return s && [s.signatures[0].label, s.activeParameter] }
check("signature help", [
    signature("local function f(a: number, b: string) end\nf(‸)"),
    signature("local function f(a: number, b: string) end\nf(1, ‸"),
    signature("local function f(a: number, b: string) end\nf(1‸, 'a')"),
    signature("local t = {}\nfunction t:m(a: number) end\nt:m(‸)"),
    signature("local function f(a: number) end\nf(1)‸"),
], [["(a: number, b: string): ()", 0], ["(a: number, b: string): ()", 1], ["(a: number, b: string): ()", 0], ["(a: number): ()", 0], null])

check("outline", (() => { const p = one("‸local a = 1\nlocal function f() local function g() end end\nfunction M.x:y() end\nexport type T = {}"); return p.analyzer.sweep(() => documentSymbols(p.analyzer.getLuau(p.main)).map(s => [s.name, s.children?.map(c => c.name)])) })(),
    [["a", null], ["f", ["g"]], ["M.x:y", null], ["T", null]])
{
    const problems = (source: string, path = "main.luau", config?: Record<string, unknown>) => {
        const p = project({ [path]: `‸${source}` }, config)
        return p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(p.main)).filter(d => d.code !== "unused").map(d => [d.range.start.line, d.code, d.severity]))
    }
    check("errors: syntax", problems("local a = 1\nlocal b = = 1"), [[1, "syntax", 1]])
    check("errors: types, by how strict the file is", ["", "--!nonstrict", "--!strict", "--!nocheck"].map(mode => problems(`${mode}\nlocal a: number = 'text'`)),
        [[[1, "type-mismatch", 2]], [[1, "type-mismatch", 2]], [[1, "type-mismatch", 1]], []])
    check("errors: a type that is not known, if those of the host are", [problems("local a: Gone"), problems("local a: Gone", "main.luau", { types: [] })], [[[0, "unknown-type", 2]], []])
    check("errors: not of types in what a build wrote", problems("local a: number = 'text'", "out/main.luau", { output: "files", rootDir: "src", outDir: "out" }), [])
}
{
    const hints = (source: string) => { const p = one(`‸${source}`); return p.analyzer.sweep(() => inlayHints(p.analyzer.getLuau(p.main)).map(h => [h.position.line, h.label])) }
    const TWO = "local function two(): (number, number) return 1, 2 end\nlocal function f(a: number, b: number, c: number) end\n"
    check("hints: the parameters that several values fill", hints(`${TWO}f(two())\nf(1, two())\nf(1, (two()))\nf(two(), 1)\nprint(two())\ntable.insert({}, two())`),
        [[2, "a, b:"], [3, "b, c:"], [7, "pos, value:"]])
    check("hints: of a method", hints(`${TWO}local t = {}\nfunction t:m(a: number, b: number) end\nt:m(two())`), [[4, "a, b:"]])
}
{
    const added = (source: string, name: string, files: Record<string, string>, config?: Record<string, unknown>, path = "main.luau") => {
        const p = project({ ...files, [path]: source }, config)
        const item = p.analyzer.sweep(() => completion(p.analyzer, p.analyzer.getLuau(p.main), p.cursor).find(i => i.label === name && i.additionalTextEdits))
        return item && TextDocument.applyEdits(p.main, item.additionalTextEdits!)
    }
    const files = { "Shop.luau": "return {}", "lib/init.luau": "return {}", "lib/my-part.luau": "return {}", "Other.tilua": "export const a = 1\n" }
    check("requires: of a module", added("--!strict\n\n-- Buys.\nlocal a = Sh‸", "Shop", files), '--!strict\n\nlocal Shop = require("./Shop")\n\n-- Buys.\nlocal a = Sh')
    check("requires: after the others", added('local Shop = require("./Shop")\nlocal b = 1\nprint(l‸)', "lib", files), 'local Shop = require("./Shop")\nlocal lib = require("./lib")\nlocal b = 1\nprint(l)')
    check("requires: of a tilua module", added("‸", "Other", files), 'local Other = require("./Other")\n')
    check("requires: not twice", added('local S = require("./Shop")\nprint(‸)', "Shop", files), undefined)
    check("requires: from and to an init", [added("‸", "myPart", files, undefined, "lib/init.luau"), added("‸", "Shop", files, undefined, "lib/init.luau"), added("‸", "lib", files, undefined, "lib/x.luau")],
        ['local myPart = require("@self/my-part")\n', 'local Shop = require("./Shop")\n', 'local lib = require("../lib")\n'])
    check("requires: by instance, as the file does", added("local Shop = require(script.Parent.Shop)\nprint(‸)", "myPart", files),
        'local Shop = require(script.Parent.Shop)\nlocal myPart = require(script.Parent.lib["my-part"])\nprint()')
    const tree = { name: "Game", className: "DataModel", children: [
        { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [{ name: "Shop", className: "ModuleScript", filePaths: ["shared/Shop.luau"] }] },
        { name: "ServerScriptService", className: "ServerScriptService", children: [
            { name: "main", className: "Script", filePaths: ["server/main.server.luau"] }, { name: "Data", className: "ModuleScript", filePaths: ["server/Data.luau"] }] },
    ] }
    const mapped = { "shared/Shop.luau": "return {}", "server/Data.luau": "return {}", "shared/Unmapped.luau": "return {}", "map.json": JSON.stringify(tree) }
    const at = (source: string, name: string) => added(source, name, mapped, { sourceMap: "map.json" }, "server/main.server.luau")
    check("requires: by the sourcemap", [at("‸", "Shop"), at("‸", "Data"), at("‸", "Unmapped"), at("local Data = require(script.Parent.Data)\n‸", "Shop")],
        ['local Shop = require("@game/ReplicatedStorage/Shop")\n', 'local Data = require("./Data")\n', undefined,
            'local Data = require(script.Parent.Data)\nlocal Shop = require(game:GetService("ReplicatedStorage").Shop)\n'])
    const host = { "node_modules/@tilua-types/host/index.d.luau":
        '--#METADATA#{"SERVICES": ["Players", "Gone"]}\ndeclare extern type Players with\nend\ndeclare extern type DataModel with\n    function GetService(self, name: "Players"): Players\nend\ndeclare game: DataModel\n' }
    check("services", [added("local a = 1\nPl‸", "Players", host), added("‸", "Gone", host), added('local Players = game:GetService("Players")\n‸', "Players", host)],
        ['local Players = game:GetService("Players")\n\nlocal a = 1\nPl', undefined, undefined])
}
/** `name:type.modifier` of every token, in order. */
function tokensOf(path: string, source: string): string[] {
    const p = project({ [path]: `‸${source}` })
    const { data } = p.analyzer.sweep(() => semanticTokens(p.analyzer.getLuau(p.main)))
    const lines = source.split("\n")
    const found: string[] = []
    let [line, character] = [0, 0]
    for (let i = 0; i < data.length; i += 5) {
        character = data[i] ? data[i + 1] : character + data[i + 1]
        line += data[i]
        const modifiers = semanticTokensLegend.tokenModifiers.filter((_, bit) => data[i + 4] & 1 << bit)
        found.push([`${lines[line].slice(character, character + data[i + 2])}:${semanticTokensLegend.tokenTypes[data[i + 3]]}`, ...modifiers].join("."))
    }
    return found
}
const tokens = (source: string) => tokensOf("main.luau", source).join(" ")

check("colours: variables, functions and parameters", tokens("local a = 1\nlocal function f(x) return x + a end\nf(a)\nprint(missing)"),
    "a:variable.declaration f:function.declaration x:parameter.declaration x:parameter a:variable f:function a:variable print:function.defaultLibrary missing:variable")
check("colours: a function that is declared first", tokens("local f\nf = function() end\nf()"), "f:function.declaration f:function f:function")
check("colours: fields and methods", tokens("local t = { a = 1, b = function() end }\nfunction t.x.c() end\nfunction t:d() return self.a end\nt:d()\nt.b()"),
    "t:variable.declaration a:property.declaration b:method.declaration t:variable x:property c:method.declaration t:variable d:method.declaration self:parameter a:property t:variable d:method t:variable b:method")
check("colours: const", tokens("const a = 1\nprint(a)\nconst function f() end\nexport const b = a"),
    "const:keyword a:variable.declaration.readonly print:function.defaultLibrary a:variable.readonly const:keyword f:function.declaration.readonly export:keyword.control const:keyword b:variable.declaration.readonly a:variable.readonly")
check("colours: types", tokens("export type Box<T> = { read value: T, [string]: Part }\ntype L = { Box<number> }\nlocal function f<U>(x: U, g: (n: number) -> ()): typeof(x) end"),
    "export:keyword.control type:keyword Box:type.declaration T:typeParameter.declaration read:keyword value:property.declaration.readonly T:typeParameter string:type.defaultLibrary Part:class "
    + "type:keyword L:type.declaration Box:type number:type.defaultLibrary "
    + "f:function.declaration U:typeParameter.declaration x:parameter.declaration U:typeParameter g:parameter.declaration n:parameter.declaration number:type.defaultLibrary typeof:keyword x:parameter")
check("colours: a type of another module", tokens('local M = require("./m")\nlocal a: M.T'), "M:variable.declaration require:function.defaultLibrary a:variable.declaration M:namespace T:type")
check("colours: words that are names here", tokens("local type = type(1)\nlocal t = { read = 1, export = type }\nt.continue()\nwhile true do continue end"),
    "type:variable.declaration type:function.defaultLibrary t:variable.declaration read:property.declaration export:property.declaration type:variable t:variable continue:property continue:keyword.control")
check("colours: in an interpolated string", tokens("local a = 1\nlocal b = `x {a} {print(a :: number)}`"),
    "a:variable.declaration b:variable.declaration a:variable print:function.defaultLibrary a:variable number:type.defaultLibrary")
check("colours: a file with errors", tokens('local a = = 1\nprint(a)\nlocal s = "x'), "a:variable.declaration print:function.defaultLibrary a:variable s:variable.declaration")
{
    const source = "declare extern type A extends Part with\n    x: number\n    function m(self, a: A): ()\nend\ndeclare function f(a: A): number\ndeclare g: A\n"
    check("colours: a definition file", tokensOf("types.d.luau", source).join(" "),
        "declare:keyword extern:keyword type:keyword A:class.declaration extends:keyword Part:class with:keyword x:property.declaration number:type.defaultLibrary "
        + "m:method.declaration a:parameter.declaration A:class declare:keyword f:function.declaration a:parameter.declaration A:class number:type.defaultLibrary declare:keyword g:variable.declaration A:class")
    const p = project({ "types.d.luau": `‸${source}`, "bad.d.luau": "declare = 1" })
    const problems = (d: TextDocument) => p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(d)).length)
    check("a definition file has its own syntax", [problems(p.main), problems(p.document("bad.d.luau", "declare = 1")) > 0], [0, true])
    const large = p.document("large.d.luau", "declare function f(a: number): number\n".repeat(20000))
    check("a definition file can be large", problems(large), 0)
}
check("a document that is no file", (() => {
    const analyzer = new Analyzer()
    const text = (t: string, v: number) => TextDocument.create("untitled:Untitled-1", "luau", v, t)
    const at = (d: TextDocument) => analyzer.sweep(() => (hover(analyzer.getLuau(d), { line: 0, character: 6 })?.contents as { value: string }).value)
    return [at(text("local a = 1", 1)), at(text("local a = 'b'", 2))]
})(), ["```luau-hover\nlocal a: number\n```", "```luau-hover\nlocal a: string\n```"])

// ------------------------------------------------------------
// Luau modules that require each other
// ------------------------------------------------------------

const LIB = "local lib = {}\nfunction lib.twice(n: number): number return n * 2 end\nexport type Point = { x: number }\nreturn lib"
const SHOP = "/** Buys. */\nexport interface Item { name: string }\nexport function buy(item: Item, count: number): boolean { return true }\n"
const USE = (path: string, rest = "") => `local lib = require(${path})\nlib.twi‸ce(1)${rest}`
const TWICE = "function twice(n: number): number"
check("require: by path", one(USE('"./lib"'), { "lib.luau": LIB }).hoverText(), TWICE)
check("require: a folder", one(USE('"./lib"'), { "lib/init.luau": LIB }).hoverText(), TWICE)
check("require: from an init", project({ "a/init.luau": USE('"./lib"'), "lib.luau": LIB }).hoverText(), TWICE)
check("require: with @self", project({ "a/init.luau": USE('"@self/lib"'), "a/lib.luau": LIB }).hoverText(), TWICE)
check("require: an alias of .luaurc", project({ "a/main.luau": USE('"@code/lib"'), "code/lib.luau": LIB, ".luaurc": '{ "aliases": { "code": "./code", }, }' }).hoverText(), TWICE)
check("require: an instance, by the folders", project({ "a/main.server.luau": USE("script.Parent.Parent.lib"), "lib.luau": LIB }).hoverText(), TWICE)
check("require: an instance that is waited for", one(`local here = script.Parent\n${USE('here:WaitForChild("lib")')}`, { "lib.luau": LIB }).hoverText(), TWICE)
{
    const tree = {
        name: "Game", className: "DataModel", children: [
            { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [{ name: "Lib", className: "ModuleScript", filePaths: ["out/lib.luau"] }] },
            { name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "main", className: "Script", filePaths: ["out/main.server.luau"] }] },
        ],
    }
    const files = { "src/lib.luau": LIB, "map.json": JSON.stringify(tree) }
    const config = { output: "files", rootDir: "src", outDir: "out", sourceMap: "map.json" }
    const at = (path: string) => project({ "src/main.server.luau": USE(path), ...files }, config).hoverText()
    check("require: an instance, by the sourcemap",
        [at('game:GetService("ReplicatedStorage").Lib'), at("script.Parent.Parent.ReplicatedStorage.Lib"), at('"@game/ReplicatedStorage/Lib"')], [TWICE, TWICE, TWICE])
}
check("definition: in another file", one(USE('"./lib"'), { "lib.luau": LIB }).definition(), "lib.luau:2:twice")
check("definition: of the module", one('local lib = require("./l‸ib")', { "lib.luau": LIB }).definition(), "lib.luau:1:")
check("completion: types of a module", one('local lib = require("./lib")\nlocal p: lib.‸', { "lib.luau": LIB }).labels("."), ["Point"])
check("completion: module paths", one('require("./‸")', { "lib.luau": LIB, "util.tilua": "", "util.luau": "" }).labels("/").sort(), ["lib", "node_modules/", "util"].filter(l => l !== "node_modules/"))
check("references: in files that are not open", project({ "lib.luau": LIB.replace("twice", "twi‸ce"), "a.luau": USE('"./lib"').replace("‸", ""), "b/c.luau": USE('"../lib"').replace("‸", "") }).references(),
    ["a.luau:2:twice", "b/c.luau:2:twice", "lib.luau:2:twice"])
check("rename: in every file", project({ "lib.luau": LIB.replace("twice", "twi‸ce"), "a.luau": USE('"./lib"').replace("‸", "") }).rename("double"),
    { "a.luau": 'local lib = require("./lib")\nlib.double(1)', "lib.luau": LIB.replace("twice", "double") })
{
    const p = one(USE('"./lib"'), { "lib.luau": LIB })
    const before = p.hoverText()
    p.document("lib.luau", LIB.replace("): number", "): string"), 2)
    const after = p.hoverText()
    check("an edit that is not saved is seen", [before, after], [TWICE, "function twice(n: number): string"])
}
{
    const p = one(USE('"./lib"'))
    const before = p.hoverText()
    p.write("lib.luau", LIB)
    const made = p.hoverText()
    rmSync(join(p.folder, "lib.luau"))
    check("a file that comes and goes", [before, made, p.hoverText()], ["(property) twice: unknown", TWICE, "(property) twice: unknown"])
}

// ------------------------------------------------------------
// Luau in tilua
// ------------------------------------------------------------
{
    const p = project({ "lib.luau": LIB })
    const main = p.document("main.tilua", 'import { twice, Point } from "./lib"\nconst n: string = twice(1)\nconst p: Point = { x: 1 }\n')
    check("tilua: types of a Luau module", [p.problems(main).length, p.tiluaHover(main, 1, 20)?.includes("(n: number)")], [1, true])
    check("tilua: definitions in a Luau module", [9, 16, 32].map(character => { const d = importDefinition(p.analyzer, p.analyzer.get(main), { line: 0, character }); return d && p.place(d) }),
        ["lib.luau:2:twice", "lib.luau:3:Point", "lib.luau:1:"])
    const typing = p.document("typing.tilua", 'import {  } from "./lib"\n')
    check("tilua: names of a Luau module", importCompletion(p.analyzer, typing, { line: 0, character: 9 })?.map(i => i.label), ["twice", "Point"])
    p.document("lib.luau", LIB.replace("): number return n * 2", "): string return ''"), 2)
    check("tilua: an edit of the Luau module is seen", p.problems(main), [])
    p.document("lib.luau", `${LIB.replace("): number return n * 2", "): string return ''")}\n-- more`, 3)
    const kept = p.analyzer.get(main)
    p.document("lib.luau", `${LIB.replace("): number return n * 2", "): string return ''")}\n-- and more`, 4)
    check("tilua: one that changes no type costs nothing", p.analyzer.get(main) === kept, true)
}
{
    const p = project({ "main.tilua": "", "lib.luau": 'local other = require("./other")\nreturn { value = other.value }' })
    const main = p.document("main.tilua", 'import { value } from "./lib"\nconst n: number = value\n')
    const before = p.problems(main).length
    p.write("other.luau", "return { value = 1 }")
    const after = p.problems(main).length
    p.write("other.luau", "return { value = 'text' }  ")
    check("tilua: a module that the Luau module requires", [before, after, p.problems(main).length], [1, 0, 1])
}
// `require` in tilua
{
    const at = (source: string, files: Record<string, string>, config?: Record<string, unknown>, path = "main.tilua") => {
        const p = project({ ...files, [path]: source }, config)
        const analysis = () => p.analyzer.get(p.main)
        return {
            p,
            hover: () => p.tiluaHover(p.main, p.cursor.line, p.cursor.character),
            problems: () => p.problems(p.main),
            labels: () => p.analyzer.sweep(() => (importCompletion(p.analyzer, p.main, p.cursor) ?? tiluaCompletion(p.analyzer, p.main, p.cursor)).map(i => i.label)),
            definition: () => { const d = importDefinition(p.analyzer, analysis(), p.cursor); return d && p.place(d) },
        }
    }
    const NUMBER = ["Type 'number' is not assignable to 'string'"]
    const use = (path: string) => `const lib = require(${path})\nconst n: string = lib.twice(1)\n‸`
    const problems = (path: string, files: Record<string, string>, config?: Record<string, unknown>, main?: string) => at(use(path), files, config, main).problems()
    check("tilua require: a Luau module", problems('"./lib"', { "lib.luau": LIB }), NUMBER)
    check("tilua require: a tilua module", problems('"./lib"', { "lib.tilua": "export function twice(n: number): number { return n * 2 }\n" }), NUMBER)
    check("tilua require: from an init", problems('"./lib"', { "lib.luau": LIB }, undefined, "a/init.tilua"), NUMBER)
    check("tilua require: with @self", problems('"@self/lib"', { "a/lib.luau": LIB }, undefined, "a/init.tilua"), NUMBER)
    check("tilua require: an instance, by the folders", problems('script.Parent:WaitForChild("lib") as any', { "lib.luau": LIB }).filter(m => m.startsWith("Type")), NUMBER)
    const tree = { name: "Game", className: "DataModel", children: [
        { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [{ name: "Lib", className: "ModuleScript", filePaths: ["out/lib.luau"] }] },
        { name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "main", className: "Script", filePaths: ["out/main.server.luau"] }] },
    ] }
    const config = { output: "files", rootDir: "src", outDir: "out", sourceMap: "map.json" }
    check("tilua require: an instance, by the sourcemap", at(`const storage = game:GetService("ReplicatedStorage")\n${use("storage.Lib")}`,
        { "src/lib.tilua": "export const twice = (n: number): number => n\n", "map.json": JSON.stringify(tree) }, config, "src/main.server.tilua").problems().filter(m => m.startsWith("Type")), NUMBER)
    check("tilua require: a function that a Luau module returns", at("const f = require(\"./f\")\nconst n: string = f()\n‸", { "f.luau": "return function(): number return 1 end" }).problems(), NUMBER)
    check("tilua require: one of the file's own is not Lua's", at("function require(path: string): { twice: (n: number) => string } { return { twice: (n: number) => path } }\n" + use('"./lib"'), { "lib.luau": LIB }).problems(), [])
    check("tilua require: what is not found is unknown", at('const lib = require("./gone")\nconst n: string = lib\n‸', {}).problems(), ["Type 'unknown' is not assignable to 'string'"])
    check("tilua require: names of the module", at('const lib = require("./lib")\nlib.‸\n', { "lib.luau": LIB }).labels()[0], "twice")
    check("tilua require: names of a tilua module", at('const shop = require("./shop")\nshop.‸\n', { "shop.tilua": SHOP }).labels()[0], "buy")
    check("tilua require: names to take apart", at('const { ‸ } = require("./shop")\n', { "shop.tilua": SHOP }).labels(), ["buy"])
    check("tilua require: module paths", at('const lib = require("./‸")', { "lib.luau": LIB }).labels().filter(l => l !== "node_modules/"), ["lib"])
    check("tilua require: docs and types in hover", at('const shop = require("./shop")\nshop.bu‸y\n', { "shop.tilua": SHOP.replace("/** Buys. */\n", "").replace("export function", "/** Buys. */\nexport function") }).hover()?.includes("Item"), true)
    const goes = (source: string) => at(source, { "lib.luau": LIB, "shop.tilua": SHOP }).definition()
    check("tilua require: definitions", [
        'const lib = require("./l‸ib")', 'const lib = require("./lib")\nlib.twi‸ce(1)', 'const { twi‸ce } = require("./lib")', 'const { twi‸ce: t } = require("./lib")',
        'const shop = require("./shop")\nprint(shop.bu‸y)', 'require("./shop").bu‸y', 'require(script.Parent.li‸b)',
        'import * as shop from "./shop"\nprint(shop.bu‸y)', 'const shop = import("./shop")\nprint(shop.bu‸y)', 'const a = { b: 1 }\nprint(a.‸b)',
    ].map(goes), ["lib.luau:1:", "lib.luau:2:twice", "lib.luau:2:twice", "lib.luau:2:twice", "shop.tilua:3:buy", "shop.tilua:3:buy", "lib.luau:1:", "shop.tilua:3:buy", "shop.tilua:3:buy", undefined])
    {
        const a = at(use('"./lib"'), {})
        const before = a.problems()
        a.p.write("lib.luau", LIB)
        const made = a.problems()
        a.p.document("lib.luau", LIB.replace("): number return n * 2", "): string return ''"), 2)
        check("tilua require: a file that comes and changes", [before.length > 0, before[0] !== NUMBER[0], made, a.problems()], [true, true, NUMBER, []])
    }
    {
        const p = project({ "a.luau": 'local b = require("./b")\nlocal c‸ = b.fromB\nreturn { fromA = 1 }', "b.tilua": 'const a = require("./a")\nexport const fromB: number = a.fromA\n' })
        const first = p.hoverText()
        const b = p.document("b.tilua", readFileSync(join(p.folder, "b.tilua"), "utf8"))
        check("tilua require: a circle", [first, p.problems(b), p.hoverText()], ["local c: unknown", [], "local c: unknown"])
    }
    check("tilua require: two tilua modules in a circle", at('const b = require("./b")\nexport const one = 1\nconst n: string = b.two\n‸', { "b.tilua": 'const a = require("./main")\nexport const two: number = a.one\n' }).problems(), NUMBER)
    check("rename: with what tilua requires", project({ "lib.luau": LIB.replace("twice", "twi‸ce"), "a.tilua": 'require("./lib").twice(1)\n' }).rename("double"),
        { "a.tilua": 'require("./lib").double(1)\n', "lib.luau": LIB.replace("twice", "double") })
}

// Types that a Luau module exports
{
    const TYPES = "export type Id = number | string\nexport type Box<T, U = T> = { value: T, other: U }\nexport type Handler = (id: Id) -> boolean\ntype Hidden = number\nreturn {}"
    const p = project({ "types.luau": TYPES })
    const main = p.document("main.tilua", [
        'import type { Box } from "./types"', 'import { Id, Handler as H } from "./types"', 'import * as T from "./types"', 'import { Hidden } from "./types"',
        "const a: Id = true", "const b: Box<number> = { value: 1, other: \"x\" }", "const c: H = id => 1", "const d: T.Id = true", "",
    ].join("\n"))
    check("tilua: types of a Luau module, every way to import them", p.problems(main).map(m => m.split(",")[0]), [
        "Module './types' has no exported member 'Hidden'", "Type 'true' is not assignable to 'Id'", "Type '{ other: string", "Type '(id: number | string) => 1' is not assignable to 'Handler'", "Type 'true' is not assignable to 'Id'",
    ])
    const typing = project({ "lib/types.luau": TYPES, "main.tilua": "const a: Han‸", "run.server.luau": "return { Hand = 1 }" })
    const offered = typing.analyzer.sweep(() => tiluaCompletion(typing.analyzer, typing.main, typing.cursor).filter(i => i.label === "Handler"))
    check("tilua: a type of a Luau module is offered with its import", offered.map(i => [i.detail, i.additionalTextEdits?.[0].newText]),
        [['import { Handler } from "./lib/types"', 'import { Handler } from "./lib/types"\n\n']])
}

check("tilua: the `.tilua` is taken over what it was compiled to", (() => {
    const p = project({ "lib.tilua": "export const a = 1\n", "lib.luau": "return { b = 1 }" })
    return [...p.analyzer.exportsAt(p.analyzer.resolveModulePath(p.document("main.tilua", "").uri, "./lib")!)!.values.keys()]
})(), ["a"])

// ------------------------------------------------------------
// tilua in Luau
// ------------------------------------------------------------
{
    const p = one('local shop = require("./shop")\nshop.bu‸y({ name = "a" }, 1)', { "shop.tilua": SHOP })
    check("luau: a tilua module", p.hoverText(), "function buy(item: Item, count: number): boolean")
    check("luau: a definition in tilua", p.definition(), "shop.tilua:3:buy")
    check("luau: references with one in tilua", p.references(), ["main.luau:2:buy", "shop.tilua:3:buy"])
    check("luau: no rename where a tilua file cannot be read", p.rename("get"), "shop.tilua has a syntax error, so what it uses is not known")
    p.document("shop.tilua", SHOP.replace("boolean", "number").replace("true", "1"), 2)
    check("luau: an edit of the tilua module is seen", p.hoverText(), "function buy(item: Item, count: number): number")
}
check("luau: a tilua module is a table of what it exports",
    one('local sh‸op = require("./shop")', { "shop.tilua": `${SHOP}export const price = 1\nexport default "shop"\n` }).hoverText(),
    'local shop: {\n    buy: (item: Item, count: number) -> boolean,\n    price: number,\n    default: "shop",\n}')
check("luau: completion of a tilua module", one('local shop = require("./shop")\nshop.‸', { "shop.tilua": SHOP }).labels("."), ["buy"])
check("rename: with what tilua imports", project({ "lib.luau": LIB.replace("twice", "twi‸ce"), "a.tilua": 'import { twice } from "./lib"\ntwice(1)\n' }).rename("double"),
    { "a.tilua": 'import { double } from "./lib"\ndouble(1)\n', "lib.luau": LIB.replace("twice", "double") })
check("rename: a local is no concern of tilua's", project({ "lib.luau": "local ‸a = 1\nreturn { a = a }", "a.tilua": 'import { a } from "./lib"\n' }).rename("b"), { "lib.luau": "local b = 1\nreturn { a = b }" })

// Renames, from every place that has the name: all of them write the same.
{
    const applied = (files: Record<string, string>, main: string, name: string): Record<string, string> | string | null => {
        const p = project({ ...files, [main]: files[main] })
        if (main.endsWith(".luau")) return p.rename(name)
        return p.analyzer.sweep(() => {
            let edit: WorkspaceEdit | null
            try { edit = tiluaRename(p.analyzer, p.analyzer.get(p.main), p.cursor, name) } catch (e) { return (e as Error).message }
            return edit && Object.fromEntries(Object.entries(edit.changes!).map(([uri, edits]) => {
                const path = pathOfUri(uri)!
                return [relative(p.folder, path).replace(/\\/g, "/"), TextDocument.applyEdits(TextDocument.create(uri, "", 1, readFileSync(path, "utf8")), edits)]
            }).sort())
        })
    }
    /** `from` is a file, and the text there that ends in the name. */
    const everywhere = (title: string, files: Record<string, string>, name: string, from: [string, string][], expected: Record<string, string>): void => {
        for (const [path, text] of from) {
            const at = files[path].indexOf(text) + text.length
            check(`rename: ${title}, from ${path} at ${text}`, applied({ ...files, [path]: `${files[path].slice(0, at)}‸${files[path].slice(at)}` }, path, name), Object.fromEntries(Object.entries(expected).sort()))
        }
        // And what it wrote has no error that was not there.
        const messages = (texts: Record<string, string>) => {
            const p = project(texts)
            return Object.entries(texts).filter(([path]) => path.endsWith(".tilua")).flatMap(([path, text]) => p.problems(p.document(path, text))).length
        }
        check(`rename: ${title} leaves what works`, messages({ ...files, ...expected }), messages(files))
    }
    const shop = {
        "shop.tilua": "export interface Item { name: string }\nexport function buy(item: Item): boolean { return item.name == \"\" }\nconst again = { buy }\nprint(again.buy)\n",
        "main.tilua": 'import { buy, Item } from "./shop"\nconst a: Item = { name: "" }\nprint(buy(a), { buy })\n',
        "alias.tilua": 'import { buy as take } from "./shop"\nimport * as shop from "./shop"\nconst { buy } = require("./shop")\nprint(take, shop.buy, buy)\nconst b: shop.Item = { name: "" }\nprint(b)\n',
        "pass.tilua": 'export { buy, Item } from "./shop"\n',
        "Through.tilua": 'import { buy } from "./pass"\nprint(buy)\n',
        "Other.tilua": "const buy = 1\nprint(buy)\n",
        "use.luau": 'local shop = require("./shop")\nlocal item: shop.Item = { name = "" }\nshop.buy(item)\nlocal buy = 1\nreturn { buy = buy }',
    }
    everywhere("what tilua declares", shop, "get", [["shop.tilua", "function buy"], ["shop.tilua", "{ buy"], ["main.tilua", "import { buy"], ["main.tilua", "print(buy"], ["alias.tilua", "shop.buy"],
        ["alias.tilua", "import { buy"], ["pass.tilua", "{ buy"], ["Through.tilua", "print(buy"], ["use.luau", "shop.buy"]], {
        "alias.tilua": shop["alias.tilua"].replace("{ buy as", "{ get as").replace("const { buy }", "const { get: buy }").replace("shop.buy", "shop.get"),
        "main.tilua": 'import { get, Item } from "./shop"\nconst a: Item = { name: "" }\nprint(get(a), { buy: get })\n',
        "pass.tilua": 'export { get, Item } from "./shop"\n',
        "shop.tilua": shop["shop.tilua"].replace("function buy", "function get").replace("{ buy }", "{ buy: get }"),
        "Through.tilua": 'import { get } from "./pass"\nprint(get)\n',
        "use.luau": shop["use.luau"].replace("shop.buy", "shop.get"),
    })
    everywhere("a type of tilua", shop, "Thing", [["shop.tilua", "interface Item"], ["shop.tilua", "item: Item"], ["main.tilua", "a: Item"], ["alias.tilua", "shop.Item"], ["use.luau", "shop.Item"]], {
        "alias.tilua": shop["alias.tilua"].replace("shop.Item", "shop.Thing"), "main.tilua": shop["main.tilua"].replace(/Item/g, "Thing"),
        "pass.tilua": shop["pass.tilua"].replace("Item", "Thing"), "shop.tilua": shop["shop.tilua"].replace(/Item/g, "Thing"), "use.luau": shop["use.luau"].replace("shop.Item", "shop.Thing"),
    })
    const lib = {
        "lib.luau": LIB, "use.luau": 'local lib = require("./lib")\nlocal p: lib.Point = { x = lib.twice(1) }\nreturn p',
        "main.tilua": 'import { twice, Point } from "./lib"\nconst p: Point = { x: twice(1) }\nprint(p)\n', "member.tilua": 'const lib = require("./lib")\nconst { twice: t } = lib\nprint(lib.twice(t(1)))\n',
    }
    everywhere("what Luau declares", lib, "double", [["lib.luau", "lib.twice"], ["use.luau", "lib.twice"], ["main.tilua", "{ twice"], ["main.tilua", "x: twice"], ["member.tilua", "{ twice"], ["member.tilua", "lib.twice"]],
        Object.fromEntries(Object.entries(lib).map(([path, text]) => [path, text.replace(/twice/g, "double")])))
    everywhere("a type of Luau", lib, "Place", [["lib.luau", "type Point"], ["use.luau", "lib.Point"], ["main.tilua", "p: Point"]],
        Object.fromEntries(["lib.luau", "main.tilua", "use.luau"].map(path => [path, lib[path as "lib.luau"].replace(/Point/g, "Place")])))

    check("rename: not to a name that is taken where it is imported", applied({ ...lib, "main.tilua": 'import { twice‸ } from "./lib"\nconst double = 1\nprint(twice(double))\n' }, "main.tilua", "double"), "'double' is already a name in main.tilua")
    check("rename: not to what is a keyword of the other", applied({ ...lib, "main.tilua": lib["main.tilua"].replace("{ twice", "{ twi‸ce") }, "main.tilua", "local"), "'local' is not a name in Luau")
    check("rename: not a field that tilua may use", applied({ ...lib, "lib.luau": LIB.replace("{ x", "{ x‸") }, "lib.luau", "y")?.toString().includes("imports the module"), true)
    const alone = (source: string, name = "z") => { const found = applied({ "main.tilua": source }, "main.tilua", name); return found && typeof found === "object" ? found["main.tilua"] : found }
    check("rename: in a tilua file alone", [
        "const a‸ = 1\nconst t = { a }\n", "const t = { a: 1 }\nconst { a } = t\nprint(a‸)\n", "class Dog‸ {}\nconst d: Dog = Dog.new()\nprint(d)\n",
        'import { gone } from "./gone"\nprint(gone‸)\n', "type A‸ = number\nfunction f<A>(a: A) {}\nconst b: A = 1\n", "const a = 1\nfunction f(a‸: number) { return a }\n",
    ].map(source => alone(source)), [
        "const z = 1\nconst t = { a: z }\n", "const t = { a: 1 }\nconst { a: z } = t\nprint(z)\n", "class z {}\nconst d: z = z.new()\nprint(d)\n",
        'import { gone as z } from "./gone"\nprint(z)\n', "type z = number\nfunction f<A>(a: A) {}\nconst b: z = 1\n", "const a = 1\nfunction f(z: number) { return z }\n",
    ])
    check("rename: nothing of a type library", [applied({ "main.tilua": "const p: Part‸ = newPart()\n" }, "main.tilua", "z"), applied({ "main.tilua": "const p = newPart‸()\n" }, "main.tilua", "z")], [null, null])
    {
        const p = project({ ...shop, "main.tilua": shop["main.tilua"].replace("print(buy", "print(buy‸") })
        const ask = (declaration: boolean) => p.analyzer.sweep(() => tiluaReferences(p.analyzer, p.analyzer.get(p.main), p.cursor, declaration).map(p.place))
        check("references: in both languages", [ask(true).length, ask(true).includes("use.luau:3:buy"), ask(true).includes("shop.tilua:2:buy"), ask(false).includes("shop.tilua:2:buy")], [12, true, true, false])
        check("rename: what it is about", p.analyzer.sweep(() => tiluaPrepareRename(p.analyzer, p.analyzer.get(p.main), p.cursor)?.placeholder), "buy")
    }
}

// Luau -> tilua -> Luau, in both orders of opening them.
for (const order of [["a.luau", "b.tilua"], ["b.tilua", "a.luau"]]) {
    const texts: Record<string, string> = {
        "a.luau": 'local b = require("./b")\nlocal c = b.fromB\nreturn { fromA = 1, again = c }',
        "b.tilua": 'import { fromA, again } from "./a"\nexport const fromB: number = fromA\nconst x: string = again\n',
    }
    const p = project(texts)
    const documents = new Map(order.map(path => [path, p.document(path, texts[path])]))
    const read = () => {
        const seen = order.map(path => path === "b.tilua" ? p.problems(documents.get(path)!)
            : p.analyzer.sweep(() => (hover(p.analyzer.getLuau(documents.get(path)!), { line: 1, character: 6 })?.contents as { value: string }).value.split("\n")[1]))
        return order[0] === "a.luau" ? seen : seen.reverse()
    }
    const first = read()
    const analysis = p.analyzer.get(documents.get("b.tilua")!)
    const again = read()
    check(`a circle is unknown to Luau, and settles (${order[0]} first)`, [first[0], JSON.stringify(first) === JSON.stringify(again), p.analyzer.get(documents.get("b.tilua")!) === analysis], ["local c: unknown", true, true])
}
{
    // luau -> tilua -> luau is no circle, and is analyzed in the middle of the first.
    const p = one('local shop = require("./shop")\nprint(shop.pri‸ce)', {
        "shop.tilua": 'import { base } from "./base"\nexport const price = base()\n', "base.luau": "return { base = function(): number return 1 end }",
    })
    const before = p.hoverText()
    p.document("base.luau", "return { base = function(): string return '' end }", 2)
    check("a change goes through both languages", [before, p.hoverText()], ["(property) price: number", "(property) price: string"])
}

{
    const defs = (text: string) => ({ "node_modules/@tilua-types/host/index.d.luau": text })
    const ROBLOX = defs(`--#METADATA#{"CREATABLE_INSTANCES": ["Part"], "SERVICES": ["Players"]}
declare extern type EnumItem with end
declare extern type EnumMaterial extends EnumItem with end
declare extern type EnumMaterial_INTERNAL with
    Wood: EnumMaterial
    Slate: EnumMaterial
end
declare Enum: { Material: EnumMaterial_INTERNAL }
declare extern type Instance with
    Name: string
    function IsA(self, className: string): boolean
    function GetPropertyChangedSignal(self, name: string): ()
end
declare extern type Part extends Instance with
    Material: EnumMaterial
end
declare extern type Players extends Instance with end
declare extern type DataModel extends Instance with
    function GetService(self, name: string): Instance
end
declare extern type Vector3 with
    X: number
end
declare Instance: { new: (className: string) -> Part }
declare game: DataModel
declare function paint(material: EnumMaterial?): ()
`)
    const labels = (source: string, trigger?: string) => one(source, ROBLOX).labels(trigger)
    check("strings: classes that can be made", labels('Instance.new("‸")', '"'), ["Part"])
    check("strings: services", labels('game:GetService("‸")', '"'), ["Players"])
    check("strings: classes", labels('game:IsA("‸")', '"').sort(), ["DataModel", "Instance", "Part", "Players"])
    check("strings: properties", labels('Instance.new("Part"):GetPropertyChangedSignal("‸")', '"').sort(), ["Material", "Name"])
    check("strings: of `type` and `typeof`", ["type", "typeof"].map(f => { const l = labels(`local x: any = 1\nif ${f}(x) == "‸" then end`, '"'); return ["table", "Vector3", "Instance", "Part"].map(n => l.includes(n)) }),
        [[true, false, false, false], [true, true, true, false]])
    check("strings: nothing for a method of something else", labels('local t = { IsA = function(self, n: string) end }\nt:IsA("‸")', '"'), [])
    const enums = (source: string) => labels(source).filter(l => l.startsWith("Enum."))
    const both = ["Enum.Material.Wood", "Enum.Material.Slate"]
    check("enums: where one is assigned, compared or passed",
        ["p.Material = ‸", "p.Material = Wo‸", "if p.Material == ‸ then end", "paint(‸)", "print(‸)"].map(s => enums(`local p = Instance.new("Part")\n${s}`)), [both, both, both, both, []])

    const said = (source: string, files: Record<string, string> = ROBLOX) => {
        const p = one(`‸${source}`, files)
        return p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(p.main)))
    }
    const messages = (source: string, files?: Record<string, string>) => said(source, files).map(d => `${d.range.start.line + 1}:${d.range.start.character + 1}: ${d.message}`)
    const fixed = (source: string, files?: Record<string, string>) => {
        const document = TextDocument.create("file:///a.luau", "luau", 1, source)
        return quickFixes(document.uri, said(source, files)).map(a => TextDocument.applyEdits(document, a.edit!.changes![document.uri]))
    }
    check("unused: locals, parameters and functions", messages("local a, _b = 1, 2\nlocal function f(x) end\nfor i = 1, 2 do end"),
        ["1:7: 'a' is declared but never used", "2:16: 'f' is declared but never used", "2:18: 'x' is declared but never used", "3:5: 'i' is declared but never used"])
    check("unused: not what a type uses, is exported, or a file with errors", [
        messages('local M = require("./m")\nlocal T = {}\nexport type A = M.B\nexport type C = typeof(T)', { ...ROBLOX, "m.luau": "export type B = number\nreturn {}" }),
        messages("export const a = 1"), said("local a = 1\nlocal = ").filter(d => d.code === "unused").length,
    ], [[], [], 0])
    check("globals: one that nothing declares", messages("prnt(1)\nmine = 1\nprint(mine)"), ["1:1: 'prnt' is not declared. Did you mean 'print'?"])
    check("globals: those of a .luaurc", messages("extra(1)", { ...ROBLOX, ".luaurc": '{ "globals": ["extra"], }' }), [])
    check("globals: those that only tilua's definitions have", messages("newPart()\ngone()", { ...ROBLOX, "node_modules/@tilua-types/host/index.d.tilua": "declare function newPart(): void\n" }), ["2:1: 'gone' is not declared"])
    check("globals: nothing without a host", (() => { const p = project({ "main.luau": "‸gone()" }, { types: [] }); return p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(p.main)).length) })(), 0)
    check("fixes: spelling, a service and a module", [fixed("prnt(1)"), fixed('Instance.new("Part").Nmae = "a"'), fixed("print(Players)"), fixed("print(shop)", { ...ROBLOX, "shop.luau": "return 1" })], [
        ["print(1)"], ['Instance.new("Part").Name = "a"'], ['local Players = game:GetService("Players")\n\nprint(Players)'], ['local shop = require("./shop")\n\nprint(shop)'],
    ])

    check("hover: a method is without its self", [one('game:Get‸Service("Players")', ROBLOX).hoverText(), one("local M = {}\nfunction M:f‸(a: number): string return '' end").hoverText()],
        ["function GetService(name: string): Instance", "function f(a: number): string"])
    check("hover: a field of a type", one("type A = { a: number, b‸: string }").hoverText(), "(property) b: string")
    check("hover: a type of the language", one("local a: num‸ber").hoverText(), "type number")
    check("hover: several values", [one("local function f(a, ..‸.: string) end").hoverText(), one("local function f(...: string) print(.‸..) end").hoverText(), one("print(.‸..)").hoverText()],
        ["(parameter) ...: string", "(parameter) ...: string", "(parameter) ...: any"])
    check("hover: a module", one('local s = require("./sh‸op")', { "shop.luau": "return { price = 1 }" }).hoverText(), "module: { price: number }\n\n`shop.luau`")

    const hovered = (source: string, files?: Record<string, string>) => one(source, files).hoverText()
    check("hover: what declares a variable", [
        hovered("const a = { x = 1 }\nprint(‸a)"), hovered("local function f(a: number) print(‸a) end"), hovered("for i = 1, 2 do print(‸i) end"),
        hovered("for ‸k in {} :: { [string]: number } do end"), hovered("count = 1\nprint(‸count)"), hovered("local T = {}\nfunction T:m() print(se‸lf) end"),
        hovered("local a = 1\ntype A = typeof(‸a)"), hovered("local t = { ‸a = 1 }"), hovered("if const n = 1 then print(‸n) end"), hovered("print(‸game)", ROBLOX),
    ], ["const a: { x: number }", "(parameter) a: number", "(loop variable) i: number", "(loop variable) k: string", "(global) count: number", "(parameter) self: { m: (self: ...) -> () }",
        "local a: number", "(property) a: number", "const n: number", "(global) game: DataModel"])
    check("hover: type parameters", [hovered("type A<‸T> = { T }"), hovered("type A<T> = { ‸T }"), hovered("local function f<‸T...>(...: T...) end")],
        ["(type parameter) T", "(type parameter) T", "(type parameter) T..."])
    check("hover: a class says what it adds", [hovered("local p: Pa‸rt", ROBLOX), hovered("local p: Pla‸yers", ROBLOX)],
        ["class Part extends Instance\n    Material: EnumMaterial\nend", "class Players extends Instance"])
    const DECLARED = "type Size = { x: number }\n--- A box.\n--- @deprecated 2 -- Old.\ndeclare extern type Box extends Thing with\n    size: Size\n    function Open(self, by: number): boolean\nend\ndeclare extern type Thing with\nend\ndeclare function box(): Box\n"
    const declared = (at: string) => project({ "types.d.luau": DECLARED.replace(at.replace("‸", ""), at) })
    check("hover: a definition file", ["Bo‸x extends", "‸size:", "O‸pen", "Th‸ing with\n    size", "‸Size\n    f", "function b‸ox", "(): B‸ox"].map(at => declared(at).hoverText()), [
        "class Box extends Thing\n    size: Size\n    function Open(by: number): boolean\nend\n\n**Deprecated** — Old.\n\nA box.",
        "(property) size: Size", "function Open(by: number): boolean", "class Thing", "type Size = { x: number }", "function box(): Box",
        "class Box extends Thing\n    size: Size\n    function Open(by: number): boolean\nend\n\n**Deprecated** — Old.\n\nA box.",
    ])
    check("definition: in a definition file", declared("(): B‸ox").definition(), "types.d.luau:4:Box")
    check("outline: a definition file", (() => { const p = declared("‸type"); return p.analyzer.sweep(() => documentSymbols(p.analyzer.getLuau(p.main)).map(s => [s.name, s.detail, s.children?.map(c => c.name)])) })(),
        [["Size", null, null], ["Box", "extends Thing", ["size", "Open"]], ["Thing", null, null], ["box", null, null]])
    check("outline: types", (() => { const p = one("‸local function f(a: number): string return '' end\ntype P = { x: number }\nlocal a = 1"); return p.analyzer.sweep(() => documentSymbols(p.analyzer.getLuau(p.main)).map(s => s.detail)) })(),
        ["(a: number) -> string", "{ x: number }", null])

    const OLD = defs(`--- @deprecated 2 -- Slow.
@[deprecated { use = "task.wait" }]
declare function wait(): ()
declare task: { wait: () -> () }
declare extern type Part with
    @[deprecated { use = "Part.Color" }]
    BrickColor: number
    Color: number
    @[deprecated { use = "Part.Color" }]
    function paint(self): ()
end
declare extern type Old with
end
declare part: Part
`)
    const deprecated = (source: string, files = OLD) => said(source, files).filter(d => d.code === "deprecated").map(d => [d.range.start.line + 1, d.message])
    check("deprecated: a global, a field and a method", [deprecated("wait()\npart.BrickColor = 1\npart:paint()")], [[
        [1, "'wait' is deprecated. Use 'task.wait' instead. Slow."], [2, "'BrickColor' is deprecated. Use 'Part.Color' instead"], [3, "'paint' is deprecated. Use 'Part.Color' instead"],
    ]])
    check("deprecated: what a file declares, but not its declaration or a copy", deprecated("local M = {}\n--- @deprecated 1 -- No.\nfunction M.old() end\nlocal copy = M.old\ncopy()\nreturn M"), [[4, "'old' is deprecated: No."]])
    check("deprecated: of another module, and a type", deprecated('local lib = require("./lib")\nlib.old()\nlocal a: lib.T = 1\nprint(a)', {
        ...OLD, "lib.luau": "local M = {}\n--- @deprecated 1\nfunction M.old() end\n--- @deprecated 1\nexport type T = number\nreturn M",
    }), [[2, "'old' is deprecated"], [3, "'lib.T' is deprecated"]])
    check("deprecated: not under --!nocheck", deprecated("--!nocheck\nwait()"), [])
    check("deprecated: the fix, where it is of the same kind", [fixed("wait()", OLD), fixed("part.BrickColor = 1", OLD), fixed("part:paint()", OLD)], [["task.wait()"], ["part.Color = 1"], []])
    const tagged = (source: string) => { const p = one(source, OLD); return p.analyzer.sweep(() => completion(p.analyzer, p.analyzer.getLuau(p.main), p.cursor).filter(i => i.tags).map(i => i.label).sort()) }
    check("deprecated: in completion", [tagged("part.‸"), tagged("‸")], [["BrickColor", "paint"], ["wait"]])

    const dead = (source: string) => said(source, {}).filter(d => d.code === "unreachable").map(d => [d.range.start.line + 1, d.range.end.line + 1])
    check("unreachable: after what always leaves", [
        dead("local function f(a)\nif a then return 1 else error('') end\nprint(1)\nprint(2)\nend"), dead("do return end\ndo return end\nprint(1)"), dead("while true do task.wait() end\nprint(1)"),
    ], [[[3, 4]], [[2, 3]], [[2, 2]]])
    check("unreachable: nothing after what may go on", [
        dead("local function f(a) if a then return end print(1) end"), dead("while true do if x then break end end\nprint(1)"), dead("for i = 1, 2 do return end\nprint(1)"), dead("local error = print\nerror(1)\nprint(1)"),
    ], [[], [], [], []])
    check("unused: a type", messages("type A = number\ntype B = number\nexport type C = B\ntype _D = B"), ["1:6: 'A' is declared but never used"])

    const inserted = (source: string, name: string) => { const p = one(source, ROBLOX); return p.analyzer.sweep(() => completion(p.analyzer, p.analyzer.getLuau(p.main), p.cursor).find(i => i.label === name)?.insertText ?? null) }
    check("completion: the call of a method", [
        inserted("game:Get‸", "GetService"), inserted("game:Get‸('a')", "GetService"), inserted("math.‸", "floor"), inserted("local f: (number) -> number = math.‸", "floor"), inserted("game.‸", "Name"),
    ], ["GetService($0)", null, "floor($0)", null, null])
    check("completion: keys in brackets", labels('local t = { a = 1, ["b c"] = 2 }\nprint(t["‸"])', '"'), ["a", "b c"])
    check("completion: directives", [labels("--!‸", "!"), labels("--!strict\n--!‸", "!"), labels("local a = 1\n--!‸", "!"), labels("print(1)!‸", "!")],
        [["--!strict", "--!nonstrict", "--!nocheck", "--!native", "--!optimize"], ["--!native", "--!optimize"], [], []])
    const applied = (source: string, name: string) => {
        const p = one(source)
        const found = p.analyzer.sweep(() => completion(p.analyzer, p.analyzer.getLuau(p.main), p.cursor)).find(i => i.label === name)
        return found?.textEdit ? TextDocument.applyEdits(p.main, [found.textEdit as { range: Range; newText: string }]).split("\n")[0] : null
    }
    const F = "\nlocal function f(first: number, second: string, ...) end"
    check("completion: doc tags", [
        labels(`--- @‸${F}`).slice(0, 2), labels("--- @‸\nlocal a = 1").includes("@param"), labels("local M = {}\n--[=[\n    @‸\n]=]\nfunction M:f(a) end").includes("@param"),
        labels(`-- @‸${F}`), labels(`print(1) --- a @‸${F}`), labels(`--- @yields\n--- @‸${F}`).includes("@yields"),
    ], [["@param", "@return"], false, true, [], [], false])
    check("completion: the parameters that are not documented", [
        labels(`--- @param first -- a\n--- @param ‸${F}`), labels("local M = {}\n--[=[\n    @param ‸\n]=]\nfunction M:f(a) end"), labels("--- @param ‸\nlocal f = function(b) end"),
    ], [["second", "..."], ["a"], ["b"]])
    check("completion: what a tag writes", [applied(`--- @par‸${F}`, "@param"), applied(`--- @par‸ first -- a${F}`, "@param"), applied(`--- @param fi‸${F}`, "first"), applied(`--- @param ‸ -- a${F}`, "first")],
        ["--- @param $0", "--- @param first -- a", "--- @param first -- ", "--- @param first -- a"])
}

{
    const node = (name: string, className: string, filePaths: string[] = [], children: object[] = []) => ({ name, className, filePaths, children })
    const map = (extra: object[] = []) => JSON.stringify(node("game", "DataModel", [], [
        node("ReplicatedStorage", "ReplicatedStorage", [], [
            node("Shop", "ModuleScript", ["out/Shop.luau"]), node("main", "ModuleScript", ["out/main.luau"], [node("Part", "Part")]), node("Big Gun", "Part"), ...extra,
        ]),
        node("Workspace", "Workspace", [], [node("Gate", "Part")]),
    ]))
    const files = (main: string): Record<string, string> => ({
        "src/main.luau": main, "src/Shop.luau": "return 1", "map.json": map(),
        "node_modules/@tilua-types/host/index.d.luau": `declare extern type Instance with
    Name: string
    Parent: Instance?
    function FindFirstChild(self, name: string): Instance?
    function WaitForChild(self, name: string): Instance
    function GetService(self, name: string): Instance
end
declare extern type Part extends Instance with
    Anchored: boolean
end
declare extern type LuaSourceContainer extends Instance with end
declare extern type ModuleScript extends LuaSourceContainer with end
declare extern type ReplicatedStorage extends Instance with end
declare extern type Workspace extends Instance with end
declare extern type DataModel extends Instance with
    Workspace: Workspace
end
declare script: LuaSourceContainer
declare game: DataModel
declare workspace: Workspace
`,
    })
    const config = { output: "files", rootDir: "src", outDir: "out", sourceMap: "map.json" }
    const at = (main: string, more: Record<string, string> = {}) => project({ ...files(main), ...more }, config)
    const hovers = (...sources: string[]) => sources.map(s => at(s).hoverText())
    check("instances: from the script", hovers("print(script.Pa‸rent)", "print(script.Parent.Sh‸op)", "print(script.Pa‸rt)", 'local p‸ = script:FindFirstChild("Part")', "print(script.Parent.Go‸ne)"),
        ["(property) Parent: ReplicatedStorage", "(property) Shop: ModuleScript", "(property) Part: Part", "local p: Part?", "(property) Gone: unknown"])
    check("instances: from the top", hovers("print(workspace.Ga‸te)", "print(game.Workspace.Ga‸te)", 'local s = game:GetService("ReplicatedStorage")\nprint(s.Sh‸op)', 'local g‸ = game.ReplicatedStorage:WaitForChild("Big Gun")'),
        ["(property) Gate: Part", "(property) Gate: Part", "(property) Shop: ModuleScript", "local g: Part"])
    check("instances: services, with a sourcemap or without one", [config, {}].map(c => project({ ...files("print(game.Pla‸yers.LocalPlayer)"),
        "node_modules/@tilua-types/host/index.d.luau": '--#METADATA#{"SERVICES": ["Players"]}\n' + files("")["node_modules/@tilua-types/host/index.d.luau"] + "declare extern type Players extends Instance with end\n",
    }, c).hoverText()), ["(property) Players: Players", "(property) Players: Players"])
    check("instances: completion has them first", (() => {
        const p = at("script.Parent.‸")
        return p.analyzer.sweep(() => completion(p.analyzer, p.analyzer.getLuau(p.main), p.cursor, ".")).sort((a, b) => a.sortText! < b.sortText! ? -1 : 1).slice(0, 3).map(i => i.label)
    })(), ["Shop", "main", "Name"])
    check("instances: names in a string", at('script.Parent:WaitForChild("‸")').labels('"'), ["Shop", "main", "Big Gun"])
    check("instances: their scripts", [at("print(script.Parent.Sh‸op)").definition(), at("print(workspace.Ga‸te)").definition()], ["src/Shop.luau:1:", null])
    check("instances: references, and no rename", [
        at("print(script.Parent.Sh‸op)\nlocal s = game.ReplicatedStorage\nprint(s.Shop)", { "src/b.luau": "print(game.ReplicatedStorage.Shop)" }).references(),
        at("print(script.Parent.Sh‸op)").rename("a"),
    ], [["src/b.luau:1:Shop", "src/main.luau:1:Shop", "src/main.luau:3:Shop"], null])
    check("instances: nothing is wrong with what a build does not know of", (() => {
        const p = at("‸script.Part.Parent = workspace\nscript.Part.Parent = nil\nprint(script.Parent.Gone.More, workspace.Any)")
        return p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(p.main)).map(d => d.message))
    })(), [])
    const lost = (source: string, extra: Record<string, string> = {}) => {
        const p = at(source, extra)
        return [p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(p.main)).filter(d => d.code === "missing-module").map(d => d.message)), p.hoverText()]
    }
    check("instances: a module that the sourcemap does not have", [
        lost('local a‸ = require("@game/ReplicatedStorage/Gone")'), lost("local a = require(script.Parent.Gone)\nprint(‸a)"), lost('local a = require("./Go‸ne")'),
        lost('local a‸ = require(game:GetService("ReplicatedStorage"):WaitForChild("Gone"))'),
    ], [
        [["'@game/ReplicatedStorage/Gone' does not exist in the sourcemap"], "local a\n\n'@game/ReplicatedStorage/Gone' does not exist in the sourcemap"],
        [["'script.Parent.Gone' does not exist in the sourcemap"], "local a\n\n'script.Parent.Gone' does not exist in the sourcemap"],
        [["'./Gone' does not exist"], "module\n\n'./Gone' does not exist"],
        [["'game:GetService(\"ReplicatedStorage\"):WaitForChild(\"Gone\")' does not exist in the sourcemap"], "local a\n\n'game:GetService(\"ReplicatedStorage\"):WaitForChild(\"Gone\")' does not exist in the sourcemap"],
    ])
    check("instances: a module whose file is not on disk, or that is not certain", [
        lost('local a‸ = require("@game/ReplicatedStorage/Built")', { "map.json": map([node("Built", "ModuleScript", ["out/Built.luau"])]) }),
        lost("local function f(m) local a‸ = require(m) end"), lost('local a‸ = require("@lune/fs")'), lost('local a‸ = require("./Shop")')[0],
    ], [[[], "local a\n\n'@game/ReplicatedStorage/Built' is in the sourcemap, but its file 'out/Built.luau' does not exist"], [[], "local a: unknown"], [[], "local a: unknown"], []])
    check("instances: a sourcemap that changes", (() => {
        const p = at("local n = script.Parent.New\nprint(n‸)", { "src/user.tilua": 'import { it } from "./lib"\nprint(it)\n', "src/lib.luau": "return { it = game.ReplicatedStorage.New }" })
        const before = p.hoverText()
        p.write("map.json", map([node("New", "Part")]))
        return [before, p.hoverText()]
    })(), ["local n: unknown", "local n: Part"])
}

{
    const promise = "export type P<T> = { andThen: <U>(self: P<T>, f: (T) -> U) -> P<U> }\nlocal M = {}\nfunction M.resolve<T>(v: T): P<T> return nil :: any end\nM.one = M.resolve(1)\nreturn M"
    const p = one('local p = require("./p")\nlocal a‸ = p.one:andThen(function(n: number) return "a" end):andThen(function(s: string) return true end)', { "p.luau": promise })
    const main = p.document("main.tilua", 'import { one } from "./p"\nconst a: number = one:andThen(n => "x")\n')
    check("a value of a generic type that reaches itself", [p.hoverText(), p.problems(main).length], ["local a: P<boolean>", 1])
}

{
    const files = (at: "luau" | "tilua") => ({
        "lib.luau": `local M = {}\nM.${at === "luau" ? "va‸lue" : "value"} = 1\nreturn M\n`,
        "reader.luau": 'local l = require("./lib")\nprint(l.value)\n',
        "user.tilua": `import { value } from "./lib"\nprint(${at === "tilua" ? "va‸lue" : "value"})\n`,
    })
    check("references: of a field that is assigned", project(files("luau")).references(), ["lib.luau:2:value", "reader.luau:2:value", "user.tilua:1:value", "user.tilua:2:value"])
    check("rename: a field that is assigned", project(files("luau")).rename("other"), {
        "lib.luau": "local M = {}\nM.other = 1\nreturn M\n", "reader.luau": 'local l = require("./lib")\nprint(l.other)\n', "user.tilua": 'import { other } from "./lib"\nprint(other)\n',
    })
    const p = project(files("tilua"))
    check("references: of one, from tilua", p.analyzer.sweep(() => tiluaReferences(p.analyzer, p.analyzer.get(p.main), p.cursor, true)).map(p.place).sort(),
        ["lib.luau:2:value", "reader.luau:2:value", "user.tilua:1:value", "user.tilua:2:value"])
}
{
    // Analyzed one inside the other, this many run out of stack.
    const count = 1200
    const files: Record<string, string> = {}
    for (let i = 0; i < count; i++) {
        if (i % 2) files[`m${i}.tilua`] = `import { v as w } from "./m${i - 1}"\nexport const v = w\n`
        else files[`m${i}.luau`] = i ? `local M = require("./m${i - 1}")\nreturn { v = M.v }\n` : "return { v = 1 }\n"
    }
    const p = project({ ...files, "main.luau": `local m = require("./m${count - 1}")\nprint(m.‸v)\n` })
    const before = p.hoverText()
    p.document("m0.luau", "return { v = 'a' }\n", 2)
    check("a long chain of imports", [before, p.hoverText()], ["(property) v: number", "(property) v: string"])
}

{
    // Every Luau file has Luau and Roblox, whatever the config says.
    const libraries = defaultLibraries()
    const messages = (p: ReturnType<typeof project>) => p.analyzer.sweep(() => diagnostics(p.analyzer, p.analyzer.getLuau(p.main)).map(d => d.message))
    const SOURCE = 'local part‸ = Instance.new("Part")\npart.Anchored = true\ntask.wait(1)\nprint(part, workspace.Gravity, buffer.create(1), gone)'
    const none = project({ "main.luau": SOURCE }, { types: [] }, libraries)
    check("always: Roblox and Luau, without a type library", [none.hoverText(), messages(none)], ["local part: Part", ["'gone' is not declared"]])
    const bare = new Analyzer()
    const document = TextDocument.create("untitled:Untitled-1", "luau", 1, SOURCE.replace("‸", ""))
    check("always: in a document without a project", bare.sweep(() => (hover(bare.getLuau(document), { line: 0, character: 6 })?.contents as { value: string }).value), "```luau-hover\nlocal part: Part\n```")
    check("always: what the project has goes first", project({ "main.luau": "local a = newPart()\nprint(a.Na‸me, workspace)" }, {}, libraries).hoverText(), "(property) Name: string")
    const own = { "node_modules/@tilua-types/roblox/package.json": JSON.stringify({ name: "@tilua-types/roblox", version: "1.0.0", tilua: { types: "index.d.tilua" } }),
        "node_modules/@tilua-types/roblox/index.d.tilua": "declare mine: number\n", "node_modules/@tilua-types/roblox/index.d.luau": "declare mine: number\n" }
    check("always: the project's own version in place of the default", messages(project({ ...own, "main.luau": "‸print(mine, workspace)" }, { types: ["roblox"] }, libraries)), ["'workspace' is not declared"])
    const luauInTilua = project({ "lib.luau": "return { part = workspace, n = 1 }", "main.tilua": '‸import { part, n } from "./lib"\nconst a: string = n\nprint(part, a)\n' }, { types: ["host"] }, libraries)
    check("always: a tilua file does not get those types", luauInTilua.tiluaHover(luauInTilua.main, 0, 10)?.split("\n")[0], "(import) part: unknown")
}

rmSync(root, { recursive: true, force: true })
for (const failure of failures) console.log(`FAIL ${failure}`)
console.log(`\nluau: ${passed} passed, ${failures.length} failed`)
process.exit(failures.length ? 1 : 0)
