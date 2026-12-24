/** What fits in the string that Roblox's functions and Luau's `type` take:
 *  names of classes, services and properties, which their types do not say. */
import { CompletionItemKind, type CompletionItem } from "vscode-languageserver"
import { robloxMetadata } from "@tilua/luau-interop"
import type { ExternType, Node, StringLiteral, Type } from "luau-parser"
import { withoutNil } from "./completion.js"
import { isFunctionType, toLuauPosition } from "./features.js"
import type { LuauDocument } from "./workspace.js"

/** Methods of `Instance` whose first argument is any class. */
const TAKES_CLASS = new Set(["IsA", "FindFirstChildOfClass", "FindFirstChildWhichIsA", "FindFirstAncestorOfClass", "FindFirstAncestorWhichIsA"])
const TAKES_CHILD = new Set(["FindFirstChild", "WaitForChild"])
const TAKES_SERVICE = new Set(["GetService", "FindService"])

const LUAU_TYPES = ["nil", "boolean", "number", "string", "table", "function", "thread", "userdata", "vector", "buffer"]

export function extendsClass(type: Type | undefined, name: string): boolean {
    for (let at = type?.kind === "extern" ? type : undefined; at; at = at.parent) if (at.name === name) return true
    return false
}

/** Every class of the host, by name. */
function classesOf({ analysis }: LuauDocument): ExternType[] {
    return [...analysis.typesAt(toLuauPosition({ line: 0, character: 0 })).values()]
        .flatMap(({ kind, type }) => kind === "class" && type.kind === "extern" ? [type] : [])
}

const items = (names: Iterable<string>, kind: CompletionItemKind): CompletionItem[] => [...names].map(label => ({ label, kind }))

/** The names for a string that is an argument of a call, or compared with one. */
export function namedStrings(document: LuauDocument, node: StringLiteral, parent: Node | undefined): CompletionItem[] {
    const { analysis, project } = document
    if (parent?.type === "BinaryExpression" && (parent.operator === "==" || parent.operator === "~=")) {
        const call = parent.left === node ? parent.right : parent.left
        if (call.type !== "CallExpression" || call.callee.type !== "Identifier") return []
        if (call.callee.name === "type") return items(LUAU_TYPES, CompletionItemKind.EnumMember)
        if (call.callee.name !== "typeof") return []
        const types = classesOf(document).filter(c => !c.parent && !/^Enum|_INTERNAL$/.test(c.name) && c.name !== "Object")
        return items(new Set([...LUAU_TYPES, "Instance", "EnumItem", ...types.map(c => c.name)]), CompletionItemKind.EnumMember)
    }

    if (parent?.type === "CallExpression" && parent.arguments[0] === node) {
        const { callee } = parent
        const isNew = callee.type === "MemberExpression" && callee.property.name === "new"
            && callee.object.type === "Identifier" && callee.object.name === "Instance"
        return isNew ? items(project.definitions.flatMap(d => robloxMetadata(d).creatable), CompletionItemKind.Class) : []
    }

    if (parent?.type !== "MethodCallExpression" || parent.arguments[0] !== node) return []
    const object = withoutNil(analysis.typeOf(parent.object))
    const isObject = extendsClass(object, "Object") || extendsClass(object, "Instance")
    // `IsA` of an instance whose class is not known is still that of one.
    if (!isObject && object.kind !== "unknown" && object.kind !== "any") return []
    const method = parent.method.name
    if (TAKES_CHILD.has(method)) return object.kind === "extern" ? items(object.children?.keys() ?? [], CompletionItemKind.Field) : []
    if (TAKES_SERVICE.has(method)) return items(project.definitions.flatMap(d => robloxMetadata(d).services), CompletionItemKind.Class)
    if (TAKES_CLASS.has(method)) {
        return items(classesOf(document).filter(c => extendsClass(c, "Instance")).map(c => c.name), CompletionItemKind.Class)
    }
    if (method !== "GetPropertyChangedSignal") return []
    return items([...project.checker.propertiesOf(object)]
        .filter(([, { type }]) => !isFunctionType(type) && !/^RBXScriptSignal/.test("alias" in type && type.alias ? type.alias.name : type.kind === "extern" ? type.name : ""))
        .map(([name]) => name), CompletionItemKind.Property)
}

/** `Enum.Material.Plastic` and the rest, where one of `Enum.Material` fits. */
export function enumItems({ project: { checker } }: LuauDocument, wanted: Type): CompletionItem[] {
    const types = wanted.kind === "union" ? wanted.types : [wanted]
    const enums = checker.globalType("Enum")
    if (!enums) return []
    return types.flatMap(type => {
        if (type.kind !== "extern" || type.parent?.name !== "EnumItem" || !type.name.startsWith("Enum")) return []
        const name = type.name.slice("Enum".length)
        const container = checker.propertyOf(enums, name)
        if (!container) return []
        return [...checker.propertiesOf(container.type)].filter(([, p]) => p.type === type).map(([item]) => ({
            label: `Enum.${name}.${item}`,
            kind: CompletionItemKind.EnumMember,
            sortText: `0${item}`,
        }))
    })
}
