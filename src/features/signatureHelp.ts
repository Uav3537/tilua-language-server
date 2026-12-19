/**
 * Signature help: the parameter list of the call the cursor sits inside.
 *
 * A call being typed is usually not yet a call — `add(1, ` has no argument
 * after the comma and no closing paren, and the parser drops the statement.
 * So, like completion, this analyzes a repaired copy of the text: the fewest
 * characters that make the call parse, tried in order.
 */
import type { Position, SignatureHelp, SignatureInformation } from "vscode-languageserver"
import type { TextDocument } from "vscode-languageserver-textdocument"
import { parseWithRecovery, type Docs, type Expression, type FunctionType, type Identifier, type Program } from "@tilua/parser"
import { bindingOfNode, type Analyzer, type Analysis } from "../analysis.js"
import { containsPosition, pathAt, type Spanned } from "../ast-utils.js"
import { bindingDocs, markup, memberDocs, signatureMarkdown } from "./docs.js"
import { signaturesOf, signatureLabel } from "./members.js"

export interface CallLike extends Spanned {
    type: "CallExpression" | "MethodCallExpression"
    arguments: Expression[]
}

export function signatureHelp(
    analyzer: Analyzer,
    document: TextDocument,
    position: Position,
): SignatureHelp | null {
    const source = document.getText()
    const offset = document.offsetAt(position)
    for (const repair of ["", "nil", "nil)", ")"]) {
        const text = source.slice(0, offset) + repair + source.slice(offset)
        // Only a text with a call at the cursor is worth its types: parsing
        // says so for a fraction of what analyzing would cost. The text as it
        // is written is the document's own analysis, which is kept.
        if (!callAt(parseWithRecovery(text).program, position)) continue
        const analysis = repair ? analyzer.analyze(document.uri, -1, text) : analyzer.get(document)
        const found = helpAt(analysis, position)
        if (found) return found
    }
    return null
}

function callAt(program: Program, position: Position): CallLike | undefined {
    const path = pathAt(program, position, true)
    return [...path].reverse().find(
        n => n.type === "CallExpression" || n.type === "MethodCallExpression",
    ) as CallLike | undefined
}

/** The signatures of the call the cursor is in — every overload — and which
 *  of their parameters the cursor's argument is. */
export function callSignaturesAt(
    analysis: Analysis,
    position: Position,
): { call: CallLike; signatures: FunctionType[]; parameter: number; written: number; selfOffset: number } | undefined {
    const call = callAt(analysis.program, position)
    if (!call) return undefined
    const found = callSignatures(analysis, call)
    if (!found) return undefined
    const { signatures, selfOffset } = found
    const written = placeOf(analysis, call.arguments, activeArgument(call, position))
    return { call, signatures, parameter: written + selfOffset, written, selfOffset }
}

/** Every overload a call may be of, and how many parameters `:` fills before
 *  the written arguments (`self`). */
export function callSignatures(analysis: Analysis, call: CallLike): { signatures: FunctionType[]; selfOffset: number } | undefined {
    const callee = call.type === "CallExpression"
        ? (call as unknown as { callee: Expression }).callee
        : (call as unknown as Expression)
    // For a method call the callee has no node of its own, so read the type of
    // the whole `obj:m` receiver path from the object plus the method name.
    const calleeType = call.type === "CallExpression"
        ? analysis.types.typeOf.get(callee)
        : methodType(analysis, call)

    const signatures = signaturesOf(calleeType, analysis.types.aliases)
    if (!signatures.length) return undefined

    // `:` supplies `self`, so the first written argument is the second param.
    const selfOffset = call.type === "MethodCallExpression" ? 1 : 0
    return { signatures, selfOffset }
}

