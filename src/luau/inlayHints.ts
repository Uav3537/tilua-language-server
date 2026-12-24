/** Inlay hints in a Luau file: where the last argument of a call is a call that
 *  gives several values, the parameters that they fill. In
 *  `table.insert(t, s:gsub("a", "b"))` that is `pos, value:`. */
import { InlayHintKind, type InlayHint, type Range } from "vscode-languageserver"
import type { CallExpression, FunctionType, MethodCallExpression } from "luau-parser"
import { walk } from "@tilua/luau-interop"
import { toRange } from "../ast-utils.js"
import { functionsOf } from "./features.js"
import type { LuauDocument } from "./workspace.js"

export function inlayHints({ program, analysis }: LuauDocument, range?: Range): InlayHint[] {
    const hints: InlayHint[] = []
    walk(program.body, node => {
        if (node.type !== "CallExpression" && node.type !== "MethodCallExpression") return
        const call = node as CallExpression | MethodCallExpression
        const last = call.arguments.at(-1)
        // In parentheses it is one value.
        if (last?.type !== "CallExpression" && last?.type !== "MethodCallExpression") return
        const { start } = toRange(last)
        if (range && (start.line < range.start.line || start.line > range.end.line)) return
        const width = analysis.typesOf(last).types.length
        if (width < 2) return
        const place = call.arguments.length - 1 + (call.type === "MethodCallExpression" ? 1 : 0)
        const names = filledNames(functionsOf(analysis.typeOf(call.type === "CallExpression" ? call.callee : call.method)), place, width)
        if (names && names.length > 1) hints.push({ position: start, label: `${names.join(", ")}:`, kind: InlayHintKind.Parameter, paddingRight: true })
    })
    return hints
}

/** The parameters that `width` values from `place` on fill, by the overloads
 *  that take the most of them; `undefined` where those disagree. */
function filledNames(functions: readonly FunctionType[], place: number, width: number): string[] | undefined {
    const filled = functions.map(({ parameters, variadic }) => {
        const names = parameters.slice(place, place + width).map((p, i) => p.name || `arg${place + i + 1}`)
        return { taken: variadic ? width : names.length, names: variadic && names.length < width ? [...names, "..."] : names }
    })
    const most = Math.max(0, ...filled.map(f => f.taken))
    const [first, ...others] = filled.filter(f => f.taken === most).map(f => f.names)
    return others.every(names => names.join() === first.join()) ? first : undefined
}
