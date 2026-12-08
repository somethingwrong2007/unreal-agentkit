/**
 * `ue_plugins` — discover which plugins a project actually runs, from where, and why.
 *
 * `ue_project` only counted `Enabled: true` entries in the .uproject. That is not the effective set:
 * a plugin with no `EnabledByDefault` key is on by default, `EnabledByDefault: false` needs an opt-in,
 * and an `"Enabled": false` entry overrides both. An agent working from the declared list alone misses
 * most of the picture — including plugins that are running right now.
 *
 * The default answer is deliberately compact: enabled plugins and project-owned plugins, with a
 * filter and a verbose mode for the full 900+ engine plugins. A full dump would bury the answer in
 * the context the agent has to work with.
 */
import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { discoverPlugins, enginePluginsRoot } from '../lib/plugins.js'

const DESCRIPTION = 'Discover the plugins a project actually uses: project-owned and engine plugins, '
  + 'effective enabled state (including EnabledByDefault), where each comes from, and why. Offline, '
  + 'from .uproject and .uplugin files; no editor needed. Defaults to a compact list of enabled and '
  + 'project-owned plugins; use filter or verbose for the full set.'

/**
 * @param {any} ctx
 */
export function registerPluginsTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_plugins',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      action: {
        type: 'string',
        enum: ['list', 'find', 'summary'],
        description: 'list: the compact default set. find: only plugins whose name matches filter. '
          + 'summary: counts and the disabled-but-declared list, no full inventory.',
      },
      filter: {
        type: 'string',
        description: 'Case-insensitive substring for find, e.g. "Json" or "Lua".',
      },
      enabledOnly: {
        type: 'boolean',
        description: 'In list, show only enabled plugins. Defaults to false, which includes disabled project-owned ones.',
      },
      verbose: {
        type: 'boolean',
        description: 'Include all engine plugins, not just the enabled ones. Defaults to false.',
      },
      includeEngine: {
        type: 'boolean',
        description: 'Scan engine plugins at all. Defaults to true; set false for a faster project-only answer.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          project: { type: 'string' },
          plugins: { type: 'array', items: { type: 'object', additionalProperties: true } },
          pluginCount: { type: 'integer' },
          counts: { type: 'object', additionalProperties: true },
          disabledDeclared: { type: 'array', items: { type: 'string' } },
          unresolved: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
          error: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderPlugins(value) }],
    },
    async execute(args, ctx) {
      let project
      try {
        project = inspectUproject(args.uprojectPath)
      } catch (error) {
        return {
          success: false, action: args.action ?? 'list', reason: 'bad-uproject',
          error: error instanceof Error ? error.message : String(error), plugins: [], warnings: [],
        }
      }

      const action = typeof args.action === 'string' ? args.action : 'list'
      const discovered = discoverPlugins({
        uprojectPath: project.absolute,
        projectDir: project.projectDir,
        enginePluginsRoot: enginePluginsRoot(project),
        includeEngine: args.includeEngine !== false,
      })

      let plugins = discovered.plugins
      if (action === 'find') {
        if (typeof args.filter !== 'string' || args.filter.length === 0) {
          return {
            success: false, action: 'find', reason: 'no-filter',
            error: 'find needs a filter: a case-insensitive substring of the plugin name.',
            project: project.absolute, plugins: [], warnings: discovered.warnings,
          }
        }
        const needle = args.filter.toLowerCase()
        plugins = plugins.filter((plugin) => plugin.name.toLowerCase().includes(needle))
      } else if (action === 'summary') {
        const disabledDeclared = plugins
          .filter((plugin) => plugin.declared === true && plugin.enabled === false)
          .map((plugin) => plugin.name)
        return {
          success: true, action: 'summary', project: project.absolute,
          counts: discovered.counts,
          disabledDeclared,
          unresolved: plugins.filter((plugin) => plugin.unresolved === true).map((plugin) => plugin.name),
          pluginCount: plugins.length,
          warnings: discovered.warnings,
          message: `${discovered.counts.enabled} enabled of ${discovered.counts.total} known; `
            + `${disabledDeclared.length} declared-but-disabled.`,
        }
      } else {
        // list: compact by default. Enabled plugins and everything the project owns; an agent asking
        // about a specific disabled engine plugin can use find or verbose.
        if (args.verbose !== true) {
          plugins = plugins.filter((plugin) => plugin.enabled === true || plugin.origin === 'project')
        }
        if (args.enabledOnly === true) plugins = plugins.filter((plugin) => plugin.enabled === true)
      }

      return {
        success: true, action, project: project.absolute,
        plugins, pluginCount: plugins.length,
        counts: discovered.counts,
        warnings: discovered.warnings,
        message: `${plugins.length} plugin(s) shown of ${discovered.counts.total} known to the project.`,
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderPlugins(value) {
  if (value.success !== true) return `ue_plugins: ${value.error ?? value.message ?? 'failed'}`
  if (value.action === 'summary') {
    const c = value.counts ?? {}
    const lines = [
      `${value.project} — ${c.enabled ?? 0} enabled of ${c.total ?? 0} known`,
      `  project-owned: ${c.projectOwned ?? 0} | engine: ${c.engineOwned ?? 0} | declared: ${c.declared ?? 0}`,
    ]
    if ((value.disabledDeclared ?? []).length > 0) {
      lines.push(`  declared but disabled: ${value.disabledDeclared.join(', ')}`)
    }
    if ((value.unresolved ?? []).length > 0) {
      lines.push(`  declared but no descriptor found: ${value.unresolved.join(', ')}`)
    }
    return lines.join('\n')
  }
  const lines = [`${value.project} — ${value.pluginCount ?? 0} plugin(s)`]
  for (const plugin of value.plugins ?? []) {
    const flag = plugin.enabled === true ? 'on ' : 'off'
    lines.push(`  ${flag} ${plugin.name} [${plugin.origin}] — ${plugin.reason}`)
  }
  for (const warning of value.warnings ?? []) lines.push(`! ${warning}`)
  return lines.join('\n')
}
