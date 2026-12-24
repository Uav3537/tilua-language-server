/**
 * End-to-end check: launch the built binary the way an editor does (stdio,
 * LSP framing) and hold a short conversation with it. This is the only test
 * that exercises `server.ts` — everything else calls the features directly.
 *
 * The server has no types built in, so the conversation happens in a real
 * project folder: a `tilua.config.json` and the type libraries it names.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { dirname, join, resolve } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))

const root = mkdtempSync(join(tmpdir(), "tilua-e2e-"))
for (const name of ["roblox"]) {
    const installed = resolve(here, `../node_modules/@tilua-types/${name}`)
    const target = join(root, "node_modules", "@tilua-types", name)
    mkdirSync(target, { recursive: true })
    for (const file of ["package.json", "index.d.tilua"]) {
        writeFileSync(join(target, file), readFileSync(join(installed, file), "utf8"))
    }
}
writeFileSync(join(root, "tilua.config.json"), JSON.stringify({ types: ["roblox"], paths: {}, sourceMap: null }))

const child = spawn(process.execPath, [resolve(here, "../dist/cli.js"), "--stdio"], {
    stdio: ["pipe", "pipe", "inherit"],
})

let buffer = Buffer.alloc(0)
const waiting = new Map<number, (message: any) => void>()
const notifications: any[] = []

child.stdout.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
        const header = buffer.indexOf("\r\n\r\n")
        if (header < 0) return
        const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, header).toString())?.[1])
        const start = header + 4
        if (buffer.length < start + length) return
        const message = JSON.parse(buffer.subarray(start, start + length).toString())
        buffer = buffer.subarray(start + length)
        if (message.id !== undefined && waiting.has(message.id)) {
            waiting.get(message.id)!(message)
            waiting.delete(message.id)
        } else {
            notifications.push(message)
        }
    }
})

function send(message: unknown): void {
    const body = JSON.stringify(message)
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

let nextId = 1
function request(method: string, params: unknown): Promise<any> {
    const id = nextId++
    return new Promise(resolve => {
        waiting.set(id, resolve)
        send({ jsonrpc: "2.0", id, method, params })
    })
}

function notify(method: string, params: unknown): void {
    send({ jsonrpc: "2.0", method, params })
}

const uri = pathToFileURL(join(root, "e2e.tilua")).href
const failures: string[] = []
function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const b = JSON.stringify(expected)
    if (a !== b) failures.push(`${name}\n    expected ${b}\n    actual   ${a}`)
}

const initialized = await request("initialize", {
    processId: process.pid, rootUri: null, capabilities: {},
})
check("initialize: advertises hover", initialized.result.capabilities.hoverProvider, true)
notify("initialized", {})

notify("textDocument/didOpen", {
    textDocument: {
        uri, languageId: "tilua", version: 1,
        text: 'const part = Instance.new("Part")\nconst bad: number = "x"\nprint(part.Name)\n',
    },
})

const hovered = await request("textDocument/hover", {
    textDocument: { uri },
    position: { line: 2, character: 8 },
})
// A *reference* hovers as its narrowed type; the `const` keyword shows on the
// declaration itself.
check("hover over the binding", hovered.result?.contents?.value, "```tilua-hover\npart: Part\n```")

// The same hover, a level at a time. An editor that offers to say more asks
// here; `textDocument/hover` above is the shortest reading for every other.
notify("textDocument/didOpen", {
    textDocument: {
        uri: `${uri}#levels`, languageId: "tilua", version: 1,
        text: "type Size = { width: number }\nconst box: Size = { width: 1 }\n",
    },
})
const shortest = await request("tilua/hover", {
    textDocument: { uri: `${uri}#levels` },
    position: { line: 1, character: 7 },
})
check("verbose hover: opens with the name", [shortest.result?.contents?.value, shortest.result?.canExpand],
    ["```tilua-hover\nconst box: Size\n```", true])
const opened = await request("tilua/hover", {
    textDocument: { uri: `${uri}#levels` },
    position: { line: 1, character: 7 },
    depth: 1,
})
check("verbose hover: says more when asked", [opened.result?.contents?.value, opened.result?.canExpand],
    ["```tilua-hover\nconst box: { width: number }\n```", false])

const completed = await request("textDocument/completion", {
    textDocument: { uri },
    position: { line: 2, character: 11 },
    context: { triggerKind: 2, triggerCharacter: "." },
})
const labels = (completed.result as { label: string }[]).map(i => i.label)
check("completion over the wire", labels.includes("Name"), true)

// A space completes the name `@param` is about, and nothing anywhere else.
notify("textDocument/didOpen", {
    textDocument: {
        uri: `${uri}#space`, languageId: "tilua", version: 1,
        text: "@param \nfunction f(far: number) {}\nconst a = \n",
    },
})
const afterSpace = async (line: number, character: number): Promise<string[]> => {
    const { result } = await request("textDocument/completion", {
        textDocument: { uri: `${uri}#space` },
        position: { line, character },
        context: { triggerKind: 2, triggerCharacter: " " },
    })
    return (result.items ?? result).map((i: { label: string }) => i.label)
}
check("completion after a space", [await afterSpace(0, 7), await afterSpace(2, 10)], [["far"], []])

// Diagnostics arrive as a notification, on open and after every change.
await new Promise(r => setTimeout(r, 200))
const published = notifications.filter(n => n.method === "textDocument/publishDiagnostics" && n.params.uri === uri)
check("diagnostics were published", published.length > 0, true)
check("the type error is among them",
    published.at(-1)?.params.diagnostics.some((d: { message: string }) => /number/.test(d.message)),
    true)

// Luau files, which the same requests are about.
{
    const luau = pathToFileURL(join(root, "lib.luau")).href
    const text = "local lib = {}\nfunction lib.twice(n: number): number return n * 2 end\nlib.twice(1)\nlocal bad = = 1\nreturn lib\n"
    notify("textDocument/didOpen", { textDocument: { uri: luau, languageId: "luau", version: 1, text } })
    const at = (line: number, character: number) => ({ textDocument: { uri: luau }, position: { line, character } })
    const wrote = await request("tilua/hover", { ...at(2, 6), depth: 0 })
    check("luau: hover", wrote.result?.contents?.value, "```luau-hover\nfunction twice(n: number): number\n```")
    const declared = await request("textDocument/definition", at(2, 6))
    check("luau: definition", declared.result?.range?.start, { line: 1, character: 13 })
    const offered = await request("textDocument/completion", { ...at(2, 4), context: { triggerKind: 2, triggerCharacter: "." } })
    check("luau: completion", (offered.result as { label: string }[]).map(i => i.label), ["twice"])
    const refused = await request("textDocument/rename", { ...at(2, 6), newName: "end" })
    check("luau: a rename that is refused says why", refused.error?.message, "'end' is not a name in Luau")
    for (const method of ["references", "documentHighlight", "documentSymbol", "semanticTokens/full", "inlayHint", "signatureHelp", "prepareRename"]) {
        const answered = await request(`textDocument/${method}`, {
            ...at(2, 6), context: { includeDeclaration: true }, range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
        })
        check(`luau: ${method}`, answered.error, undefined)
    }
    // tilua sees what is open in the editor, and not saved.
    const main = `${uri}`.replace("e2e.tilua", "main.tilua")
    notify("textDocument/didOpen", { textDocument: { uri: main, languageId: "tilua", version: 1, text: 'import { twice } from "./lib"\nconst n: string = twice(1)\nprint(n)\n' } })
    await new Promise(r => setTimeout(r, 500))
    const problems = (of: string): string[] => notifications.filter(n => n.method === "textDocument/publishDiagnostics" && n.params.uri === of)
        .at(-1)?.params.diagnostics.map((d: { source: string; message: string }) => d.source)
    check("luau: a syntax error, and a type error in the tilua file that imports it", [problems(luau), problems(main)], [["luau"], ["tilua"]])
}

// Colours, and what is wrong with the config where only a Luau file is open.
{
    const folder = join(root, "luau-only")
    mkdirSync(folder)
    const config = join(folder, "tilua.config.json")
    writeFileSync(config, JSON.stringify({ types: ["missing-library"], paths: {} }))
    const only = pathToFileURL(join(folder, "only.luau")).href
    notify("textDocument/didOpen", { textDocument: { uri: only, languageId: "luau", version: 1, text: "local a = 1\n" } })
    const coloured = await request("textDocument/semanticTokens/full", { textDocument: { uri: only } })
    check("luau: colours", coloured.result?.data, [0, 6, 1, 5, 1])
    const name = pathToFileURL(config).href.toLowerCase()
    const shown = notifications.filter(n => n.method === "textDocument/publishDiagnostics" && decodeURIComponent(n.params.uri).toLowerCase() === decodeURIComponent(name))
    check("luau: a problem with the config", shown.at(-1)?.params.diagnostics.map((d: { code: string }) => d.code), ["config"])
}

await request("shutdown", null)
notify("exit", null)
rmSync(root, { recursive: true, force: true })

for (const failure of failures) console.log(`FAIL ${failure}`)
console.log(failures.length ? `\n${failures.length} failed` : "\ne2e ok")
process.exit(failures.length ? 1 : 0)
