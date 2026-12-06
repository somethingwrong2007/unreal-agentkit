/**
 * `ue_edit` — structural C++ edits that are correct by construction.
 *
 * The value is not fewer keystrokes; it is that the reflection macro placement, the access
 * specifier, the include order and the Build.cs array syntax stop being the agent's
 * problem. Each operation returns the new text and what it did, so the caller can review
 * the result instead of discovering a formatting error at the next compile.
 *
 * @module unreal-agentkit/src/tools/edit
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import {
  addUProperty, addUFunction, addInclude, scaffoldClass, addModuleDependency, functionStub,
  documentationWarnings, insertMember,
} from '../lib/edit.js'
import {
  interfaceHeader, interfaceSource, delegateDeclaration, logCategory, replicatedProperty, tableRowStruct, prefixNote,
} from '../lib/edit-presets.js'
import {
  readTextFile, detectStyle, applyStyle, encodeText, projectStyle,
} from '../lib/encoding.js'
import { claimPaths, sessionIdOf } from '../lib/claims.js'
import { scaffoldSlate, scanSlateSource, SLATE_PRESETS } from '../lib/slate.js'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'

const DESCRIPTION = 'Apply structural C++ edits with the Unreal formatting rules built in: add a UPROPERTY or '
  + 'UFUNCTION at a valid position under the right access specifier, insert an #include before the generated '
  + 'header, scaffold a new UCLASS pair, or add a Build.cs module dependency sorted and deduplicated. '
  + 'Returns the resulting text and what changed.'

/**
 * @param {any} ctx
 */
