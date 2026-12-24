# @tilua/language-server

Language server (LSP) for **tilua** — the TypeScript-flavoured language that
compiles to Luau. It is a thin layer over [`@tilua/parser`][parser]: the parser
does the parsing, scope analysis and flow-sensitive type analysis, and this
package answers editor questions from the tables it produces.

[parser]: https://www.npmjs.com/package/@tilua/parser

**On VS Code you do not need this package** — the
[extension][vscode] bundles it. Install it to
wire tilua into any other editor that speaks LSP, or to call the features
directly from a tool of your own.

[vscode]: https://marketplace.visualstudio.com/search?term=tilua

```bash
npm install @tilua/language-server
tilua-language-server --stdio          # or --node-ipc
```

Attach it to the `tilua` language / `.tilua` files. Diagnostics need the
project's type libraries, which the server reads from the
`tilua.config.json` that applies to each file — nothing to configure here.

## What it does

| request | notes |
|---|---|
| `publishDiagnostics` | syntax, scope (redeclare, assign-to-`const`) and type errors, on open and on every keystroke. A name nothing declares is an error ("Cannot find name 'x'") whenever type libraries are loaded. `--@tilua-nocheck`, `--@tilua-ignore` and `--@tilua-expect-error` silence scope and type errors. A use of something `@deprecated` is a warning, struck through. Code that never runs and names nothing uses — variables, parameters, functions, classes, imports, type aliases — are dimmed; start a name with `_` to leave it alone |
| `codeAction` | what a diagnostic says would answer it: the missing import of a library, `Replace with 'addAll'` for a deprecated name whose replacement is of a type that fits — with its import, when it is another file's — and the same everywhere in the file |
| `hover` | the type as tilua writes it — the **narrowed** type at a reference, so a guarded `v` reads `string`, not `string \| nil`. Also every name in a type or definitions file: `declare` names (with their overload count), classes (`declare class Part extends BasePart { ...what it adds }`), alias names, object-type properties, type parameters, `infer` names, and any type annotation, which reads as what it resolves to. Under the type, the documentation: `@desc`, `@param`, `@returns` and `@deprecated` as Markdown |
| `tilua/hover` | the same hover, at a level the editor asks for (`depth`), and whether there is another (`canExpand`). Level 0 is the shortest true reading — names left as names — and each one opens the names standing a step further in: `const b: Shape`, then `{ kind: "circle", size: number }`, then whatever those are named after. A class stays its name, and a type that names itself opens once. LSP has no way to ask for this, so every other editor gets level 0 through `hover` |
| `semanticTokens` | colours from the parser, not from patterns — see [Highlighting](#highlighting) |
| `definition` | the binding's declaration — and from an `import`, the export in the other module |
| `references`, `documentHighlight` | every use of the binding, and each `@param` or `@deprecated` that names it |
| `rename`, `prepareRename` | refuses names that are not identifiers, and builtins from the definitions files |
| `completion` | members after `.` / `:` (never the globals there), names in scope — including what hoisting makes visible before its declaration: a function declaration anywhere in its block, and every name of the module inside a function body — type names in a type position; inside an `import`, module paths and the exported names. Inside an object literal written against a type — an annotation, `satisfies`, an argument — the keys that type names, minus the ones already there. A name another file of the project exports is offered too, and picking it adds `import { name } from "./path"` at the top (or joins the import of that file already there). With the Roblox types, each service is offered, and picking one adds `const Players = game:GetService("Players")` under the imports and the services already declared. After `@` above a declaration or a member, the documentation tags it does not have yet; after `@param`, the parameters of that function not described yet. An item carries its documentation, and a deprecated one is struck through |
| `signatureHelp` | every overload, with the active parameter — `:` calls count `self` for you — with the function's documentation and the `@param` of each |
| `documentSymbol` | functions, type aliases, top-level bindings |

### Modules

An `import` resolves to a file relative to the importer (`./x`, `../x`; the
extension may be left off, and a folder means its `index.tilua`). That module
is analyzed too, and its exports become the importer's types — so imported
values are type-checked, imported types work in annotations, and a missing
module or export is a diagnostic. Open documents are read before disk, so an
import sees unsaved edits, and a cached result is dropped as soon as anything
it imports changes.

### Luau files

A `.luau` or `.lua` document is answered from [`luau-parser`](https://www.npmjs.com/package/luau-parser):
hover, definition, references, rename, completion, signature help, semantic
highlighting, inlay hints, the outline, and errors: those of syntax, of a
`.d.luau` too, and of types. The types of Luau and Roblox are always there, with a `tilua.config.json` or
without one. A type library in its `types` adds those of the `index.d.luau` beside
its `index.d.tilua`, and if it is `luau` or `roblox`, is used in place of the
version that comes with the server.

A type error is an error under `--!strict`, a warning without it, and not shown
under `--!nocheck` or in the `outDir` of a build. Only what is certain is one, so
Luau's own checker can say more; types that are not known are not reported where
no type library has definitions for Luau.

Hover says what a name is, as it does in tilua: `const x: T`, `(parameter) n: T`,
`(property) name: T`, and for a class the members it adds. Its code block is
`luau-hover`, which the VS Code extension has a grammar for; another editor can
colour it as `luau`. A `.d.luau` has hover, go to definition and an outline too.

A use of something deprecated, by a `@deprecated` in its doc comment or by
`@[deprecated]`, is a warning and struck through, with a quick fix to what it
names instead if that is of the same kind. Code after what always leaves its
block, a call that never returns included, is dimmed.

A name or type that nothing uses is dimmed. One that nothing declares is a warning, where
a type library has definitions for Luau; name the globals that a script has
from elsewhere in the `globals` of a `.luaurc`. Quick fixes correct the spelling
of a name or a field, and add the `require` or `GetService` that is missing.

Completion offers the project's modules and Roblox's services, and writes the
`local Shop = require("./Shop")` at the top. A file that requires by instance gets
`require(script.Parent.Shop)`. Where an enum is wanted it offers
`Enum.Material.Wood` and the rest, and in a string the names that fit: classes for
`Instance.new` and `IsA`, services for `GetService`, properties for
`GetPropertyChangedSignal`, types for `typeof(x) ==`. In comments it offers
`--!strict` and the like, and the tags of a doc comment, with the parameters that
have no `@param` yet.

`require` is followed by path (`./x`, `@self/x`, aliases of a `.luaurc`) and by
instance (`script.Parent.x`, `game:GetService("ReplicatedStorage").x`): through
the sourcemap that the config's `sourceMap` names, and without one through the
folders.

The same sourcemap types the instances: `script.Parent.Shop` is a `ModuleScript`,
`script` is the file's own, and completion lists what is in each, in
`WaitForChild("")` too. Go to definition opens the script of one. An instance that
the sourcemap does not have is `unknown`, and no error, but a `require` of one is a
warning that says so. Where the sourcemap has the module and its file is not on
disk, as with what `tilua-sync` builds in memory, hover tells which file it is. The services are in `game`
without a sourcemap as well.

The two languages import each other. In tilua, `import { a, Point } from "./lib"`
finds the values and the `export type`s of a `lib.luau`, and completion offers
them with the import. In Luau, `require("./shop")` of a `shop.tilua` is a table of
what it exports, a default export under `default`.

`require` works in a `.tilua` as well, for a module of either language: it has
the type of what the module returns. It is compiled as written, so its path means
what it does in Luau: in an `init.tilua`, `./x` is beside the folder. It gives
values only; types are for `import`. One that is not found is `unknown`, and is
no error. If both files are there, it is the `.tilua`, which the other one was
compiled from. Where they import each other in a circle, what Luau requires is
`unknown`.

A rename changes every file of the project that has the name, in both languages
and from either: what a module exports, where it is imported, `lib.name` and the
types. References find the same. A rename is refused, and says why, where it
would leave something behind: a tilua file that has a syntax error, a name that
is taken in a file that imports it, or a field of a type from a Luau module that
tilua imports.

## Calling it directly

A feature is `(analysis, position) -> answer`. Nothing in `features/` opens a
connection or knows about documents, so an editor extension — or a lint
script, or a docs generator — can call them without a server:

```ts
import { Analyzer, hover, diagnostics } from "@tilua/language-server"

const analyzer = new Analyzer()               // or { libs: [...] } for your own definitions
const analysis = analyzer.get(document)       // a vscode-languageserver TextDocument
hover(analysis, { line: 3, character: 12 })
diagnostics(analysis)
```

## Not yet

- **One file at a time.** No workspace indexing, so no cross-file
  go-to-definition, `workspace/symbol`, or diagnostics for files you have not
  opened.
- **No formatting** — there is no tilua printer yet (the compiler owns
  emitting Luau, and it emits *Luau*, not tilua).
- No folding ranges.
- Everything `@tilua/parser` does not check is invisible here too: unknown
  properties, writes to `readonly`, generic constraints at call sites,
  metatables.

## How it is put together

```
src/
  server.ts       LSP wiring, and nothing else
  analysis.ts     parse -> scopes -> types, cached per document version
  ast-utils.ts    1-based spans <-> 0-based LSP positions, position -> node
  features/       one file per feature; plain functions, no LSP plumbing
  luau/           the same for Luau files, and the types that cross over
```

### Speculative parsing

`x.` and `add(1, ` are syntax errors — the text you are in the middle of
typing usually is. Completion and signature help therefore analyze a
*repaired copy* of the document: a placeholder identifier at the cursor for
completion, and the shortest of `nil`, `nil)`, `)` that parses for signature
help. The user's document is never touched and the repaired copy is never
cached.

### Globals

The names a file may use undeclared are not hard-coded: they are read out of
the `declare` statements in the definitions passed to `Analyzer`. Adding a
global to a `.d.tilua` is all it takes for the editor to stop calling it
undefined.

### Highlighting

A word's role in tilua depends on where it stands: `extends` is a keyword in a
type and a name elsewhere, `type Foo = ...` declares an alias while `type(x)`
calls a function, `typeof x` in a type is a query while `typeof v` in code is
an operator. A TextMate grammar only sees characters, so it can only guess — and
guessed `extends (` into a function call.

So `semanticTokens` classifies every token from the same lexer and AST the
analyzer uses: declarations, parameters, properties, methods, types, type
parameters, and soft keywords only where the AST did not claim the word as a
name. The grammar in the editor extension keeps just what characters decide
alone — comments, strings, numbers, reserved words — so a file looks right
before the server answers, and never disagrees with it after.

### Saying more

A hover opens with the shortest thing that is true and says more when asked,
as TypeScript's does. The server answers `tilua/hover` at whatever level it is
given; how the editor offers the next one is the editor's business. The VS
Code extension puts a link under the type, because the hover API that would
draw the buttons is still a proposed one.

<!-- compatibility:start -->
## Compatibility

`@tilua/language-server@15.6.1` works with these tilua packages. *Released with* is the
version it was built and tested against.

| Package | Range | Released with | |
| --- | --- | --- | --- |
| `@tilua-types/roblox` | `^14.2.0` | 14.2.0 | dependency |
| `@tilua/luau-interop` | `^1.2.0` | 1.2.0 | dependency |
| `@tilua/parser` | `^15.5.0` | 15.5.0 | dependency |
<!-- compatibility:end -->

## Development

```bash
npm run typecheck
npm test          # features in-process, then the built binary over stdio
npm run build
```

`scripts/test.ts` and `scripts/luau.ts` mark the cursor with `‸` in each fixture (not `|` — that is
the union operator). `scripts/e2e.ts` speaks real LSP to `dist/cli.js`.
