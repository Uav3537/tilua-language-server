/**
 * Completion.
 *
 * `x.` and `x:` are syntax errors, so the file as typed cannot answer "what
 * are `x`'s members?". The trick every language server of this shape uses:
 * substitute a placeholder identifier at the cursor, analyze *that* text, and
 * read the answer off the AST it produces. The user's document is untouched —
 * only the speculative copy is analyzed, and it is never cached.
 */
import {
    CompletionItemKind, InsertTextFormat,
    type CompletionItem, type Position,
} from "vscode-languageserver"
import type { TextDocument } from "vscode-languageserver-textdocument"
import {
    formatType, isClassType, isUnassignedGlobal, parseWithRecovery, numberType, union,
    type Binding, type Docs, type Expression, type ObjectPattern, type ObjectPatternProperty, type Program, type Type, type TypeNode,
} from "@tilua/parser"
import type { Analysis, Analyzer } from "../analysis.js"
import { pathAt, type Spanned } from "../ast-utils.js"
import { importItems, libraryItems, serviceItems } from "./autoImport.js"
import { bindingDocs, docItem, docTagCompletion, paramDocs, siblingItems } from "./docs.js"
import { importCompletion } from "./imports.js"
import { callSignaturesAt } from "./signatureHelp.js"
import { membersOf, metatableMembersOf, signaturesOf, signatureLabel, type Member } from "./members.js"

const PLACEHOLDER = "__tiluaCompletion__"
const IDENTIFIER_CHAR = /[A-Za-z0-9_]/