export function registerEditTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_edit',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['add_uproperty', 'add_ufunction', 'add_include', 'scaffold_class', 'scaffold_slate',
          'add_interface', 'add_delegate', 'add_log_category', 'add_replicated_property', 'add_table_row_struct',
          'add_module_dependency'],
        description: 'add_uproperty / add_ufunction: declare a reflected member. add_include: insert an include in '
          + 'the conventional position. scaffold_class: create a header and source pair. '
          + 'add_module_dependency: add a module to a Build.cs.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      file: {
        type: 'string',
        description: 'Project-relative path to edit. Required for the add_* actions.',
      },
      className: {
        type: 'string',
        description: 'The class to edit, and the name of the class to scaffold.',
      },
      type: {
        type: 'string',
        description: 'For add_uproperty: the member type, e.g. float or TArray<AActor*>.',
      },
      returnType: {
        type: 'string',
        description: 'For add_ufunction: return type. Defaults to void.',
      },
      name: {
        type: 'string',
        description: 'For add_uproperty / add_ufunction: the member name.',
      },
      specifiers: {
        type: 'string',
        description: 'Comma-separated macro specifiers, e.g. "EditAnywhere, BlueprintReadWrite, Replicated".',
      },
      category: {
        type: 'string',
        description: 'Shorthand for Category="...".',
      },
      defaultValue: {
        type: 'string',
        description: 'For add_uproperty: initialiser, e.g. 100.0f.',
      },
      include: {
        type: 'string',
        description: 'For add_include: the path inside the quotes, e.g. Components/StaticMeshComponent.h.',
      },
      parentClass: {
        type: 'string',
        description: 'For scaffold_class: the parent class, e.g. AActor or UActorComponent.',
      },
      module: {
        type: 'string',
        description: 'For scaffold_class: the module that owns the new class. For add_module_dependency: the module to add.',
      },
      scope: {
        type: 'string',
        enum: ['public', 'private'],
        description: 'For add_module_dependency: which dependency list. Defaults to private.',
      },
      preset: {
        type: 'string',
        enum: Object.keys(SLATE_PRESETS),
        description: 'For scaffold_slate: the layout to generate. '
          + Object.entries(SLATE_PRESETS).map(([name, description]) => `${name} — ${description}`).join(' '),
      },
      items: {
        type: 'array',
        description: 'For scaffold_slate: the child rows, as {label} or {widget}. Omit for TODO placeholders.',
        items: { type: 'object', additionalProperties: true },
      },
      functions: {
        type: 'array',
        description: 'For add_interface: the interface functions as {name, params, returns}.',
        items: { type: 'object', additionalProperties: true },
      },
      params: {
        type: 'string',
        description: 'For add_ufunction: the parameter list as written, e.g. "float Amount, bool bIgnore".',
      },
      delegateParams: {
        type: 'array',
        description: 'For add_delegate: each parameter as {type, name}. Order matters: the macro takes type then name.',
        items: { type: 'object', additionalProperties: true },
      },
      fields: {
        type: 'array',
        description: 'For add_table_row_struct: each field as {type, name, category}.',
        items: { type: 'object', additionalProperties: true },
      },
      cppFile: {
        type: 'string',
        description: 'For add_log_category and add_replicated_property: the .cpp that receives the definition. '
          + 'Defaults to the .cpp beside the header.',
      },
      withTick: {
        type: 'boolean',
        description: 'For scaffold_class: also declare and define Tick. Defaults to false.',
      },
      writeSourceStub: {
        type: 'boolean',
        description: 'For add_ufunction: also append the definition stub to the matching .cpp. Defaults to false.',
      },
      dryRun: {
        type: 'boolean',
        description: 'Report the result without writing. Defaults to false.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          written: { type: 'array', items: { type: 'string' } },
          notes: { type: 'array', items: { type: 'string' } },
          preview: { type: 'string' },
          encoding: { type: 'string' },
          style: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderEdit(value) }],
    },
    async execute(args, exec) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const dryRun = args.dryRun === true

        // A write is the clearest possible statement of ownership, so it claims automatically.
        // Without this, attribution could only say "unowned" unless a caller remembered to claim
        // first — which nothing did, so a session's own errors never counted as its own.
        const claimWritten = (/** @type {string[]} */ paths) => {
          if (dryRun || paths.length === 0) return
          try {
            claimPaths({
              projectDir: project.projectDir,
              session: sessionIdOf(exec),
              paths,
              note: 'auto: written by ue_edit',
            })
          } catch {
            // A failed claim must not fail an edit that already landed.
          }
        }

        // New-file presets share one shape: generate a header, refuse to overwrite, apply the project
        // style, then claim it as this session's work.
        const writeNewHeader = (/** @type {string} */ className, /** @type {string} */ content, /** @type {string[]} */ notes) => {
          const module = typeof args.module === 'string' && args.module.length > 0
            ? args.module
            : defaultModule(project.projectDir)
          if (module === undefined) return failure(args.action, 'module is required: no Source/<Module> directory could be inferred.')

          const headerPath = join(project.projectDir, 'Source', module, 'Public', `${className}.h`)
          if (existsSync(headerPath)) {
            return failure(args.action, `${relative(project.projectDir, headerPath)} already exists; refusing to overwrite.`)
          }
          /** @type {string[]} */
          const written = []
          if (dryRun !== true) {
            mkdirSync(dirname(headerPath), { recursive: true })
            const style = projectStyle(project.projectDir)
            const styled = applyStyle(content, style, detectStyle(content, style))
            writeFileSync(headerPath, Buffer.from(styled.text, 'utf8'))
            written.push(relative(project.projectDir, headerPath).replace(/\\/g, '/'))
            try {
              claimPaths({
                projectDir: project.projectDir,
                session: sessionIdOf(exec),
                paths: written,
                note: 'auto: written by ue_edit',
              })
            } catch {
              // A failed claim must not fail an edit that already landed.
            }
          }
          return {
            success: true,
            action: args.action,
            changed: true,
            written,
            notes,
            preview: content,
            message: dryRun === true
              ? `Dry run: would create Source/${module}/Public/${className}.h.`
              : `Created ${written.join(', ')}.`,
          }
        }

        if (args.action === 'add_interface') {
          if (typeof args.className !== 'string' || args.className.length === 0) {
            return failure(args.action, 'className is required for add_interface (e.g. IMyInterface).')
          }
          const ifaceName = args.className.startsWith('I') ? args.className : `I${args.className}`
          const content = interfaceHeader({
            className: ifaceName,
            ...(args.category === undefined ? {} : { category: args.category }),
            ...(Array.isArray(args.functions) ? { functions: args.functions } : {}),
          })
          const notes = [
            `declares ${ifaceName} and U${ifaceName.slice(1)}; implementers inherit ${ifaceName} only`,
            'a BlueprintNativeEvent function is implemented as <Name>_Implementation in the implementing class',
            // GENERATED_UINTERFACE_BODY() declares the UObject constructor without defining it, so the
            // header alone links as an unresolved symbol.
            'U<Name> needs a constructor definition in a .cpp; one is generated beside it',
            ...(prefixNote('interface', ifaceName) === undefined ? [] : [prefixNote('interface', ifaceName)]),
          ]
          const written = writeNewHeader(ifaceName, content, notes.filter((note) => typeof note === 'string'))
          if (written.success !== true || dryRun === true) return written

          const module = typeof args.module === 'string' && args.module.length > 0 ? args.module : defaultModule(project.projectDir)
          if (module === undefined) return written
          const cppPath = join(project.projectDir, 'Source', module, 'Private', `${ifaceName}.cpp`)
          if (!existsSync(cppPath)) {
            mkdirSync(dirname(cppPath), { recursive: true })
            const style = projectStyle(project.projectDir)
            const source = interfaceSource({ className: ifaceName })
            const styled = applyStyle(source, style, detectStyle(source, style))
            writeFileSync(cppPath, Buffer.from(styled.text, 'utf8'))
            written.written = [...written.written, relative(project.projectDir, cppPath).replace(/\\/g, '/')]
            written.message = written.message.replace(/\.$/, '') + ' and its constructor .cpp.'
          }
          return written
        }

        if (args.action === 'add_table_row_struct') {
          if (typeof args.className !== 'string' || args.className.length === 0) {
            return failure(args.action, 'className is required for add_table_row_struct (e.g. FMyRow).')
          }
          const structName = args.className.startsWith('F') ? args.className : `F${args.className}`
          const content = tableRowStruct({
            structName,
            ...(args.category === undefined ? {} : { category: args.category }),
            ...(Array.isArray(args.fields) ? { fields: args.fields } : {}),
          })
          const notes = [
            'derives FTableRowBase, which is what makes the struct usable as a DataTable row',
            'the include is Engine/DataTable.h — not EngineMinimal.h',
            ...(prefixNote('struct', structName) === undefined ? [] : [prefixNote('struct', structName)]),
          ]
          return writeNewHeader(structName, content, notes.filter((note) => typeof note === 'string'))
        }

        if (args.action === 'scaffold_slate') {
          if (typeof args.className !== 'string' || args.className.length === 0) {
            return failure(args.action, 'className is required for scaffold_slate.')
          }
          if (typeof args.preset !== 'string' || !(args.preset in SLATE_PRESETS)) {
            return failure(args.action, `preset must be one of ${Object.keys(SLATE_PRESETS).join(', ')}.`)
          }
          const scaffold = scaffoldSlate({
            className: args.className,
            preset: /** @type {any} */ (args.preset),
            ...(Array.isArray(args.items) ? { items: args.items } : {}),
          })
          if (scaffold.header.length === 0) {
            return failure(args.action, scaffold.notes.join('; '))
          }

          // The generated shape is checked by the same rules that check a hand-written widget:
          // a template that violated its own rules would be worse than no template.
          // The header carries the members the source assigns to, so both are scanned as a pair.
          const headerIssues = scanSlateSource(scaffold.header)
          const sourceIssues = scanSlateSource(scaffold.source, undefined, { declarations: scaffold.header })
          const issues = [...headerIssues, ...sourceIssues]

          const module = typeof args.module === 'string' && args.module.length > 0
            ? args.module
            : defaultModule(project.projectDir)
          if (module === undefined) {
            return failure(args.action, 'module is required: no Source/<Module> directory could be inferred.')
          }
          const baseDir = join(project.projectDir, 'Source', module)
          const headerPath = join(baseDir, 'Public', `${args.className}.h`)
          const sourcePath = join(baseDir, 'Private', `${args.className}.cpp`)

          const style = projectStyle(project.projectDir)
          /** @type {string[]} */
          const written = []
          if (args.dryRun !== true) {
            for (const [path, content] of [[headerPath, scaffold.header], [sourcePath, scaffold.source]]) {
              if (existsSync(path)) {
                return failure(args.action, `${relative(project.projectDir, path)} already exists; refusing to overwrite.`)
              }
              mkdirSync(dirname(path), { recursive: true })
              const styled = applyStyle(content, style, detectStyle(content, style))
              writeFileSync(path, Buffer.from(styled.text, 'utf8'))
              written.push(relative(project.projectDir, path).replace(/\\/g, '/'))
            }
          }

          claimWritten(written)
          return {
            success: issues.filter((issue) => issue.severity === 'error').length === 0,
            action: args.action,
            changed: true,
            written,
            notes: [
              ...scaffold.notes,
              ...issues.map((issue) => `[${issue.severity}] ${issue.rule} at line ${issue.line}: ${issue.suggestion}`),
            ],
            preview: scaffold.source,
            message: args.dryRun === true
              ? `Dry run: would create ${args.className}.h and .cpp (preset ${args.preset}) in module ${module}.`
              : `Created ${args.className}.h and .cpp (preset ${args.preset}) in module ${module}.`,
          }
        }

        if (args.action === 'scaffold_class') {
          if (typeof args.className !== 'string' || args.className.length === 0) {
            return failure(args.action, 'className is required for scaffold_class.')
          }
          const module = typeof args.module === 'string' && args.module.length > 0
            ? args.module
            : defaultModule(project.projectDir)
          if (module === undefined) {
            return failure(args.action, 'module is required: no Source/<Module> directory could be inferred.')
          }
          const scaffold = scaffoldClass({
            className: args.className,
            parentClass: typeof args.parentClass === 'string' && args.parentClass.length > 0 ? args.parentClass : 'AActor',
            module,
            ...(args.withTick === true ? { withTick: true } : {}),
          })

          const baseDir = join(project.projectDir, 'Source', module)
          const headerPath = join(baseDir, 'Public', `${args.className}.h`)
          const sourcePath = join(baseDir, 'Private', `${args.className}.cpp`)

          // A new file has no convention of its own, so it takes the project's, which is what
          // .editorconfig exists to state.
          const style = projectStyle(project.projectDir)
          /** @type {string[]} */
          const written = []
          if (!dryRun) {
            for (const [path, content] of [[headerPath, scaffold.header], [sourcePath, scaffold.source]]) {
              if (existsSync(path)) {
                return failure(args.action, `${relative(project.projectDir, path)} already exists; refusing to overwrite.`)
              }
              mkdirSync(dirname(path), { recursive: true })
              // `content` is generated with LF and spaces; convert it to the project style.
              const styled = applyStyle(content, style, detectStyle(content, style))
              writeFileSync(path, Buffer.from(styled.text, 'utf8'))
              written.push(relative(project.projectDir, path).replace(/\\/g, '/'))
            }
          }

          claimWritten(written)
          return {
            success: true,
            action: args.action,
            changed: true,
            written,
            notes: scaffold.notes,
            preview: scaffold.header,
            message: dryRun
              ? `Dry run: would create ${args.className}.h and .cpp in module ${module}.`
              : `Created ${written.join(' and ')} in module ${module}.`,
          }
        }

        if (args.action === 'add_module_dependency') {
          if (typeof args.module !== 'string' || args.module.length === 0) {
            return failure(args.action, 'module is required for add_module_dependency.')
          }
          // The file to edit belongs to *this* project's module; `module` is the dependency being
          // added to it. Looking up a Build.cs named after the dependency finds nothing.
          const targetModule = defaultModule(project.projectDir)
          if (targetModule === undefined) {
            return failure(args.action, 'cannot infer which module owns the dependency list: no Source/<Module> was found.')
          }
          const buildCs = findBuildCs(project.projectDir, args.file, targetModule)
          if (buildCs === undefined) {
            return failure(args.action, `no *.Build.cs found for module ${args.module}.`)
          }
          const source = readTextFile(buildCs)
          const original = source.text
          const plan = addModuleDependency(original, {
            module: args.module,
            ...(args.scope === 'public' ? { scope: 'public' } : { scope: 'private' }),
          })
          if (plan.changed && !dryRun) {
            const style = detectStyle(original)
            const styled = applyStyle(plan.text, style, detectStyle(plan.text, style))
            writeFileSync(buildCs, encodeText(styled.text, source.encoding))
          }
          const buildCsWritten = plan.changed && !dryRun ? [relative(project.projectDir, buildCs).replace(/\\/g, '/')] : []
          claimWritten(buildCsWritten)
          return {
            success: true,
            action: args.action,
            changed: plan.changed,
            written: buildCsWritten,
            notes: plan.notes,
            preview: plan.changed ? excerptAround(plan.text, args.module) : '',
          }
        }

        // File-based actions.
        if (typeof args.file !== 'string' || args.file.length === 0) {
          return failure(args.action, `file is required for ${args.action}.`)
        }
        const absolute = join(project.projectDir, args.file)
        if (!existsSync(absolute)) {
          return failure(args.action, `${args.file} does not exist in this project.`)
        }
        // Decode whatever the file actually is: a GBK header read as UTF-8 would corrupt every
        // Chinese comment in the result, and the damage would only surface later.
        const source = readTextFile(absolute)
        const original = source.text
        const originalEncoding = source.encoding

        /** @type {{ changed: boolean, text: string, notes: string[] }} */
        let plan

        if (args.action === 'add_delegate') {
          if (typeof args.name !== 'string' || args.name.length === 0) {
            return failure(args.action, 'name is required for add_delegate (e.g. FOnThingHappened).')
          }
          const generated = delegateDeclaration({
            name: args.name,
            ...(Array.isArray(args.delegateParams) ? { params: args.delegateParams } : {}),
            ...(args.scope === 'single' ? { kind: 'single' } : {}),
          })
          // A delegate is declared at file scope, so it goes after the includes rather than into a class.
          const inserted = insertAfterIncludes(original, generated.declaration)
          const notes = [
            generated.paramCount === 0
              ? 'no parameters: the macro takes no suffix'
              : `${generated.paramCount} parameter(s): the macro suffix and the type-then-name order are what the compiler checks`,
            ...(prefixNote('delegate', args.name) === undefined ? [] : [prefixNote('delegate', args.name)]),
          ]
          plan = { changed: true, text: inserted, notes }
        } else if (args.action === 'add_log_category') {
          if (typeof args.name !== 'string' || args.name.length === 0) {
            return failure(args.action, 'name is required for add_log_category (e.g. LogMyGame).')
          }
          const parts = logCategory({
            name: args.name,
            ...(args.defaultVerbosity === undefined ? {} : { defaultVerbosity: String(args.defaultVerbosity) }),
            ...(args.compileTimeVerbosity === undefined ? {} : { compileTimeVerbosity: String(args.compileTimeVerbosity) }),
          })
          const withDeclaration = insertAfterIncludes(original, parts.declaration)
          const notes = [
            `declared ${parts.declaration}`,
            'the DEFINE must exist in exactly one .cpp; without it the category is an unresolved symbol, '
              + 'with it twice the link fails',
            ...(prefixNote('logCategory', args.name) === undefined ? [] : [prefixNote('logCategory', args.name)]),
          ]
          // Write the definition into the .cpp in the same call: a declaration alone does not link.
          const cppPath = typeof args.cppFile === 'string' && args.cppFile.length > 0
            ? join(project.projectDir, args.cppFile)
            : siblingCpp(absolute)
          if (!dryRun && cppPath !== undefined && existsSync(cppPath)) {
            const cppSource = readTextFile(cppPath)
            const styled = applyStyle(insertAfterIncludes(cppSource.text, parts.definition), detectStyle(cppSource.text), detectStyle(cppSource.text))
            writeFileSync(cppPath, encodeText(styled.text, cppSource.encoding))
            notes.push(`defined in ${relative(project.projectDir, cppPath).replace(/\\/g, '/')}`)
          } else if (cppPath === undefined || !existsSync(cppPath)) {
            notes.push('no .cpp found in the same folder or the sibling Private/ — add the DEFINE by hand, or '
              + 'the link fails with an unresolved LogProbe symbol')
          }
          plan = { changed: true, text: withDeclaration, notes }
        } else if (args.action === 'add_replicated_property') {
          if (!requireAll(args, ['className', 'type', 'name'])) {
            return failure(args.action, 'className, type and name are required for add_replicated_property.')
          }
          const parts = replicatedProperty({
            className: args.className,
            type: args.type,
            name: args.name,
            ...(args.category === undefined ? {} : { category: args.category }),
          })
          // Three pieces: the member, the override declaration, and the definition in the .cpp.
          const memberLines = parts.member.split('\n')
          // Keep the leading tab: the writer converts tabs to the file's indentation, so trimming here
          // is what flattened every preset member to column zero.
          const withMember = insertMember(original, {
            className: args.className,
            macro: memberLines[0],
            declaration: memberLines[1] ?? '',
          })
          if (!withMember.changed) return failure(args.action, `class ${args.className} was not found in ${args.file}.`)
          const withOverride = insertMember(withMember.text, {
            className: args.className,
            // No macro line: an override is a plain declaration and the specifier is already open.
            macro: '',
            declaration: parts.overrideDeclaration,
          })
          const withInclude = addInclude(withOverride.text, { include: parts.include })

          const notes = [
            `added UPROPERTY(Replicated) ${args.type} ${args.name}`,
            'declared GetLifetimeReplicatedProps override',
            `included ${parts.include}`,
          ]
          const cppPath = typeof args.cppFile === 'string' && args.cppFile.length > 0
            ? join(project.projectDir, args.cppFile)
            : siblingCpp(absolute)
          if (!dryRun && cppPath !== undefined && existsSync(cppPath)) {
            const cppSource = readTextFile(cppPath)
            writeFileSync(cppPath, encodeText(`${
              cppSource.text.endsWith('\n') ? cppSource.text : `${cppSource.text}\n`
            }\n${parts.overrideDefinition}\n`, cppSource.encoding))
            notes.push(`defined the override in ${relative(project.projectDir, cppPath).replace(/\\/g, '/')}`)
          } else if (cppPath === undefined || !existsSync(cppPath)) {
            notes.push('no .cpp beside the header, so DOREPLIFETIME was not written — the property would '
              + 'compile and silently never replicate')
          }
          plan = { changed: withInclude.changed, text: withInclude.text, notes: [...notes, ...withInclude.notes] }
        } else if (args.action === 'add_uproperty') {
          if (!requireAll(args, ['className', 'type', 'name'])) {
            return failure(args.action, 'className, type and name are required for add_uproperty.')
          }
          plan = addUProperty(original, {
            className: args.className,
            type: args.type,
            name: args.name,
            ...(args.specifiers === undefined ? {} : { specifiers: args.specifiers }),
            ...(args.category === undefined ? {} : { category: args.category }),
            ...(args.defaultValue === undefined ? {} : { defaultValue: args.defaultValue }),
          })
        } else if (args.action === 'add_ufunction') {
          if (!requireAll(args, ['className', 'name'])) {
            return failure(args.action, 'className and name are required for add_ufunction.')
          }
          plan = addUFunction(original, {
            className: args.className,
            name: args.name,
            ...(args.returnType === undefined ? {} : { returnType: args.returnType }),
            ...(args.params === undefined ? {} : { params: args.params }),
            ...(args.specifiers === undefined ? {} : { specifiers: args.specifiers }),
            ...(args.category === undefined ? {} : { category: args.category }),
          })
        } else if (args.action === 'add_include') {
          if (typeof args.include !== 'string' || args.include.length === 0) {
            return failure(args.action, 'include is required for add_include.')
          }
          plan = addInclude(original, { include: args.include })
        } else {
          return failure(args.action, `unknown action ${args.action}.`)
        }

        // A dry run is where a shape mistake is cheapest to catch: the planned text is scanned
        // for the Slate patterns that compile but misbehave.
        if (plan.changed && args.dryRun === true) {
          // `edit` may hold both the declaration and the assignment; the planned text is scanned
          // against the file it comes from.
          const slateIssues = scanSlateSource(plan.text, undefined, { declarations: original })
          for (const issue of slateIssues) {
            plan.notes.push(`[${issue.severity}] ${issue.rule} at line ${issue.line}: ${issue.suggestion}`)
          }
        }

        // Documentation the edit would delete is reported, never blocked: deleting a comment is
        // sometimes right, doing it without noticing is the problem.
        const lostDocs = plan.changed ? documentationWarnings(original, plan.text) : []
        if (lostDocs.length > 0) plan.notes.push(...lostDocs)

        /** @type {string[]} */
        const written = []
        if (plan.changed && !dryRun) {
          // Write back in the file's own encoding, line endings and indentation. An agent's
          // UTF-8/LF/spaces must not silently rewrite the file's conventions.
          const targetStyle = detectStyle(original)
          // Convert from what the planned text uses to what the file uses.
          const styled = applyStyle(plan.text, targetStyle, detectStyle(plan.text, targetStyle))
          writeFileSync(absolute, encodeText(styled.text, originalEncoding))
          written.push(args.file)

          // A UFUNCTION declared without a definition fails to link, so the stub is worth
          // offering in the same call.
          if (args.action === 'add_ufunction' && args.writeSourceStub === true) {
            const sourcePath = absolute.replace(/\.h$/, '.cpp')
            if (existsSync(sourcePath)) {
              const stub = functionStub({
                className: args.className,
                name: args.name,
                ...(args.returnType === undefined ? {} : { returnType: args.returnType }),
                ...(args.params === undefined ? {} : { params: args.params }),
              })
              // The .cpp may be GBK too; append through the same encoding layer as the header.
              const stubSource = readTextFile(sourcePath)
              const stubStyle = detectStyle(stubSource.text)
              const appended = applyStyle(`${stubSource.text}${stub}`, stubStyle, detectStyle(`${stubSource.text}${stub}`, stubStyle))
              writeFileSync(sourcePath, encodeText(appended.text, stubSource.encoding))
              written.push(relative(project.projectDir, sourcePath).replace(/\\/g, '/'))
            } else {
              plan.notes.push(`no ${relative(project.projectDir, sourcePath)} exists; the definition must be added elsewhere`)
            }
          }
        }

        claimWritten(written)
        return {
          success: true,
          action: args.action,
          changed: plan.changed,
          written,
          notes: plan.notes,
          ...(plan.changed && !dryRun
            ? {
              encoding: `${originalEncoding.label}${originalEncoding.bom ? ' (BOM kept)' : ''}`,
              style: `${detectStyle(original).eol}, ${detectStyle(original).indent} x ${detectStyle(original).indentSize}`,
            }
            : {}),
          preview: plan.changed ? excerptAround(plan.text, args.name ?? args.include ?? '') : '',
          message: plan.changed
            ? dryRun ? 'Dry run: nothing was written.' : `Updated ${written.join(' and ')}.`
            : 'No change was needed.',
        }
      } catch (error) {
        return failure(args.action, error instanceof Error ? error.message : String(error))
      }
    },
  }))
}

