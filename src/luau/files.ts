/** The files of a project, for what is asked about all of them. */
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { samePath } from "../analysis.js"
import type { TiluaConfig } from "@tilua/parser"

type ReadFile = (path: string) => string | undefined

function filesOf(config: TiluaConfig | undefined, extension: RegExp): string[] {
    if (!config) return []
    const found: string[] = []
    const visit = (folder: string): void => {
        let entries
        try {
            entries = readdirSync(folder, { withFileTypes: true })
        } catch {
            return
        }
        for (const entry of entries) {
            const path = join(folder, entry.name)
            if (entry.isDirectory()) {
                const isOutput = config.output === "files" && samePath(path, config.outDir) && !samePath(config.outDir, config.rootDir)
                if (entry.name !== "node_modules" && !entry.name.startsWith(".") && !isOutput) visit(path)
            } else if (extension.test(entry.name)) found.push(path)
        }
    }
    visit(config.rootDir)
    return found
}

/** The Luau modules, without those that a build wrote beside their source. */
export const luauFilesOf = (config: TiluaConfig | undefined, readFile: ReadFile): string[] =>
    filesOf(config, /(?<!\.d)\.luau?$/i).filter(path => readFile(path.replace(/\.luau?$/i, ".tilua")) === undefined)

export const tiluaFilesOf = (config: TiluaConfig | undefined, readFile: ReadFile): string[] =>
    filesOf(config, /\.tilua$/i).filter(path => readFile(path) !== undefined)
