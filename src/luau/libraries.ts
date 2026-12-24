/** The definitions that every Luau file has, whatever its `tilua.config.json`
 *  says and if there is none: Luau's own and Roblox's. */
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** In order: what a later one declares replaces that of an earlier one. */
const NAMES = ["luau", "roblox"]

let found: readonly string[] | undefined

/** The `index.d.tilua` of each. That file need not be there, only the
 *  `index.d.luau` beside it. */
export function defaultLibraries(): readonly string[] {
    return found ??= find()
}

function find(): string[] {
    // An editor extension that bundles the server has no `node_modules`: it
    // puts them beside the server.
    const beside = join(dirname(fileURLToPath(import.meta.url)), "types")
    if (existsSync(join(beside, "roblox", "index.d.luau"))) return NAMES.map(name => join(beside, name, "index.d.tilua"))
    try {
        const roblox = createRequire(import.meta.url).resolve("@tilua-types/roblox/package.json")
        const luau = createRequire(roblox).resolve("@tilua-types/luau/package.json")
        return [luau, roblox].map(manifest => join(dirname(manifest), "index.d.tilua"))
    } catch {
        return []
    }
}

/** The libraries of a Luau file: `defaults`, but for those that the project has
 *  a version of its own of, and then the project's. */
export function librariesFor(defaults: readonly string[], own: readonly string[] = []): string[] {
    const nameOf = (file: string): string => basename(dirname(file)).toLowerCase()
    const names = new Set(own.map(nameOf))
    return [...defaults.filter(file => !names.has(nameOf(file))), ...own]
}
