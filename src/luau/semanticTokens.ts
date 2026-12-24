/** Semantic highlighting of a Luau file, from `luau-parser`'s tree and types.
 *  As with tilua's, the grammar colours what the characters alone decide. */
import type { SemanticTokens } from "vscode-languageserver"
import {
    analyzeScopes, getBinding, tokenize,
    type BaseNode, type FunctionBody, type Identifier, type LexError, type Node, type Type, type VariableNode,
} from "luau-parser"
import { children, type Spanned } from "../ast-utils.js"
import { tokenCollector, type TokenModifier, type TokenType } from "../features/semanticTokens.js"
import { functionsOf } from "./features.js"
import type { LuauDocument } from "./workspace.js"

/** Words that are names to the lexer. One that the tree has no name for is a
 *  keyword where it stands. */
const SOFT_KEYWORDS = new Set(["type", "export", "const", "continue", "read", "write"])
const DECLARATION_KEYWORDS = new Set([...SOFT_KEYWORDS, "declare", "extern", "class", "extends", "with"])
const CONTROL_KEYWORDS = new Set(["export", "continue"])

const PRIMITIVES = new Set([
    "any", "unknown", "never", "nil", "boolean", "number", "integer", "string", "thread", "buffer", "vector",
])

/** Whether every value of a type that is not nil can be called. */
function isCallable(type: Type): boolean {
    if (type.kind !== "union") return functionsOf(type).length > 0
    const types = type.types.filter(t => !(t.kind === "primitive" && t.name === "nil"))
    return types.length > 0 && types.every(isCallable)
}

