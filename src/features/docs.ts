/**
 * Documentation tags: `@desc`, `@param`, `@returns` and `@deprecated` above a
 * declaration. What they say is the parser's to know; this finds which of
 * them a place in the file is about, and writes it as the Markdown an editor
 * shows.
 */
import { CompletionItemKind, CompletionItemTag, InsertTextFormat, type Command, type CompletionItem, type MarkupContent, type Position } from "vscode-languageserver"
import type { TextDocument } from "vscode-languageserver-textdocument"
import {
    parseWithRecovery, tokenize, writtenParams,
    type Binding, type Docs, type DocParam, type Documented, type Expression, type FunctionTypeParameter, type Identifier, type ObjectPattern,
    type Program, type Statement, type TypeNode,
} from "@tilua/parser"
import { bindingOfNode, type Analysis, type Analyzer } from "../analysis.js"
import { walk, type Spanned } from "../ast-utils.js"
import { signaturesOf } from "./members.js"

type AnyNode = Spanned & Record<string, unknown>

// ---------------------------------------------------------------- Markdown

export function docsMarkdown(docs: Docs | undefined): string | undefined {
    if (!docs) return undefined
    const parts: string[] = []
    if (docs.deprecated) parts.push(deprecatedText(docs)!)
    if (docs.description) parts.push(docs.description)
    for (const param of docs.params) parts.push(`*@param* \`${param.name.name}\`${param.description && ` — ${param.description}`}`)
    if (docs.returns?.description) parts.push(`*@returns* — ${docs.returns.description}`)
    return parts.length ? parts.join("\n\n") : undefined
}

