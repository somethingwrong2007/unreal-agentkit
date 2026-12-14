/**
 * ue-code-pipeline — headless Unreal process orchestration for C++-from-Blueprint
 * translation work.
 *
 * Three narrow tools, no MCP client, no editor-resident dependency:
 * - `ue_compile` builds one target while holding its engine's exclusive lease.
 * - `ue_editor_session` runs one headless UnrealEditor-Cmd invocation.
 * - `ue_blueprint_export` exports a Blueprint as AI-friendly structured data.
 *
 * @module unreal-agentkit
 */

// @ts-check

import { EngineGate } from './src/lib/gate.js'
import { registerCompileTool } from './src/tools/compile.js'
import { registerEditorSessionTool, createSessionRunner } from './src/tools/editor-session.js'
import { registerBlueprintExportTool } from './src/tools/blueprint-export.js'
import { registerAssetOpTool } from './src/tools/asset-op.js'
import { registerLogTool } from './src/tools/log.js'
import { registerWorkspaceTool } from './src/tools/workspace.js'
import { registerSymbolsTool } from './src/tools/symbols.js'
import { installWriteGuard } from './src/guard.js'
import { registerSimilarTool } from './src/tools/similar.js'
import { registerMemoryTool, memoryForPrompt } from './src/tools/memory.js'
import { registerProjectTool } from './src/tools/project.js'
import { registerVerifyTool } from './src/tools/verify.js'
import { registerNavigateTool } from './src/tools/navigate.js'
import { registerReadSymbolTool } from './src/tools/read-symbol.js'
import { registerEditTool } from './src/tools/edit.js'
import { registerSpecTool } from './src/tools/spec.js'
import { registerCheckTool } from './src/tools/check.js'
import { registerSlateVerifyTool } from './src/tools/slate-verify.js'
import { registerDataExportTool, registerDataExportEditorTool } from './src/tools/data-export.js'
import { registerMaterialAuditTool } from './src/tools/material-audit.js'
import { registerUmgExportTool } from './src/tools/umg-export.js'
import { registerPluginsTool } from './src/tools/plugins.js'
import { registerAssetSearchTool } from './src/tools/asset-search.js'
import { registerEditorProcessTool } from './src/tools/editor-process.js'
import { registerMigrateTool } from './src/tools/migrate.js'
import { registerApiTool } from './src/tools/api.js'
import { registerAssetRefsTool } from './src/tools/asset-refs.js'

export const name = 'unreal-agentkit'

// The prompt service is declared because the memory section needs it. The section
// itself is still skipped when the host composes no prompt.
export const inject = ['tools', 'systemPrompt']



/**
 * @param {any} ctx
 * @param {Partial<{ engineRoot: string, compileTimeoutSeconds: number, editorTimeoutSeconds: number }>} [config]
 */
