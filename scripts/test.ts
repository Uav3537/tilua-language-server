/**
 * Feature tests.
 *
 * Each case is a source fragment with a `‸` marking the cursor: the harness
 * strips it, works out the position, and asks one feature. No server is
 * spawned — the features are plain functions, which is the point of keeping
 * the LSP wiring in `server.ts` and nothing else.
 */
import { TextDocument } from "vscode-languageserver-textdocument"
import { Analyzer, type Analysis } from "../src/analysis.js"
import { diagnostics as allDiagnostics } from "../src/features/diagnostics.js"
import { hover } from "../src/features/hover.js"
import { definition, references, rename } from "../src/features/navigation.js"
import { completion } from "../src/features/completion.js"
import { signatureHelp } from "../src/features/signatureHelp.js"
import { documentSymbols } from "../src/features/symbols.js"
import { SymbolKind } from "vscode-languageserver"
import { semanticTokens, semanticTokensLegend } from "../src/features/semanticTokens.js"
import { quickFixes } from "../src/features/quickFixes.js"
import { inlayHints } from "../src/features/inlayHints.js"
import type { Position } from "vscode-languageserver"

import { readFileSync } from "node:fs"
import { parse } from "@tilua/parser"

// Lua's standard library is the parser's own, there for every file. These
// tests analyze against the Roblox library on top of it, as a project whose
// config lists it would.
const testLibs = ["roblox"].map(name =>
    parse(readFileSync(new URL(`../node_modules/@tilua-types/${name}/index.d.tilua`, import.meta.url), "utf8")))
const analyzer = new Analyzer({ libs: testLibs })
/** Without the names nothing uses, which nearly every fragment here has. */
const diagnostics = (analysis: Analysis) => allDiagnostics(analysis).filter(d => d.code !== "unused")
let passed = 0
const failures: string[] = []

let documentCount = 0

function open(source: string): { document: TextDocument; cursor: Position } {
    // Not `|`: that is the union operator, and it turns up in the fixtures.
    const index = source.indexOf("‸")
    const text = index < 0 ? source : source.slice(0, index) + source.slice(index + 1)
    const document = TextDocument.create(`file:///test${documentCount++}.tilua`, "tilua", 1, text)
    return { document, cursor: index < 0 ? { line: 0, character: 0 } : document.positionAt(index) }
}

/** A hover without the documentation under it: a library's prose is not what
 *  these cases are about, and it changes with the library. */
const codeOf = (value: string | undefined): string | undefined => value?.replace(/\n```\n\n[^]*$/, "")

function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const b = JSON.stringify(expected)
    if (a === b) { passed++; return }
    failures.push(`${name}\n    expected ${b}\n    actual   ${a}`)
}

function contains(name: string, haystack: readonly string[], needle: string): void {
    if (haystack.includes(needle)) { passed++; return }
    failures.push(`${name}\n    ${needle} missing from [${haystack.slice(0, 12).join(", ")}...]`)
}

// --- hover -------------------------------------------------------------
{
    const { document, cursor } = open(`const answer = 42\nprint(ans‸wer)\n`)
    const result = hover(analyzer.get(document), cursor)
    check("hover: const keeps its literal type", (result?.contents as { value: string }).value,
        "```tilua-hover\nanswer: 42\n```")
}
{
    const { document, cursor } = open(
        `declare v: string | nil\nif (v ~= nil) {\n    print(‸v)\n}\n`,
    )
    const result = hover(analyzer.get(document), cursor)
    check("hover: shows the narrowed type", (result?.contents as { value: string }).value,
        "```tilua-hover\nv: string\n```")
}
{
    const { document, cursor } = open(`const part = Instance.new("Part")\nprint(part.Posi‸tion)\n`)
    const result = hover(analyzer.get(document), cursor)
    check("hover: property of a Roblox class", codeOf((result?.contents as { value: string }).value),
        "```tilua-hover\nPosition: Vector3")
}

// Declarations, not just uses. Scope analysis indexes these separately, and
// hovering them used to show nothing at all.
{
    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)?.value
    }
    check("hover: a const declaration", hoverText(`const nu‸ms = [1, 2]\nprint(nums)\n`),
        "```tilua-hover\nconst nums: number[]\n```")
    check("hover: a let declaration", hoverText(`let cou‸nt = 1\nprint(count)\n`),
        "```tilua-hover\nlet count: number\n```")
    check("hover: a parameter",
        hoverText(`function f(x‸s: number[]): number {\n    return xs.length\n}\n`),
        "```tilua-hover\n(parameter) xs: number[]\n```")
    check("hover: a function name",
        hoverText(`function first‸Two(xs: number[]): number {\n    return 1\n}\n`),
        "```tilua-hover\nfunction firstTwo(xs: number[]) => number\n```")
    check("hover: nothing on an operator", hoverText(`declare a: boolean\ndeclare b: number\nconst c = a a‸nd b\n`), undefined)
    check("hover: nothing on a parenthesis", hoverText(`print( ‸ 1)\n`), undefined)
    check("hover: an operand still has its own", hoverText(`declare a: boolean\ndeclare b: number\nconst c = ‸a and b\n`),
        "```tilua-hover\na: boolean\n```")
}
{
    const { document, cursor } = open(`const tot‸al = 1\nprint(total)\n`)
    const analysis = analyzer.get(document)
    check("references: from the declaration itself", references(analysis, cursor, true).length, 2)
    check("rename: from the declaration itself",
        Object.values(rename(analysis, cursor, "sum")?.changes ?? {})[0]?.length, 2)
}

// Keys, definitions and types. Each of these used to show nothing (or, for an
// object key, the whole object).
{
    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    check("hover: an object literal key shows that property",
        hoverText(`const obj = { na‸me: "n", count: 2 }\nprint(obj)\n`), "(property) name: string")
    check("hover: a declared value",
        hoverText(`declare fo‸o: { bar: number }\n`), "declare foo: { bar: number }")
    check("hover: a declared function",
        hoverText(`declare function gre‸et(name: string): nil\n`), "declare function greet(name: string) => nil")
    check("hover: an overloaded declaration shows its own signature",
        hoverText(`declare function f(x: string): string\ndeclare function ‸f(x: number): number\n`),
        "declare function f(x: number) => number  (+1 overload)")
    check("hover: a mapped type's key",
        hoverText(`type M<T> = { [‸K in keyof T]: T[K] }\n`)?.startsWith("(type parameter) K in "), true)
    check("hover: an infer name", hoverText(`type R<T> = T extends () => infer ‸U ? U : never\n`), "(type parameter) infer U")
    check("hover: a use of an infer name", hoverText(`type R<T> = T extends () => infer U ? ‸U : never\n`), "(type parameter) infer U")
    check("hover: a type query resolves to the value's type",
        hoverText(`const d = { v: 1 }\nconst c: typ‸eof d = { v: 2 }\n`), "{ v: number }")
    check("hover: a type literal property",
        hoverText(`declare foo: { ba‸r: number, baz?: string }\n`), "(property) bar: number")
    check("hover: an optional type literal property",
        hoverText(`declare foo: { bar: number, ba‸z?: string }\n`), "(property) baz?: string")
    check("hover: a property name is not confused with a same-named type",
        hoverText(`type bar = string\ndeclare foo: { bar: ba‸r }\n`), "type bar = string")
    check("hover: a parameter in a function type",
        hoverText(`declare foo: (co‸unt: number) => string\n`), "(parameter) count: number")
    check("hover: a primitive type", hoverText(`const n: numb‸er = 1\n`), "type number")
    check("hover: an alias by reference",
        hoverText(`type Shape = { r: number }\nconst s: Sha‸pe = { r: 1 }\n`), "type Shape = { r: number }")
    check("hover: an alias by its own name",
        hoverText(`type Sha‸pe = { r: number }\n`), "type Shape = { r: number }")
    check("hover: a library type", hoverText(`const s: Servi‸ces = nil as any\n`)?.startsWith("type Services = "), true)
    check("hover: a generic parameter",
        hoverText(`type Box<T extends string> = { value: ‸T }\n`), "(type parameter) T extends string")
    // Which member comes first is the library's business, not this test's.
    check("hover: a long object type goes one member per line", (() => {
        const lines = (hoverText(`print(ma‸th)\n`) ?? "").split("\n")
        return lines[0] === "math: {"
            && lines[1].startsWith("    ") && lines[1].trimEnd().endsWith(",")
            && lines[2].startsWith("    ")
    })(), true)
}

// --- semantic tokens ---------------------------------------------------
// Each token decoded back to `word:type.modifier...`, so a test can say what a
// word should be coloured as.
{
    const { semanticTokens, semanticTokensLegend } = await import("../src/features/semanticTokens.js")
    const tokensOf = (src: string): string[] => {
        const { document } = open(src)
        const data = semanticTokens(analyzer.get(document)).data
        const lines = document.getText().split("\n")
        const out: string[] = []
        let line = 0
        let character = 0
        for (let i = 0; i < data.length; i += 5) {
            line += data[i]
            character = data[i] === 0 ? character + data[i + 1] : data[i + 1]
            const word = lines[line].slice(character, character + data[i + 2])
            const type = semanticTokensLegend.tokenTypes[data[i + 3]]
            const modifiers = semanticTokensLegend.tokenModifiers.filter((_, bit) => data[i + 4] & (1 << bit))
            out.push([`${word}:${type}`, ...modifiers].join("."))
        }
        return out
    }

    const conditional = tokensOf(`type Ret<T> = T extends (...args: unknown[]) => infer R ? R : never\n`)
    contains("semantic: `extends` in a conditional is a keyword", conditional, "extends:keyword")
    contains("semantic: `type` declaring an alias is a keyword", conditional, "type:keyword")
    contains("semantic: the alias name", conditional, "Ret:type.declaration")
    contains("semantic: a type parameter's declaration", conditional, "T:typeParameter.declaration")
    contains("semantic: a type parameter's use", conditional, "T:typeParameter")
    contains("semantic: `infer` is a keyword", conditional, "infer:keyword")
    contains("semantic: the inferred name", conditional, "R:typeParameter.declaration")

    // `try`, `catch`, `finally` and `throw` are soft: a promise's `catch` and
    // `finally` are methods still.
    const attempt = tokensOf(`try {\n    throw "x"\n} catch (e) {\n    print(e)\n} finally { }\nconst p = { catch: print }\np:catch(1)\n`)
    for (const word of ["try", "throw", "catch", "finally"]) {
        contains(`semantic: \`${word}\` is a control keyword`, attempt, `${word}:keyword.control`)
    }
    contains("semantic: what a catch names is a variable", attempt, "e:variable.declaration")
    // `of` is a keyword only in a loop's header; anywhere else it is a name.
    const walked = tokensOf(`for (const x of [1]) { print(x) }\nconst of = 1\nprint(of)\n`)
    check("semantic: `of` in a loop is a control keyword, and a name elsewhere", walked.filter(t => t.startsWith("of:")),
        ["of:keyword.control", "of:variable.declaration.readonly", "of:variable.readonly"])
    const sugar = tokensOf(`const o = {\n    n: 1,\n    get(): number { return this.n },\n}\nouter: for (i = 1, 2) {\n    for (j = 1, 2) { break outer }\n}\n`)
    contains("semantic: an object's method", sugar, "get:method.declaration")
    contains("semantic: a loop's label", sugar, "outer:label.declaration")
    contains("semantic: the label a break names", sugar, "outer:label")
    check("semantic: a promise's catch is no keyword", attempt.filter(t => t.startsWith("catch:")),
        ["catch:keyword.control", "catch:property.declaration", "catch:method"])

    // A method's `this` and a `function T:m()`'s `self` are parameters the
    // parser adds, with the span of what implies them. Nothing there is theirs
    // to colour: `function` stays a keyword, `T` stays the table.
    const method = tokensOf(`class Box {\n    n = 0\n    function get() { return this.n }\n}\nconst T = {}\nfunction T:m() { return self }\n`)
    // A method written as TypeScript writes it: the modifier is a keyword, the
    // name a method, with or without `function` before it.
    const shorthand = tokensOf(`class Box {\n    n = 0\n    public static make(): Box { return Box.new() }\n    get2() { return this.n }\n}\n`)
    contains("semantic: a shorthand method's modifier", shorthand, "public:keyword")
    contains("semantic: a shorthand method's `static`", shorthand, "static:keyword")
    contains("semantic: a shorthand method's name", shorthand, "make:method.declaration")
    contains("semantic: a bare shorthand method's name", shorthand, "get2:method.declaration")

    // Only the uses: before, `func` (of `function`) and `T:m(` were coloured too.
    check("semantic: an implicit this colours nothing",
        method.filter(t => t.includes(":parameter")), ["this:parameter", "self:parameter"])
    contains("semantic: a primitive type", conditional, "unknown:type.defaultLibrary")

    // A rest parameter is coloured over its name, not from the `...`: that
    // painted `...a` and left `rgs` to the grammar.
    const rest = tokensOf(`function f(...args: number[]) {\n    return args\n}\nconst g = (a: number, ...more: string[]) => more\n`)
    contains("semantic: a rest parameter's name", rest, "args:parameter.declaration")
    contains("semantic: an arrow's rest parameter's name", rest, "more:parameter.declaration")
    check("semantic: the `...` of a rest parameter is not part of it",
        rest.filter(t => t.startsWith("...")), [])

    // What a template literal type interpolates is read like any other type.
    const template = tokensOf("type Num<S> = S extends `${infer N extends number}` ? N : never\n")
    contains("semantic: `infer` inside a template type", template, "infer:keyword")
    contains("semantic: the name an `infer` in a template binds", template, "N:typeParameter.declaration")
    contains("semantic: a type inside a template type", template, "number:type.defaultLibrary")

    const call = tokensOf(`declare function type(v: unknown): string\nprint(type(1), typeof 1)\n`)
    contains("semantic: `type(x)` in code is a call, not a keyword", call, "type:function")
    contains("semantic: `typeof v` in code is an operator", call, "typeof:keyword")

    const declared = tokensOf(`declare function greet(name: string): nil\nconst d = { v: 1 }\nconst c: typeof d = d\n`)
    contains("semantic: a declared function's name", declared, "greet:function.declaration")
    contains("semantic: a declared function's parameter", declared, "name:parameter.declaration")
    contains("semantic: `declare` is a keyword", declared, "declare:keyword")
    contains("semantic: `typeof` in a type is a keyword", declared, "typeof:keyword")
    contains("semantic: the queried value is a variable", declared, "d:variable.readonly")
    contains("semantic: a const declaration", declared, "c:variable.declaration.readonly")

    const literal = tokensOf(`declare foo: { readonly bar: number, run: (x: number) => nil }\n`)
    contains("semantic: a readonly property in a type", literal, "bar:property.declaration.readonly")
    contains("semantic: a function-typed property is a method", literal, "run:method.declaration")

    const defaults = tokensOf(`const main = 1\nexport default main\nconst options = { default: 1 }\nprint(options.default)\n`)
    contains("semantic: `default` after `export` is a control keyword", defaults, "default:keyword.control")
    contains("semantic: a property named `default` is still a property", defaults, "default:property")
    check("semantic: reserved words are left to the grammar",
        defaults.some(t => t.startsWith("const:") || t.startsWith("export:")), false)

    // A quoted key is one Identifier whose span takes in the quotes: colouring
    // `name.length` characters stopped two short and left `y"` to the grammar,
    // which painted the tail as the string it looks like.
    const quoted = tokensOf(`type Keys = { "key": number, "my key": string, plain: boolean }\n`)
    contains(`semantic: a quoted key is coloured over its quotes`, quoted, `"key":property.declaration`)
    contains(`semantic: a quoted key with a space, too`, quoted, `"my key":property.declaration`)
    contains(`semantic: an unquoted key is unchanged`, quoted, "plain:property.declaration")

    const classes = tokensOf(`declare class Dog extends Instance { Bark: (self: Dog) => nil }\nconst d: Dog = nil as any\nconst p: Vector3 = Vector3.new()\n`)
    contains("semantic: `class` in a declaration is a keyword", classes, "class:keyword")
    contains("semantic: the class name", classes, "Dog:class.declaration")
    contains("semantic: a superclass", classes, "Instance:class")
    contains("semantic: a class used as a type", classes, "Vector3:class")

    const modifiers = tokensOf(`class A {\n    private static count = 0\n    public get size(): number { return 1 }\n}\n`)
    contains("semantic: `private` before a member is a keyword", modifiers, "private:keyword")
    contains("semantic: `static` after `private` is still a keyword", modifiers, "static:keyword")
    contains("semantic: `public` before an accessor, and the accessor's `get`", modifiers, "public:keyword")
    contains("semantic: `get` after `public` is still a keyword", modifiers, "get:keyword")

    const abstracts = tokensOf("type Named = { id: number }\nabstract class B implements Named {\n"
        + "    static protected readonly id = 1\n    abstract function f(): number\n}\n"
        + "class C extends B {\n    override protected function f(): number { return 1 }\n}\n")
    for (const word of ["abstract", "implements", "protected", "readonly", "override", "static"]) {
        contains(`semantic: \`${word}\` is a keyword, in whatever order the modifiers are written`, abstracts, `${word}:keyword`)
    }
}