function helpAt(analysis: Analysis, position: Position): SignatureHelp | null {
    const found = callSignaturesAt(analysis, position)
    if (!found) return null
    const { call, signatures, written, selfOffset } = found
    const shared = calleeDocs(analysis, call)

    // A rest parameter is the last one listed, and takes every argument from
    // its place on.
    const infos: SignatureInformation[] = signatures.map(signature => {
        const { label, parameters, rest } = signatureLabel(signature)
        const docs = signature.docs ?? shared
        const documentation = markup(signatureMarkdown(docs))
        const named = new Set(signature.params.map(p => p.name))
        return {
            label,
            ...(documentation ? { documentation } : {}),
            parameters: [...parameters, ...rest].map((p, i) => {
                const param = signature.params[i]
                // The type keeps no name for a rest parameter: it is the one
                // described that none of the others is.
                const said = docs?.params.find(d => (param ? d.name.name === param.name : !named.has(d.name.name)))
                const text = markup(said?.description)
                return { label: p, ...(text ? { documentation: text } : {}) }
            }),
        }
    })

    // Pick the overload that could still accept this many arguments.
    const wanted = written + selfOffset + 1
    let active = signatures.findIndex(s => s.params.length >= wanted || s.varargs)
    if (active < 0) active = 0

    return {
        signatures: infos,
        activeSignature: active,
        activeParameter: Math.min(
            written + selfOffset,
            Math.max(0, infos[active].parameters!.length - 1),
        ),
    }
}

/** What documents the name a call calls by. */
function calleeDocs(analysis: Analysis, call: CallLike): Docs | undefined {
    const node = call as unknown as Expression
    if (node.type === "MethodCallExpression") return memberDocs(analysis, node.object, node.method.name)
    const callee = node.type === "CallExpression" ? node.callee : undefined
    if (callee?.type === "MemberExpression") return memberDocs(analysis, callee.object, callee.property.name)
    const binding = callee?.type === "Identifier" ? bindingOfNode(analysis, callee as Identifier) : undefined
    return binding && bindingDocs(analysis, binding)
}

function methodType(analysis: Analysis, call: CallLike): undefined | ReturnType<Analysis["types"]["typeOf"]["get"]> {
    const object = (call as unknown as { object: Expression }).object
    const method = (call as unknown as { method: { name: string } }).method
    const objectType = analysis.types.typeOf.get(object)
    if (!objectType) return undefined
    // What its metatable lends it (`text:padStart`) is no member of its own.
    return memberType(objectType, method.name, analysis) ?? analysis.types.propertyOf(objectType, method.name)?.type
}

function memberType(
    type: NonNullable<ReturnType<Analysis["types"]["typeOf"]["get"]>>,
    name: string,
    analysis: Analysis,
): ReturnType<Analysis["types"]["typeOf"]["get"]> {
    if (type.kind === "object") return type.properties.get(name)?.type
    if (type.kind === "intersection") {
        for (const part of type.types) {
            const found = memberType(part, name, analysis)
            if (found) return found
        }
    }
    if (type.kind === "genericRef") {
        const alias = analysis.types.aliases.get(type.name)
        if (alias) return memberType(alias, name, analysis)
    }
    return undefined
}

/** The parameter the `index`th argument lands on: each argument before it
 *  fills one, and a call returning several values (`() => ...[A, B]`), or a
 *  spread tuple, one for each of them — `f(m(), |)` is past all of `m`'s. */
export function placeOf(analysis: Analysis, args: readonly Expression[], index: number): number {
    let at = 0
    for (let i = 0; i < index && i < args.length; i++) at += widthOf(analysis, args[i])
    return at + Math.max(0, index - args.length)
}

/** How many places an argument fills, when that is known; one otherwise. */
export function widthOf(analysis: Analysis, arg: Expression): number {
    const list = arg.type === "SpreadElement"
        ? analysis.types.typeOf.get(arg.argument)
        : analysis.types.packs.get(arg)
    if (!list) return 1
    const lengths = new Set<number>()
    for (const member of list.kind === "union" ? list.types : [list]) {
        if (member.kind !== "tuple" || member.rest || member.elements.some(e => e.kind === "spread")) return 1
        lengths.add(member.elements.length)
    }
    return lengths.size === 1 ? [...lengths][0] : 1
}

/** Which argument the cursor is in — counted by which argument spans it, or
 *  by how many end before it when the cursor is in the gap after a comma. */
function activeArgument(call: CallLike, position: Position): number {
    const args = call.arguments
    for (let i = 0; i < args.length; i++) {
        if (containsPosition(args[i] as unknown as Spanned, position, true)) return i
    }
    let count = 0
    for (const arg of args as unknown as Spanned[]) {
        const before = arg.line.end - 1 < position.line
            || (arg.line.end - 1 === position.line && arg.column.end - 1 <= position.character)
        if (before) count++
    }
    return count
}
