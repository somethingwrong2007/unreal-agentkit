/**
 * Whether a project declares a plugin, and the exact edit to make if it does not.
 *
 * `Json Blueprint Utilities` ships with the engine but declares `"EnabledByDefault": false`
 * (`Engine/Plugins/JsonBlueprintUtilities/JsonBlueprintUtilities.uplugin`), so every project has to
 * opt in. Telling a caller "enable the plugin" without saying where is the difference between a fix
 * and a hunt, so this reads the `.uproject` and produces the snippet to paste.
 *
 * @module unreal-agentkit/lib/uproject-plugins
 */

// @ts-check

import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'

/** The plugin that provides JSON export to Blueprint, as the engine descriptor names it. */
export const JSON_BLUEPRINT_PLUGIN = 'JsonBlueprintUtilities'

/**
 * @typedef {object} PluginCheck
 * @property {boolean} declared Whether a `Plugins` entry with this name exists.
 * @property {boolean} enabled Whether it is declared and not explicitly disabled.
 * @property {string} file The `.uproject` that was read.
 * @property {string} [snippet] The JSON to add, when it is missing.
 * @property {string} [hint] What to do, in one sentence.
 * @property {string} [error] Why the file could not be read, when it could not.
 */

/**
 * Look for the JSON Blueprint plugin in a project file.
 *
 * @param {string} uprojectPath
 * @returns {PluginCheck}
 */
export function checkJsonBlueprintPlugin(uprojectPath) {
  const file = basename(uprojectPath)

  if (!existsSync(uprojectPath)) {
    return { declared: false, enabled: false, file, error: `${file} does not exist` }
  }

  /** @type {any} */
  let document
  try {
    // The engine writes a UTF-8 BOM for some editors; JSON.parse rejects it.
    document = JSON.parse(readFileSync(uprojectPath, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    return {
      declared: false,
      enabled: false,
      file,
      error: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const plugins = Array.isArray(document?.Plugins) ? document.Plugins : []
  const entry = plugins.find((plugin) => plugin?.Name === JSON_BLUEPRINT_PLUGIN)

  if (entry !== undefined && entry.Enabled !== false) {
    return { declared: true, enabled: true, file }
  }

  // `Enabled: false` on a declared plugin is its own case: the fix is to flip the field, not to add
  // a second entry, which would silently do nothing.
  if (entry !== undefined) {
    return {
      declared: true,
      enabled: false,
      file,
      snippet: `{ "Name": "${JSON_BLUEPRINT_PLUGIN}", "Enabled": true }`,
      hint: `${file} declares ${JSON_BLUEPRINT_PLUGIN} but sets "Enabled": false. Change that entry to true.`,
    }
  }

  return {
    declared: false,
    enabled: false,
    file,
    snippet: `"Plugins": [\n\t\t{ "Name": "${JSON_BLUEPRINT_PLUGIN}", "Enabled": true }\n\t]`,
    hint: `Add ${JSON_BLUEPRINT_PLUGIN} to ${file}, then restart the editor. It ships with the engine but is `
      + 'not enabled by default, so every project has to opt in.',
  }
}

/**
 * Describe the missing plugin for a tool result: the file, the snippet, and what it buys.
 *
 * @param {string} uprojectPath
 * @returns {{ message: string, snippet?: string, file: string }}
 */
export function describeJsonPluginGap(uprojectPath) {
  const check = checkJsonBlueprintPlugin(uprojectPath)
  if (check.enabled) {
    return {
      file: check.file,
      message: `${JSON_BLUEPRINT_PLUGIN} is enabled in ${check.file}, so the editor fallback should have the JSON `
        + 'export API. If it still failed, the plugin may need the editor restarted after being enabled.',
    }
  }

  if (check.error !== undefined) {
    return { file: check.file, message: check.error }
  }

  return {
    file: check.file,
    ...(check.snippet === undefined ? {} : { snippet: check.snippet }),
    message: check.hint ?? `Enable ${JSON_BLUEPRINT_PLUGIN} in ${check.file}.`,
  }
}