// --- classes -------------------------------------------------------------
{
    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    check("classes: typeof an Instance is \"Instance\"",
        hoverText(`const ReplicatedStorage = game:GetService("ReplicatedStorage")\nconst ty‸pe = typeof ReplicatedStorage\n`),
        `const type: "Instance"`)
    check("classes: a class shows what it extends and adds",
        codeOf(hoverText(`const p: Pa‸rt = Instance.new("Part")\n`)),
        "declare class Part extends FormFactorPart {\n    Shape: Enum.PartType,\n}")
    check("hover: a key that needs quotes keeps them on a line of its own",
        hoverText(`type Bo‸ss = { "Sans Undertale Boss": { Thumbnail: string, Price: number }, "with-dash"?: number, Normal: string }\n`),
        `type Boss = {\n    "Sans Undertale Boss": { Price: number, Thumbnail: string },\n    "with-dash"?: number,\n    Normal: string,\n}`)
    check("classes: an empty subclass",
        codeOf(hoverText(`const s: ReplicatedSto‸rage = game:GetService("ReplicatedStorage")\n`)),
        "declare class ReplicatedStorage extends Instance {}")
    check("classes: hovering a declaration",
        hoverText(`declare class Do‸g extends Instance { Bark: (self: Dog) => nil }\n`),
        "declare class Dog extends Instance {\n    Bark: (self: Dog) => nil,\n}")
    const diagnosticsOf = (src: string): string[] => diagnostics(analyzer.get(open(src).document)).map(d => d.message)
    check("classes: a table is not an Instance, and a sibling class is not either",
        diagnosticsOf(`const a: Instance = { Name: "x" }\nconst b: Part = game:GetService("Players")\n`),
        ["Type '{ Name: string }' is not assignable to 'Instance', missing Changed, ClassName, GetPropertyChangedSignal and 48 more",
            "Type 'Players' is not assignable to 'Part', missing GetPivot, PivotTo, GetRootPart and 76 more"])
    const { document, cursor } = open(`const part = Instance.new("Part")\npart.‸`)
    const labels = completion(analyzer, document, cursor).map(i => i.label)
    contains("classes: inherited members complete", labels, "Name")
    contains("classes: own members complete", labels, "Shape")
    check("classes: a callback parameter is typed from the event",
        hoverText(`game:GetService("Players").PlayerAdded:Connect(function(pla‸yer) {})\n`), "(parameter) player: Player")
    check("classes: a qualified enum type",
        hoverText(`const m: Enum.Mate‸rial = Enum.Material.Neon\n`), "declare class Enum.Material extends EnumItem {}")
    const enumLabels = (src: string): string[] => {
        const opened = open(src)
        return completion(analyzer, opened.document, opened.cursor).map(i => i.label)
    }
    contains("classes: `Enum.` lists the enums", enumLabels(`const e = Enum.‸`), "KeyCode")
    contains("classes: `Enum.KeyCode.` lists its items", enumLabels(`const k = Enum.KeyCode.‸`), "Space")
    check("classes: operators follow metamethods",
        hoverText(`const po‸s = Vector3.new() + Vector3.new(0, 1, 0)\n`), "const pos: Vector3")
    const symbols = documentSymbols(analyzer.get(open(`declare class Dog extends Instance {}\n`).document))
    check("classes: outline", symbols.map(s => [s.name, s.detail]), [["Dog", "extends Instance"]])
}

// --- completion where people actually type ------------------------------
// A member access alone on a line is a syntax error, and that is exactly where
// `obj.` gets typed. These used to fall back to listing the globals.
{
    // What the value holds, without the methods every table answers to.
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).filter(i => !i.sortText?.startsWith("~")).map(i => i.label)
    }
    check("completion: `obj.` on its own line after a multi-line object",
        labelsAt(`const obj = {\n    a: 1\n}\nobj.‸`), ["a"])
    // Union branches that share a part each still have that part's members.
    check("completion: a union whose branches share a part lists the shared members",
        labelsAt([
            "type Base = { a: number }",
            "type Both = (Base & { b: number }) | (Base & { b: nil })",
            "declare const both: Both",
            "both.‸",
        ].join("\n")).sort(), ["a", "b"])
    // A `private` member is offered only where it can be reached.
    const account = "class Account {\n    owner = \"a\"\n    private balance = 0\n"
    const reach = (labels: string[]) => ["owner", "balance"].map(name => labels.includes(name))
    check("completion: a private member is hidden outside its class",
        reach(labelsAt(`${account}}\nconst a = Account.new()\na.‸`)), [true, false])
    check("completion: a private member is offered inside its class",
        reach(labelsAt(`${account}    function peek(): number {\n        return this.‸\n    }\n}\n`)), [true, true])
    const members = ["constructor", "function", "static", "private"]
    const offered = (labels: string[]) => members.map(name => labels.includes(name))
    check("completion: member keywords in a class body",
        offered(labelsAt(`class A {\n    con‸\n}\n`)), [true, true, true, true])
    check("completion: member keywords between members",
        offered(labelsAt(`class A {\n    x = 1\n    ‸\n    function f() {}\n}\n`)), [true, true, true, true])
    check("completion: member keywords in a class expression",
        offered(labelsAt(`const B = class {\n    ‸\n}\n`)), [true, true, true, true])
    check("completion: after a modifier, no constructor and no repeat",
        offered(labelsAt(`class A {\n    private ‸\n}\n`)), [false, true, true, false])
    check("completion: a method body is code, not members",
        labelsAt(`class A {\n    function f() {\n        ‸\n    }\n}\n`).includes("constructor"), false)
    check("completion: `--@` offers the directives",
        labelsAt(`--@‸\nconst x = 1\n`), ["@tilua-nocheck", "@tilua-ignore", "@tilua-expect-error", "@tilua-expect-warning"])
    check("completion: `-- @tilua-ex` still offers them",
        labelsAt(`const y = 2\n-- @tilua-ex‸\nconst x = 1\n`).length, 4)
    contains("completion: `game.` alone on a line",labelsAt(`game.‸\n`), "Workspace")
    contains("completion: a chain `game.Workspace.`", labelsAt(`game.Workspace.‸\n`), "Name")
    contains("completion: `:` on a string reaches the string library", labelsAt(`const s = "abc"\ns:‸\n`), "upper")
    contains("completion: in an annotated parameter's default",
        labelsAt(`const Base = { ping: () => 1 }\nfunction f(wait: number = Base.‸) { return wait }\n`), "ping")
    check("completion: an array's own members are only its length",
        labelsAt(`const xs = [1, 2]\nxs.‸\n`), ["length"])
    check("completion: `+` joining a string offers names",
        labelsAt(`const alpha = 1\nprint("a" + ‸)\n`).includes("alpha"), true)
    check("completion: a spread's dots are not member access",
        labelsAt(`const alpha = [1]\nprint([...‸])\n`).includes("alpha"), true)
    const maybe = `type Part = { Name: string, Destroy: (self: Part) => nil }\ndeclare part: Part | nil\n`
    check("completion: `?.` offers the members of the non-nil type",
        labelsAt(`${maybe}part?.‸\n`).sort(), ["Destroy", "Name"])
    // Its own, then what every table answers to (the language's metatable).
    check("completion: `?:` offers its methods",
        labelsAt(`${maybe}part?:‸\n`),
        ["Destroy", "keys", "values", "entries", "hasOwn", "hasOwnProperty", "assign", "freeze", "isFrozen"])
    contains("completion: past a `?.` in a chain", labelsAt(`game?.Workspace.‸\n`), "Name")
    const indexed = `type R = { RemoteMap: { Char: number }, ClassMap: { Sans: string } }\nconst t = { x: 1, y: 2 }\n`
    check("completion: the keys a string can index, in a type, a constraint and a value", [
        labelsAt(`${indexed}type K = R["‸"]\n`).sort(),
        labelsAt(`${indexed}function f<K extends R["RemoteMap"]["‸"]>(k: K) {}\n`),
        labelsAt(`${indexed}print(t["‸"])\n`).sort(),
    ], [["ClassMap", "RemoteMap"], ["Char"], ["x", "y"]])
    check("completion: a destructuring pattern's keys are what it reads",
        labelsAt(`const { ‸ } = pcall(() => 1)\n`).sort(), ["data", "error", "success"])
    check("completion: a pattern's half-typed key, but those it takes",
        labelsAt(`const { success, s‸ } = pcall(() => 1)\n`).sort(), ["data", "error"])
    check("completion: a nested pattern and a parameter's",
        [labelsAt(`declare o: { p: { x: number, y: number } }\nconst { p: { ‸ } } = o\n`).sort(),
            labelsAt(`function f({ ‸ }: { a: number, b: string }) {}\n`).sort()],
        [["x", "y"], ["a", "b"]])
    check("completion: a broken field leaves the rest of the object",
        labelsAt(`const Config = {\n    a: 1,\n    b: ,\n    c: "x"\n    d: 2,\n}\nConfig.‸\n`).sort(), ["a", "b", "c", "d"])
}

// --- the keys a type says an object literal should have -----------------
{
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const shape = `type Shape = { width: number, height: number, label?: string }\n`
    check("completion: the keys a `satisfies` type names",
        labelsAt(`${shape}const s = {\n    ‸\n} satisfies Shape\n`).sort(), ["height", "label", "width"])
    check("completion: the keys an annotation names, minus those already written",
        labelsAt(`${shape}const s: Shape = {\n    width: 1,\n    ‸\n}\n`).sort(), ["height", "label"])
    check("completion: the keys a parameter names",
        labelsAt(`${shape}declare function take(s: Shape): nil\ntake({\n    ‸\n})\n`).sort(), ["height", "label", "width"])
    check("completion: a mapped type's keys",
        labelsAt(`type Names = "a" | "b"\nconst m = {\n    ‸\n} satisfies { [K in Names]: number }\n`).sort(), ["a", "b"])
    check("completion: a nested literal's keys",
        labelsAt(`type Outer = { inner: { deep: number } }\nconst o: Outer = {\n    inner: {\n        ‸\n    }\n}\n`), ["deep"])
    check("completion: a value is a value, not a key",
        labelsAt(`${shape}const w = 5\nconst s: Shape = {\n    width: ‸\n}\n`).includes("height"), false)
}

// --- a string argument that depends on another argument --------------------
{
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const head = [
        `const Rows = {`,
        `    a: [`,
        `        { Page: "Bones", Skills: ["Bonespam", "Bonewall"] },`,
        `        { Page: "Fire", Skills: ["Geyser"] },`,
        `    ],`,
        `} as const`,
        `type Row = (typeof Rows)["a"][number]`,
        `declare function get<P extends Row["Page"]>(`,
        `    page: P,`,
        `    skill: Extract<Row, { Page: P }>["Skills"][number],`,
        `): boolean`,
        "",
    ].join("\n")
    check("completion: the page, then that page's skills", [
        labelsAt(`${head}get("‸")\n`).sort(),
        labelsAt(`${head}get("Bones", "‸")\n`).sort(),
        labelsAt(`${head}get("Fire", "‸")\n`).sort(),
    ], [
        ["Bones", "Fire"],
        ["Bonespam", "Bonewall"],
        ["Geyser"],
    ])
}

// --- what hoisting makes visible before its declaration --------------------
{
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const file = (head: string) =>
        `${head}function later(): number {\n    return 1\n}\nconst afterConst = 2\n`

    const top = labelsAt(file("const v = ‸\n"))
    check("completion: a function declared below is offered; a later const is not",
        [top.includes("later"), top.includes("afterConst")], [true, false])

    const body = labelsAt(file("function first() {\n    return ‸\n}\n"))
    check("completion: inside a function body, the module's later names are too",
        [body.includes("later"), body.includes("afterConst")], [true, true])
}

// --- the methods arrays and strings answer to ------------------------------
{
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const arrayMethods = labelsAt(`const names = ["a"]\nnames:‸\n`)
    check("completion: an array's methods", [
        arrayMethods.includes("filter"), arrayMethods.includes("map"), arrayMethods.includes("join"),
    ], [true, true, true])
    // With `.` too, as members: a method's first parameter is its `self`,
    // handed to it like any argument — and `length` is offered as well.
    const { document: dotted, cursor: dot } = open(`const names = ["a"]\nnames.‸\n`)
    const viaDot = completion(analyzer, dotted, dot)
    check("completion: `.` offers an array's methods, which take it as `self`, and its length", [
        viaDot.some(i => i.label === "filter"), viaDot.some(i => i.label === "length"),
        viaDot.find(i => i.label === "join")?.detail,
    ], [true, true, "(self: readonly string[], separator?: string) => string"])
    const stringDot = labelsAt(`const s = "abc"\ns.‸\n`)
    check("completion: `.` on a string", [stringDot.includes("upper"), stringDot.includes("length")], [true, true])

    const stringMethods = labelsAt(`declare text: string\ntext:‸\n`)
    check("completion: a string's methods, Luau's own and the language's", [
        stringMethods.includes("upper"), stringMethods.includes("gsub"),
        stringMethods.includes("trim"), stringMethods.includes("startsWith"),
        // `string.char` is a function of the library, not a method of a string.
        stringMethods.includes("char"),
    ], [true, true, true, true, false])
}

// --- the keys an index signature spells out --------------------------------
{
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const names = `type Names = "GTFrisk" | "XTFrisk"\n`
    check("completion: the keys a finite index signature covers",
        labelsAt(`${names}const perClass = {\n    ‸\n} as const satisfies { [Names]: () => nil }\n`).sort(),
        ["GTFrisk", "XTFrisk"])
    // `[string]` names no key in particular, so nothing replaces the ordinary
    // suggestions there.
    check("completion: `[string]` spells out no keys",
        labelsAt(`const m = {\n    ‸\n} satisfies { [string]: number }\n`).includes("print"), true)
    // Nothing fits `{}`, and a global would be a shorthand key it rejects.
    check("completion: a contract with no keys offers nothing", [
        labelsAt(`type Empty = {\n}\nconst m = {\n    ‸\n} satisfies Empty\n`),
        labelsAt(`const m = {\n    ‸\n} as const satisfies {}\n`),
        labelsAt(`const m: {} = {\n    pr‸\n}\n`),
    ], [[], [], []])
    // A literal is writing one arm of a union, so every arm's keys count.
    const arms = "type C = { U: { K: \"a\", P: number } | { K: \"b\", Q: number }, N: { X: number } | nil }\n"
    check("completion: a union's arms, narrowed by what is written, and `nil` ignored", [
        labelsAt(arms + "const c = {\n    U: { ‸ }\n} satisfies C\n").sort(),
        labelsAt(arms + "const c = {\n    U: { K: \"a\", ‸ }\n} as const satisfies C\n"),
        labelsAt(arms + "const c = {\n    N: { ‸ }\n} satisfies C\n"),
    ], [["K", "P", "Q"], ["P"], ["X"]])
}