/**
 * @param {string} action
 * @param {string} message
 * @returns {any}
 */
function failure(action, message) {
  return { success: false, action, changed: false, written: [], notes: [], message }
}

/**
 * Insert a file-scope declaration after the include block.
 *
 * Delegates and log categories are declared at file scope, not inside a class, so they belong where the
 * includes end — putting them inside a class is a compile error the compiler reports far away.
 *
 * @param {string} text
 * @param {string} block
 * @returns {string}
 */
/**
 * The `.cpp` that pairs with a header.
 *
 * A module puts headers in `Public/` and sources in `Private/`, so appending `.cpp` beside the header
 * points at a file that does not exist — and for log categories that silently drops the DEFINE, which
 * then fails at link with an unresolved symbol rather than at the call site.
 *
 * @param {string} absolute
 * @returns {string|undefined}
 */
function siblingCpp(absolute) {
  const normalised = absolute.replace(/\\/g, '/')
  const asCpp = normalised.replace(/\.h$/, '.cpp')
  const candidates = [asCpp]
  if (/\/Public\//.test(asCpp)) candidates.push(asCpp.replace('/Public/', '/Private/'))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return join(candidate)
  }
  return candidates.length > 1 ? join(candidates[1]) : undefined
}

function insertAfterIncludes(text, block) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let last = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*#\s*include\s+"/.test(lines[index])) last = index
  }
  const at = last + 1
  const next = [...lines.slice(0, at), '', block, ...lines.slice(at)]
  return next.join('\n')
}

