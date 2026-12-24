/** Uses of what its docs, or a `@[deprecated]`, say not to use any more. */
import { DiagnosticSeverity, DiagnosticTag, type Diagnostic } from "vscode-languageserver"
import { docsOf, type BaseNode, type Docs, type Node } from "luau-parser"
import { walk } from "@tilua/luau-interop"
import type { FixData } from "../features/quickFixes.js"
import { isFunctionType, nameRange } from "./features.js"
import { scopesOf, type LuauDocument } from "./workspace.js"

export function deprecatedUses(document: LuauDocument): Diagnostic[] {
    const { program, analysis } = document
    const found: Diagnostic[] = []
    const check = (node: Node, name: string, object?: Node): void => {
        const deprecated = deprecationOf(document, node)
        if (!deprecated) return
        const { use, description } = deprecated
        const replace = use && replacement(document, node, use, object)
        const data: FixData | undefined = replace ? { fix: { title: `Replace with '${replace}'`, replace } } : undefined
        found.push({
            range: nameRange(node), severity: DiagnosticSeverity.Warning, tags: [DiagnosticTag.Deprecated], source: "luau", code: "deprecated",
            message: `'${name}' is deprecated${use ? `. Use '${use}' instead` : ""}${description ? `${use ? ". " : ": "}${description}` : ""}`,
            ...data && { data },
        })
    }
    for (const { references } of scopesOf(program).bindings.values()) for (const node of references) check(node, node.name)
    walk(program.body, visited => {
        const node = visited as Node
        if (node.type === "MemberExpression") check(node.property, node.property.name, node.object)
        else if (node.type === "MethodCallExpression") check(node.method, node.method.name, node.object)
        else if (node.type === "TypeReference") check(node, node.namespace ? `${node.namespace}.${node.base}` : node.base)
    })
    return found
}

/** What is said of the very thing a name refers to. `analysis.docsOf` goes on
 *  to that of its value, and a variable that holds something deprecated is
 *  not deprecated itself. */
function deprecationOf({ analysis }: LuauDocument, node: Node): Docs["deprecated"] {
    // Most names have none, and this is the cheaper question.
    if (!analysis.docsOf(node)?.deprecated) return undefined
    const declaration = analysis.definitionOf(node)
    if (!declaration) return undefined
    if ("external" in declaration) return declaration.docs?.deprecated
    // `function lib.old()` and `lib.old = f` have the name, and are no use of it.
    const { node: declared, nameSpan, file } = declaration
    const at = (nameSpan ?? declared) as BaseNode
    const { line, column } = node as BaseNode
    if (declared === node || file === analysis.program && at.line?.start === line?.start && at.column?.start === column?.start) return undefined
    return docsOf(declared, file)?.deprecated
}

/** What to write in place of the name, where `use` is something like it. */
function replacement({ analysis, project: { checker } }: LuauDocument, node: Node, use: string, object: Node | undefined): string | undefined {
    if (node.type === "TypeReference") return !node.namespace && /^[A-Za-z_]\w*$/.test(use) ? use : undefined
    // `task.wait`, or a whole expression, in place of a variable.
    if (!object) return /^[A-Za-z_]\w*(?:[.:(].*)?$/.test(use) ? use : undefined
    const name = /^(?:[\w.]+[.:])?([A-Za-z_]\w*)$/.exec(use)?.[1]
    const property = name && checker.propertyOf(analysis.typeOf(object), name)
    if (!property || isFunctionType(property.type) !== isFunctionType(analysis.typeOf(node))) return undefined
    return name
}