// --- a ternary's parts, and each line of an overload set -----------------
{
    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    const ternary = `declare c: boolean\nconst a = 1\nconst b = 2\n`
    check("hover: the parts of `cond ? a : b`", [
        hoverText(`${ternary}const v = ‸c ? a : b\n`),
        hoverText(`${ternary}const v = c ? ‸a : b\n`),
        hoverText(`${ternary}const v = c ? a : ‸b\n`),
    ], ["c: boolean", "a: 1", "b: 2"])

    const overloads = `export function f(x: "a"): number\nexport function f(x: "b"): string\nexport function f(x) {\n    return nil\n}\nprint(f("a"))\n`
    check("hover: each line of an overload set shows its own signature, the body's line the whole set", [
        hoverText(overloads.replace(`function f(x: "a")`, `function ‸f(x: "a")`)),
        hoverText(overloads.replace(`function f(x: "b")`, `function ‸f(x: "b")`)),
        hoverText(overloads.replace("function f(x)", "function ‸f(x)")),
    ], [
        `function f(x: "a") => number`,
        `function f(x: "b") => string`,
        `function f: ((x: "a") => number) & ((x: "b") => string)`,
    ])

    const { document } = open(overloads)
    const analysis = analyzer.get(document)
    const tokenLines = new Set<number>()
    const data = semanticTokens(analysis).data
    for (let i = 0, line = 0; i < data.length; i += 5) {
        line += data[i]
        if (data[i + 2] === 1) tokenLines.add(line)
    }
    check("semantic tokens: every line of the set colours its name",
        [0, 1, 2].every(line => tokenLines.has(line)), true)
}

// --- inside a template ---------------------------------------------------
// `${...}` is parsed from its own text; its nodes used to sit at the top of an
// imaginary file, so nothing in one could be pointed at.
{
    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    check("hover: a name inside an interpolation",
        hoverText(`const count = 3\nconst s = \`n = \${cou‸nt}\`\n`), "count: 3")
    check("hover: the second interpolation of a template",
        hoverText(`const a = 1\nconst b = "x"\nconst s = \`\${a} \${‸b}\`\n`), `b: "x"`)
    check("hover: nothing on the text around it",
        hoverText(`const count = 3\nconst s = \`n‸ = \${count}\`\n`), undefined)
}

// --- unknown type names, and values offered where a type says what fits ---
{
    const messagesFor = (src: string): string[] =>
        diagnostics(analyzer.get(open(src).document)).map(d => d.message)
    check("types: a name nothing declares", [
        messagesFor(`const x: Nope = 1\n`),
        messagesFor(`function f(a: NoParam): NoReturn {\n    return a\n}\n`),
        messagesFor(`const p: Part = Instance.new("Part")\nconst m: Enum.Material = Enum.Material.Grass\ntype Mine = { a: number }\nconst mine: Mine = { a: 1 }\nfunction g<T>(v: T): T {\n    return v\n}\n`),
        messagesFor(`type Cased = Uppercase<"a">\nconst c: Cased = "A"\n`),
    ], [
        ["Cannot find name 'Nope'"],
        ["Cannot find name 'NoParam'", "Cannot find name 'NoReturn'"],
        [],
        [],
    ])

    const valuesAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const mode = `type Mode = "fast" | "slow"\n`
    check("completion: the values a type admits, where one is written", [
        valuesAt(`${mode}function f(m: Mode = "‸") {}\n`).sort(),
        valuesAt(`${mode}const m: Mode = "‸"\n`).sort(),
        valuesAt(`${mode}type Cfg = { mode: Mode }\nconst c: Cfg = { mode: "‸" }\n`).sort(),
    ], [["fast", "slow"], ["fast", "slow"], ["fast", "slow"]])
}

// --- keywords where they are valid, and `...` ---------------------------
{
    // `typeof` is an operator in code as well, so it belongs in a value
    // position too — only the type-position cases look for it.
    const keywordsAt = (src: string, wanted = ["keyof", "infer", "extends", "as", "satisfies"]): string[] => {
        const { document, cursor } = open(src)
        const set = new Set(wanted)
        return completion(analyzer, document, cursor).map(i => i.label).filter(l => set.has(l)).sort()
    }
    const typeKeywords = ["keyof", "typeof", "infer", "extends"]
    check("completion: a type position offers the type keywords",
        keywordsAt(`const x: ‸\n`, typeKeywords), ["extends", "infer", "keyof", "typeof"])
    check("completion: a type argument too",
        keywordsAt(`type B = Partial<‸>\n`, typeKeywords), ["extends", "infer", "keyof", "typeof"])
    const queryAt = (src: string): boolean[] => {
        const { document, cursor } = open(`type Kind = "a"\nconst Config = { hp: 1 }\nfunction f<T>(x: T) {}\n${src}`)
        const labels = completion(analyzer, document, cursor).map(i => i.label)
        return ["Config", "Kind", "const", "hp"].map(name => labels.includes(name))
    }
    check("completion: `typeof` in a type offers values, and no types", [
        queryAt("f<typeof ‸>(1)"), queryAt("f<typeof Con‸>(1)"), queryAt("type A = Partial<typeof ‸>"),
        queryAt("const z: keyof typeof ‸"), queryAt("type A = Partial<‸>"),
    ], [[true, false, false, false], [true, false, false, false], [true, false, false, false], [true, false, false, false], [false, true, false, false]])
    check("completion: the members of what `typeof` names", [
        queryAt("f<typeof Config.‸>(1)"), queryAt("type A = Partial<typeof Config.‸>"),
    ], [[false, false, false, true], [false, false, false, true]])
    check("completion: `extends` after a type parameter's name", keywordsAt(`function f<K ‸>() end\n`), ["extends"])
    check("completion: `as` and `satisfies` after an expression",
        keywordsAt(`const v = { a: 1 } ‸\n`), ["as", "satisfies"])
    check("completion: and nowhere else", [keywordsAt(`const a = 1\n‸\n`), keywordsAt(`function f() {\n    ‸\n}\n`)], [[], []])

    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    check("hover: a rest parameter is the array it collects",
        hoverText(`function f(...numbers: number[]) {\n    print(numb‸ers)\n}\n`)?.includes("numbers: number[]"), true)
    check("hover: a method's name reads as the member it declares",
        hoverText(`class A {\n    public Conn‸ect(n: number) { return n }\n}\n`),
        "(method) Connect: (this: A, n: number) => number")
    // A parameter's span is its name: not the `...` before it, nor the
    // annotation after it.
    {
        const { document, cursor } = open(`function f(a‸: number, ...rest: number[]) { return [a, rest] }\n`)
        const analysis = analyzer.get(document)
        const ranges = (position: Position) => Object.values(rename(analysis, position, "x")?.changes ?? {})[0]
            ?.map(edit => document.getText(edit.range))
        check("rename: a parameter's declaration is its name alone", ranges(cursor), ["a", "a"])
        check("rename: a rest parameter's declaration leaves the dots", ranges({ line: 0, character: 26 }), ["rest", "rest"])
    }
    check("diagnostics: bare `...` is a syntax error that says what to write",
        diagnostics(analyzer.get(open(`function f(...) {}\n`).document)).some(d => d.message.startsWith("tilua has no bare '...'")), true)
    check("diagnostics: a test the type already answers is a warning",
        diagnostics(analyzer.get(open(`function f(a: unknown) {\n    if (a ~= 1) {\n        if (a == 1) { print(a) }\n    }\n}\n`).document))
            .map(d => [d.message, d.severity]),
        [["This comparison is always false: 'Exclude<unknown, 1>' and '1' have no value in common", 2]])
    check("diagnostics: code after a return is dimmed, not an error",
        diagnostics(analyzer.get(open(`function f(): number {\n    return 1\n    print(2)\n    print(3)\n}\n`).document))
            .map(d => [d.message, d.severity, d.tags, d.range.start.line, d.range.end.line]),
        [["Unreachable code detected", 4, [1], 2, 3]])
    const unused = (src: string, uri?: string) => {
        const { document } = open(src)
        return allDiagnostics(analyzer.get(uri ? TextDocument.create(uri, "tilua", 1, src) : document)).filter(d => d.code === "unused")
            .map(d => [d.message, d.severity, d.tags, d.range.start.line, d.range.start.character, d.range.end.character])
    }
    check("diagnostics: a name nothing uses is dimmed", unused("const abc: number = 1\nfunction go(why: string, _: number) {}\ngo(\"\", 1)\n"),
        [["'abc' is declared but never used", 4, [1], 0, 6, 9], ["'why' is declared but never used", 4, [1], 1, 12, 15]])
    check("diagnostics: not in a file with a syntax error, nor a definitions file",
        [unused("const abc = 1\nconst = 2\n"), unused("type T = number\n", "file:///unused/lib.d.tilua")], [[], []])
    {
        // `if (pcall(f))` tests a result object, always truthy: the fix
        // tests its `success`.
        const { document } = open(`function f() {}\nif (pcall(f)) { print(1) }\n`)
        const found = diagnostics(analyzer.get(document))
        const actions = quickFixes(document.uri, found)
        const edits = actions.flatMap(a => a.edit?.changes?.[document.uri] ?? [])
        check("quick fix: a result object tested as it is gets '.success'",
            [actions.map(a => a.title), TextDocument.applyEdits(document, edits)],
            [["Test 'success'"], `function f() {}\nif (pcall(f).success) { print(1) }\n`])
    }
}

// --- hover inside a destructuring pattern --------------------------------
// A shorthand key and the name it declares have the same span, so the cursor
// lands on the key: it used to show nothing at all.
{
    const hoverText = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    const t = `declare t: { RemoteMap: number, other: string, nested: { deep: number } }\n`
    check("hover: a shorthand key is the binding it declares",
        hoverText(`${t}const { Remote‸Map } = t\n`), "const RemoteMap: number")
    check("hover: a renamed key is the property it reads",
        hoverText(`${t}const { Remote‸Map: renamed } = t\n`), "(property) RemoteMap: number")
    check("hover: and the name it is renamed to is the binding",
        hoverText(`${t}const { RemoteMap: ren‸amed } = t\n`), "const renamed: number")
    check("hover: a nested shorthand key",
        hoverText(`${t}const { nested: { de‸ep } } = t\n`), "const deep: number")
    check("hover: a destructured parameter",
        hoverText(`function f({ a‸ }: { a: number }) {}\n`), "(parameter) a: number")
    check("hover: a destructuring assignment target",
        hoverText(`${t}let other = ""\n{ oth‸er } = t\n`), "let other: string")
    check("hover: the rest of a pattern, without what it did not take",
        hoverText(`${t}const { RemoteMap, ...re‸st } = t\n`),
        "const rest: { nested: { deep: number }, other: string }")
}

// --- services and directives ---------------------------------------------
{
    // A document already analyzed, then typed in: a plain word is answered from
    // the scopes alone, with the types of the analysis before the keystroke.
    {
        const before = open(`const total = 1 + 2
function area(w: number): number { return w * 2 }
print(total)
`)
        analyzer.get(before.document)
        const typed = TextDocument.create(before.document.uri, "tilua", 2,
            `const total = 1 + 2
function area(w: number): number { return w * 2 }
const fresh = 3
print(to)
`)
        const items = completion(analyzer, typed, { line: 3, character: 8 })
        const item = (label: string) => items.find(i => i.label === label && !i.additionalTextEdits)
        check("completion from scopes: a name declared before the keystroke keeps its type",
            [item("total")?.detail, item("area")?.detail], ["3", "(w: number) => number"])
        contains("completion from scopes: a name the keystroke declared is offered", items.map(i => i.label), "fresh")
    }
    const serviceEdit = (src: string, label: string) => {
        const { document, cursor } = open(src)
        const item = completion(analyzer, document, cursor).find(i => i.label === label && i.additionalTextEdits)
        return item?.additionalTextEdits?.map(e => [e.range.start.line, e.range.start.character, e.newText])
    }
    check("services: a service declares itself above the code",
        serviceEdit(`print(1)\nPlay‸\n`, "Players"), [[0, 0, `const Players = game:GetService("Players")\n\n`]])
    check("services: after the services already declared",
        serviceEdit(`const RS = game:GetService("ReplicatedStorage")\nprint(RS)\nPlay‸\n`, "Players"),
        [[1, 0, `const Players = game:GetService("Players")\n`]])
    check("services: not once it is declared",
        serviceEdit(`const Players = game:GetService("Players")\nPlay‸\n`, "Players"), undefined)

    const diagnosticsOf = (src: string): string[] => diagnostics(analyzer.get(open(src).document)).map(d => d.message)
    check("directives: ignore, expect-error and nocheck", [
        diagnosticsOf(`--@tilua-ignore\nconst a: number = "x"\n`),
        diagnosticsOf(`--@tilua-expect-error\nconst a: number = 1\n`),
        diagnosticsOf(`--@tilua-nocheck\nconst a: number = "x"\nnope()\n`),
        diagnosticsOf(`--@tilua-nocheck\nconst a = \n`).length,
    ], [[], ["Unused '@tilua-expect-error' directive"], [], 1])
    const severityOf = (src: string): string[] => diagnostics(analyzer.get(open(src).document))
        .map(d => `${d.severity === 2 ? "warning" : "error"}: ${d.message}`)
    check("directives: expect-warning takes a warning, expect-error does not", [
        severityOf(`declare n: number\n--@tilua-expect-warning\nprint(n == "x")\n`),
        severityOf(`declare n: number\n--@tilua-expect-error\nprint(n == "x")\n`),
        severityOf(`--@tilua-expect-warning\nconst a = 1\n`),
        severityOf(`declare n: number\n--@tilua-ignore\nprint(n == "x")\n`),
    ], [
        [],
        ["warning: This comparison is always false: 'number' and '\"x\"' have no value in common", "error: Unused '@tilua-expect-error' directive"],
        ["warning: Unused '@tilua-expect-warning' directive"],
        [],
    ])
    check("undeclared: a name nothing declares, and not an assigned global or a declare", [
        diagnosticsOf(`print(typo, game)
const t = Missing.x
`),
        diagnosticsOf(`counter = 1
print(counter)
declare later: number
print(later)
`),
    ], [["Cannot find name 'typo'", "Cannot find name 'Missing'"], []])
}