export function semanticTokens({ source, program, analysis, project, declarations }: LuauDocument): SemanticTokens {
    const { add, result } = tokenCollector()
    const scopes = analyzeScopes(program)
    const errors: LexError[] = []
    const tokens = tokenize(source, { errors, singleLineInterpolation: true })
    const tokenAt = new Map(tokens.map((t, i) => [`${t.line.start}:${t.column.start}`, i]))
    /** Declarations with `const`, which come before what refers to them. */
    const constants = new Set<unknown>()
    /** Nodes with a place in the text that is not their own. */
    const unwritten = new Set<unknown>()
    const classes = new Set(declarations?.statements.flatMap(s => s.type === "DeclareExternTypeStatement" ? s.name.name : []))

    const mark = (at: BaseNode, name: string, type: TokenType, ...modifiers: TokenModifier[]): void => {
        if (name) add(at, name.length, type, modifiers)
    }
    // The nodes of a definition file are not in the analysis.
    const isFunction = (node: Node): boolean => !declarations && isCallable(analysis.typeOf(node))

    /** Of a name in a `typeof` type, which the scopes leave out. */
    const declarationOf = (node: Node): Node | undefined => {
        const found = declarations ? undefined : analysis.definitionOf(node)
        return found && "node" in found && found.id === analysis.id ? found.node : undefined
    }

    /** A variable, where it is declared or used. */
    const variable = (node: VariableNode, isDeclaration: boolean): void => {
        const binding = node.type === "Identifier" ? getBinding(scopes, node) : undefined
        const declaration = isDeclaration ? node : binding ? binding.declarationNode : declarationOf(node)
        const isParameter = declaration?.type === "FunctionParameter" || binding?.kind === "param" || binding?.kind === "self"
        const type = isParameter ? "parameter"
            : isFunction(node) || declaration && isFunction(declaration) ? "function" : "variable"
        const modifiers: TokenModifier[] = []
        if (isDeclaration) modifiers.push("declaration")
        if (declaration && constants.has(declaration)) modifiers.push("readonly")
        if (binding?.kind === "global" && !declaration && project.checker.globalType(node.name)) modifiers.push("defaultLibrary")
        mark(node, node.name, type, ...modifiers)
    }

    const identifier = (node: Identifier, parent: Node | undefined): void => {
        switch (parent?.type) {
            case "MemberExpression":
                if (parent.property === node) return mark(node, node.name, isFunction(node) ? "method" : "property")
                break
            case "MethodCallExpression":
                if (parent.method === node) return mark(node, node.name, "method")
                break
            case "TableFieldNamed":
                if (parent.name === node) return mark(node, node.name, isFunction(parent.value) ? "method" : "property", "declaration")
                break
            case "FunctionName":
                if (parent.method === node) return mark(node, node.name, "method", "declaration")
                if (parent.path.includes(node)) {
                    return parent.method || node !== parent.path.at(-1) ? mark(node, node.name, "property")
                        : mark(node, node.name, "method", "declaration")
                }
                // `function f()` gives a value to `f`, as `function t.f()` does to `t.f`.
                return variable(node, !parent.method && parent.path.length === 0)
            case "LocalFunctionStatement": return variable(node, true)
            case "TypeAliasStatement":
            case "TypeFunctionStatement": return mark(node, node.name, "type", "declaration")
            case "TypeReference": return mark(node, node.name, "namespace")
            case "DeclareExternTypeStatement":
                return parent.name === node ? mark(node, node.name, "class", "declaration") : mark(node, node.name, "class")
            case "DeclareFunctionStatement": return mark(node, node.name, "function", "declaration")
            case "DeclareGlobalStatement":
                return mark(node, node.name, parent.typeAnnotation.type === "FunctionTypeNode" ? "function" : "variable", "declaration")
        }
        variable(node, false)
    }

    const classify = (node: Node, ancestors: readonly Node[]): void => {
        switch (node.type) {
            case "Identifier": return identifier(node, ancestors.at(-1))
            case "LocalStatement":
                if (node.isConst) node.names.forEach(name => constants.add(name))
                return
            case "LocalFunctionStatement":
                if (node.isConst) constants.add(node.name)
                return
            case "WhileStatement":
            case "IfClause":
                if (node.isConst) constants.add(node.binding)
                return
            case "IfElseExpression":
                for (const { isConst, binding } of node.clauses) if (isConst) constants.add(binding)
                return
            case "FunctionDeclarationStatement":
                // The `self` of `function t:m()`.
                if (node.isMethod) unwritten.add(node.func.params[0])
                return
            case "TypedIdentifier":
            case "FunctionParameter": return variable(node, true)
            case "GenericTypeParameter": return mark(node, node.name, "typeParameter", "declaration")
            case "FunctionTypeParameter": {
                // Its place is that of its type: the name and a `:` come before.
                const { line, column } = node.typeAnnotation
                const name = tokens[tokenAt.get(`${line.start}:${column.start}`)! - 2]
                if (name?.type === "Identifier" && name.value === node.name) mark(name, node.name, "parameter", "declaration")
                return
            }
            case "TableTypeIndexer":
                // The `number` of `{ T }` has the place of the `T`.
                if (isSamePlace(node.keyType, node.valueType)) unwritten.add(node.keyType)
                return
            case "TableTypeProperty":
            case "ExternTypeProperty":
                if (node.nameSpan) {
                    const type = node.valueType.type === "FunctionTypeNode" ? "method" : "property"
                    if (node.access === "read") mark(node.nameSpan, node.name, type, "declaration", "readonly")
                    else mark(node.nameSpan, node.name, type, "declaration")
                }
                return
            case "ExternTypeMethod":
                if (node.nameSpan) mark(node.nameSpan, node.name, "method", "declaration")
                return
            case "TypeofTypeNode": return mark(node, "typeof", "keyword")
            case "TypeReference": {
                const at = node.nameSpan ?? node
                if (!node.namespace && isGenericIn(ancestors, node.base)) return mark(at, node.base, "typeParameter")
                if (declarations ? classes.has(node.base) : analysis.typeOf(node).kind === "extern") return mark(at, node.base, "class")
                if (!node.namespace && PRIMITIVES.has(node.base)) return mark(at, node.base, "type", "defaultLibrary")
                return mark(at, node.base, "type")
            }
        }
    }

    const ancestors: Node[] = []
    const walk = (node: Spanned): void => {
        if (unwritten.has(node)) return
        classify(node as Node, ancestors)
        ancestors.push(node as Node)
        for (const child of children(node)) if (child.type !== "Comment") walk(child)
        ancestors.pop()
    }
    walk(declarations ?? program)

    const words = declarations ? DECLARATION_KEYWORDS : SOFT_KEYWORDS
    for (const token of tokens) {
        if (token.type !== "Identifier" || !words.has(token.value)) continue
        mark(token, token.value, "keyword", ...CONTROL_KEYWORDS.has(token.value) ? ["control" as const] : [])
    }
    return result()
}

const isSamePlace = (a: BaseNode, b: BaseNode): boolean => a.line.start === b.line.start && a.column.start === b.column.start

function isGenericIn(ancestors: readonly Node[], name: string): boolean {
    return ancestors.some(a => {
        // Those of a function are on its body, which its types are in.
        const { generics } = a as Partial<FunctionBody>
        return generics?.some(g => g.name === name)
    })
}