export function completion(
    analyzer: Analyzer,
    document: TextDocument,
    position: Position,
): CompletionItem[] {
    // `--@`: the directives a comment can hold.
    const inDirective = directiveCompletion(document, position)
    if (inDirective) return inDirective

    // `@` above a declaration: the documentation tags, and their parameters.
    const inTag = docTagCompletion(analyzer, document, position)
    if (inTag) return inTag

    // A module path or imported name: answered from the other module.
    const inImport = importCompletion(analyzer, document, position)
    if (inImport) return inImport

    // Inside a string argument: the values its parameter accepts.
    const inString = stringCompletion(analyzer, document, position)
    if (inString) return inString

    const source = document.getText()
    const offset = document.offsetAt(position)

    // The word being typed, if any — replaced wholesale so a half-written
    // name cannot break the speculative parse.
    let start = offset
    while (start > 0 && IDENTIFIER_CHAR.test(source[start - 1])) start--
    let end = offset
    while (end < source.length && IDENTIFIER_CHAR.test(source[end])) end++

    const operator = memberOperator(source, start)
    const alreadyCalled = /^\s*\(/.test(source.slice(end))

    // A member access on its own is not a statement — `obj.foo` alone on a
    // line is a syntax error, which is exactly where people type `obj.` — so
    // after `.` the placeholder is also tried as a call, which parses wherever
    // the access would and on a line of its own too. A method name after `:`
    // must be called to parse at all.
    const standIns = operator === ":"
        ? [alreadyCalled ? PLACEHOLDER : `${PLACEHOLDER}()`]
        : operator === "." && !alreadyCalled
            ? [PLACEHOLDER, `${PLACEHOLDER}()`]
            : [PLACEHOLDER]

    // Where the placeholder sits, in the patched document's coordinates —
    // the same line, since the patch never spans one.
    const at: Position = { line: position.line, character: position.character - (offset - start) }

    // Which stand-in lands where is a question for the parser alone; only the
    // one that is used is analyzed. Analyzing a large file is most of what a
    // completion costs, and each stand-in tried used to be one more.
    let firstPatched: string | undefined
    for (const standIn of standIns) {
        const patched = source.slice(0, start) + standIn + source.slice(end)
        if (memberPlaceholder(parseWithRecovery(patched).program, at)) {
            const analysis = analyzer.analyze(document.uri, -1, patched)
            const { parent, path, index } = memberPlaceholder(analysis.program, at)!
            return memberItems(analysis, parent, path.slice(0, index - 1))
        }
        firstPatched ??= patched
    }

    // After `.` or `:` only members make sense. If none could be found, an
    // empty list is honest; the globals are never what was meant there.
    if (operator || firstPatched === undefined) return []

    // Directly in a class body, where a member goes. A half-typed word there
    // is a field with neither type nor value, which does not parse — so the
    // placeholder is tried as a typed field instead.
    const members = classMemberItems(source, start, end, at)
    if (members) return members

    // A plain word wants the names in scope and little else, which the scopes
    // alone say — a fraction of what the types cost, and most completions are
    // exactly this. Anything that reads types (a type position, the keys of
    // a table or a pattern) takes the full analysis below.
    const cheap = analyzer.scopesOnly(document.uri, firstPatched)
    if (cheap) {
        const path = pathAt(cheap.analysis.program, at, true)
        if (!needsTypes(path)) {
            return nameItems(analyzer, cheap.analysis, path, at, source, start, 
                binding => cheap.known.get(binding.name),
                binding => (binding.kind === "param" ? paramDocs(cheap.analysis, binding) : cheap.docs.get(binding.name)))
        }
    }

    const analysis = analyzer.analyze(document.uri, -1, firstPatched)
    const first = { analysis, path: pathAt(analysis.program, at, true) }

    // A key of an object literal written where a type says what belongs in it.
    const keys = objectKeyItems(first.analysis, first.path, source.slice(end))
    if (keys) return keys

    // A key of a destructuring pattern: `const { | } = pcall(f)`.
    const patternKeys = patternKeyItems(first.analysis, first.path)
    if (patternKeys) return patternKeys

    if (replacesType(first.path)) return typeItems(first.analysis)

    // A type position wants type names, not values.
    if (inTypePosition(first.path)) {
        const named = typeItems(first.analysis)
        const primitives: CompletionItem[] = PRIMITIVES.map(name => ({
            label: name,
            kind: CompletionItemKind.Keyword,
            detail: "type",
        }))
        // The type functions the analyzer supplies, which no alias declares.
        const aliases = first.analysis.types.aliases
        const intrinsics: CompletionItem[] = INTRINSIC_TYPES
            .filter(name => !aliases.has(name))
            .map(name => ({
                label: name, kind: CompletionItemKind.Interface, detail: "type", ...docItem(first.analysis.types.typeDocsOf(name)),
            }))
        const keywords: CompletionItem[] = TYPE_KEYWORDS.map(name => ({
            label: name,
            kind: CompletionItemKind.Keyword,
            sortText: `3${name}`,
        }))
        const typeNames = new Set(first.analysis.types.aliases.keys())
        const imported = importItems(analyzer, first.analysis, true, typeNames)
        return [...named, ...primitives, ...intrinsics, ...keywords, ...imported]
    }

    // Names in scope, then what picking an item can bring into scope: another
    // file's export (with its `import`), or a service (with its `GetService`).
    // Only names the file really has. A name used but never declared is a
    // global binding too, and the half-typed word under the cursor is exactly
    // that — counting it as taken is how a name stopped offering the import
    // that would have defined it.
    return nameItems(
        analyzer, first.analysis, first.path, at, source, start,
        binding => first.analysis.types.bindingType.get(binding.id),
        binding => bindingDocs(first.analysis, binding),
    )
}

function typeItems(analysis: Analysis): CompletionItem[] {
    return [...analysis.types.aliases].map(([name, type]) => ({
        label: name,
        kind: isClassType(type) ? CompletionItemKind.Class : CompletionItemKind.Interface,
        detail: isClassType(type) ? "class" : "type",
        ...docItem(analysis.types.typeDocsOf(name)),
    }))
}

/** Is this `@deprecated |` above a type, which gives way to another? */
function replacesType(path: readonly Spanned[]): boolean {
    const at = path.findLastIndex(n => n.type === "Docs")
    const owner = at > 0 ? path[at - 1].type : undefined
    return owner === "TypeAliasStatement" || owner === "DeclareClassStatement"
}

/** Whether what is being completed reads types: a position in a type, or the
 *  key of a table or a destructuring pattern, where the type expected says
 *  which keys. */
function needsTypes(path: readonly Spanned[]): boolean {
    const index = path.findLastIndex(
        n => n.type === "Identifier" && (n as unknown as { name: string }).name === PLACEHOLDER,
    )
    if (index < 0 || inTypePosition(path) || replacesType(path)) return true
    if (path[index - 1]?.type === "DocDeprecated") return false
    return path.slice(Math.max(0, index - 3), index).some(
        n => n.type === "TableExpression" || n.type === "ObjectPattern" || n.type === "ObjectPatternProperty",
    )
}

/** The names a word can be completed to. `typeOf` says what each binding
 *  holds, for its icon and detail. */
function nameItems(
    analyzer: Analyzer,
    analysis: Analysis,
    path: readonly Spanned[],
    at: Position,
    source: string,
    start: number,
    typeOf: (binding: Binding) => Type | undefined,
    docsOf: (binding: Binding) => Docs | undefined,
): CompletionItem[] {
    // `@deprecated |`: something declared, which a keyword is not.
    if (path.some(n => n.type === "DocDeprecated")) {
        const beside = siblingItems(path)
        const names = valueItems(analysis, at, true, typeOf, docsOf).filter(item => item.kind !== CompletionItemKind.Keyword)
        return [...beside, ...names.filter(item => !beside.some(b => b.label === item.label))]
    }
    const taken = new Set<string>()
    for (const binding of analysis.scopes.bindings.values()) {
        if (!isUnassignedGlobal(binding)) taken.add(binding.name)
    }
    // `typeof |` in a type names a value: the same names, and no keyword.
    const query = inTypeQuery(path)
    // The speculative copy is the document with one word swapped, which is
    // all these read — analyzing the document itself as well would double
    // what a keystroke costs.
    return [
        ...valueItems(analysis, at, insideFunction(path), typeOf, docsOf)
            .filter(item => !query || item.kind !== CompletionItemKind.Keyword),
        ...(query ? [] : contextKeywords(source.slice(0, start))),
        ...importItems(analyzer, analysis, false, taken),
        ...libraryItems(analysis, taken),
        ...serviceItems(analysis, taken),
    ]
}

/** The placeholder at `at` as the name of a member — not as an argument of
 *  `obj:m(|)`, nor as the object of `|.x`, which are ordinary values — with
 *  the path down to it; `undefined` when it is not one. */
function memberPlaceholder(program: Program, at: Position): { parent: Spanned; path: Spanned[]; index: number } | undefined {
    const path = pathAt(program, at, true)
    const index = path.findLastIndex(
        n => n.type === "Identifier" && (n as unknown as { name: string }).name === PLACEHOLDER,
    )
    const parent = index > 0 ? path[index - 1] : undefined
    const named = parent?.type === "MemberExpression" ? (parent as unknown as { property: Spanned }).property
        : parent?.type === "MethodCallExpression" ? (parent as unknown as { method: Spanned }).method
        : undefined
    return parent && named === path[index] ? { parent, path, index } : undefined
}

const DIRECTIVES = [
    ["tilua-nocheck", "No scope or type errors or warnings anywhere in this file"],
    ["tilua-ignore", "No errors or warnings on the next line of code"],
    ["tilua-expect-error", "No errors on the next line of code, and an error if it has none"],
    ["tilua-expect-warning", "No warnings on the next line of code, and a warning if it has none"],
] as const

/** After `--@` (or `-- @`) on a line: the directives, or `undefined` when the
 *  cursor is not there. */
function directiveCompletion(document: TextDocument, position: Position): CompletionItem[] | undefined {
    const line = document.getText({ start: { line: position.line, character: 0 }, end: { line: position.line + 1, character: 0 } })
    const match = /--\s*@([\w-]*)$/.exec(line.slice(0, position.character))
    if (!match) return undefined
    const after = /^[\w-]*/.exec(line.slice(position.character))![0]
    const range = {
        start: { line: position.line, character: position.character - match[1].length },
        end: { line: position.line, character: position.character + after.length },
    }
    return DIRECTIVES.map(([name, detail]) => ({
        label: `@${name}`,
        filterText: name,
        kind: CompletionItemKind.Keyword,
        detail,
        textEdit: { range, newText: name },
    }))
}

/** The keywords that start a member, when the cursor is directly in a class
 *  body — not in a method, where ordinary code goes. `undefined` elsewhere. */
function classMemberItems(
    source: string,
    start: number,
    end: number,
    at: Position,
): CompletionItem[] | undefined {
    if (!source.includes("class")) return undefined
    const patched = source.slice(0, start) + `${PLACEHOLDER}: any` + source.slice(end)
    const path = pathAt(parseWithRecovery(patched).program, at, true)
    const index = path.findLastIndex(
        n => n.type === "Identifier" && (n as unknown as { name: string }).name === PLACEHOLDER,
    )
    const field = index > 1 ? path[index - 1] : undefined
    const owner = index > 1 ? path[index - 2] : undefined
    if (field?.type !== "ClassField" || (owner?.type !== "ClassDeclaration" && owner?.type !== "ClassExpression")) {
        return undefined
    }
    // Modifiers already written on this line are not offered again, and a
    // constructor takes none.
    const lineStart = source.lastIndexOf("\n", start - 1) + 1
    const written = new Set(source.slice(lineStart, start).split(/\s+/).filter(Boolean))
    const names = written.size
        ? MEMBER_KEYWORDS.filter(name => name !== "constructor" && !written.has(name))
        : MEMBER_KEYWORDS
    return names.map(name => ({ label: name, kind: CompletionItemKind.Keyword }))
}

const MEMBER_KEYWORDS = [
    "constructor", "function", "get", "set", "static", "public", "private", "protected",
    "readonly", "abstract", "override",
]

/** Completion inside a string literal, or `undefined` when the cursor is not
 *  in one. A string that is a call argument offers the string values its
 *  parameter accepts — `game:GetService("|")` lists the services. Any other
 *  string offers nothing: a variable name is never what goes inside quotes. */
function stringCompletion(
    analyzer: Analyzer,
    document: TextDocument,
    position: Position,
): CompletionItem[] | undefined {
    // Whether the cursor is in a string at all is a question for the parser
    // alone. Most completions are not in one, and the types it would take to
    // answer the rest are only worth working out once one is found.
    let text: string | undefined = document.getText()
    if (!stringAt(parseWithRecovery(text).program, position)) {
        // Mid-typing, the line around the string rarely parses yet —
        // `if name == "` has neither its closing quote nor its `then`. Try the
        // likeliest endings on a copy, and read the string from the first
        // that parses. The endings go after the cursor, so positions hold.
        const repaired = repairedStrings(document, position)
        text = repaired.find(candidate => stringAt(parseWithRecovery(candidate).program, position))
        if (text === undefined) return repaired.length ? [] : undefined
    }
    // A copy, not the document: settling the document's own analysis means
    // settling the cycle it is in, which a string being typed has no use for.
    const analysis = analyzer.analyze(document.uri, -1, text, true)
    const literal = stringAt(analysis.program, position)
    if (!literal) return []

    const expected = analysis.types.expectedTypeOf.get(literal as unknown as Expression)
    const values = [...new Set([
        ...stringLiterals(expected, analysis.types.aliases),
        ...indexKeys(analysis, position, literal),
        // An overloaded call takes the strings any of its overloads names
        // there — `workspace:WaitForChild("|")` lists the children — though
        // the one the string chose so far takes any string.
        ...overloadStrings(analysis, position),
    ])]
    if (!values.length) return []

    // Replace what is between the quotes. A string spanning lines is left to
    // the editor's own filtering.
    const line = literal.line.start - 1
    const range = literal.line.start === literal.line.end
        ? {
            start: { line, character: literal.column.start },
            end: { line, character: literal.column.end - 2 },
        }
        : undefined
    return values.map(value => ({
        label: value,
        kind: CompletionItemKind.Constant,
        ...(range ? { textEdit: { range, newText: value } } : {}),
    }))
}

/** The strings the overloads of the call the cursor is in name for the
 *  argument it is in. */
function overloadStrings(analysis: Analysis, position: Position): string[] {
    const found = callSignaturesAt(analysis, position)
    if (!found || found.signatures.length < 2) return []
    return found.signatures.flatMap(signature => {
        const param = signature.params[found.parameter]
        return param ? stringLiterals(param.type, analysis.types.aliases) : []
    })
}

function stringAt(program: Program, position: Position): Spanned | undefined {
    const path = pathAt(program, position, false)
    return [...path].reverse().find(n => n.type === "StringLiteral" || n.type === "TypeLiteralString")
}

/** A field of an object literal, as far as a key is concerned. */
interface KeyField {
    type: string
    key?: { name?: string; value?: string }
    name?: { name: string }
    value?: { type: string; value?: unknown }
}

/** Inside `{ | }` written against a type — an annotation, `satisfies`, an
 *  argument — the keys that type names, minus the ones already written. */
function objectKeyItems(
    analysis: Analysis,
    path: readonly Spanned[],
    after: string,
): CompletionItem[] | undefined {
    const index = path.findLastIndex(
        n => n.type === "Identifier" && (n as unknown as { name: string }).name === PLACEHOLDER,
    )
    const literal = index > 0 ? (path[index - 1] as unknown as Record<string, unknown>) : undefined
    if (literal?.type !== "TableExpression") return undefined
    const fields = literal.fields as KeyField[]
    // Only where a key is being written: `{ width: | }` is a value.
    const atKey = fields.some(f => f.type === "TableFieldShorthand" && f.name?.name === PLACEHOLDER)
    if (!atKey) return undefined
    // `{ ... } as const satisfies T` records the expectation on the whole
    // `as const`, so read through the wrappers the literal sits in.
    let expected = analysis.types.expectedTypeOf.get(literal as unknown as Expression)
    for (let up = index - 2; expected === undefined && up >= 0; up--) {
        const outer = path[up]
        if (outer.type !== "AsConstExpression" && outer.type !== "ParenthesizedExpression") break
        expected = analysis.types.expectedTypeOf.get(outer as unknown as Expression)
    }
    const aliases = analysis.types.aliases
    const members = keyMembers(expected, aliases, fields)
    if (!members.length) return allowsNoKeys(expected, aliases) ? [] : undefined

    const written = new Set<string>()
    for (const field of fields) {
        if (field.type === "TableFieldNamed") written.add(field.key?.name ?? field.key?.value ?? "")
        else if (field.type === "TableFieldShorthand" && field.name?.name !== PLACEHOLDER) written.add(field.name!.name)
    }
    // `name: ` unless the line already has the colon.
    const colon = /^\s*:/.test(after)
    return members
        .filter(member => !written.has(member.name))
        .map(member => ({
            label: member.name,
            kind: CompletionItemKind.Field,
            detail: `${member.property.optional ? "?" : ""}: ${formatType(member.property.type)}`,
            insertText: colon ? member.name : `${member.name}: `,
            ...docItem(member.property.docs),
        }))
}

/** The keys a literal may still name against `type`. Unlike reading a member,
 *  which only what every arm of a union has allows, a literal is writing one of
 *  the arms: each arm's keys count, `nil` says nothing, and an arm a literal
 *  already written rules out (`K: "a"` against `K: "b"`) is left out. */
function keyMembers(type: Type | undefined, aliases: ReadonlyMap<string, Type>, fields: readonly KeyField[]): Member[] {
    const resolved = type?.kind === "genericRef" ? aliases.get(type.name) ?? type : type
    if (resolved?.kind !== "union") return membersOf(resolved, aliases)
    const arms = resolved.types
        .map(arm => (arm.kind === "genericRef" ? aliases.get(arm.name) ?? arm : arm))
        .filter(arm => !(arm.kind === "primitive" && arm.name === "nil"))
    const open = arms.filter(arm => !contradicted(arm, fields))
    const byName = new Map<string, Member>()
    for (const arm of open.length ? open : arms) {
        for (const member of membersOf(arm, aliases)) {
            const known = byName.get(member.name)
            const property = known ? { ...known.property, type: union([known.property.type, member.property.type]) } : member.property
            byName.set(member.name, { ...member, property })
        }
    }
    return [...byName.values()]
}

/** Has a field already written a literal `arm` does not take at that key? */
function contradicted(arm: Type, fields: readonly KeyField[]): boolean {
    if (arm.kind !== "object") return false
    return fields.some(field => {
        const value = field.type === "TableFieldNamed" ? field.value : undefined
        if (value?.type !== "StringLiteral" && value?.type !== "NumberLiteral" && value?.type !== "BooleanLiteral") return false
        const wanted = arm.properties.get(field.key?.name ?? field.key?.value ?? "")?.type
        const options = wanted?.kind === "union" ? wanted.types : wanted ? [wanted] : []
        return options.length > 0 && options.every(o => o.kind === "literal" && o.value !== value.value)
    })
}

/** A contract of `{}`: any key written would be an excess property, so there
 *  is nothing to offer — least of all the globals, which are shorthand keys. */
function allowsNoKeys(type: Type | undefined, aliases: ReadonlyMap<string, Type>): boolean {
    const resolved = type?.kind === "genericRef" ? aliases.get(type.name) : type
    return resolved?.kind === "object" && !resolved.class && !resolved.indexer && resolved.properties.size === 0
}

/** `const { | } = v`: the members of what the pattern reads, but those it
 *  already takes. Only at a key — `{ a: | }` names a new binding. */
function patternKeyItems(analysis: Analysis, path: readonly Spanned[]): CompletionItem[] | undefined {
    const index = path.findLastIndex(
        n => n.type === "Identifier" && (n as unknown as { name: string }).name === PLACEHOLDER,
    )
    const property = index > 0 ? (path[index - 1] as unknown as ObjectPatternProperty) : undefined
    const pattern = index > 1 ? (path[index - 2] as unknown as ObjectPattern) : undefined
    if (property?.type !== "ObjectPatternProperty" || pattern?.type !== "ObjectPattern") return undefined
    if (property.key !== (path[index] as unknown)) return undefined
    const members = membersOf(analysis.types.patternSourceType.get(pattern), analysis.types.aliases)
    if (!members.length) return undefined

    const written = new Set<string>()
    for (const other of pattern.properties) {
        if (other === property || other.computed) continue
        const key = other.key as { type: string; name?: string; value?: string }
        if (key.type === "Identifier") written.add(key.name!)
        else if (key.type === "StringLiteral") written.add(key.value!)
    }
    return members
        .filter(member => !written.has(member.name))
        .map(member => ({
            label: member.name,
            kind: CompletionItemKind.Field,
            detail: `${member.property.optional ? "?" : ""}: ${formatType(member.property.type)}`,
            ...docItem(member.property.docs),
        }))
}

/** The keys a string can name where it indexes something: `T["|"]` in a type
 *  offers `T`'s property names, and `obj["|"]` those of `obj`'s type. */
function indexKeys(analysis: Analysis, position: Position, literal: Spanned): string[] {
    const path = pathAt(analysis.program, position, false)
    const at = path.indexOf(literal)
    const parent = at > 0 ? (path[at - 1] as unknown as Record<string, unknown>) : undefined
    if (!parent) return []
    let indexed: Type | undefined
    if (parent.type === "IndexedAccessTypeNode" && parent.indexType === literal) {
        indexed = analysis.types.typeOfTypeNode.get(parent.objectType as TypeNode)
    } else if (parent.type === "IndexExpression" && parent.index === literal) {
        indexed = withoutNil(analysis.types.typeOf.get(parent.object as Expression))
    }
    return membersOf(indexed, analysis.types.aliases).map(member => member.name)
}

/** Copies of the document where the string the cursor is in — possibly
 *  unclosed — could parse: its quote closed if need be, and the line finished
 *  as an `if`, a loop or a call would be. Empty when the cursor is not inside
 *  quotes at all. */
function repairedStrings(document: TextDocument, position: Position): string[] {
    const source = document.getText()
    const offset = document.offsetAt(position)
    const lineStart = offset - position.character
    const lineEndIndex = source.indexOf("\n", offset)
    const lineEnd = lineEndIndex < 0 ? source.length : lineEndIndex
    const before = source.slice(lineStart, offset)

    // Which quote, if any, the cursor is inside.
    let quote: string | undefined
    for (let i = 0; i < before.length; i++) {
        const ch = before[i]
        if (quote) {
            if (ch === "\\") i++
            else if (ch === quote) quote = undefined
        } else if (ch === '"' || ch === "'") {
            quote = ch
        }
    }
    if (!quote) return []

    let rest = source.slice(offset, lineEnd).replace(/\r$/, "")
    if (!rest.includes(quote)) rest += quote
    const line = before + rest
    const endings = ["", " then end", " do end", ")", ") then end", "]"]
    return endings.map(ending => source.slice(0, lineStart) + line + ending + source.slice(lineEnd))
}

/** The string literal types a type admits — through unions, aliases and a
 *  type parameter's constraint. */
function stringLiterals(type: Type | undefined, aliases: ReadonlyMap<string, Type>, seen = new Set<Type>()): string[] {
    if (!type || seen.has(type)) return []
    seen.add(type)
    switch (type.kind) {
        case "literal":
            return typeof type.value === "string" ? [type.value] : []
        case "union":
            return [...new Set(type.types.flatMap(t => stringLiterals(t, aliases, seen)))]
        case "genericRef": {
            const alias = aliases.get(type.name)
            return alias ? stringLiterals(alias, aliases, seen) : []
        }
        case "typeParam":
            return stringLiterals(type.constraint, aliases, seen)
        default:
            return []
    }
}

/** The member operator right before the word being typed, if there is one.
 *  `...` is a spread, `..` the Lua join tilua reads as `+`, and `1.` a
 *  number: none of them has members. */
function memberOperator(source: string, wordStart: number): "." | ":" | undefined {
    const ch = source[wordStart - 1]
    if (ch === ":") return source[wordStart - 2] === ":" ? undefined : ":"
    if (ch !== ".") return undefined
    if (source[wordStart - 2] === ".") return undefined
    // A run of digits right before the dot, not part of a longer name.
    let i = wordStart - 2
    while (i >= 0 && /[0-9]/.test(source[i])) i--
    const digits = wordStart - 2 - i
    if (digits > 0 && (i < 0 || !/[A-Za-z_]/.test(source[i]))) return undefined
    return "."
}

function memberItems(analysis: Analysis, access: Spanned, ancestors: readonly Spanned[]): CompletionItem[] {
    const object = (access as unknown as { object: Expression }).object
    // `a?.` reads from `a` when it is not nil, and so, in practice, does `a.`
    // on a `T | nil` a check has not narrowed yet: offer what `T` has.
    const type = withoutNil(analysis.types.typeOf.get(object))
    const colon = access.type === "MethodCallExpression"

    // A `private` member is only offered inside the class that declared it —
    // anywhere else, reaching it is an error.
    const inside = new Set<object>(ancestors.filter(n => n.type === "ClassDeclaration" || n.type === "ClassExpression"))
    // A method the value's metatable gives it too — unless a member of its
    // own has the name, which is what the call would reach. Read with `.`
    // it is a function like any other, its `self` the first parameter:
    // `names.join(names, ", ")`.
    const own = membersOf(type, analysis.types.aliases)
    const inherited = metatableMembersOf(type, analysis.types.metatableMembers)
        .filter(member => !own.some(m => m.name === member.name) && member.isMethod)
    const items = [...own, ...inherited]
        .filter(member => (colon ? member.isMethod : true))
        // A protected one is reachable from the classes extending it too —
        // offered inside any class, which is as close as the editor can say.
        .filter(member => !member.property.private || inside.has(member.property.private.owner)
            || (member.property.private.protected === true && inside.size > 0))
        .map(member => {
            const lent = inherited.includes(member)
            const item = { ...memberItem(member.name, member.property.type, member.property.readonly), ...docItem(member.property.docs) }
            // What every value of the kind answers to comes after what this
            // one holds — as JavaScript lists an object's own keys first.
            return lent && !colon ? { ...item, sortText: `${INHERITED_SORT}${member.name}` } : item
        })
    // `.length` counts a string or a list, as Luau's `#` does.
    if (!colon && isMethodOnly(type) && !own.some(m => m.name === "length")) {
        items.push(memberItem("length", numberType, true))
    }
    return items
}

function withoutNil(type: Type | undefined): Type | undefined {
    if (type?.kind !== "union") return type
    const kept = type.types.filter(t => !(t.kind === "primitive" && t.name === "nil"))
    return kept.length === 1 ? kept[0] : { ...type, types: kept }
}

/** A value whose members are all methods the language gives it — an array or
 *  a string — rather than fields of its own. */
function isMethodOnly(type: Type | undefined): boolean {
    if (!type) return false
    switch (type.kind) {
        case "array":
        case "tuple":
        case "templateLiteral":
            return true
        case "primitive": return type.name === "string"
        case "literal": return typeof type.value === "string"
        case "union": return type.types.length > 0 && type.types.every(isMethodOnly)
        default: return false
    }
}

/** Is the cursor inside a function body? Code there runs after the module
 *  has, so it sees the module's later names — which is why completion offers
 *  them there and not in a statement that runs straight away. */
function insideFunction(path: readonly Spanned[]): boolean {
    return path.some(n => n.type === "FunctionExpression" || n.type === "FunctionDeclaration"
        || n.type === "FunctionDeclarationStatement" || n.type === "FunctionBody")
}

/** Names in scope at `at`. Scope analysis records where each binding is
 *  declared but not the extent of its scope, so this approximates: everything
 *  declared earlier in the file, plus what hoisting makes visible before its
 *  declaration — a function declaration anywhere, and any later name to code
 *  inside a function body — plus the globals, which are visible everywhere.
 *  Over-offering is the right failure: a name the editor lists and the file
 *  rejects is a diagnostic away from being obvious. */
function valueItems(
    analysis: Analysis,
    at: Position,
    inFunction: boolean,
    typeOf: (binding: Binding) => Type | undefined,
    docsOf: (binding: Binding) => Docs | undefined,
): CompletionItem[] {
    const items: CompletionItem[] = []
    const seen = new Set<string>()
    for (const binding of analysis.scopes.bindings.values()) {
        if (binding.name === PLACEHOLDER || seen.has(binding.name)) continue
        // `import type` names are not values.
        if (binding.declaredBy === "type") continue
        const declaration = binding.declarationNode as unknown as Spanned | undefined
        const later = declaration !== undefined && declaration.line.start - 1 > at.line
        // A function declaration is visible to its whole block, and everything
        // a module declares is visible to code that runs later.
        if (later && !inFunction && binding.declaredBy !== "function") continue
        seen.add(binding.name)
        const type = typeOf(binding)
        items.push({
            label: binding.name,
            kind: kindOf(type, binding.kind),
            detail: type ? formatType(type) : undefined,
            ...docItem(docsOf(binding)),
            // Locals before globals, and globals before library names.
            sortText: `${binding.isBuiltin ? 2 : binding.kind === "global" ? 1 : 0}${binding.name}`,
        })
    }
    for (const keyword of KEYWORDS) {
        // `this` inside a method is already a binding.
        if (seen.has(keyword)) continue
        items.push({ label: keyword, kind: CompletionItemKind.Keyword, sortText: `3${keyword}` })
    }
    return items
}

function memberItem(name: string, type: Type, readonly?: boolean): CompletionItem {
    const signatures = signaturesOf(type)
    if (signatures.length) {
        return {
            label: name,
            kind: CompletionItemKind.Method,
            detail: signatureLabel(signatures[0]).label,
            insertText: `${name}($0)`,
            insertTextFormat: InsertTextFormat.Snippet,
        }
    }
    return {
        label: name,
        kind: CompletionItemKind.Field,
        detail: `${readonly ? "readonly " : ""}${formatType(type)}`,
    }
}

function kindOf(type: Type | undefined, bindingKind: string): CompletionItemKind {
    if (type && signaturesOf(type).length) return CompletionItemKind.Function
    if (bindingKind === "param" || bindingKind === "self") return CompletionItemKind.Variable
    return CompletionItemKind.Variable
}

/** Is the cursor inside a type annotation? Every type node's name ends in
 *  `TypeNode`, plus the couple that do not. */
function inTypePosition(path: readonly Spanned[]): boolean {
    return !inTypeQuery(path) && path.some(n =>
        !!n.type && (n.type.endsWith("TypeNode") || n.type === "TypeReference"
            || n.type === "TypeAliasStatement" || n.type === "ExportTypeAliasStatement"
            || n.type === "DeclareClassStatement"),
    )
}

/** Is the cursor on the value a type's `typeof` names? */
function inTypeQuery(path: readonly Spanned[]): boolean {
    return path.some(n => n.type === "TypeofTypeNode")
}

const PRIMITIVES = [
    "any", "unknown", "never", "nil", "void", "boolean", "number", "string", "thread", "buffer", "object",
]

/** The `sortText` prefix of a method the value's metatable lends it, offered
 *  after its own members. */
export const INHERITED_SORT = "~"

const INTRINSIC_TYPES = [
    "Exclude", "NoInfer", "ClassName", "Uppercase", "Lowercase", "Capitalize", "Uncapitalize", "ObjectKeys", "ObjectValues", "ObjectEntries",
]

/** Keywords only a type position can hold. */
const TYPE_KEYWORDS = ["keyof", "typeof", "infer", "extends"]

/** Keywords that only follow something particular: `as` / `satisfies` an
 *  expression, `extends` a type parameter's name. Offered only there, so
 *  ordinary code is not littered with them. */
function contextKeywords(before: string): CompletionItem[] {
    const keyword = (name: string): CompletionItem => ({
        label: name,
        kind: CompletionItemKind.Keyword,
        sortText: `3${name}`,
    })
    // `function f<K |`, `type Box<T |`
    if (/<\s*[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s+$/.test(before)) return [keyword("extends")]
    // Something an expression can end with, on this line: `x |`, `f() |`.
    if (/[)\]}"'`\w][^\S\n]+$/.test(before)) return [keyword("as"), keyword("satisfies")]
    return []
}

/** tilua has no `then` or `end`: blocks are braces. */
const KEYWORDS = [
    "const", "let", "function", "return", "if", "elseif", "else",
    "for", "of", "in", "while", "do", "repeat", "until", "break", "continue",
    "try", "catch", "finally", "throw",
    "type", "declare", "export", "import", "class", "abstract", "this", "super",
    "and", "or", "not", "typeof", "true", "false", "nil",
]