// --- modules -----------------------------------------------------------
// Real files in a temp folder, since imports resolve against the file system.
{
    const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { pathToFileURL } = await import("node:url")
    const { importDefinition } = await import("../src/features/imports.js")

    const root = mkdtempSync(join(tmpdir(), "tilua-modules-"))
    mkdirSync(join(root, "shared"))
    writeFileSync(join(root, "shared", "shapes.tilua"), [
        "export type Point = { x: number, y: number }",
        "export const ORIGIN: Point = { x: 0, y: 0 }",
        "export function distance(a: Point, b: Point): number {",
        "    return a.x - b.x",
        "}",
        "export default ORIGIN",
        "",
        "",
        "",
    ].join("\n"))

    // Two files exporting the same name, for the auto-import case below. They
    // go in with the other fixtures because the directory listing is cached
    // for a few seconds once anything has asked for it.
    writeFileSync(join(root, "exportsM1.tilua"), "export const m = 1\n")
    writeFileSync(join(root, "exportsM2.tilua"), "export const m = 2\n")

    const modules = new Analyzer({ libs: testLibs })
    const file = (name: string, text: string) => {
        const index = text.indexOf("‸")
        const clean = index < 0 ? text : text.slice(0, index) + text.slice(index + 1)
        writeFileSync(join(root, name), clean)
        const document = TextDocument.create(pathToFileURL(join(root, name)).href, "tilua", 1, clean)
        return { document, cursor: document.positionAt(Math.max(index, 0)) }
    }
    const hoverText = (document: TextDocument, cursor: Position): string | undefined =>
        (hover(modules.get(document), cursor)?.contents as { value: string } | undefined)?.value

    {
        const { document, cursor } = file("main.tilua",
            `import origin, { ORIGIN, distance, Point } from "./shared/shapes"\nconst p: Point = { x: 1, y: 2 }\nprint(dist‸ance(p, ORIGIN), origin)\n`)
        check("modules: an imported function has its real type, not any",
            hoverText(document, cursor)?.includes("=> number"), true)
        check("modules: a valid import has no diagnostics", diagnostics(modules.get(document)).map(d => d.message), [])
    }
    {
        const { document } = file("broken.tilua",
            `import { nope } from "./shared/shapes"\nimport x from "./missing"\nprint(nope, x)\n`)
        const messages = diagnostics(modules.get(document)).map(d => d.message)
        contains("modules: a missing module is reported", messages, "Cannot find module './missing'")
        contains("modules: a missing export is reported", messages, "Module './shared/shapes' has no exported member 'nope'")
    }
    {
        const { document } = file("typed.tilua", `import { ORIGIN } from "./shared/shapes"\nconst wrong: string = ORIGIN\n`)
        check("modules: an import is type-checked", diagnostics(modules.get(document)).length, 1)
    }
    {
        const edits = (name: string, text: string, label: string) => {
            const { document, cursor } = file(name, text)
            const item = completion(modules, document, cursor).find(i => i.label === label && i.additionalTextEdits)
            return item?.additionalTextEdits?.map(e => [e.range.start.line, e.range.start.character, e.newText])
        }
        check("auto-import: another file's export adds its import above the code",
            edits("auto1.tilua", `print(1)\ndist‸\n`, "distance"), [[0, 0, `import { distance } from "./shared/shapes"\n\n`]])
        check("auto-import: after the imports already there",
            edits("auto2.tilua", `import { x } from "./other"\nprint(x)\nORIG‸\n`, "ORIGIN"), [[1, 0, `import { ORIGIN } from "./shared/shapes"\n`]])
        check("auto-import: joins an import of the same file",
            edits("auto3.tilua", `import { ORIGIN } from "./shared/shapes"\nprint(ORIGIN)\ndist‸\n`, "distance"), [[0, 15, ", distance"]])
        check("auto-import: a type in a type position",
            edits("auto4.tilua", `const p: Poi‸ = { x: 1, y: 2 }\n`, "Point"), [[0, 0, `import { Point } from "./shared/shapes"\n\n`]])
        check("auto-import: a value where a type's `typeof` names one", [
            edits("auto8.tilua", `type A = Partial<typeof ORIG‸>\n`, "ORIGIN"),
            edits("auto9.tilua", `type A = typeof Poi‸\n`, "Point"),
        ], [[[0, 0, `import { ORIGIN } from "./shared/shapes"\n\n`]], undefined])
        check("auto-import: not for a name already in scope",
            edits("auto5.tilua", `const distance = 1\ndist‸\n`, "distance"), undefined)

        // A name used but not declared is a global binding like any other, and
        // it is exactly the name you are about to import — so it must not count
        // as already in scope. It did, which left the import unoffered from the
        // moment the name appeared anywhere in the file.
        const used = file("auto7.tilua", `print(m)\nm‸\n`)
        check("auto-import: still offered for a name the file uses but never declares",
            completion(modules, used.document, used.cursor)
                .filter(i => i.label === "m" && i.additionalTextEdits).length, 2)

        // Two files exporting the same name: both are offered, each saying
        // which file it would import from. Offering only one would silently
        // pick a file on the author's behalf.
        const { document, cursor } = file("auto6.tilua", `m‸\n`)
        const offers = completion(modules, document, cursor)
            .filter(i => i.label === "m" && i.additionalTextEdits)
        check("auto-import: every file exporting a name is offered, not just one", [
            offers.length,
            offers.map(i => i.labelDetails?.description).sort(),
            offers.map(i => i.detail).sort(),
        ], [
            2,
            ["./exportsM1", "./exportsM2"],
            [`import { m } from "./exportsM1"`, `import { m } from "./exportsM2"`],
        ])
    }
    {
        const { document, cursor } = file("paths.tilua", `import { ORIGIN } from "./‸"\n`)
        const labels = completion(modules, document, cursor).map(i => i.label)
        contains("modules: path completion lists folders", labels, "shared/")
        contains("modules: path completion lists modules without the extension", labels, "main")
        check("modules: a file is not offered to itself", labels.includes("paths"), false)
    }
    {
        const { document, cursor } = file("nested.tilua", `import { ORIGIN } from "./shared/‸"\n`)
        contains("modules: path completion inside a folder", completion(modules, document, cursor).map(i => i.label), "shapes")
    }
    {
        const { document, cursor } = file("names.tilua", `import { ORIGIN, ‸ } from "./shared/shapes"\n`)
        const labels = completion(modules, document, cursor).map(i => i.label)
        contains("modules: exported values inside the braces", labels, "distance")
        contains("modules: exported types inside the braces", labels, "Point")
        check("modules: names already imported are not offered again", labels.includes("ORIGIN"), false)
    }
    {
        const { document, cursor } = file("jump.tilua", `import { dist‸ance } from "./shared/shapes"\nprint(distance)\n`)
        const location = importDefinition(modules, modules.get(document), cursor)
        check("modules: definition jumps into the other module", location?.uri.endsWith("shapes.tilua"), true)
        check("modules: ...to the exported declaration", location?.range.start, { line: 2, character: 16 })
    }
    {
        const { document, cursor } = file("member.tilua", `import origin from "./shared/shapes"\norigin.‸\n`)
        contains("modules: members of a default import", completion(modules, document, cursor).map(i => i.label), "x")
    }
    {
        const { document, cursor } = file("namespace.tilua", `import * as Shapes from "./shared/shapes"\nShapes.‸\n`)
        const labels = completion(modules, document, cursor).map(i => i.label)
        contains("modules: `import * as` completes the module's exports", labels, "distance")
        contains("modules: including its default", labels, "default")
    }
    {
        const { document, cursor } = file("namespace-type.tilua",
            `import * as Shapes from "./shared/shapes"\nconst p: Shapes.Point = Shapes.ORIGIN\nprint(Sha‸pes.distance(p, p))\n`)
        check("modules: a namespace's exported type and values check", diagnostics(modules.get(document)).map(d => d.message), [])
        check("modules: hovering the namespace", /^```tilua-hover\nShapes: \{[\s\S]*readonly distance/.test(hoverText(document, cursor) ?? ""), true)
    }
    {
        const { document, cursor } = file("type-import.tilua",
            `import type { Point, distance } from "./shared/shapes"\nconst p: Point = { x: 1, y: 2 }\nprint(dist‸ance)\n`)
        check("modules: a type-only import used as a value is an error", diagnostics(modules.get(document)).map(d => d.message),
            ["'distance' is imported with 'import type' and can only be used as a type"])
        check("modules: hovering a type-only import", hoverText(document, { line: 0, character: 22 })?.includes("(type import) distance"), true)
        check("modules: type-only imports are not offered as values",
            completion(modules, document, { line: 2, character: 6 }).map(i => i.label).includes("distance"), false)
        void cursor
    }
    {
        // `import("./module")`: the module's exports, as `import * as` names them.
        const { document, cursor } = file("dynamic.tilua",
            `function late() {\n    const Shapes = import("./shared/shapes")\n    return Shapes.‸\n}\n`)
        const labels = completion(modules, document, cursor).map(i => i.label)
        contains("modules: `import()` completes the module's exports", labels, "distance")
        const jump = file("dynamic-jump.tilua", `const Shapes = import("./shared/sha‸pes")\nprint(Shapes.distance)\n`)
        check("modules: definition on an `import()`'s path opens the module",
            importDefinition(modules, modules.get(jump.document), jump.cursor)?.uri.endsWith("shapes.tilua"), true)
        check("modules: an `import()` is checked like any expression", diagnostics(modules.get(jump.document)).map(d => d.message), [])
        const path = file("dynamic-path.tilua", `const Shapes = import("./shared/‸")\n`)
        contains("modules: path completion inside an `import()`", completion(modules, path.document, path.cursor).map(i => i.label), "shapes")
        const missing = file("dynamic-missing.tilua", `const gone = import("./gone")\n`)
        check("modules: an `import()` of a module that is not there",
            diagnostics(modules.get(missing.document)).map(d => d.message), ["Cannot find module './gone'"])
    }
    {
        const { document } = file("assign-import.tilua", `import { ORIGIN } from "./shared/shapes"\nORIGIN = nil as any\n`)
        check("modules: assigning to an import is an error",
            diagnostics(modules.get(document)).map(d => d.message), ["Cannot assign to 'ORIGIN' — it is an import"])
    }
    {
        // Export lists, a renamed export, and `export *`.
        writeFileSync(join(root, "barrel.tilua"), [
            `export * from "./shared/shapes"`,
            `const five = 5`,
            `type Pair = [number, number]`,
            `export { five, Pair, five as cinq }`,
            "",
        ].join("\n"))
        const { document } = file("fromBarrel.tilua",
            `import { distance, ORIGIN, five, cinq, Pair } from "./barrel"\nconst pair: Pair = [1, 2]\nprint(distance(ORIGIN, ORIGIN), five, pair)\nconst wrong: string = cinq\n`)
        check("modules: export lists and `export *` carry their types",
            diagnostics(modules.get(document)).map(d => d.message), ["Type '5' is not assignable to 'string'"])
        const location = importDefinition(modules, modules.get(document), { line: 0, character: 10 })
        check("modules: definition follows `export *` to the declaring module", location?.uri.endsWith("shapes.tilua"), true)
    }
    {
        const { document } = file("badExports.tilua",
            `export { nothing }\nexport { nope } from "./shared/shapes"\nexport * from "./gone"\n`)
        const messages = diagnostics(modules.get(document)).map(d => d.message)
        contains("modules: exporting a name that does not exist", messages, "Cannot find name 'nothing' to export")
        contains("modules: re-exporting a missing member", messages, "Module './shared/shapes' has no exported member 'nope'")
        contains("modules: re-exporting from a missing module", messages, "Cannot find module './gone'")
    }
    {
        // A module that does not exist yet, and then does.
        const { document } = file("later.tilua", `import { soon } from "./notYet"\nprint(soon)\n`)
        contains("modules: before the module exists",
            diagnostics(modules.get(document)).map(d => d.message), "Cannot find module './notYet'")
        writeFileSync(join(root, "notYet.tilua"), `export const soon = 1\n`)
        check("modules: creating it re-checks the importer", diagnostics(modules.get(document)).map(d => d.message), [])
    }
    {
        const { document, cursor } = file("typeImport.tilua",
            `import { Po‸int } from "./shared/shapes"\nconst p: Point = { x: 1, y: 2 }\n`)
        check("modules: a type-only import hovers as its type",
            hoverText(document, cursor)?.includes("type Point = { x: number, y: number }"), true)
        const typed = file("typePosition.tilua", `import { Point } from "./shared/shapes"\nconst q: Po‸ = { x: 1, y: 2 }\n`)
        contains("modules: an imported type is offered in a type position",
            completion(modules, typed.document, typed.cursor).map(i => i.label), "Point")
    }
    {
        // Editing the imported module invalidates the importer's cached result.
        const { document } = file("watch.tilua", `import { ORIGIN } from "./shared/shapes"\nconst n: { x: number, y: number } = ORIGIN\n`)
        check("modules: before the export changes", diagnostics(modules.get(document)).length, 0)
        writeFileSync(join(root, "shared", "shapes.tilua"), `export const ORIGIN = "moved"\n`)
        check("modules: after it changes, the importer is re-checked", diagnostics(modules.get(document)).length, 1)
    }
}

// --- call arguments --------------------------------------------------
// An argument is checked against its parameter, a generic one against its
// constraint, and a string argument offers what its parameter accepts.
{
    const messagesOf = (src: string): string[] => diagnostics(analyzer.get(open(src).document)).map(d => d.message)

    check("arguments: a string where a number is expected", messagesOf(`task.wait("")\n`),
        ["Argument of type '\"\"' is not assignable to parameter of type 'number | nil'"])
    check("arguments: a literal outside a literal union",
        messagesOf(`declare function pick(kind: "a" | "b"): nil\npick("c")\n`),
        ["Argument of type '\"c\"' is not assignable to parameter of type '\"a\" | \"b\"'"])
    check("arguments: a generic parameter is checked against its constraint",
        messagesOf(`game.GetService(game, "")\n`).some(m => m.startsWith("Argument of type '\"\"' is not assignable to parameter of type '\"")), true)
    check("arguments: the same through a method call",
        messagesOf(`game:GetService("Nope")\n`).length, 1)
    check("arguments: correct calls stay clean",
        messagesOf(`task.wait()\ntask.wait(1)\nprint(game:GetService("Players"), game.GetService(game, "Workspace"))\n`), [])

    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const services = labelsAt(`game.GetService(game, "‸")\n`)
    contains("completion: a string argument offers what its parameter accepts", services, "ReplicatedStorage")
    check("completion: and nothing else — no variables inside quotes", services.includes("print"), false)
    contains("completion: through a method call, mid-word", labelsAt(`game:GetService("Rep‸")\n`), "ReplicatedStorage")
    check("completion: a string with no expected values offers nothing", labelsAt(`print("‸")\n`), [])
}

// --- import cycles -----------------------------------------------------
// A module reached again while its own check is still going on reads as its
// declarations say: no side of a cycle is `any`, and none needs a second pass.
{
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { dirname, join } = await import("node:path")
    const { pathToFileURL } = await import("node:url")

    const root = mkdtempSync(join(tmpdir(), "tilua-cycles-"))
    const files: Record<string, string> = {
        "values/a.tilua": `import { fromB } from "./b"\nexport function fromA(): number {\n    return 1\n}\nconst wrongA: number = fromB()\nprint(wrongA)\n`,
        "values/b.tilua": `import { fromA } from "./a"\nexport function fromB(): string {\n    return "b"\n}\nconst wrongB: string = fromA()\nprint(wrongB)\n`,
        "types/a.tilua": `import { B } from "./b"\nexport type A = { name: string, b: B | nil }\nconst wrongA: A = { name: 1, b: nil }\nprint(wrongA)\n`,
        "types/b.tilua": `import { A } from "./a"\nexport type B = { count: number, a: A | nil }\nconst wrongB: B = { count: "x", a: nil }\nprint(wrongB)\n`,
        "star/a.tilua": `export * from "./b"\nexport const ONE = 1\n`,
        "star/b.tilua": `export * from "./a"\nexport const TWO = 2\n`,
        "star/main.tilua": `import { ONE, TWO } from "./a"\nconst bad1: string = ONE\nconst bad2: string = TWO\nprint(bad1, bad2)\n`,
        // What the first pass alone got wrong: exports of the far side inferred
        // from the near side.
        "back/a.tilua": `import { useA, AliasOfA, takesA } from "./b"\nexport function fromA(): number {\n    return 1\n}\nexport type A = { name: string }\nconst viaValue: string = useA\nconst viaAlias: AliasOfA = { name: 1 }\nconst viaFunction: string = takesA({ name: "x" })\nprint(viaValue, viaAlias, viaFunction)\n`,
        "back/b.tilua": `import { fromA, A } from "./a"\nexport const useA = fromA()\nexport type AliasOfA = A\nexport function takesA(a: A): number {\n    return 1\n}\n`,
        // `seed` goes round to `echo`, and `echo` round again to `viaB`: back through
        // the import of a twice, so one pass after the first is not enough.
        "chain/a.tilua": `import { fromC, viaB } from "./c"
export const seed = 1
export const echo = fromC
const wrong: string = viaB
print(wrong)
`,
        "chain/b.tilua": `import { seed, echo } from "./a"
export const back = seed
export const fromB = echo
`,
        "chain/c.tilua": `import { back, fromB } from "./b"
export const fromC = back
export const viaB = fromB
`,
        "chain/main.tilua": `import { fromC } from "./c"
print(fromC)
`,
        // A cycle the opened file is not part of: b <-> c.
        "deep/main.tilua": `import { doubled } from "./b"\nconst wrong: string = doubled\nprint(wrong)\n`,
        "deep/b.tilua": `import { derived } from "./c"\nexport const base = 1\nexport const doubled = derived\n`,
        "deep/c.tilua": `import { base } from "./b"\nexport const derived = base\n`,
        // `main` is read part way through by `menu`, which has `main` name
        // `Keys`: `stats` is reached in the middle of `main`'s types, and is
        // not checked there, where `skills` would read `main` half done.
        "nested/main.tilua": [
            `import { Start } from "./menu"`,
            `import { Keys } from "./stats"`,
            `export type State = { [K in Keys]: { kind: K, ok: boolean } }[Keys]`,
            `export const states: { [string]: { kind: "menu" } | State } = {}`,
            `export function get(name: string) {`,
            `    const st = states[name]`,
            `    if (not st or st.kind == "menu") return nil`,
            `    return st.ok`,
            `}`,
            `const wrong: number = states["x"]`,
            `Start()`,
            ``,
        ].join("\n"),
        "nested/menu.tilua": `import { states } from "./main"\nexport function Start() {}\n`,
        "nested/stats.tilua": `import { Configs } from "./controller"\nexport type Keys = keyof typeof Configs\n`,
        "nested/controller.tilua": `import { make } from "./skills"\nexport const Configs = { A: make(), B: make() }\n`,
        "nested/skills.tilua": `import { get } from "./main"\nexport function make() { return get("a") }\n`,
    }
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    const messagesOf = (analyzer: Analyzer, path: string): string[] => diagnostics(analyzer.get(
        TextDocument.create(pathToFileURL(join(root, path)).href, "tilua", 1, files[path]))).map(d => d.message)
    const fresh = (): Analyzer => new Analyzer({ libs: testLibs })

    {
        const cycles = fresh()
        check("cycles: values, the first file opened", messagesOf(cycles, "values/a.tilua"), ["Type 'string' is not assignable to 'number'"])
        check("cycles: values, the second", messagesOf(cycles, "values/b.tilua"), ["Type 'number' is not assignable to 'string'"])
    }
    check("cycles: values, opened the other way round", messagesOf(fresh(), "values/b.tilua"), ["Type 'number' is not assignable to 'string'"])
    {
        const cycles = fresh()
        check("cycles: types, one side", messagesOf(cycles, "types/a.tilua").length, 1)
        check("cycles: types, the other", messagesOf(cycles, "types/b.tilua").length, 1)
    }
    check("cycles: `export *` both ways", messagesOf(fresh(), "star/main.tilua"),
        ["Type '1' is not assignable to 'string'", "Type '2' is not assignable to 'string'"])
    check("cycles: an export inferred back from the importing file is not `any`",
        messagesOf(fresh(), "back/a.tilua"),
        [
            "Type 'number' is not assignable to 'string'",
            "Type '{ name: number }' is not assignable to '{ name: string }', 'name' is number, not string",
            "Type 'number' is not assignable to 'string'",
        ])
    // A type that has to cross the cycle's imports more than once to arrive.
    for (const first of ["chain/a.tilua", "chain/b.tilua", "chain/c.tilua", "chain/main.tilua"]) {
        const cycles = fresh()
        messagesOf(cycles, first)
        check(`cycles: what a long cycle infers does not depend on opening ${first} first`,
            messagesOf(cycles, "chain/a.tilua"), ["Type '1' is not assignable to 'string'"])
    }
    check("cycles: a cycle the opened file is not part of", messagesOf(fresh(), "deep/main.tilua"),
        ["Type '1' is not assignable to 'string'"])
    check("cycles: a module an import reaches in the middle of another's types is checked after it",
        messagesOf(fresh(), "nested/main.tilua"),
        [`Type '{ kind: "menu" } | { kind: "A", ok: boolean } | { kind: "B", ok: boolean }' is not assignable to 'number'`])

    rmSync(root, { recursive: true, force: true })
}

// --- editing an imported module ----------------------------------------
// An importer is re-analyzed when what it imports changes, not whenever the
// text of the module does: typing inside a function body leaves it alone.
{
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { dirname, join } = await import("node:path")
    const { pathToFileURL } = await import("node:url")

    const root = mkdtempSync(join(tmpdir(), "tilua-edits-"))
    const initial: Record<string, string> = {
        "lib.tilua": `export function twice(n: number): number {\n    return n * 2\n}\n`
            + `export class Counter {\n    count: number = 0\n}\n`
            + `type Inner = { depth: number }\nexport type Tree = { inner: Inner, children: Tree[] }\n`,
        "user.tilua": `import { twice, Counter, Tree } from "./lib"\nconst n: number = twice(1)\n`
            + `const c = Counter.new()\nconst k: number = c.count\nprint(n, k)\nconst t: Tree = { inner: { depth: 1 }, children: [] }\nprint(t)\n`,
        "cycle/a.tilua": `import { fromB } from "./b"\nexport function fromA(): number {\n    return 1\n}\nprint(fromB())\n`,
        "cycle/b.tilua": `import { fromA } from "./a"\nexport function fromB(): number {\n    return fromA()\n}\n`,
    }
    const open = new Map<string, TextDocument>()
    for (const [path, text] of Object.entries(initial)) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
        const uri = pathToFileURL(join(root, path)).href
        open.set(uri, TextDocument.create(uri, "tilua", 1, text))
    }
    const edits = new Analyzer({ libs: testLibs, openDocument: path => open.get(pathToFileURL(path).href) })
    const doc = (path: string): TextDocument => open.get(pathToFileURL(join(root, path)).href)!
    const type = (path: string, from: string, to: string): void => {
        const document = doc(path)
        const text = document.getText()
        if (!text.includes(from)) throw new Error(`${from} not in ${path}`)
        open.set(document.uri, TextDocument.create(document.uri, "tilua", document.version + 1, text.replace(from, to)))
    }
    const sweep = (): void => edits.sweep(() => { for (const document of open.values()) edits.get(document) })
    const messages = (path: string): string[] => diagnostics(edits.get(doc(path))).map(d => d.message)

    sweep()
    check("edits: the importer starts clean", messages("user.tilua"), [])
    const before = edits.get(doc("user.tilua"))
    type("lib.tilua", "return n * 2", "return n * 2 + 0")
    sweep()
    check("edits: a change inside a function body keeps the importer's analysis",
        edits.get(doc("user.tilua")) === before, true)

    type("lib.tilua", "twice(n: number): number", "twice(n: number): string")
    type("lib.tilua", "return n * 2 + 0", "return \"x\"")
    sweep()
    check("edits: a changed signature re-checks the importer", messages("user.tilua"),
        ["Type 'string' is not assignable to 'number'"])

    type("lib.tilua", "count: number = 0", "count: string = \"\"")
    sweep()
    check("edits: a class member's type reaches the importer",
        messages("user.tilua").filter(m => m === "Type 'string' is not assignable to 'number'").length, 2)
    type("lib.tilua", "depth: number", "depth: string")
    sweep()
    check("edits: an alias the export only refers to reaches the importer",
        messages("user.tilua").some(m => m.includes("not assignable")), true)

    // What matters after an edit to a cycle is that it settles, rather than
    // going round again on every sweep because one side keeps seeing new
    // exports from the other.
    type("cycle/a.tilua", "return 1", "return 2")
    sweep()
    const settledA = edits.get(doc("cycle/a.tilua"))
    const settledB = edits.get(doc("cycle/b.tilua"))
    sweep()
    check("edits: a cycle settles after an edit",
        edits.get(doc("cycle/a.tilua")) === settledA && edits.get(doc("cycle/b.tilua")) === settledB, true)
    check("edits: and is still checked", messages("cycle/a.tilua"), [])

    // Nothing changed: a cycle is not redone just because it is asked about,
    // and an edit that keeps a member's exports leaves the other member alone.
    type("cycle/a.tilua", "return 2", "return 3")
    edits.sweep(() => edits.get(doc("cycle/b.tilua")))
    check("edits: a body edit in a cycle keeps the other member's analysis",
        edits.get(doc("cycle/b.tilua")) === settledB, true)
    check("edits: and redoes the member that was edited",
        edits.get(doc("cycle/a.tilua")).source, doc("cycle/a.tilua").getText())

    // A copy completion patched reads the cycle without leaving a mark on it.
    const patched = doc("cycle/a.tilua").getText().replace("fromA(): number", "fromA(): string")
    edits.sweep(() => edits.analyze(doc("cycle/a.tilua").uri, -1, patched))
    check("edits: a speculative copy leaves a cycle as it was", messages("cycle/b.tilua"), [])

    type("cycle/a.tilua", "fromA(): number", "fromA(): string")
    type("cycle/a.tilua", "return 3", "return \"x\"")
    sweep()
    check("edits: an edit that changes a cycle's exports reaches the other member",
        messages("cycle/b.tilua"), ["Type 'string' is not assignable to 'number'"])
    // And it settles too. A member that read the other through the cycle once
    // took that one's closure from before the edit, so it never looked fresh
    // again: every sweep, and every module importing it, analyzed it anew.
    const changedA = edits.get(doc("cycle/a.tilua"))
    const changedB = edits.get(doc("cycle/b.tilua"))
    sweep()
    check("edits: a cycle whose exports changed settles",
        edits.get(doc("cycle/a.tilua")) === changedA && edits.get(doc("cycle/b.tilua")) === changedB, true)
    type("cycle/a.tilua", "fromA(): string", "fromA(): number")
    type("cycle/a.tilua", "return \"x\"", "return 4")
    sweep()
    check("edits: and so does changing it back", messages("cycle/b.tilua"), [])

    rmSync(root, { recursive: true, force: true })
}

// --- an edit to the far end of a long cycle ----------------------------
// `r` imports a chain whose bottom, `s`, imports `r` back, and `s` is read
// by two of the chain. After an edit that changes `r`'s exports, what was
// analyzed must be reused on the next request — a real project's 25-module
// cycle once took a minute a request, every request, after one such edit.
{
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { pathToFileURL } = await import("node:url")

    const root = mkdtempSync(join(tmpdir(), "tilua-long-cycle-"))
    const files: Record<string, string> = {
        "r.tilua": `import { m } from "./m"\nexport const r = { a: 1 }\nprint(m)\n`,
        "m.tilua": `import { s } from "./s"\nimport { n } from "./n"\nexport const m = s + n\n`,
        "n.tilua": `import { s } from "./s"\nexport const n = s\n`,
        "s.tilua": `import type { r } from "./r"\nexport const s = 1\nexport type R = typeof r\n`,
    }
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text)
    const uri = pathToFileURL(join(root, "r.tilua")).href
    let document = TextDocument.create(uri, "tilua", 1, files["r.tilua"])
    const analyzer = new Analyzer({ libs: testLibs, openDocument: path => pathToFileURL(path).href === uri ? document : undefined })
    let analyzed = 0
    const analyzeModule = (analyzer as any).analyzeModule.bind(analyzer)
    ;(analyzer as any).analyzeModule = (...args: unknown[]) => (analyzed++, analyzeModule(...args))
    const request = (): Analysis => analyzer.sweep(() => analyzer.get(document))

    request()
    document = TextDocument.create(uri, "tilua", 2, files["r.tilua"].replace("a: 1", "a: 1, b: 2"))
    const edited = request()
    analyzed = 0
    check("long cycle: an edit that changes the exports settles", request() === edited, true)
    check("long cycle: and the next request analyzes nothing", analyzed, 0)

    rmSync(root, { recursive: true, force: true })
}

// --- projects ----------------------------------------------------------
// Real folders: configs, installed type libraries, aliases and a sourcemap.
{
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { dirname, join } = await import("node:path")
    const { fileURLToPath, pathToFileURL } = await import("node:url")

    const root = mkdtempSync(join(tmpdir(), "tilua-project-"))
    const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    // The type libraries, installed the way a project would have them.
    for (const name of ["roblox"]) {
        const installed = fileURLToPath(new URL(`../node_modules/@tilua-types/${name}/`, import.meta.url))
        for (const file of ["package.json", "index.d.tilua", "declarations.mjs"]) {
            put(`node_modules/@tilua-types/${name}/${file}`, readFileSync(join(installed, file), "utf8"))
        }
    }

    put("game/tilua.config.json", JSON.stringify({ types: ["roblox"], paths: { "@shared/*": ["shared/*"] }, sourceMap: "sourcemap.json" }))
    put("game/shared/util.tilua", "export const VALUE = 1\n")
    put("game/sourcemap.json", JSON.stringify({
        name: "Game", className: "DataModel", children: [
            { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [
                { name: "Remotes", className: "Folder" },
                { name: "Main", className: "ModuleScript", filePaths: ["main.luau"] },
            ] },
        ],
    }))
    put("game/lite/tilua.config.json", JSON.stringify({ types: ["luau"], paths: {} }))
    put("dup/tilua.config.json", "{}")
    put("dup/tilua.config.jsonc", "{}")
    put("missing/tilua.config.json", JSON.stringify({ types: ["nope"], paths: {} }))

    const projects = new Analyzer()
    const openFile = (path: string, text: string): TextDocument => {
        put(path, text)
        return TextDocument.create(pathToFileURL(join(root, path)).href, "tilua", 1, text)
    }

    const main = projects.get(openFile("game/main.tilua", [
        `import { VALUE } from "@shared/util"`,
        `const remotes: Folder = script.Parent.Remotes`,
        `const value: number = VALUE`,
        `const wrong: string = game.ReplicatedStorage.Remotes`,
        "",
    ].join("\n")))
    check("projects: a file takes its folder's config", main.project.config?.path.endsWith(join("game", "tilua.config.json")), true)
    const mainMessages = diagnostics(main).map(d => d.message)
    check("projects: types, a paths alias and the sourcemap all apply — only the deliberate error remains",
        mainMessages.length === 1 && mainMessages[0].endsWith("is not assignable to 'string'"), true)

    // `@tilua-types/*` and a library of the project's own, published under
    // any name; one installed later is picked up without a restart.
    put("wild/tilua.config.json", JSON.stringify({ types: ["@tilua-types/*", "house-types"] }))
    put("node_modules/house-types/index.d.tilua", "declare house: number\n")
    const wildText = "const p: Part = nil as any\nconst h: number = house\nconst f: number = fresh\n"
    const wild = projects.sweep(() => projects.get(openFile("wild/x.tilua", wildText)))
    check("projects: `@tilua-types/*` loads every installed one, and a name outside it is its own package",
        diagnostics(wild).map(d => d.message), ["Cannot find name 'fresh'"])
    put("node_modules/@tilua-types/fresh/index.d.tilua", "declare fresh: number\n")
    const refreshed = projects.sweep(() => projects.get(TextDocument.create(
        pathToFileURL(join(root, "wild/x.tilua")).href, "tilua", 2, wildText)))
    check("projects: a library installed under the pattern later is loaded", diagnostics(refreshed).map(d => d.message), [])

    // Lua's standard library is there with nothing listed, as JavaScript's is
    // in TypeScript; naming its old package loads nothing twice, and `noLib`
    // leaves it out.
    put("std/tilua.config.json", JSON.stringify({ types: [] }))
    const std = projects.get(openFile("std/x.tilua", "const n: number = math.floor(1.5)\nprint(n)\nprnt(n)\n"))
    check("projects: the standard library needs no `types`", diagnostics(std).map(d => d.message), ["Cannot find name 'prnt'"])
    put("std-named/tilua.config.json", JSON.stringify({ types: ["lua"] }))
    const named = projects.get(openFile("std-named/x.tilua", "print(1)\n"))
    check("projects: naming `lua` is not a problem, and nothing is declared twice",
        [named.project.problems.length, diagnostics(named).map(d => d.message)], [0, []])
    put("no-lib/tilua.config.json", JSON.stringify({ noLib: true }))
    const bare = projects.get(openFile("no-lib/x.tilua", "const s: string = string.upper(\"a\")\n"))
    check("projects: `noLib` leaves the standard library out", bare.types.aliases.has("PcallResult"), false)

    // Turned on in the config, and off again while the file stays open.
    const indexed = openFile("checks/x.tilua", "declare xs: number[]\nconst n: number = xs[1]\nprint(n)\n")
    const said = (typechecks: unknown): string[] => {
        put("checks/tilua.config.json", JSON.stringify({ types: [], typechecks }))
        return diagnostics(projects.get(indexed)).map(d => d.message)
    }
    check("projects: `typechecks` are the config's, and follow it as it changes",
        [said({}), said({ noUncheckedIndexedAccess: true }), said({ noUncheckedIndexedAccess: false })],
        [[], ["Type 'number | nil' is not assignable to 'number'"], []])
    // An error where the config says so, dimmed all the same, and said once.
    {
        const file = (name: string, source: string) => openFile(`checks/${name}`, source)
        const code = file("unused.tilua", "const abc = 1\nexport function f(p: number) {\n    return 1\n    print(1)\n}\n")
        const broken = file("broken.tilua", "const abc = 1\nconst = 2\n")
        const definitions = file("defs.d.tilua", "type T = number\n")
        const list = (document: TextDocument) => allDiagnostics(projects.get(document))
            .filter(d => d.code !== "syntax").map(d => [d.message, d.severity, d.tags])
        put("checks/tilua.config.json", JSON.stringify({ types: [], typechecks: { noUnusedLocals: true, noUnusedParameters: true, allowUnreachableCode: false } }))
        check("projects: what nothing uses or runs is an error when `typechecks` say so", list(code), [
            ["Unreachable code detected", 1, [1]], ["'abc' is declared but never used", 1, [1]], ["'p' is declared but never used", 1, [1]],
        ])
        check("projects: but not in a file with a syntax error, nor a definitions file", [list(broken), list(definitions)], [[], []])
        put("checks/tilua.config.json", JSON.stringify({ types: [] }))
        check("projects: and only dimmed when they do not", list(code).map(d => d[1]), [4, 4, 4])
    }

    const lite = projects.get(openFile("game/lite/x.tilua", "print(game)\n"))
    check("projects: a nested config replaces the outer one",
        [lite.project.config?.path.endsWith(join("lite", "tilua.config.json")), lite.types.aliases.has("Part"), lite.types.aliases.has("Partial")],
        [true, false, true])

    const loose = projects.get(TextDocument.create(
        pathToFileURL(join(dirname(root), `tilua-no-config-${Date.now()}`, "x.tilua")).href, "tilua", 1, "print(1)\n"))
    check("projects: a file no config covers has the language and its standard library, and nothing more",
        [loose.project.config, [...loose.types.aliases.keys()].sort().join(" ")],
        [undefined, "Console ConstructorParameters EntriesObject Extract Falsy FromEntries InstanceType Iteration ListEntries ListKeys ListValues MappedList Metatable Mutable NonNullable Omit Parameters Partial PcallResult Pick Readonly Record Required ReturnType Truthy WithMetatable"])

    check("projects: two configs in one folder are reported on both",
        projects.get(openFile("dup/x.tilua", "")).project.problems.length, 2)
    check("projects: a missing type library is reported",
        projects.get(openFile("missing/x.tilua", "")).project.problems.map(problem => problem.message),
        ["Cannot find type library '@tilua-types/nope' or 'nope'. Install it with: npm i -D @tilua-types/nope"])

    // Editing a config re-checks the files under it.
    put("game/lite/tilua.config.json", JSON.stringify({ types: ["roblox"], paths: {}, sourceMap: null }))
    check("projects: editing a config re-checks its files",
        projects.get(openFile("game/lite/x.tilua", "print(game)\n")).types.aliases.has("Part"), true)

    const labelsAt = (path: string, text: string): string[] => {
        const index = text.indexOf("‸")
        const document = openFile(path, text.slice(0, index) + text.slice(index + 1))
        return completion(projects, document, document.positionAt(index)).map(i => i.label)
    }
    contains("projects: a paths alias is offered as an import path",
        labelsAt("game/c1.tilua", `import { VALUE } from "@‸"\n`), "@shared/")
    contains("projects: and what is inside it",
        labelsAt("game/c2.tilua", `import { VALUE } from "@shared/‸"\n`), "util")

    rmSync(root, { recursive: true, force: true })
}

// --- diagnostics -------------------------------------------------------
{
    const { document } = open(`const n: number = "text"\n`)
    const found = diagnostics(analyzer.get(document))
    check("diagnostics: one assignability error", found.length, 1)
    // The analyzer reports on the whole declaration, not the initializer.
    check("diagnostics: on the declaration", found[0]?.range,
        { start: { line: 0, character: 0 }, end: { line: 0, character: 24 } })
}
{
    const { document } = open(`const x = \nprint(`)
    const found = diagnostics(analyzer.get(document))
    check("diagnostics: recovers from syntax errors", found.length > 0, true)
}
{
    const { document } = open(`const x = 1\nx = 2\n`)
    const found = diagnostics(analyzer.get(document))
    check("diagnostics: assigning to a const", found.some(d => d.code === "const-assign"), true)
}

// --- navigation --------------------------------------------------------
{
    const source = `const total = 1\nprint(tot‸al)\nprint(total)\n`
    const { document, cursor } = open(source)
    const analysis = analyzer.get(document)
    check("definition: jumps to the declaration", definition(analysis, cursor)?.range,
        { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } })
    check("references: declaration plus both uses",
        references(analysis, cursor, true).length, 3)
    check("references: uses only", references(analysis, cursor, false).length, 2)
    const edit = rename(analysis, cursor, "sum")
    check("rename: edits every site", Object.values(edit?.changes ?? {})[0]?.length, 3)
    check("rename: rejects an invalid name", rename(analysis, cursor, "1bad"), null)
}

// --- typeof ------------------------------------------------------------
{
    // The names `typeof` answers are offered where one is compared with it:
    // the language's, and the ones the library gives its own values.
    const { document, cursor } = open(`declare v: unknown\nif (typeof v == "‸") { }\n`)
    const names = completion(analyzer, document, cursor).map(i => i.label)
    contains("typeof: the language's names are offered", names, "array")
    contains("typeof: and the library's", names, "Vector3")
    check("typeof: never \"table\"", names.includes("table"), false)
    const table = open(`declare v: unknown\nif (typeof v == "table") { }\n`)
    check("typeof: \"table\" is reported", diagnostics(analyzer.get(table.document)).map(d => d.message),
        [`'typeof' never answers "table": a table is an "array" or an "object"`])
}

// --- hover on a method's name ------------------------------------------
{
    // The name is the method; the call around it is what the method answers.
    const at = (src: string): string | undefined => {
        const { document, cursor } = open(src)
        return (hover(analyzer.get(document), cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    check("hover: a method's name in a `:` call is the method, not its result", [
        codeOf(at(`const list: number[] = []\nlist:pu‸sh(1)\n`)),
        codeOf(at(`const part = Instance.new("Part")\npart:Des‸troy()\n`)),
    ], [
        "push: (self: number[], ...args: number[]) => number",
        "Destroy: (self: Instance) => void",
    ])
}

// --- completion --------------------------------------------------------
{
    const { document, cursor } = open(`const part = Instance.new("Part")\nprint(part.‸)\n`)
    const labels = completion(analyzer, document, cursor).map(i => i.label)
    contains("completion: members after `.`", labels, "Position")
    contains("completion: inherited members too", labels, "Name")
}
{
    const { document, cursor } = open(`const part = Instance.new("Part")\npart:‸\n`)
    const items = completion(analyzer, document, cursor)
    const labels = items.map(i => i.label)
    contains("completion: methods after `:`", labels, "IsA")
    check("completion: `:` offers only methods",
        labels.includes("Position"), false)
}
{
    const { document, cursor } = open(`const part = Instance.new("Part")\nprint(part.Pos‸)\n`)
    const labels = completion(analyzer, document, cursor).map(i => i.label)
    contains("completion: works mid-word", labels, "Position")
}
{
    const { document, cursor } = open(`const localName = 1\nprint(loc‸)\n`)
    const labels = completion(analyzer, document, cursor).map(i => i.label)
    contains("completion: locals in scope", labels, "localName")
    contains("completion: globals from the definitions", labels, "game")
}
{
    const { document, cursor } = open(`type Alias = number\nconst v: Al‸ = 1\n`)
    const labels = completion(analyzer, document, cursor).map(i => i.label)
    contains("completion: aliases in type position", labels, "Alias")
    contains("completion: primitives in type position", labels, "string")
    check("completion: no values in type position", labels.includes("game"), false)
}

// --- signature help ----------------------------------------------------
{
    const { document, cursor } = open(
        `function add(a: number, b: string): number {\n    return a\n}\nadd(1, ‸)\n`,
    )
    const help = signatureHelp(analyzer, document, cursor)
    check("signature help: label", help?.signatures[0]?.label, "(a: number, b: string) => number")
    check("signature help: active parameter", help?.activeParameter, 1)
}
{
    // A call returning several values fills a parameter with each of them:
    // the argument after it lands past all of them.
    const { document, cursor } = open(
        `function m(): ...[number, number, number] { return ...[1, 2, 3] }\n`
        + `function f(a: number, b: number, c: number, s: string) {}\nf(m(), ‸)\n`,
    )
    const help = signatureHelp(analyzer, document, cursor)
    check("signature help: after several values, the parameter they leave",
        help?.signatures[0]?.parameters?.[help.activeParameter ?? 0]?.label, "s: string")
}
{
    // The parameters a call returning several values fills, named in front
    // of it; a call returning one value is left alone.
    const { document } = open(
        `function m(): ...[number, number] { return ...[1, 2] }\n`
        + `function one(): number { return 1 }\n`
        + `function f(a: number, b: number, s: string) {}\nf(m(), "x")\nf(one(), 2, "x")\nprint(m())\n`,
    )
    const hints = inlayHints(analyzer.get(document))
    check("inlay hints: the parameters several values fill",
        hints.map(h => [h.position.line, h.position.character, h.label]), [[3, 2, "a, b:"]])
}
{
    const { document, cursor } = open(`const part = Instance.new("Part")\npart:IsA(‸)\n`)
    const help = signatureHelp(analyzer, document, cursor)
    check("signature help: `:` skips self",
        help ? help.activeParameter === 1 : null, true)
}
{
    // A rest parameter is one of the listed ones, and stays the active one
    // for every argument it takes — not `self`, which `:` already supplied.
    const active = (src: string): unknown => {
        const { document, cursor } = open(src)
        const help = signatureHelp(analyzer, document, cursor)
        return help?.signatures[help.activeSignature ?? 0]?.parameters?.[help.activeParameter ?? 0]?.label
    }
    check("signature help: a rest parameter is the active one", [
        active(`console:log(‸)\n`),
        active(`console:log("a", ‸)\n`),
        active(`declare function f(a: number, ...rest: string[]): nil\nf(1, "a", ‸)\n`),
    ], ["...args: unknown[]", "...args: unknown[]", "...args: string[]"])
}
{
    // An argument of a method call is a value like any other, not a member
    // of the receiver.
    const labelsAt = (src: string): string[] => {
        const { document, cursor } = open(src)
        return completion(analyzer, document, cursor).map(i => i.label)
    }
    const inArgument = labelsAt(`console:log("a", scr‸)\n`)
    contains("completion: names in scope inside a method call's arguments", inArgument, "scriptArgs")
    check("completion: not the receiver's members there", inArgument.includes("hasOwn"), false)
    contains("completion: nor for the object of a member access", labelsAt(`const v = scr‸.Name\n`), "script")
}

// --- records and discriminants -------------------------------------------
{
    const head = [
        `const ReplicatedStorage = game:GetService("ReplicatedStorage")`,
        `const Remotes = {`,
        `    Char: ReplicatedStorage:FindFirstChild("Char") as RemoteEvent,`,
        `    GetSettings: ReplicatedStorage:FindFirstChild("GetSettings") as RemoteFunction,`,
        `}`,
        `function scan() {`,
        `    for (const [RemoteName, Remote] of pairs(Remotes)) {`,
    ].join("\n") + "\n"
    const labelsAt = (src: string): string[] => {
        const opened = open(src)
        return completion(analyzer, opened.document, opened.cursor).map(i => i.label)
    }
    const hoverAt = (src: string): string | undefined => {
        const opened = open(src)
        return (hover(analyzer.get(opened.document), opened.cursor)?.contents as { value: string } | undefined)
            ?.value.replace(/^```tilua-hover\n|\n```$/g, "")
    }
    check("records: a pairs key is the union of the property names",
        hoverAt(head + `        print(Remote‸Name)\n    }\n}\n`), `RemoteName: "Char" | "GetSettings"`)
    check("records: testing the key narrows the value",
        hoverAt(head + `        if (RemoteName == "GetSettings") { print(Rem‸ote) }\n    }\n}\n`), "Remote: RemoteFunction")
    check("records: a compared string offers the keys",
        labelsAt(head + `        if (RemoteName == "‸") {}\n    }\n}\n`), ["Char", "GetSettings"])
    check("records: ...while the line is still being typed",
        labelsAt(head + `        if (RemoteName == "‸\n    }\n}\n`), ["Char", "GetSettings"])
    check("records: an unclosed argument string offers its values too",
        labelsAt(`const P = game:GetService("Play‸\n`).includes("Players"), true)
    check("records: an indexer holds only its value type",
        diagnostics(analyzer.get(open(`const m: { [string]: Vector3 } = { a: game:GetService("ReplicatedStorage"):FindFirstChild("a") }\n`).document))
            .map(d => d.message),
        ["Type '{ a: Instance | nil }' is not assignable to '{ [string]: Vector3 }'"])
}

// --- symbols -----------------------------------------------------------
{
    const { document } = open(
        `type Point = { x: number }\nconst origin = 1\nconst function go(): nil {\n    return nil\n}\n`,
    )
    const names = documentSymbols(analyzer.get(document)).map(s => s.name)
    check("symbols: outline", names, ["Point", "origin", "go"])
}

// --- caching -----------------------------------------------------------
{
    const document = TextDocument.create("file:///cache.tilua", "tilua", 1, "const a = 1\n")
    check("analysis is cached per version", analyzer.get(document) === analyzer.get(document), true)
}

// -----------------------------------------------------------------------
// --- classes -----------------------------------------------------------
{
    const CLASS = [
        "class Animal {",
        "    name: string",
        "    static count = 0",
        "    constructor(name: string) {",
        "        this.name = name",
        "    }",
        "    function speak(): string {",
        "        return this.name",
        "    }",
        "    get label(): string {",
        "        return this.name",
        "    }",
        "}",
        "class Dog extends Animal {",
        "    breed = \"corgi\"",
        "    constructor(name: string) {",
        "        super(name)",
        "    }",
        "    function fetch(): boolean {",
        "        return true",
        "    }",
        "}",
        "const d = Dog.new(\"Rex\")",
        "",
        "",
        "",
    ].join("\n")

    const labels = (source: string): string[] => {
        const opened = open(source)
        return completion(analyzer, opened.document, opened.cursor).filter(i => !i.sortText?.startsWith("~")).map(i => i.label)
    }

    check("completion: an instance offers its members, the inherited ones, and its class",
        labels(`${CLASS}d.‸\n`).sort(), ["ClassObject", "breed", "fetch", "label", "name", "speak"])
    check("completion: `:` offers only what takes the instance",
        labels(`${CLASS}d:‸\n`).sort(), ["fetch", "speak"])
    check("completion: the class table offers its statics, `new` and the class it extends",
        labels(`${CLASS}Dog.‸\n`).sort(), ["ParentClass", "count", "name", "new"])
    contains("completion: `new` offers the classes in scope", labels(`${CLASS}const z = new ‸\n`), "Dog")
    check("completion: `this` is the instance being written", labels([
        "class A {",
        "    x: number",
        "    constructor() {",
        "        this.x = 1",
        "    }",
        "    function m() {",
        "        this.‸",
        "    }",
        "}",
    ].join("\n")).sort(), ["ClassObject", "m", "x"])

    // A class is shown the way it is written, not as a `declare class`.
    {
        const { document, cursor } = open(CLASS.replace("class Dog", "class Do‸g"))
        check("hover: a class reads as it is written",
            (hover(analyzer.get(document), cursor)?.contents as { value: string }).value,
            "```tilua-hover\nclass Dog extends Animal {\n    breed: string\n    fetch: (this: Dog) => boolean\n}\n```")
    }
    {
        const { document, cursor } = open(`${CLASS}const y: An‸imal = d\n`)
        check("hover: naming a class in a type shows the class",
            (hover(analyzer.get(document), cursor)?.contents as { value: string }).value,
            "```tilua-hover\nclass Animal {\n    name: string\n    speak: (this: Animal) => string\n    readonly label: string\n}\n```")
    }

    // The outline lists a class and what is in it.
    {
        const { document } = open(CLASS)
        const symbols = documentSymbols(analyzer.get(document))
        const dog = symbols.find(s => s.name === "Dog")
        check("symbols: a class is an outline entry with its members under it",
            [dog?.kind, dog?.detail, dog?.children?.map(c => c.name)],
            [SymbolKind.Class, "extends Animal", ["breed", "constructor", "fetch"]])
    }

    // Go to definition on a construction lands on the class.
    {
        const { document, cursor } = open(`${CLASS}const q = D‸og.new("a")\n`)
        const target = definition(analyzer.get(document), cursor)
        check("definition: `Dog.new(...)` goes to the class",
            target && (target as { range: { start: { line: number } } }).range.start.line,
            CLASS.split("\n").findIndex(line => line.startsWith("class Dog")))
    }

    {
        const { document } = open(CLASS)
        check("diagnostics: a plain class reports nothing", diagnostics(analyzer.get(document)).map(d => d.message), [])
    }

    // A generic class: the arguments reach hover and completion.
    {
        const BOX = [
            "class Box<T> {",
            "    value: T",
            "    constructor(value: T) {",
            "        this.value = value",
            "    }",
            "    function get(): T {",
            "        return this.value",
            "    }",
            "}",
            "",
            "",
            "",
        ].join("\n")
        const { document, cursor } = open(`${BOX}const n‸ = Box.new("a")\n`)
        check("hover: a generic class is shown at the argument it was made with",
            (hover(analyzer.get(document), cursor)?.contents as { value: string }).value,
            "```tilua-hover\nconst n: Box<string>\n```")
        const got = open(`${BOX}const n = Box.new(1)\nconst g‸ot = n:get()\n`)
        check("hover: a generic class's method answers at that argument",
            (hover(analyzer.get(got.document), got.cursor)?.contents as { value: string }).value,
            "```tilua-hover\nconst got: number\n```")
        const annotated = open(`${BOX}const which: Box<number> = Box.new(1)\nconst wrong: Box<number> = Box.new("a")\n`)
        check("diagnostics: a generic class is not another instantiation of itself",
            diagnostics(analyzer.get(annotated.document)).map(d => d.message),
            ["Type 'Box<string>' is not assignable to 'Box<number>', 'value' is string, not number"])
    }

    // A class written as a value takes the name it is bound to.
    {
        const source = [
            "const Counter = class {",
            "    n = 0",
            "    function bump(): number {",
            "        this.n += 1",
            "        return this.n",
            "    }",
            "}",
            "const c = Counter.new()",
            "",
            "",
            "",
        ].join("\n")
        const { document } = open(source)
        check("diagnostics: a class written as a value reports nothing",
            diagnostics(analyzer.get(document)).map(d => d.message), [])
        const opened = open(source.replace("const c =", "const c‸ ="))
        check("hover: a class written as a value is known by the name it is bound to",
            (hover(analyzer.get(opened.document), opened.cursor)?.contents as { value: string }).value,
            "```tilua-hover\nconst c: Counter\n```")
    }
}

// --- hover, a level at a time ------------------------------------------
{
    /** Every reading of the type under the cursor, shortest first. */
    const levels = (source: string): string[] => {
        const { document, cursor } = open(source)
        const out: string[] = []
        for (let depth = 0; depth < 6; depth++) {
            const answer = hover(analyzer.get(document), cursor, depth)
            if (!answer) break
            out.push((answer.contents as { value: string }).value.replace(/```tilua-hover\n|\n```/g, ""))
            if (!answer.canExpand) break
        }
        return out
    }

    // The example everything else follows: an alias for a primitive is shown
    // as the alias, and opens to what it stands for.
    check("hover: an alias opens to what it stands for",
        levels("type A = number\nconst B‸: A = 1\n"), ["const B: A", "const B: number"])

    // An object keeps its name whether or not it was annotated, so both read
    // the same way and open the same way.
    check("hover: an object alias opens to its members",
        levels("type P = { x: number }\nconst q‸: P = { x: 1 }\n"),
        ["const q: P", "const q: { x: number }"])
    check("hover: an inferred one too",
        levels("type P = { x: number }\ndeclare make: () => P\nconst q‸ = make()\n"),
        ["const q: P", "const q: { x: number }"])

    // One level at a time: the names inside wait their turn.
    check("hover: the names inside open on the next level", levels([
        "type Inner = { n: number }",
        "type Outer = { i: Inner, name: string }",
        `const o‸: Outer = { i: { n: 1 }, name: "a" }`,
        "",
    ].join("\n")), [
        "const o: Outer",
        "const o: { i: Inner, name: string }",
        "const o: { i: { n: number }, name: string }",
    ])

    check("hover: an alias inside an array opens with it",
        levels("type Inner = { n: number }\ndeclare xs: Inner[]\nconst a‸ = xs\n"),
        ["const a: Inner[]", "const a: { n: number }[]"])

    // A class is what it is called, not a shorthand for its shape.
    check("hover: a class stays its name",
        levels("declare class Part { Size: number }\ndeclare p: Part\nconst q‸ = p\n"), ["const q: Part"])

    // A type that names itself stops rather than unrolling.
    check("hover: a type that names itself opens once",
        levels("type Node = { next: Node | nil, n: number }\ndeclare head: Node\nconst h‸ = head\n"),
        ["const h: Node", "const h: { n: number, next: Node | nil }"])

    check("hover: nothing to open is nothing to offer", levels("const n‸ = 1\n"), ["const n: 1"])

    // A branded type is an intersection, and reads as one.
    check("hover: a branded type opens to the brand", levels([
        `type UserId = string & { readonly __brand: "UserId" }`,
        "declare u: UserId",
        "const v‸ = u",
        "",
    ].join("\n")), [
        "const v: UserId",
        `const v: string & { readonly __brand: "UserId" }`,
    ])
}

// --- implicit this / self ------------------------------------------------
// On the `function` of a method there is no `this` to hover or rename; on a
// use of it there is.
{
    const { prepareRename, references } = await import("../src/features/navigation.js")
    const src = (at: "keyword" | "use") => [
        `class Box {`,
        `    n = 0`,
        at === "keyword" ? `    fun‸ction get() { return this.n }` : `    function get() { return th‸is.n }`,
        `}`,
        ``,
    ].join("\n")
    const onKeyword = open(src("keyword"))
    const hovered = hover(analyzer.get(onKeyword.document), onKeyword.cursor)?.contents as { value: string } | undefined
    check("implicit this: the method keyword hovers as no parameter",
        hovered?.value.includes("(parameter) this") ?? false, false)
    const onUse = open(src("use"))
    check("implicit this: a use still hovers",
        ((hover(analyzer.get(onUse.document), onUse.cursor)?.contents as { value: string } | undefined)?.value ?? "")
            .includes("this: Box"), true)
    check("implicit this: cannot be renamed", prepareRename(analyzer.get(onUse.document), onUse.cursor), null)
    check("implicit this: references are the uses alone",
        references(analyzer.get(onUse.document), onUse.cursor, true).map(r => r.range.start.line), [2])
}


// A module library: installed, imported by name, offered and fixed by import.
{
    const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { dirname, join } = await import("node:path")
    const { pathToFileURL } = await import("node:url")
    const root = mkdtempSync(join(tmpdir(), "tilua-library-module-"))
    const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    put("node_modules/@tilua-types/kit/package.json", JSON.stringify({ name: "@tilua-types/kit" }))
    put("node_modules/@tilua-types/kit/index.d.tilua", [
        "export type kit.Box = { n: number }",
        "export declare kit: { make: (n: number) => kit.Box }",
    ].join("\n"))
    put("tilua.config.json", JSON.stringify({ types: [] }))
    const projects = new Analyzer()
    const openFile = (path: string, text: string): TextDocument => {
        put(path, text)
        return TextDocument.create(pathToFileURL(join(root, path)).href, "tilua", 1, text)
    }

    const good = openFile("good.tilua", `import { kit as k } from "kit"\nconst b: k.Box = k.make(1)\nconst n: number = b.n\n`)
    check("library module: imported, renamed, typed", diagnostics(projects.get(good)).map(d => d.message), [])

    const bad = openFile("bad.tilua", `print(1)\nconst b = kit.make(1)\n`)
    const found = diagnostics(projects.get(bad))
    const actions = quickFixes(bad.uri, found)
    const edits = actions.flatMap(a => a.edit?.changes?.[bad.uri] ?? [])
    check("library module: not imported, the fix imports it",
        [found.map(d => d.message), actions.map(a => a.title), TextDocument.applyEdits(bad, edits)],
        [[`Cannot find name 'kit' — import { kit } from "kit"`], [`Import kit from "kit"`],
            `import { kit } from "kit"\n\nprint(1)\nconst b = kit.make(1)\n`])

    const typed = openFile("typed.tilua", `import { kit as k } from "kit"\nconst b: kit.Box = k.make(1)\n`)
    const typedFound = diagnostics(projects.get(typed))
    const typedEdits = quickFixes(typed.uri, typedFound).flatMap(a => a.edit?.changes?.[typed.uri] ?? [])
    check("library module: its type without the import, the fix joins the import there",
        [typedFound.map(d => d.message), TextDocument.applyEdits(typed, typedEdits)],
        [[`Cannot find name 'kit.Box' — import { kit } from "kit"`], `import { kit as k, kit } from "kit"\nconst b: kit.Box = k.make(1)\n`])

    const offered = openFile("offered.tilua", `ki`)
    const items = completion(projects, offered, { line: 0, character: 2 })
    const item = (Array.isArray(items) ? items : items?.items ?? []).find(i => i.label === "kit")
    check("library module: completed with its import", [item?.detail, item?.additionalTextEdits?.[0]?.newText],
        [`import { kit } from "kit"`, `import { kit } from "kit"\n\n`])
}

// --- documentation tags ---------------------------------------------------
{
    const at = <T>(src: string, ask: (document: TextDocument, cursor: Position) => T): T => {
        const { document, cursor } = open(src)
        return ask(document, cursor)
    }
    const hoverText = (src: string): string | undefined => at(src, (d, c) =>
        (hover(analyzer.get(d), c)?.contents as { value: string } | undefined)?.value.replace(/^```tilua-hover\n[^]*?\n```\n*/, ""))
    const items = (src: string) => at(src, (d, c) => completion(analyzer, d, c))
    const labels = (src: string): string[] => items(src).map(i => i.label)
    const ADD = `@desc --Adds two numbers.\n@param a --The first\n@param b --The second\n@returns --The sum\n@deprecated addAll --Too few\nfunction add(a: number, b: number): number { return a + b }\nfunction addAll(a: number, b: number): number { return a + b }\n`
    const ADD_DOCS = "**Deprecated** — use `addAll` instead. Too few\n\nAdds two numbers.\n\n*@param* `a` — The first\n\n*@param* `b` — The second\n\n*@returns* — The sum"

    check("docs hover: a use", hoverText(`${ADD}ad‸d(1, 2)\n`), ADD_DOCS)
    check("docs hover: the declaration", hoverText(ADD.replace("function add(", "function ad‸d(")), ADD_DOCS)
    check("docs hover: a parameter", hoverText(ADD.replace("return a", "return ‸a")), "The first")
    check("docs hover: the name in '@param'", hoverText(ADD.replace("@param a", "@param ‸a")), "The first")
    check("docs hover: nothing on the tag itself", at(ADD.replace("@desc", "@de‸sc"), (d, c) => hover(analyzer.get(d), c)), null)
    check("docs hover: nothing in its text", at(ADD.replace("Adds two", "Adds t‸wo"), (d, c) => hover(analyzer.get(d), c)), null)
    const MEMBERS = `interface P {\n    @desc --How wide.\n    width: number\n    @deprecated width\n    w: number\n    @param to --Where\n    move: (to: number) => nil\n}\ndeclare p: P\n`
    check("docs hover: a member", hoverText(`${MEMBERS}print(p.wi‸dth)\n`), "How wide.")
    check("docs hover: a member's declaration", hoverText(MEMBERS.replace("    width", "    wi‸dth")), "How wide.")
    check("docs hover: a destructured member", hoverText(`${MEMBERS}const { wi‸dth } = p\n`), "How wide.")
    check("docs hover: a key written against the type", hoverText(`${MEMBERS}const q: { @desc --How tall.\nh: number } = { ‸h: 1 }\n`), "How tall.")

    const offered = items(`${ADD}ad‸\n`).find(i => i.label === "add")
    check("docs completion: a name's text, struck through",
        [(offered?.documentation as { value: string } | undefined)?.value, offered?.tags], [ADD_DOCS, [1]])
    const member = items(`${MEMBERS}print(p.‸)\n`)
    check("docs completion: a member's", member.map(i => [i.label, (i.documentation as { value: string } | undefined)?.value, i.tags]).slice(0, 2),
        [["width", "How wide.", undefined], ["w", "**Deprecated** — use `width` instead", [1]]])

    check("docs completion: tags after '@'", labels(`@‸\nfunction f(a: number) {}\n`), ["@desc", "@param", "@returns", "@deprecated", "@native"])
    check("docs completion: tags already there are not offered", labels(`@desc --x\n@re‸\n@returns --y\nfunction f(a: number) {}\n`), ["@param", "@deprecated", "@native"])
    check("docs completion: a member that is no function", labels(`interface P {\n    @‸\n    get w(): number\n}\n`), ["@desc", "@deprecated"])
    check("docs completion: before there is a declaration", labels(`@‸\n`).length, 5)
    check("docs completion: '@' in a long comment is text", labels(`--[[\n@‸\n]]\nfunction f() {}\n`).includes("@desc"), false)

    const PARAMS = `@desc --x\n@param a --y\n@param ‸\nexport function f(a: number, b: string, ...rest: number[]) {}\n`
    check("docs completion: the parameters not described yet", labels(PARAMS), ["b", "rest"])
    check("docs completion: a parameter brings its '--'",
        at(PARAMS, (d, c) => TextDocument.applyEdits(d, [completion(analyzer, d, c)[0].textEdit as never]).split("\n")[2]), "@param b --")
    check("docs completion: but not twice",
        at(`@param ‸ --text\nfunction f(a: number) {}\n`, (d, c) => TextDocument.applyEdits(d, [completion(analyzer, d, c)[0].textEdit as never]).split("\n")[0]), "@param a --text")
    check("docs completion: text over several lines stays", [
        labels(`interface P {\n    @param ‸ --[[\n        Where\n    ]]\n    go: (far: number) => nil\n}\n`),
        labels(`interface P {\n    @param f‸ar --[[\n        Where\n    ]]\n    go: (far: number) => nil\n}\n`),
        labels(`@pa‸ram far --[[\n    Where\n]]\nfunction go(far: number) {}\n`).includes("@param"),
    ], [["far"], ["far"], true])
    const inType = (src: string) => at(src, (d, c) => (hover(analyzer.get(d), c)?.contents as { value: string } | undefined)?.value)
    const FAR = "```tilua-hover\n(parameter) far: number\n```\n\nHow far"
    check("docs hover: a function type's parameter, and its name in '@param'", [
        inType(`declare g: {\n    @param far --How far\n    go: (f‸ar: number) => nil,\n}\n`),
        inType(`declare g: {\n    @param f‸ar --How far\n    go: (far: number) => nil,\n}\n`),
        inType(`interface P {\n    @param far --How far\n    go(f‸ar: number): nil\n}\n`),
        inType(`@param far --How far\ntype F = (f‸ar: number) => nil\n`),
        inType(`@param far --How far\ndeclare function go(f‸ar: number): nil\n`),
        inType(`@param far --How far\nconst go: (f‸ar: number) => nil = (far) => nil\n`),
    ], [FAR, FAR, FAR, FAR, FAR, FAR])
    check("docs hover: not a parameter of the same name further in",
        inType(`@param far --How far\ntype F = (far: (f‸ar: number) => nil) => nil\n`), "```tilua-hover\n(parameter) far: number\n```")
    check("docs completion: an arrow function's parameters",labels(`@param ‸\nconst f = (x: number, y: number) => x + y\n`), ["x", "y"])
    check("docs completion: a method's, without 'this'", labels(`class C {\n    @param ‸\n    function go(far: number) {}\n}\n`), ["far"])
    check("docs completion: an interface member's", labels(`interface P {\n    @param ‸\n    go: (far: number) => nil\n}\n`), ["far"])
    check("docs completion: read from the type where none is written",
        labels(`type H = (who: string, what: number) => nil\n@param who --x\n@param ‸\nconst h: H = (a, b) => {}\n`), ["what"])
    check("docs completion: an overload's own", labels(`function f(a: number): number\n@param ‸\nfunction f(b: string): string\nfunction f(c: any): any { return c }\n`), ["b"])
    const instead = labels(`@deprecated ‸\nfunction f() {}\nfunction g() {}\n`)
    check("docs completion: what to use instead", [instead.includes("g"), instead.includes("return")], [true, false])
    check("docs completion: a member's replacement is one beside it",
        labels(`class C {\n    @deprecated ‸\n    a: number = 1\n    b: number = 2\n}\n`).slice(0, 1), ["b"])

    const help = at(`${ADD}add(1, ‸)\n`, (d, c) => signatureHelp(analyzer, d, c))
    check("docs signature help: the function's text and each parameter's", [
        (help?.signatures[0].documentation as { value: string })?.value,
        help?.signatures[0].parameters?.map(p => (p.documentation as { value: string })?.value), help?.activeParameter,
    ], ["**Deprecated** — use `addAll` instead. Too few\n\nAdds two numbers.\n\n*@returns* — The sum", ["The first", "The second"], 1])
    const rest = at(`@param all --Every one\nfunction f(a: number, ...all: number[]) {}\nf(1, ‸)\n`, (d, c) => signatureHelp(analyzer, d, c))
    check("docs signature help: a rest parameter", rest?.signatures[0].parameters?.map(p => (p.documentation as { value: string })?.value), [undefined, "Every one"])
    const method = at(`${MEMBERS}p.move(‸)\n`, (d, c) => signatureHelp(analyzer, d, c))
    check("docs signature help: a member", (method?.signatures[0].parameters?.[0].documentation as { value: string })?.value, "Where")

    const renamed = (src: string, name: string): string => at(src, (d, c) =>
        TextDocument.applyEdits(d, rename(analyzer.get(d), c, name)?.changes?.[d.uri] ?? []))
    check("docs rename: a parameter takes its '@param' along", renamed(`@param a --x\nfunction f(a‸: number) { return a }\n`, "z"),
        `@param z --x\nfunction f(z: number) { return z }\n`)
    check("docs rename: from the tag", renamed(`@param ‸a --x\nfunction f(a: number) { return a }\n`, "z"),
        `@param z --x\nfunction f(z: number) { return z }\n`)
    check("docs rename: a replacement", renamed(`@deprecated g\nfunction f() {}\nfunction g‸() {}\n`, "h"),
        `@deprecated h\nfunction f() {}\nfunction h() {}\n`)
    check("docs rename: a member's replacement is no variable", renamed(`const b‸ = 1\ninterface P {\n    @deprecated b\n    a: number\n    b: number\n}\n`, "z"),
        `const z = 1\ninterface P {\n    @deprecated b\n    a: number\n    b: number\n}\n`)

    const tokens = at(`@param a --x\n@deprecated task.wait\nfunction f(a: number) {}\n`, (d) => semanticTokens(analyzer.get(d)).data)
    const types: string[] = []
    for (let i = 0; i < 15; i += 5) types.push(semanticTokensLegend.tokenTypes[tokens[i + 3]])
    check("docs tokens: a parameter, a name and its member", types, ["parameter", "variable", "property"])

    const fixes = (src: string) => at(src, d => {
        const found = diagnostics(analyzer.get(d))
        const deprecated = found.filter(x => x.tags?.includes(2))
        return {
            found,
            deprecated,
            actions: quickFixes(d.uri, deprecated.slice(0, 1), () => found).map(a =>
                [a.title, TextDocument.applyEdits(d, a.edit!.changes![d.uri]).split("\n").slice(-3, -1)]),
        }
    })
    const two = fixes(`${ADD}add(1, 2)\nadd(3, 4)\n`)
    check("docs diagnostics: struck through at each use", two.deprecated.map(d => [d.range.start.line, d.severity, d.message]),
        [[7, 2, "'add' is deprecated; use 'addAll' instead"], [8, 2, "'add' is deprecated; use 'addAll' instead"]])
    check("docs quick fix: one, or every one", two.actions, [
        ["Replace with 'addAll'", ["addAll(1, 2)", "add(3, 4)"]],
        ["Replace with 'addAll' everywhere in this file", ["addAll(1, 2)", "addAll(3, 4)"]],
    ])
    check("docs quick fix: a single use has one", fixes(`${ADD}print(1)\nadd(1, 2)\n`).actions.length, 1)
    check("docs quick fix: none of another type",
        fixes(`@deprecated g\nfunction f(a: number) {}\nfunction g(a: string) {}\nf(1)\n`).actions, [])
    check("docs diagnostics: a directive silences it", fixes(`${ADD}--@tilua-expect-warning\nadd(1, 2)\n`).found, [])

    const TYPES = `@desc --A shape.\n@deprecated Form\ntype Shape = { n: number }\ntype Form = { n: number }\n@desc --A box.\nclass Box {}\n`
    const SHAPE_DOCS = "**Deprecated** — use `Form` instead\n\nA shape."
    check("docs hover: a type", [
        hoverText(`${TYPES}let s: Sha‸pe = { n: 1 }\n`), hoverText(TYPES.replace("type Shape", "type Sha‸pe")),
        hoverText(`${TYPES}let b: Bo‸x | nil = nil\n`), hoverText(`${TYPES}const b = Bo‸x.new()\n`),
        hoverText(`${TYPES}function f<Shape>(a: Sha‸pe) {}\n`),
    ], [SHAPE_DOCS, SHAPE_DOCS, "A box.", "A box.", ""])
    check("docs hover: the type a tag names", at(TYPES.replace("Form", "For‸m"), (d, c) => (hover(analyzer.get(d), c)?.contents as { value: string } | undefined)?.value),
        "```tilua-hover\ntype Form = { n: number }\n```")
    const typed = items(`${TYPES}let s: Sha‸\n`).find(i => i.label === "Shape")
    check("docs completion: a type's", [(typed?.documentation as { value: string } | undefined)?.value, typed?.tags], [SHAPE_DOCS, [1]])
    check("docs completion: tags of a type", [labels(`@‸\ntype T = { n: number }\n`), labels(`@‸\nexport class C {}\n`), labels(`@‸\ntype F = (a: number) => nil\n`).slice(0, 3)],
        [["@desc", "@deprecated"], ["@desc", "@deprecated"], ["@desc", "@param", "@returns"]])
    check("docs completion: a function type's parameters", labels(`@param ‸\ntype F = (far: number) => nil\n`), ["far"])
    const forType = labels(`@deprecated ‸\ntype T = number\ntype U = number\nconst v = 1\n`)
    check("docs completion: a type gives way to a type", [forType.includes("U"), forType.includes("v")], [true, false])

    const documentationOf = (src: string, label: string): string | undefined =>
        (items(src).find(i => i.label === label)?.documentation as { value: string } | undefined)?.value
    const begins = (text: string | undefined): string | undefined => text?.slice(0, 20)
    check("docs: the language's own types and methods", [
        hoverText(`type X = Exc‸lude<string | nil, nil>\n`), hoverText(`type X = Part‸ial<{ a: number }>\n`),
        hoverText(`const s = ("a"):tr‸im()\n`), hoverText(`const xs = [1]\nxs:po‸p()\n`), hoverText(`const t = { a: 1 }\nt:ke‸ys()\n`),
        documentationOf(`type X = Excl‸\n`, "Exclude"), documentationOf(`type X = Part‸\n`, "Partial"),
        documentationOf(`const xs = [1]\nxs:‸\n`, "pop"),
    ].map(begins), [
        "`T` without what is ", "`T` with every membe", "A copy without the w", "Takes out the last e", "The table's keys, in",
        "`T` without what is ", "`T` with every membe", "Takes out the last e",
    ])
    const padded = at(`("a"):padStart(3, ‸)\n`, (d, c) => signatureHelp(analyzer, d, c))
    check("docs signature help: a method of the language's", (padded?.signatures[0].parameters?.at(-1)?.documentation as { value: string } | undefined)?.value, "A space when left out")

    const LITERAL = `const t = {\n    @desc --How far.\n    @param to --Where\n    go: (to: number) => to,\n    @deprecated go\n    old: 1,\n}\n`
    check("docs hover: a member of an object literal", [hoverText(`${LITERAL}t.g‸o(1)\n`), hoverText(LITERAL.replace("    go:", "    g‸o:"))],
        ["How far.\n\n*@param* `to` — Where", "How far.\n\n*@param* `to` — Where"])
    check("docs completion: in an object literal", [
        labels("const t = {\n    @‸\n    go: (to: number) => to,\n}\n"), labels("const t = {\n    a: 1,\n    @param ‸\n    go: (to: number) => to,\n}\n"),
        labels("const t = {\n    @deprecated ‸\n    a: 1,\n    b: 2,\n}\n").slice(0, 1),
    ], [["@desc", "@param", "@returns", "@deprecated"], ["to"], ["b"]])
    check("docs rename: a parameter of an object literal's function", renamed("const t = {\n    @param to --x\n    go: (t‸o: number) => to,\n}\n", "z"),
        "const t = {\n    @param z --x\n    go: (z: number) => z,\n}\n")
    check("docs quick fix: a type's other name", fixes(`${TYPES}let s: Shape = { n: 1 }\nprint(s)\n`).actions, [["Replace with 'Form'", ["let s: Form = { n: 1 }", "print(s)"]]])

    const service = items(`@desc --x\nfunction f() {\n    Player‸\n}\n`).find(i => i.label === "Players")
    check("docs: a line added at the top goes above a documented declaration", service?.additionalTextEdits?.[0].range.start.line, 0)
}

// Documentation across files.
{
    const { mkdtempSync, writeFileSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { pathToFileURL } = await import("node:url")
    const root = mkdtempSync(join(tmpdir(), "tilua-docs-"))
    writeFileSync(join(root, "tilua.config.json"), JSON.stringify({ types: [] }))
    writeFileSync(join(root, "m.tilua"), `@desc --Old one\n@deprecated neu\nexport function old(a: number) {}\nexport function neu(a: number) {}\n`)
    writeFileSync(join(root, "t.tilua"), `@deprecated Neu\nexport type Old = { n: number }\nexport type Neu = { n: number }\n`)
    const projects = new Analyzer()
    const openFile = (path: string, text: string): TextDocument => {
        writeFileSync(join(root, path), text)
        return TextDocument.create(pathToFileURL(join(root, path)).href, "tilua", 1, text)
    }
    const main = openFile("main.tilua", `import { old } from "./m"\nold(1)\nold(2)\n`)
    const found = diagnostics(projects.get(main))
    const actions = quickFixes(main.uri, found.slice(0, 1), () => found)
    check("docs modules: the fix imports the replacement, once",
        actions.map(a => TextDocument.applyEdits(main, a.edit!.changes![main.uri])), [
            `import { old, neu } from "./m"\nneu(1)\nold(2)\n`,
            `import { old, neu } from "./m"\nneu(1)\nneu(2)\n`,
        ])
    check("docs modules: hover on the import", (hover(projects.get(main), { line: 0, character: 10 })?.contents as { value: string }).value.endsWith("Old one"), true)
    const brace = openFile("brace.tilua", `import {  } from "./m"\n`)
    check("docs modules: completing an imported name", completion(projects, brace, { line: 0, character: 9 }).map(i => [i.label, i.tags]), [["old", [1]], ["neu", undefined]])
    const types = openFile("types.tilua", `import { Old } from "./t"\nlet o: Old = { n: 1 }\n`)
    const typeFound = diagnostics(projects.get(types))
    check("docs modules: a type's replacement is imported", quickFixes(types.uri, typeFound).map(a => TextDocument.applyEdits(types, a.edit!.changes![types.uri])),
        [`import { Old, Neu } from "./t"\nlet o: Neu = { n: 1 }\n`])
    const wanted = openFile("wanted.tilua", `let o: Ol\n`)
    check("docs modules: a type that imports itself", completion(projects, wanted, { line: 0, character: 9 }).find(i => i.label === "Old")?.tags, [1])
    const auto = openFile("auto.tilua", `ol\n`)
    check("docs modules: completing one that imports itself", completion(projects, auto, { line: 0, character: 2 }).find(i => i.label === "old")?.tags, [1])
}

for (const failure of failures) console.log(`FAIL ${failure}`)
console.log(`\n${passed} passed, ${failures.length} failed`)
process.exit(failures.length ? 1 : 0)
