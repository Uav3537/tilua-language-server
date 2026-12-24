/**
 * The language server: LSP wiring only.
 *
 * Every handler is the same three steps — get the cached analysis for the
 * document, ask one feature module a question, hand back the answer. The
 * thinking lives in `features/`, and for Luau files in `luau/`; nothing here
 * knows about either language.
 */
import {
    CodeActionKind, createConnection, DiagnosticSeverity, ProposedFeatures, TextDocuments, TextDocumentSyncKind,
    type Connection, type Diagnostic, type InitializeParams, type InitializeResult, type Position,
} from "vscode-languageserver/node"
import { TextDocument } from "vscode-languageserver-textdocument"
import type { ConfigProblem } from "@tilua/parser"
import { Analyzer, pathKey, pathOfUri, uriOfPath, type Analysis, type AnalyzerOptions } from "./analysis.js"
import { importDefinition } from "./features/imports.js"
import { diagnostics } from "./features/diagnostics.js"
import { spaceAsksForParam } from "./features/docs.js"
import { hover } from "./features/hover.js"
import { definition, highlights } from "./features/navigation.js"
import { prepareRename, references, rename } from "./features/rename.js"
import { completion } from "./features/completion.js"
import { signatureHelp } from "./features/signatureHelp.js"
import { documentSymbols } from "./features/symbols.js"
import { semanticTokens, semanticTokensLegend } from "./features/semanticTokens.js"
import { quickFixes } from "./features/quickFixes.js"
import { inlayHints } from "./features/inlayHints.js"
import * as luau from "./luau/features.js"
import { spaceAsksForLuauParam } from "./luau/comments.js"
import { hover as luauHover } from "./luau/hover.js"
import { completion as luauCompletion } from "./luau/completion.js"
import { semanticTokens as luauSemanticTokens } from "./luau/semanticTokens.js"
import { inlayHints as luauInlayHints } from "./luau/inlayHints.js"
import { isLuauDocument } from "./luau/workspace.js"

export interface ServerOptions extends AnalyzerOptions {}

/** How long typing has to stop before the open files are re-checked. Long
 *  enough that a burst of keystrokes costs one sweep rather than one each,
 *  short enough that it still feels immediate once the hands stop. */
const IDLE_MS = 250

/** Attach the tilua language server to a connection. Exported separately from
 *  `startServer` so an editor extension can run it in-process over its own
 *  transport, and so the tests can drive it without spawning anything. */
