/**
 * `ue_migrate_assets` — move assets between Unreal projects, offline.
 *
 * Reads each package's import table to find `/Game/` dependencies, then copies the assets and (optionally)
 * their dependency chain into the destination Content tree with paths preserved, so every `/Game/`
 * reference stays valid. No editor, no export step, no plugin inside Unreal.
 *
 * `plan` is the default and never writes. `migrate` copies, and `verify` re-reads the destination to
 * confirm every dependency arrived. Dependency following is a caller choice, on by default.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import {
  buildMigrationPlan, executeMigration, verifyMigration,
} from '../lib/asset-migrate.js'

const DESCRIPTION = 'Move Unreal assets between projects offline: read each package\'s /Game/ '
  + 'dependencies and copy the assets, optionally following the whole dependency chain, preserving '
  + 'Content-relative paths so references stay valid. No editor needed. plan lists what would be '
  + 'copied without writing; migrate copies; verify confirms every dependency exists at the destination.'

/**
 * @param {any} ctx
 */
export function registerMigrateTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_migrate_assets',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['plan', 'migrate', 'verify'],
        description: 'plan: list assets and dependencies without writing. migrate: copy them. '
          + 'verify: confirm every /Game/ dependency exists in the destination.',
      },
      sourceUproject: {
        type: 'string',
        required: true,
        description: 'Absolute path to the source .uproject.',
      },
      destinationUproject: {
        type: 'string',
        description: 'Absolute path to the destination .uproject. Needed by migrate and verify.',
      },
      assetPaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Asset paths to migrate, e.g. ["/Game/UI/WBP_Menu"]. Accepts paths with or without the extension.',
      },
      includeDependencies: {
        type: 'boolean',
        description: 'Follow /Game/ dependencies recursively. Defaults to true; set false to copy only the named assets.',
      },
      maxPackages: {
        type: 'number',
        description: 'Safety bound on the number of packages in a plan. Defaults to 500, hard cap 5000.',
      },
      onConflict: {
        type: 'string',
        enum: ['skip', 'overwrite'],
        description: 'What to do when the destination already has a file. Defaults to skip.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          source: { type: 'string' },
          destination: { type: 'string' },
          files: { type: 'array', items: { type: 'object', additionalProperties: true } },
          fileCount: { type: 'integer' },
          totalBytes: { type: 'integer' },
          copied: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'array', items: { type: 'string' } },
          missing: {
            type: 'array',
            items: { type: 'object', additionalProperties: true },
          },
          errors: { type: 'array', items: { type: 'string' } },
          truncated: { type: 'boolean' },
          verified: { type: 'integer' },
          reason: { type: 'string' },
          error: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderMigrate(value) }],
    },
    async execute(args, ctx) {
      const action = typeof args.action === 'string' ? args.action : 'plan'

      /** @type {any} */
      let source
      try {
        source = inspectUproject(args.sourceUproject)
      } catch (error) {
        return {
          success: false, action, reason: 'bad-source',
          error: error instanceof Error ? error.message : String(error), files: [], warnings: [],
        }
      }
      const sourceContent = join(source.projectDir, 'Content')
      if (!existsSync(sourceContent)) {
        return {
          success: false, action, reason: 'no-source-content',
          error: `${sourceContent} does not exist.`, files: [],
        }
      }

      const rawPaths = Array.isArray(args.assetPaths) ? args.assetPaths : []
      const packages = rawPaths
        .filter((entry) => typeof entry === 'string' && entry.length > 0)
        .map((entry) => entry.replace(/\.(uasset|umap)$/i, ''))
        .filter((entry) => entry.startsWith('/Game/'))
      if (packages.length === 0) {
        return {
          success: false, action, reason: 'no-assets',
          error: 'assetPaths needs at least one /Game/... asset path.', files: [],
        }
      }

      const includeDependencies = args.includeDependencies !== false
      const plan = await buildMigrationPlan({
        sourceContentDir: sourceContent,
        packages,
        includeDependencies,
        maxPackages: typeof args.maxPackages === 'number' ? args.maxPackages : 500,
      })

      if (plan.files.length === 0) {
        return {
          success: false, action, reason: 'no-assets-found',
          error: `none of the requested assets exist under ${sourceContent}.`,
          files: [], missing: plan.missing, errors: plan.errors,
        }
      }

      if (action === 'plan') {
        const totalBytes = plan.files.reduce((sum, entry) => sum + entry.bytes, 0)
        return {
          success: true, action, source: source.absolute,
          files: plan.files, fileCount: plan.files.length, totalBytes,
          missing: plan.missing.map((pkg) => ({ package: pkg })),
          errors: plan.errors, truncated: plan.truncated,
          message: `plan: ${plan.files.length} file(s), ${(totalBytes / 1024 / 1024).toFixed(2)} MB. `
            + `${includeDependencies ? 'Dependencies included' : 'Dependencies excluded'}. No files were written.`,
        }
      }

      // migrate / verify need a destination
      if (typeof args.destinationUproject !== 'string' || args.destinationUproject.length === 0) {
        return {
          success: false, action, reason: 'no-destination',
          error: 'migrate and verify need destinationUproject.', files: [],
        }
      }
      /** @type {any} */
      let destination
      try {
        destination = inspectUproject(args.destinationUproject)
      } catch (error) {
        return {
          success: false, action, reason: 'bad-destination',
          error: error instanceof Error ? error.message : String(error), files: [],
        }
      }
      const destContent = join(destination.projectDir, 'Content')
      if (!existsSync(destContent)) {
        return {
          success: false, action, reason: 'no-destination-content',
          error: `${destContent} does not exist.`, files: [],
        }
      }

      if (action === 'verify') {
        const result = await verifyMigration({
          files: plan.files,
          destinationContentDir: destContent,
        })
        return {
          success: result.missing.length === 0,
          action, source: source.absolute, destination: destination.absolute,
          verified: result.verified,
          missing: result.missing,
          fileCount: plan.files.length,
          errors: plan.errors,
          reason: result.missing.length === 0 ? undefined : 'missing-dependencies',
          message: result.missing.length === 0
            ? `${result.verified} package(s) verified: every /Game/ dependency exists at the destination.`
            : `${result.missing.length} dependency reference(s) missing at the destination.`,
        }
      }

      // migrate
      const result = executeMigration({
        files: plan.files,
        sourceContentDir: sourceContent,
        destinationContentDir: destContent,
        onConflict: args.onConflict === 'overwrite' ? 'overwrite' : 'skip',
      })
      return {
        success: result.errors.length === 0,
        action, source: source.absolute, destination: destination.absolute,
        copied: result.copied, skipped: result.skipped,
        fileCount: result.copied.length,
        missing: plan.missing.map((pkg) => ({ package: pkg })),
        errors: [...plan.errors, ...result.errors],
        truncated: plan.truncated,
        reason: result.errors.length === 0 ? undefined : 'copy-failed',
        message: `copied ${result.copied.length} file(s), skipped ${result.skipped.length}`
          + `${result.errors.length === 0 ? '' : `, ${result.errors.length} error(s)`}.`,
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderMigrate(value) {
  if (value.success !== true) return `ue_migrate_assets: ${value.error ?? value.message ?? 'failed'}`
  const lines = [
    `${value.action} — ${value.fileCount ?? value.files?.length ?? 0} file(s)`
    + `${value.totalBytes !== undefined ? ` (${(value.totalBytes / 1024 / 1024).toFixed(2)} MB)` : ''}`,
  ]
  if (value.action === 'plan') {
    for (const file of (value.files ?? []).slice(0, 40)) {
      lines.push(`  ${file.root ? '*' : ' '} ${file.package}`)
    }
  } else if (value.action === 'migrate') {
    lines.push(`  copied: ${(value.copied ?? []).length}, skipped: ${(value.skipped ?? []).length}`)
  } else if (value.action === 'verify') {
    lines.push(`  verified: ${value.verified ?? 0}, missing: ${(value.missing ?? []).length}`)
  }
  if (value.message !== undefined) lines.push(value.message)
  return lines.join('\n')
}
