/** Code that never runs, as it is after what always leaves its block. Dimmed,
 *  as in tilua files. */
import { DiagnosticSeverity, DiagnosticTag, type Diagnostic } from "vscode-languageserver"
import type { Block, Node, Statement } from "luau-parser"
import { walk } from "@tilua/luau-interop"
import { toRange } from "../ast-utils.js"
import { functionsOf } from "./features.js"
import type { LuauDocument } from "./workspace.js"

export function unreachableCode({ program, analysis }: LuauDocument): Diagnostic[] {
    const neverReturns = (statement: Statement): boolean => {
        if (statement.type !== "CallStatement") return false
        const call = statement.expression
        const functions = functionsOf(analysis.typeOf(call.type === "CallExpression" ? call.callee : call.method))
        return functions.length > 0 && functions.every(f => f.returns.types[0]?.kind === "never")
    }
    const leaves = (statement: Statement): boolean => {
        switch (statement.type) {
            case "ReturnStatement":
            case "BreakStatement":
            case "ContinueStatement": return true
            case "DoStatement": return blockLeaves(statement.body)
            case "IfStatement": return !!statement.alternate && blockLeaves(statement.alternate) && statement.clauses.every(c => blockLeaves(c.body))
            case "WhileStatement": return statement.condition.type === "BooleanLiteral" && statement.condition.value && !hasBreak(statement.body)
            default: return neverReturns(statement)
        }
    }
    const blockLeaves = (block: Block): boolean => block.statements.some(leaves)

    const found: Diagnostic[] = []
    /** End of the last of them: what is in one is not said again. */
    let until = { line: -1, character: -1 }
    walk(program, visited => {
        const node = visited as Node
        if (node.type !== "Block") return
        const { statements } = node
        const at = statements.findIndex(leaves)
        if (at < 0 || at === statements.length - 1) return
        const range = { start: toRange(statements[at + 1]).start, end: toRange(statements[statements.length - 1]).end }
        if (range.start.line < until.line || range.start.line === until.line && range.start.character < until.character) return
        until = range.end
        found.push({ range, severity: DiagnosticSeverity.Hint, tags: [DiagnosticTag.Unnecessary], source: "luau", code: "unreachable", message: "Unreachable code detected" })
    })
    return found
}

/** Whether a `break` leaves the loop that a block is of. */
function hasBreak(block: Block): boolean {
    return block.statements.some(s => {
        switch (s.type) {
            case "BreakStatement": return true
            case "DoStatement": return hasBreak(s.body)
            case "IfStatement": return s.clauses.some(c => hasBreak(c.body)) || !!s.alternate && hasBreak(s.alternate)
            default: return false
        }
    })
}
