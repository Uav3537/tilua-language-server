/**
 * Tests of Luau files, and of the types that go between them and tilua's.
 *
 * Every case is a project in a folder of its own. `‸` is the cursor.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import type { Location, Position, WorkspaceEdit } from "vscode-languageserver"
import { TextDocument } from "vscode-languageserver-textdocument"
import { Analyzer, pathKey, pathOfUri } from "../src/analysis.js"
import { diagnostics as tiluaDiagnostics } from "../src/features/diagnostics.js"
import { hover as tiluaHover } from "../src/features/hover.js"
import { importCompletion, importDefinition } from "../src/features/imports.js"
import { completion as tiluaCompletion } from "../src/features/completion.js"
import { completion } from "../src/luau/completion.js"
import { definition, diagnostics, documentSymbols, highlights, hover, prepareRename, references, rename, signatureHelp } from "../src/luau/features.js"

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
function project(files: Record<string, string>, config: Record<string, unknown> = {}) {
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
    const analyzer = new Analyzer({ openDocument: path => open.get(pathKey(path)) })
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
            ?.replace(/^```luau\n|\n```(?=\n|$)/g, ""),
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
        labels: (trigger?: string) => ask(() => completion(analyzer.getLuau(main), cursor, trigger).map(i => i.label)),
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

check("hover: a local", one("local answer = 42\nprint(ans‸wer)").hoverText(), "answer: number")
check("hover: where it is declared", one("local ans‸wer: number = 42").hoverText(), "local answer: number")
check("hover: a narrowed type", one("local a: string? = nil\nif a then print(‸a) end").hoverText(), "a: string")
check("hover: a function and its docs", one("--- Adds.\n--- @param a -- first\nlocal function add(a: number, b: number): number return a + b end\nad‸d(1, 2)").hoverText(),
    "function add(a: number, b: number): number\n\nAdds.\n\n- `a` — first")
check("hover: an alias, and what it stands for", (() => {
    const p = one("type Point = { x: number }\nlocal p‸: Point = { x = 1 }")
    return [p.hoverText(), p.hover()!.canExpand, p.hoverText(1), p.hover(1)!.canExpand]
})(), ["local p: Point", true, "local p: { x: number }", false])
check("hover: a type", one("type Point = { x: number }\nlocal p: Poi‸nt").hoverText(), "type Point = { x: number }")
check("hover: a class of the host", one("local p: Pa‸rt").hoverText(), "class Part")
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
check("syntax errors, and nothing about types", (() => { const p = one("‸local a: number = 'text'\nlocal b = = 1"); return p.analyzer.sweep(() => diagnostics(p.analyzer.getLuau(p.main)).map(d => d.range.start)) })(), [{ line: 1, character: 10 }])
check("a document that is no file", (() => {
    const analyzer = new Analyzer()
    const text = (t: string, v: number) => TextDocument.create("untitled:Untitled-1", "luau", v, t)
    const at = (d: TextDocument) => analyzer.sweep(() => (hover(analyzer.getLuau(d), { line: 0, character: 6 })?.contents as { value: string }).value)
    return [at(text("local a = 1", 1)), at(text("local a = 'b'", 2))]
})(), ["```luau\nlocal a: number\n```", "```luau\nlocal a: string\n```"])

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
    check("a file that comes and goes", [before, made, p.hoverText()], ["twice: unknown", TWICE, "twice: unknown"])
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
        const p = project({ [path]: source, ...files }, config)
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
    check("rename: not when tilua requires it", project({ "lib.luau": LIB.replace("twice", "twi‸ce"), "a.tilua": 'require("./lib").twice(1)\n' }).rename("double")?.toString().includes("a.tilua imports"), true)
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
    check("luau: no rename of what tilua declares", p.rename("get"), "This is declared in tilua: rename it there, and here by hand")
    p.document("shop.tilua", SHOP.replace("boolean", "number").replace("true", "1"), 2)
    check("luau: an edit of the tilua module is seen", p.hoverText(), "function buy(item: Item, count: number): number")
}
check("luau: a tilua module is a table of what it exports",
    one('local sh‸op = require("./shop")', { "shop.tilua": `${SHOP}export const price = 1\nexport default "shop"\n` }).hoverText(),
    'local shop: {\n    buy: (item: Item, count: number) -> boolean,\n    price: number,\n    default: "shop",\n}')
check("luau: completion of a tilua module", one('local shop = require("./shop")\nshop.‸', { "shop.tilua": SHOP }).labels("."), ["buy"])
check("rename: not when tilua imports it", project({ "lib.luau": LIB.replace("twice", "twi‸ce"), "a.tilua": 'import { twice } from "./lib"\ntwice(1)\n' }).rename("double")?.toString().includes("a.tilua imports"), true)
check("rename: a local is no concern of tilua's", project({ "lib.luau": "local ‸a = 1\nreturn { a = a }", "a.tilua": 'import { a } from "./lib"\n' }).rename("b"), { "lib.luau": "local b = 1\nreturn { a = b }" })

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
    check("a change goes through both languages", [before, p.hoverText()], ["price: number", "price: string"])
}

rmSync(root, { recursive: true, force: true })
for (const failure of failures) console.log(`FAIL ${failure}`)
console.log(`\nluau: ${passed} passed, ${failures.length} failed`)
process.exit(failures.length ? 1 : 0)