/**
 * @param {any} args
 * @param {string[]} names
 * @returns {boolean}
 */
function requireAll(args, names) {
  return names.every((name) => typeof args[name] === 'string' && args[name].length > 0)
}

/**
 * The module a new class should belong to.
 *
 * One module with a `*.Build.cs` under Source/ is unambiguous. With several, the first in
 * name order is the primary game module in every Unreal template, but the caller is told
 * to name one explicitly rather than trusting a guess silently.
 *
 * @param {string} projectDir
 * @returns {string|undefined}
 */
function defaultModule(projectDir) {
  const sourceDir = join(projectDir, 'Source')
  if (!existsSync(sourceDir)) return undefined
  /** @type {string[]} */
  const modules = []
  try {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (existsSync(join(sourceDir, entry.name, `${entry.name}.Build.cs`))) modules.push(entry.name)
    }
  } catch {
    return undefined
  }
  return modules.sort()[0]
}

/**
 * Find the Build.cs for a module, or the file the caller named.
 * @param {string} projectDir
 * @param {string|undefined} file
 * @param {string} module
 * @returns {string|undefined}
 */
function findBuildCs(projectDir, file, module) {
  if (typeof file === 'string' && file.length > 0) {
    const absolute = join(projectDir, file)
    if (existsSync(absolute)) return absolute
  }
  for (const candidate of [
    join(projectDir, 'Source', module, `${module}.Build.cs`),
    join(projectDir, 'Plugins', module, 'Source', module, `${module}.Build.cs`),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * A few lines around a marker, for a preview that shows the change in place.
 * @param {string} text
 * @param {string} marker
 * @returns {string}
 */
function excerptAround(text, marker) {
  const index = marker.length === 0 ? -1 : text.indexOf(marker)
  if (index < 0) return text.split('\n').slice(0, 20).join('\n')
  const lines = text.split('\n')
  const line = text.slice(0, index).split('\n').length - 1
  return lines.slice(Math.max(0, line - 2), line + 4).join('\n')
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderEdit(value) {
  const head = value.success
    ? `${value.action}${value.changed ? '' : ' (no change)'}`
    : `${value.action} failed`
  const lines = [head]
  if (value.message !== undefined) lines.push(`  ${value.message}`)
  for (const note of value.notes ?? []) lines.push(`  · ${note}`)
  if ((value.written ?? []).length > 0) lines.push(`  written: ${value.written.join(', ')}`)
  if (value.encoding !== undefined) lines.push(`  kept: ${value.encoding}${value.style === undefined ? '' : `, ${value.style}`}`)
  if (typeof value.preview === 'string' && value.preview.length > 0) {
    lines.push('')
    for (const line of value.preview.split('\n')) lines.push(`  ${line}`)
  }
  return lines.join('\n')
}