function deprecatedText({ deprecated }: Docs): string | undefined {
    if (!deprecated) return undefined
    const instead = deprecated.replacement?.map(n => n.name).join(".")
    return `**Deprecated**${instead ? ` — use \`${instead}\` instead` : ""}${deprecated.reason ? `${instead ? ". " : " — "}${deprecated.reason}` : ""}`
}

export function markup(value: string | undefined): MarkupContent | undefined {
    return value ? { kind: "markdown", value } : undefined
}

/** What a completion item says of the documentation of the name it offers. */
export function docItem(docs: Docs | undefined): Pick<CompletionItem, "documentation" | "tags"> {
    const documentation = markup(docsMarkdown(docs))
    return {
        ...(documentation ? { documentation } : {}),
        ...(docs?.deprecated ? { tags: [CompletionItemTag.Deprecated] } : {}),
    }
}

/** A signature's documentation without its parameters', which signature help
 *  shows beside each. */
export function signatureMarkdown(docs: Docs | undefined): string | undefined {
    return docs && docsMarkdown({ ...docs, params: [] })
}

// ---------------------------------------------------------------- lookup

const paramIndexes = new WeakMap<Program, Map<Identifier, DocParam>>()

/** The `@param` of a parameter, as documentation of its own. */
export function paramDocs(analysis: Analysis, binding: Binding): Docs | undefined {
    if (binding.kind !== "param" || !binding.docReferences) return undefined
    let index = paramIndexes.get(analysis.program)
    if (!index) {
        index = new Map()
        walk(analysis.program, node => {
            if (node.type === "DocParam") index!.set((node as unknown as DocParam).name, node as unknown as DocParam)
        })
        paramIndexes.set(analysis.program, index)
    }
    for (const name of binding.docReferences) {
        const param = index.get(name)
        if (param) return docsOfParam(param)
    }
    return undefined
}

interface DescribedParam { param: FunctionTypeParameter; doc: DocParam }

const typeParamIndexes = new WeakMap<Program, Map<Identifier, DescribedParam>>()

/** The parameter of a function type and the `@param` about it, by the name of
 *  either. A type's parameters have no binding to find one another through. */
export function describedTypeParam(analysis: Analysis, name: Identifier): DescribedParam | undefined {
    let index = typeParamIndexes.get(analysis.program)
    if (!index) {
        index = new Map()
        walk(analysis.program, (node, parent) => {
            if (node.type !== "Docs") return
            const docs = node as unknown as Docs
            const owner = docs.params.length ? ownerOf(parent as AnyNode | undefined, docs) : undefined
            if (!owner) return
            let type = owner.type === "FunctionTypeNode" ? owner : annotationOf(owner)
            while (type?.type === "ParenthesizedTypeNode") type = type.typeAnnotation
            if (type?.type !== "FunctionTypeNode") return
            for (const doc of docs.params) {
                const param = type.params.find(p => p.id && p.name === doc.name.name)
                if (!param) continue
                index!.set(param.id!, { param, doc })
                index!.set(doc.name, { param, doc })
            }
        })
        typeParamIndexes.set(analysis.program, index)
    }
    return index.get(name)
}

const docsOfParam = (param: DocParam): Docs =>
    ({ type: "Docs", line: param.line, column: param.column, params: [], description: param.description })

export function bindingDocs(analysis: Analysis, binding: Binding): Docs | undefined {
    return analysis.types.docsOf(binding.id) ?? paramDocs(analysis, binding)
}

export function memberDocs(analysis: Analysis, object: Expression, name: string): Docs | undefined {
    const type = analysis.types.typeOf.get(object)
    return type && analysis.types.propertyOf(type, name)?.docs
}

/** The documentation of what the name at `path[index]` names. */
export function docsAt(analysis: Analysis, path: readonly Spanned[], index: number): Docs | undefined {
    const { types } = analysis
    const node = path[index] as AnyNode
    const parent = path[index - 1] as AnyNode | undefined
    const name = node.name as string
    if (node.type === "TypeReference") {
        const base = node.base as string
        return types.typeDocsOf(node.namespace ? `${node.namespace as string}.${base}` : base)
    }
    if (node.type === "Identifier") {
        switch (parent?.type) {
            case "TypeAliasStatement":
            case "ClassDeclaration":
            case "DeclareClassStatement":
                if (parent.name === node) return types.typeDocsOf(name) ?? parent.docs as Docs | undefined
                break
            case "ImportSpecifier":
            case "ExportSpecifier": {
                const binding = bindingOfNode(analysis, node)
                return binding && bindingDocs(analysis, binding) || types.typeDocsOf(name)
            }
            case "MemberExpression":
                if (parent.property === node) return memberDocs(analysis, parent.object as Expression, name)
                break
            case "MethodCallExpression":
                if (parent.method === node) return memberDocs(analysis, parent.object as Expression, name)
                break
            case "ObjectPatternProperty": {
                const type = types.patternSourceType.get(path[index - 2] as unknown as ObjectPattern)
                return parent.key === node && type ? types.propertyOf(type, name)?.docs : undefined
            }
            case "TableExpression": {
                const field = fieldsOf(parent).find(f => f.key === node || f.name === node)
                if (field?.docs) return field.docs
                const type = types.expectedTypeOf.get(parent as unknown as Expression)
                const docs = type && types.propertyOf(type, name)?.docs
                if (docs) return docs
                break
            }
            case "FunctionSignature":
            case "ClassField":
            case "ClassMethod":
            case "ClassAccessor":
                if (parent.name !== node) break
                return (parent.docs as Docs | undefined)
                    ?? (parent.signatures as { docs?: Docs }[] | undefined)?.find(s => s.docs)?.docs
            case "TableTypeProperty":
                return parent.key === node ? parent.docs as Docs | undefined : undefined
            case "DeclareStatement":
                return parent.id === node ? parent.docs as Docs | undefined : undefined
            case "FunctionTypeParameter":
            case "DocParam": {
                const described = describedTypeParam(analysis, node as unknown as Identifier)
                if (described) return docsOfParam(described.doc)
                break
            }
        }
    } else if (node.type !== "IdentifierPattern" && node.type !== "FunctionParameter" && node.type !== "TypedIdentifier") {
        return undefined
    }
    const binding = bindingOfNode(analysis, node)
    if (binding) return bindingDocs(analysis, binding)
    // `@deprecated Shape`: a type has no binding.
    return parent?.type === "DocDeprecated" ? types.typeDocsOf(name) : undefined
}

interface Field { key?: unknown; name?: unknown; docs?: Docs }

const fieldsOf = (table: AnyNode): Field[] => table.fields as Field[]

/** The line a statement starts on, its documentation included: that has a
 *  span of its own, outside the declaration's. */
export function firstLineOf(statement: Statement): number {
    const declared = (statement.type === "ExportStatement" || statement.type === "ExportDefaultStatement" ? statement.declaration
        : statement.type === "ExportTypeAliasStatement" ? statement.alias : statement) as { docs?: Docs; signatures?: { docs?: Docs }[] }
    const docs = [declared.docs, ...(declared.signatures ?? []).map(s => s.docs)]
    return Math.min(statement.line.start, ...docs.flatMap(d => (d ? [d.line.start] : [])))
}

// ---------------------------------------------------------------- completion

const PLACEHOLDER = "__tiluaDocTag__"
const SUGGEST_AGAIN: Command = { title: "Suggest", command: "editor.action.triggerSuggest" }

/** What can be above a declaration, and what picking it writes. */
const TAGS = [
    { name: "desc", detail: "What this is", insert: "desc --$0" },
    { name: "param", detail: "What a parameter is", insert: "param $0" },
    { name: "returns", detail: "What the function returns", insert: "returns --$0" },
    { name: "deprecated", detail: "Warns where this is used; may name what to use instead", insert: "deprecated" },
    { name: "native", detail: "Luau attribute: compile this function to native code", insert: "native" },
] as const

/** Whether a space just typed at `position` is one a parameter's name goes
 *  after. A space asks for completion everywhere, and only here is it meant. */
export function spaceAsksForParam(document: TextDocument, position: Position): boolean {
    const before = document.getText({ start: { line: position.line, character: 0 }, end: position })
    return /^\s*@param[^\S\n]+$/.test(before)
}

/** `@|` and `@param |` at the start of a line, or `undefined` elsewhere. */
export function docTagCompletion(analyzer: Analyzer, document: TextDocument, position: Position): CompletionItem[] | undefined {
    const lines = document.getText().split("\n")
    const line = (lines[position.line] ?? "").replace(/\r$/, "")
    const match = /^(\s*)@(?:(\w*)|param[^\S\n]+(\w*))$/.exec(line.slice(0, position.character))
    if (!match) return undefined
    const naming = match[3] !== undefined
    const typed = match[3] ?? match[2]
    const after = line.slice(position.character)
    const word = /^\w*/.exec(after)![0]
    const range = {
        start: { line: position.line, character: position.character - typed.length },
        end: { line: position.line, character: position.character + word.length },
    }

    // The tag being typed rarely parses, and may repeat another: a `@param`
    // of a name no function has stands in for it.
    // The text already there stays: a `--[[` may go on past this line.
    const text = after.indexOf("--")
    lines[position.line] = `${match[1]}@param ${PLACEHOLDER} ${text < 0 ? "--" : after.slice(text)}`
    const patched = lines.join("\n")
    if (!isTag(patched)) return undefined
    const target = documentedIn(parseWithRecovery(patched).program)

    if (naming) {
        if (!target) return []
        const documented = new Set(target.docs.params.map(p => p.name.name))
        const rest = after.slice(word.length)
        return paramsOf(analyzer, document, patched, target.node)
            .filter(name => !documented.has(name))
            .map((name, i) => ({
                label: name,
                kind: CompletionItemKind.Variable,
                detail: "parameter",
                sortText: String(i).padStart(3, "0"),
                textEdit: { range, newText: /^\s*--/.test(rest) ? name : `${name} --` },
            }))
    }

    const params = target && writtenParams(target.node)
    return TAGS
        .filter(({ name }) => {
            if (!target) return true
            if (name === "param" || name === "returns" || name === "native") {
                if (params === "none" || (name === "returns" && target.docs.returns)) return false
                return name !== "native" || target.node.type.startsWith("Function")
            }
            return name === "desc" ? target.docs.description === undefined : !target.docs.deprecated
        })
        .map(({ name, detail, insert }, i) => ({
            label: `@${name}`,
            filterText: name,
            kind: CompletionItemKind.Keyword,
            detail,
            sortText: String(i),
            // What follows the word is already there when one is replaced.
            ...(after.slice(word.length).trim()
                ? { textEdit: { range, newText: name } }
                : {
                    textEdit: { range, newText: insert },
                    insertTextFormat: InsertTextFormat.Snippet,
                    ...(name === "param" ? { command: SUGGEST_AGAIN } : {}),
                }),
        }))
}

/** Whether the stand-in was read as a tag: in a string or a long comment it
 *  is text like any other. */
function isTag(source: string): boolean {
    try {
        return tokenize(source).some(t => t.doc && (t as { value?: unknown }).value === PLACEHOLDER)
    } catch {
        return false
    }
}

type Target = Exclude<Documented, { type: "TableTypeIndexer" }>

function documentedIn(program: Program): { node: Target; docs: Docs } | undefined {
    let found: { node: Target; docs: Docs } | undefined
    walk(program, (node, parent) => {
        const docs = node as unknown as Docs
        if (found || docs.type !== "Docs" || !docs.params.some(p => p.name.name === PLACEHOLDER)) return
        const owner = ownerOf(parent as AnyNode | undefined, docs)
        if (owner) found = { node: owner, docs }
    })
    return found
}

/** The node `docs` is of. `walk` steps through nodes with no span of their
 *  own, as an object type's members are, and gives the one around them. */
function ownerOf(around: AnyNode | undefined, docs: Docs): Target | undefined {
    if (!around) return undefined
    if (around.docs === docs) return around as unknown as Target
    const members = around.type === "TableTypeNode" ? around.properties as { docs?: Docs }[]
        : around.type === "TableExpression" ? fieldsOf(around) : []
    return members.find(m => m.docs === docs) as Target | undefined
}

/** The type a declaration is written with. */
function annotationOf(node: Target): TypeNode | undefined {
    switch (node.type) {
        case "ClassField": return node.typeAnnotation
        case "TableTypeProperty":
        case "DeclareStatement": return node.valueType
        case "TypeAliasStatement": return node.definition
        case "VariableDeclaration": return node.name.type === "IdentifierPattern" ? node.name.typeAnnotation : undefined
        default: return undefined
    }
}

/** The parameters `@param` can name, from the types where the declaration
 *  does not write them out: `const f: Handler = ...`. */
function paramsOf(analyzer: Analyzer, document: TextDocument, patched: string, node: Target): string[] {
    const written = writtenParams(node)
    if (written) return written === "none" ? [] : written
    const analysis = analyzer.analyze(document.uri, -1, patched, true)
    const target = documentedIn(analysis.program)?.node
    if (!target) return []
    const annotation = annotationOf(target)
    const binding = target.type === "VariableDeclaration" ? bindingOfNode(analysis, target.name) : undefined
    const value = target.type === "TableFieldNamed" ? target.value : target.type === "TableFieldShorthand" ? target.name : undefined
    const type = value ? analysis.types.typeOf.get(value) : annotation ? analysis.types.typeOfTypeNode.get(annotation as TypeNode)
        : binding && analysis.types.bindingType.get(binding.id)
    const names = signaturesOf(type, analysis.types.aliases)
        .flatMap(s => s.params.flatMap(p => (p.name && p.name !== "self" && p.name !== "this" ? [p.name] : [])))
    return [...new Set(names)]
}

/** Where each node that has members keeps them. */
const MEMBERS_OF: Record<string, string | undefined> = {
    ClassDeclaration: "members", ClassExpression: "members", TableTypeNode: "properties", TableExpression: "fields",
}

/** The members `@deprecated |` on a member can name: those beside it. */
export function siblingItems(path: readonly Spanned[]): CompletionItem[] {
    const at = path.findLastIndex(n => n.type === "Docs")
    const owner = path.slice(0, at).findLast(n => MEMBERS_OF[n.type ?? ""]) as AnyNode | undefined
    if (!owner) return []
    const docs = path[at] as unknown as Docs
    const members = owner[MEMBERS_OF[owner.type!]!] as { name?: string | Identifier; key?: Identifier; docs?: Docs; isStatic?: boolean }[]
    const own = members.find(m => m.docs === docs)
    if (!own) return []
    const nameOf = (m: typeof own): string | undefined => (typeof m.name === "string" ? m.name : (m.name ?? m.key)?.name)
    const names = members.filter(m => m !== own && !m.isStatic === !own.isStatic).flatMap(m => nameOf(m) ?? [])
    return [...new Set(names)].filter(name => name !== nameOf(own))
        .map(name => ({ label: name, kind: CompletionItemKind.Field, sortText: ` ${name}` }))
}