export function apply(ctx, config = {}) {
  const engineRoot = config.engineRoot === undefined || config.engineRoot.trim().length === 0
    ? undefined
    : config.engineRoot.trim()

  // A cold full build of a large UE project routinely passes ten minutes, and a batch
  // commandlet easily passes five. Defaults are deliberately generous; a caller that
  // knows its project can always lower them, and `nearTimeout` warns before the wall.
  const compileTimeoutSeconds = config.compileTimeoutSeconds ?? 1200
  const editorTimeoutSeconds = config.editorTimeoutSeconds ?? 600

  // One exclusive resource per engine: a build and an editor session cannot overlap,
  // and UBT serializes builds within an engine regardless of module.
  const gate = new EngineGate()

  /** The single editor-session runner; the export fallback reuses it. */
  const runEditorSession = createSessionRunner({
    configuredEngineRoot: engineRoot,
    defaultTimeoutSeconds: editorTimeoutSeconds,
    gate,
  })

  registerCompileTool(ctx, {
    gate,
    configuredEngineRoot: engineRoot,
    defaultTimeoutSeconds: compileTimeoutSeconds,
  })

  registerEditorSessionTool(ctx, {
    configuredEngineRoot: engineRoot,
    defaultTimeoutSeconds: editorTimeoutSeconds,
    runner: runEditorSession,
  })

  registerLogTool(ctx)
  registerWorkspaceTool(ctx)
  registerSymbolsTool(ctx, { configuredEngineRoot: engineRoot })
  registerSimilarTool(ctx)
  registerMemoryTool(ctx)
  registerProjectTool(ctx, { configuredEngineRoot: engineRoot })
  registerNavigateTool(ctx)
  registerReadSymbolTool(ctx)
  registerEditTool(ctx)
  registerSpecTool(ctx)
  registerCheckTool(ctx)
  registerSlateVerifyTool(ctx)
  registerDataExportTool(ctx, {
    runEditorSession,
    defaultTimeoutSeconds: editorTimeoutSeconds,
  })
  registerApiTool(ctx, { engineRoot })
  registerDataExportEditorTool(ctx, {
    runEditorSession,
    defaultTimeoutSeconds: editorTimeoutSeconds,
  })
  registerMaterialAuditTool(ctx, {
    runEditorSession,
    defaultTimeoutSeconds: editorTimeoutSeconds,
  })
  registerUmgExportTool(ctx, {
    runEditorSession,
    defaultTimeoutSeconds: editorTimeoutSeconds,
  })
  registerPluginsTool(ctx)
  registerAssetSearchTool(ctx)
  registerEditorProcessTool(ctx)
  registerMigrateTool(ctx)

  // Inject what the project already taught earlier sessions. This is the part that
  // removes the amnesia: the agent starts knowing the conventions and pitfalls
  // instead of rediscovering them.
  installMemoryContext(ctx)

  // Keeps agent writes out of engine-owned directories and out of Content/.
  installWriteGuard(ctx)

  registerAssetOpTool(ctx, {
    runEditorSession,
    defaultTimeoutSeconds: editorTimeoutSeconds,
  })

  registerAssetRefsTool(ctx, {
    runEditorSession,
    defaultTimeoutSeconds: editorTimeoutSeconds,
  })

  registerVerifyTool(ctx, { runEditorSession })

  registerBlueprintExportTool(ctx, {
    engineRoot,
    runEditorSession,
    log: (/** @type {string} */ msg) => debugLog(ctx, msg),
  })
}

/**
 * Add the project's recorded memory to the system prompt.
 *
 * The section is computed lazily so it reflects the current file, and returns an
 * empty string when there is no memory, which keeps the prompt unchanged for a
 * project that has not been worked on yet.
 *
 * @param {any} ctx
 */
function installMemoryContext(ctx) {
  // Optional access only: resolving a service this plugin did not inject throws in
  // Cordis, and an exception raised here would fail prompt assembly for every tool.
  let systemPrompt
  try {
    systemPrompt = ctx.get === undefined ? undefined : ctx.get('systemPrompt')
  } catch {
    return
  }
  if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') return

  systemPrompt.section({
    name: 'unreal-agentkit:memory',
    order: 55,
    // Every failure returns an empty string: a memory file that cannot be read must
    // never break the session, and must never affect another tool's availability.
    text: () => {
      try {
        const projectDir = resolveProjectDir(ctx)
        if (projectDir === undefined) return ''
        const summary = memoryForPrompt(projectDir, 40)
        if (summary.length === 0) return ''
        return [
          'Durable facts recorded about this Unreal project. Trust them over guesswork;',
          'entries marked possibly stale had their source change, so confirm before relying on them.',
          'Record new facts with ue_memory, and read a module\'s cold notes with',
          'ue_memory action:recall module:<name> before changing that module.',
          '',
          summary,
        ].join('\n')
      } catch {
        return ''
      }
    },
  })
}

/**
 * Best-effort project directory for the current session.
 *
 * Each source is probed defensively: reading a service the plugin did not inject
 * throws, so nothing here may propagate.
 *
 * @param {any} ctx
 * @returns {string|undefined}
 */
function resolveProjectDir(ctx) {
  /** @type {unknown[]} */
  const candidates = []

  try {
    const workingDirectory = ctx.get === undefined ? undefined : ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      if (typeof workingDirectory.current === 'function') candidates.push(workingDirectory.current())
      if (typeof workingDirectory.path === 'string') candidates.push(workingDirectory.path)
    }
  } catch {
    // A host without the service simply falls through to the process directory.
  }

  try {
    candidates.push(process.cwd())
  } catch {
    // Ignore.
  }

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

/**
 * Emit a debug line when the host provides a logger.
 *
 * `logger` is not injected, so reading it can throw in Cordis; optional chaining does
 * not help because the property getter itself is what throws. Debug output is never
 * worth failing a tool call over.
 *
 * @param {any} ctx
 * @param {string} message
 */
function debugLog(ctx, message) {
  try {
    const logger = ctx.get === undefined ? undefined : ctx.get('logger')
    if (logger !== undefined && typeof logger.debug === 'function') logger.debug(message)
  } catch {
    // No logger is fine.
  }
}
