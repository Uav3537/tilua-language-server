/**
 * Inlay hints: where a call that returns several values (`() => ...[A, B]`)
 * is an argument, the parameters its values fill.
 *
 * `f(bounds(xs), "x")` hands `f` three arguments, though two are written: the
 * hint `min, max:` in front of `bounds(xs)` says which parameters the values
 * land on, so the one after it is visibly the third. A call that returns one
 * value gets no hint, as a plain argument does not.
 */
import { InlayHintKind, type InlayHint, type Range } from "vscode-languageserver"
import type { FunctionType } from "@tilua/parser"
import type { Analysis } from "../analysis.js"
import { toRange, walk, type Spanned } from "../ast-utils.js"
import { callSignatures, placeOf, widthOf, type CallLike } from "./signatureHelp.js"

export function inlayHints(analysis: Analysis, range?: Range): InlayHint[] {
    const hints: InlayHint[] = []
    walk(analysis.program as unknown as Spanned, node => {
        if (node.type !== "CallExpression" && node.type !== "MethodCallExpression") return
        const call = node as CallLike
        if (!call.arguments.some(arg => analysis.types.packs.has(arg))) return
        const found = callSignatures(analysis, call)
        if (!found) return
        call.arguments.forEach((arg, i) => {
            if (!analysis.types.packs.has(arg)) return
            const width = widthOf(analysis, arg)
            if (width < 2) return
            const at = toRange(arg as unknown as Spanned).start
            if (range && (at.line < range.start.line || at.line > range.end.line)) return
            const place = placeOf(analysis, call.arguments, i) + found.selfOffset
            const names = filledNames(found.signatures, place, width)
            // All of them into a rest parameter: nothing is out of place.
            if (!names || (names.length === 1 && names[0] === "...args")) return
            hints.push({ position: at, label: `${names.join(", ")}:`, kind: InlayHintKind.Parameter, paddingRight: true })
        })
    })
    return hints
}

/** The names of the `width` parameters from `place` on, as every overload
 *  that takes that many names them — `undefined` where they disagree. A rest
 *  parameter is named once, however many values it takes. */
function filledNames(signatures: readonly FunctionType[], place: number, width: number): string[] | undefined {
    let agreed: string[] | undefined
    for (const signature of signatures) {
        if (!signature.varargs && signature.params.length < place + width) continue
        const names: string[] = []
        for (let i = place; i < place + width; i++) {
            const name = i < signature.params.length ? signature.params[i].name ?? `arg${i + 1}` : "...args"
            if (name === "...args" && names[names.length - 1] === name) continue
            names.push(name)
        }
        if (agreed && agreed.join() !== names.join()) return undefined
        agreed = names
    }
    return agreed
}