export function createServer(connection: Connection, options: ServerOptions = {}): void {
    const documents = new TextDocuments(TextDocument)
    // Imports and configs read open documents before disk, so they see
    // unsaved edits. This is asked for every dependency of every file checked,
    // so the open documents are kept by path rather than searched.
    const openUris = new Map<string, string>()
    documents.onDidOpen(e => {
        const path = pathOfUri(e.document.uri)
        if (path) openUris.set(pathKey(path), e.document.uri)
    })
    documents.onDidClose(e => {
        const path = pathOfUri(e.document.uri)
        if (path && openUris.get(pathKey(path)) === e.document.uri) openUris.delete(pathKey(path))
    })
    const analyzer = new Analyzer({
        ...options,
        openDocument: path => {
            const uri = openUris.get(pathKey(path))
            return uri === undefined ? undefined : documents.get(uri)
        },
    })

    connection.onInitialize((_params: InitializeParams): InitializeResult => ({
        capabilities: {
            textDocumentSync: TextDocumentSyncKind.Incremental,
            hoverProvider: true,
            codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
            definitionProvider: true,
            referencesProvider: true,
            documentHighlightProvider: true,
            documentSymbolProvider: true,
            renameProvider: { prepareProvider: true },
            completionProvider: {
                // `.` and `:` open a member list; the rest of the time
                // completion is asked for as you type a word.
                // plus the characters that start or extend an import path,
                // the `@` of a `--@tilua-...` directive, and the space of
                // `@param |` and the `!` of Luau's `--!strict` (answered
                // nowhere else).
                triggerCharacters: [".", ":", "\"", "'", "/", "@", "!", " "],
                resolveProvider: false,
            },
            signatureHelpProvider: { triggerCharacters: ["(", ","], retriggerCharacters: [","] },
            inlayHintProvider: true,
            // Colours from the parser, not from patterns: whether a word is a
            // keyword, a type or a name depends on where it stands.
            semanticTokensProvider: { legend: semanticTokensLegend, full: true },
        },
        serverInfo: { name: "@tilua/language-server" },
    }))

    // --- semantic highlighting ---------------------------------------------
    connection.languages.semanticTokens.on(p => withDocument(
        p.textDocument.uri, d => isLuauDocument(d) ? luauSemanticTokens(analyzer.getLuau(d)) : semanticTokens(analyzer.get(d)), { data: [] },
    ))

    // --- diagnostics -------------------------------------------------------
    /** Config files currently showing problems, so fixed ones get cleared. */
    let configUris = new Set<string>()

    const publishAll = (): void => analyzer.sweep(() => {
        const problems = new Map<string, ConfigProblem[]>()
        for (const document of documents.all()) {
            if (isLuauDocument(document)) {
                void connection.sendDiagnostics({
                    uri: document.uri, version: document.version, diagnostics: luau.diagnostics(analyzer, analyzer.getLuau(document)),
                })
            } else {
                const analysis = analyzer.get(document)
                void connection.sendDiagnostics({
                    uri: document.uri,
                    version: document.version,
                    diagnostics: [...diagnostics(analysis), ...projectHint(analysis)],
                })
            }
            // A problem is shown on the config (or sourcemap) it is about, once
            // however many files share that config.
            for (const problem of analyzer.projectOf(document.uri).problems) {
                const uri = uriOfPath(problem.file)
                const list = problems.get(uri) ?? []
                if (!list.some(p => p.message === problem.message && p.line === problem.line)) list.push(problem)
                problems.set(uri, list)
            }
        }
        for (const [uri, list] of problems) {
            void connection.sendDiagnostics({ uri, diagnostics: list.map(problemDiagnostic) })
        }
        for (const uri of configUris) {
            if (!problems.has(uri)) void connection.sendDiagnostics({ uri, diagnostics: [] })
        }
        configUris = new Set(problems.keys())
    })

    const problemDiagnostic = (problem: ConfigProblem): Diagnostic => {
        const line = Math.max((problem.line ?? 1) - 1, 0)
        const character = Math.max((problem.column ?? 1) - 1, 0)
        // Underline to the end of the line: the option or entry the problem is about.
        const text = analyzer.readFile(problem.file)?.split("\n")[line] ?? ""
        const end = Math.max(text.replace(/\r$/, "").trimEnd().length, character + 1)
        return {
            range: { start: { line, character }, end: { line, character: end } },
            severity: DiagnosticSeverity.Error,
            source: "tilua",
            code: "config",
            message: problem.message,
        }
    }

    /** A file no config covers gets no types at all, which is easy to miss —
     *  so say so, once, at the top of the file. */
    const projectHint = (analysis: Analysis): Diagnostic[] => {
        const { project } = analysis
        if (project.fixed || project.config || !pathOfUri(analysis.uri)) return []
        return [{
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            severity: DiagnosticSeverity.Information,
            source: "tilua",
            code: "no-config",
            message: "No tilua.config.json applies to this file, so no types are loaded — not even `print`. "
                + "Add one to this folder or a folder above: "
                + "{ \"types\": [], \"paths\": {} }, "
                + "listing in `types` the type libraries the project has installed.",
        }]
    }

    // Any change can affect every open file that imports the changed one, or
    // shares its config, so all of them are re-checked; unchanged ones come
    // straight from the cache.
    //
    // Typing is a change per keystroke, and a sweep over every open file costs
    // far more than the gap between two of them — so the sweep waits until the
    // typing stops. Diagnostics a keystroke old are worth nothing anyway: the
    // line is still half-written. Opening a file is a single event and runs at
    // once. A change on disk comes in bursts — a build writes its outputs, a
    // sync writes the sourcemap again as Studio moves — and in a big project
    // the sourcemap alone has every module checked again, seconds of work: so
    // a burst waits for its last write too.
    let pending: NodeJS.Timeout | undefined
    const publishSoon = (): void => {
        if (pending) clearTimeout(pending)
        pending = setTimeout(() => {
            pending = undefined
            publishAll()
        }, IDLE_MS)
    }
    const publishNow = (): void => {
        if (pending) clearTimeout(pending)
        pending = undefined
        publishAll()
    }

    documents.onDidOpen(publishNow)
    documents.onDidChangeContent(publishSoon)
    // A module, config, type library or sourcemap changed outside the editor.
    connection.onDidChangeWatchedFiles(publishSoon)
    documents.onDidClose(e => {
        analyzer.forget(e.document.uri)
        void connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] })
    })

    // --- language features -------------------------------------------------
    // A request is answered synchronously, so it is a sweep of its own: every
    // file it reads is looked at once, however many modules ask about it.
    function withDocument<T>(uri: string, f: (document: TextDocument) => T, fallback: T): T {
        const document = documents.get(uri)
        return document ? analyzer.sweep(() => f(document)) : fallback
    }

    const hoverAt = (d: TextDocument, position: Position, depth: number) =>
        isLuauDocument(d) ? luauHover(analyzer.getLuau(d), position, depth) : hover(analyzer.get(d), position, depth)

    connection.onHover(p => withDocument(
        p.textDocument.uri, d => hoverAt(d, p.position, 0), null,
    ))

    // The same hover, at a level the editor asks for. LSP has no way to say
    // "and now tell me more", so an editor that offers that asks here; every
    // other one gets the shortest reading through `onHover` above.
    connection.onRequest("tilua/hover", (p: {
        textDocument: { uri: string }
        position: Position
        depth?: number
    }) => withDocument(
        p.textDocument.uri, d => hoverAt(d, p.position, Math.max(0, p.depth ?? 0)), null,
    ))

    connection.onDefinition(p => withDocument(
        p.textDocument.uri,
        d => {
            if (isLuauDocument(d)) return luau.definition(analyzer, analyzer.getLuau(d), p.position)
            const analysis = analyzer.get(d)
            // Inside an import, the definition is in the other module.
            const across = importDefinition(analyzer, analysis, p.position)
            return across !== undefined ? across : definition(analysis, p.position)
        },
        null,
    ))

    connection.onReferences(p => withDocument(
        p.textDocument.uri,
        d => isLuauDocument(d)
            ? luau.references(analyzer, analyzer.getLuau(d), p.position, p.context.includeDeclaration)
            : references(analyzer, analyzer.get(d), p.position, p.context.includeDeclaration),
        [],
    ))

    connection.onDocumentHighlight(p => withDocument(
        p.textDocument.uri, d => isLuauDocument(d) ? luau.highlights(analyzer.getLuau(d), p.position) : highlights(analyzer.get(d), p.position), [],
    ))

    connection.onDocumentSymbol(p => withDocument(
        p.textDocument.uri, d => isLuauDocument(d) ? luau.documentSymbols(analyzer.getLuau(d)) : documentSymbols(analyzer.get(d)), [],
    ))

    connection.onPrepareRename(p => withDocument(
        p.textDocument.uri,
        d => {
            const prepared = isLuauDocument(d) ? luau.prepareRename(analyzer.getLuau(d), p.position) : prepareRename(analyzer, analyzer.get(d), p.position)
            return prepared ? { range: prepared.range, placeholder: prepared.placeholder } : null
        },
        null,
    ))

    connection.onRenameRequest(p => withDocument(
        p.textDocument.uri, d => isLuauDocument(d)
            ? luau.rename(analyzer, analyzer.getLuau(d), p.position, p.newName)
            : rename(analyzer, analyzer.get(d), p.position, p.newName), null,
    ))

    // Modules completion had no time to analyze are done between requests,
    // one per turn so a request never waits behind more than one.
    let warming = false
    const warmSoon = (): void => {
        if (warming || !analyzer.warmPending) return
        warming = true
        setTimeout(() => {
            warming = false
            if (analyzer.warmNext()) warmSoon()
        }, 0)
    }

    connection.onCompletion(p => {
        const trigger = p.context?.triggerCharacter
        if (trigger === " " && !withDocument(p.textDocument.uri,
            d => isLuauDocument(d) ? spaceAsksForLuauParam(d.getText(), p.position) : spaceAsksForParam(d, p.position), false)) return []
        if (trigger === "!" && !withDocument(p.textDocument.uri, isLuauDocument, false)) return []
        const items = withDocument(p.textDocument.uri, d => isLuauDocument(d)
            ? luauCompletion(analyzer, analyzer.getLuau(d), p.position, trigger)
            : completion(analyzer, d, p.position), [])
        const incomplete = analyzer.warmPending
        warmSoon()
        // Incomplete: asked again on the next keystroke, by when the
        // skipped modules' names are in.
        return incomplete ? { isIncomplete: true, items } : items
    })

    connection.onSignatureHelp(p => withDocument(
        p.textDocument.uri, d => isLuauDocument(d) ? luau.signatureHelp(analyzer.getLuau(d), p.position) : signatureHelp(analyzer, d, p.position), null,
    ))

    connection.languages.inlayHint.on(p => withDocument(
        p.textDocument.uri, d => isLuauDocument(d) ? luauInlayHints(analyzer.getLuau(d), p.range) : inlayHints(analyzer.get(d), p.range), [],
    ))

    // The fixes ride on the diagnostics the editor hands back. Only one that
    // can be made all over the file asks for the rest of them.
    connection.onCodeAction(p => quickFixes(p.textDocument.uri, p.context.diagnostics, () => withDocument(
        p.textDocument.uri, d => isLuauDocument(d) ? luau.diagnostics(analyzer, analyzer.getLuau(d)) : diagnostics(analyzer.get(d)), [],
    )))

    documents.listen(connection)
    connection.listen()
}

/** Run the server over stdio — the transport editors launch it with. */
export function startServer(options: ServerOptions = {}): void {
    createServer(createConnection(ProposedFeatures.all), options)
}
