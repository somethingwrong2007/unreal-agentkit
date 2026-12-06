window.__ModuleLoader__.load({
  id: 'unreal-agentkit',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /*
     * Theme tokens only. A literal colour would break light/dark switching, and the host's
     * tokens are stable: a renamed token degrades the look, it does not break the render.
     */
    const T = {
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      border: 'var(--dsw-alias-border-l2)',
      borderL1: 'var(--dsw-alias-border-l1)',
      card: 'var(--dsw-alias-card-fill)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      brand: 'var(--dsw-alias-brand-primary)',
      brandText: 'var(--dsw-alias-brand-text)',
      link: 'var(--dsw-alias-link)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-label)',
      error: 'var(--dsw-alias-state-error-primary)',
      radiusSm: 'var(--dsw-radius-sm, 6px)',
      radiusXs: 'var(--dsw-radius-xs, 4px)',
      radiusMd: 'var(--dsw-radius-md, 10px)',
      mono: 'var(--dsw-font-markdown-code-block-small, ui-monospace, monospace)',
    }

    const style = {
      /* The tool row keeps the host's 24px geometry so it does not jump out of the flow. */
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        minWidth: 0,
        maxWidth: '100%',
        height: '24px',
        color: T.secondary,
        fontSize: '12px',
        lineHeight: '24px',
        cursor: 'pointer',
        userSelect: 'none',
      },
      rowText: {
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      glyph: {
        flex: 'none',
        width: '14px',
        textAlign: 'center',
        fontSize: '12px',
        fontWeight: 600,
      },
      dim: { color: T.tertiary },

      body: {
        margin: '2px 0 4px 20px',
        padding: '8px 10px',
        border: `0.5px solid ${T.borderL1}`,
        borderRadius: T.radiusSm,
        background: T.card,
        fontSize: '12px',
        lineHeight: '18px',
        color: T.secondary,
      },
      group: { marginBottom: '8px' },
      groupHead: {
        display: 'flex',
        alignItems: 'baseline',
        gap: '6px',
        marginBottom: '3px',
        color: T.primary,
        fontWeight: 600,
      },
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        height: '16px',
        padding: '0 5px',
        borderRadius: T.radiusXs,
        border: `0.5px solid ${T.border}`,
        color: T.tertiary,
        fontSize: '11px',
        lineHeight: '16px',
      },
      fileLine: {
        display: 'flex',
        alignItems: 'baseline',
        gap: '6px',
        minWidth: 0,
        padding: '1px 0',
      },
      path: {
        flex: 'none',
        maxWidth: '46%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: T.link,
        cursor: 'pointer',
      },
      message: {
        flex: '1 1 auto',
        minWidth: 0,
        overflowWrap: 'anywhere',
        color: T.secondary,
      },
      next: {
        marginTop: '6px',
        paddingTop: '6px',
        borderTop: `0.5px solid ${T.borderL1}`,
        color: T.primary,
      },
      hint: { color: T.tertiary, fontSize: '11px' },







    }

    /*
     * Four states, because one red badge for everything makes users stop reading it.
     * `others` is deliberately informational: nothing is wrong with this session's work.
     */
    const STATUS = {
      ok: { glyph: '✓', color: T.success, label: '编译成功' },
      recovered: { glyph: '✓', color: T.success, label: '编译成功（重试后）' },
      recovering: { glyph: '⚠', color: T.warn, label: '重试中' },
      others: { glyph: 'ℹ', color: T.brandText, label: '错误属于其他会话' },
      'needs-action': { glyph: '✕', color: T.error, label: '失败' },
    }

    /** @param {any} meta */
    function statusOf(meta, kind) {
      // A result with no metadata is a bug in the tool, not a build that is retrying. Saying so
      // keeps the card from quietly lying about the state.
      if (meta === undefined || meta === null) {
        return { glyph: '?', color: T.tertiary, label: '已结束 · 无状态数据' }
      }
      const key = meta.status
      const base = STATUS[key] ?? STATUS['needs-action']
      if (kind === 'ue-editor-session' && key === 'needs-action' && meta !== undefined && meta !== null) {
        if (meta.timedOut) return { ...base, glyph: '✕', label: '会话超时（进程已强杀）' }
        if (meta.crash !== undefined) {
          return meta.crash.severity === 'ensure'
            ? { ...base, color: T.warn, label: '会话失败（有 ensure 记录）' }
            : { ...base, glyph: '✕', label: '编辑器崩溃' }
        }
        return { ...base, label: '会话失败' }
      }
      return base
    }

    /** @param {any} value */
    function secondsOf(value) {
      if (typeof value !== 'number' || value <= 0) return ''
      return value < 1000 ? `${value}ms` : `${(value / 1000).toFixed(1)}s`
    }

    /**
     * A file:line that opens the file when the host provides a handler. The value of the card is
     * a jump target, not text to copy.
     */
    function PathLink({ path, line, openFile }) {
      if (typeof path !== 'string' || path.length === 0) return null
      const label = line === undefined ? path : `${path}:${line}`
      const onClick = typeof openFile === 'function'
        ? (event) => {
          event.stopPropagation()
          try {
            openFile(path, line === undefined ? undefined : { line })
          } catch {
            // An unopenable path must not break the transcript row.
          }
        }
        : undefined
      return h('span', { style: style.path, title: label, onClick }, label)
    }

    /** One disclosure row shared by both cards. */
    function useRow(initial) {
      const [open, setOpen] = React.useState(initial === true)
      const toggle = React.useCallback(() => setOpen((value) => !value), [])
      return [open, toggle]
    }

    function CompileCard(props) {
      const [open, toggle] = useRow(false)
      const meta = props.phase === 'result' ? props.block.meta : undefined
      const running = props.phase !== 'result'
      const status = running
        ? { glyph: '⚠', color: T.warn, label: '编译中', note: '' }
        : statusOf(meta, 'ue-compile')

      if (running) {
        const target = props.phase === 'start' ? parseTarget(props.block.argsRaw) : ''
        return h('div', { style: { ...style.row, cursor: 'default' } },
          h('span', { style: { ...style.glyph, color: status.color } }, status.glyph),
          h('span', { style: style.rowText },
            'ue_compile', target.length > 0 ? h('span', { style: style.dim }, ` · ${target}`) : null),
        )
      }

      const attribution = meta?.attribution
      const others = (attribution?.owners ?? []).map((entry) => `${entry.owner} × ${entry.count}`).join(', ')
      const parts = []
      if (meta?.errorCount > 0) parts.push(`${meta.errorCount} error`)
      if (meta?.warningCount > 0) parts.push(`${meta.warningCount} warn`)
      if (attribution !== undefined) {
        if (attribution.mine > 0) parts.push(`你 ${attribution.mine}`)
        if (attribution.others > 0) parts.push(others.length > 0 ? others : `其他会话 ${attribution.others}`)
        if (attribution.unowned > 0) parts.push(`无归属 ${attribution.unowned}`)
      }
      const duration = secondsOf(meta?.durationMs)
      if (duration.length > 0) parts.push(duration)
      if ((meta?.attempts ?? 1) > 1) parts.push(`重试 ×${meta.attempts}`)

      return h('div', null,
        h('div', {
          style: style.row,
          role: 'button',
          'aria-expanded': open ? 'true' : 'false',
          onClick: toggle,
          title: 'ue_compile',
        },
          h('span', { style: { ...style.glyph, color: status.color } }, status.glyph),
          h('span', { style: style.rowText },
            status.label,
            parts.length > 0 ? h('span', { style: style.dim }, ` · ${parts.join(' · ')}`) : null,
          ),
          meta?.timedOut === true ? h('span', { style: style.chip }, 'timedOut') : null,
          (meta?.changedOutside ?? 0) > 0 ? h('span', { style: style.chip }, `${meta.changedOutside} 外部改动`) : null,
        ),
        open ? renderCompileBody(meta, props) : null,
      )
    }

    function renderCompileBody(meta, props) {
      const attribution = meta?.attribution ?? { mine: 0, others: 0, unowned: 0, owners: [] }
      const errors = meta?.errors ?? []
      const owners = attribution.owners ?? []

      // Attribution counts errors by owner. It is hidden when there is nothing to attribute: a clean
      // build showing "0 / 0 / 0" reads as "your changes were not seen", which is not what it means.
      const hasErrors = (meta?.errorCount ?? 0) > 0
      const attributionBlock = !hasErrors ? null : h('div', { style: style.group },
        h('div', { style: style.groupHead }, '错误归属'),
        h('div', null,
          `你的错误 ${attribution.mine} · 其他会话 ${attribution.others} · 无归属 ${attribution.unowned}`),
        owners.length > 0
          ? h('div', { style: style.hint },
            '其他会话：',
            owners.map((entry) => h('span', { key: entry.owner, style: { ...style.chip, marginLeft: '4px' } },
              `${entry.owner} × ${entry.count}`)),
          )
          : null,
        attribution.mine === 0 && attribution.others === 0 && attribution.unowned > 0
          ? h('div', { style: style.hint },
            '没有任何会话认领过这些文件，所以归属未知。用 ue_workspace action:claim 认领你的写集，归属才有意义。')
          : null,
        attribution.others > 0
          ? h('div', { style: style.hint }, '标注为其他会话的错误请勿修改：改了会掩盖或放大对方的错误。')
          : null,
      )

      return h('div', { style: style.body },
        attributionBlock,
        errors.length > 0
          ? h('div', { style: style.group },
            h('div', { style: style.groupHead },
              '诊断',
              h('span', { style: style.hint }, meta.errorTotal > errors.length ? `前 ${errors.length}/${meta.errorTotal} 条` : `${errors.length} 条`),
            ),
            errors.map((entry, index) => h('div', { key: `${index}-${entry.message.slice(0, 12)}`, style: style.fileLine },
              h('span', {
                style: {
                  flex: 'none',
                  width: '42px',
                  color: entry.severity === 'error' ? T.error : T.warn,
                  fontSize: '11px',
                },
              }, entry.severity),
              h(PathLink, { path: entry.file, line: entry.line, openFile: props.openFile }),
              h('span', { style: style.message }, entry.message),
            )),
          )
          : null,
        renderNext(meta, 'ue-compile'),
      )
    }

    function EditorSessionCard(props) {
      const [open, toggle] = useRow(false)
      const meta = props.phase === 'result' ? props.block.meta : undefined
      const running = props.phase !== 'result'
      const status = running
        ? { glyph: '⚠', color: T.warn, label: '会话运行中' }
        : statusOf(meta, 'ue-editor-session')

      if (running) {
        return h('div', { style: { ...style.row, cursor: 'default' } },
          h('span', { style: { ...style.glyph, color: status.color } }, status.glyph),
          h('span', { style: style.rowText }, 'ue_editor_session'),
        )
      }

      const parts = []
      if (meta?.timedOut === true) parts.push('超时')
      if (meta?.crash?.severity === 'fatal') parts.push(`crash ${meta.crash.kind ?? ''}`.trim())
      if (meta?.crash?.severity === 'ensure') parts.push('ensure')
      const duration = secondsOf(meta?.durationMs)
      if (duration.length > 0) parts.push(duration)
      if ((meta?.residuals ?? 0) > 0) parts.push(`残留 ${meta.residuals}`)

      return h('div', null,
        h('div', {
          style: style.row,
          role: 'button',
          'aria-expanded': open ? 'true' : 'false',
          onClick: toggle,
          title: 'ue_editor_session',
        },
          h('span', { style: { ...style.glyph, color: status.color } }, status.glyph),
          h('span', { style: style.rowText },
            status.label,
            parts.length > 0 ? h('span', { style: style.dim }, ` · ${parts.join(' · ')}`) : null,
          ),
          meta?.crash?.hasReport === true ? h('span', { style: style.chip }, 'crash report') : null,
        ),
        open ? h('div', { style: style.body },
          h('div', { style: style.fileLine },
            h('span', { style: { flex: 'none', width: '84px', color: T.tertiary } }, 'exit code'),
            h('span', null, String(meta?.exitCode ?? '?')),
          ),
          meta?.crash !== undefined
            ? h('div', { style: style.fileLine },
              h('span', { style: { flex: 'none', width: '84px', color: T.tertiary } }, '崩溃'),
              h('span', { style: style.message }, meta.crash.message ?? meta.crash.severity),
            )
            : null,
          renderNext(meta, 'ue-editor-session'),
        ) : null,
      )
    }

    function renderNext(meta, kind) {
      const text = nextActionOf(kind, meta)
      if (text.length === 0) return null
      return h('div', { style: style.next }, h('span', { style: { color: T.tertiary } }, '下一步：'), text)
    }

    /* Mirrors src/lib/ui-meta.js `nextAction`; the card must not require a Host round trip. */
    function nextActionOf(kind, meta) {
      if (meta === undefined || meta === null) return ''
      if (kind === 'ue-compile') {
        if (meta.status === 'ok' || meta.status === 'recovered') return ''
        if (meta.timedOut === true) return '编译超时。调大 timeoutSeconds，或缩小构建目标。'
        const owners = meta.attribution?.owners ?? []
        if ((meta.attribution?.others ?? 0) > 0 && (meta.attribution?.mine ?? 0) === 0) {
          const owner = owners[0]?.owner
          return owner === undefined
            ? '这些错误属于其他会话。等待其修复，或认领该文件显式接管。'
            : `这些错误由 ${owner} 引入。等待其修复，或认领该文件显式接管。`
        }
        if ((meta.attribution?.mine ?? 0) > 0) return '修复你认领范围内的错误，然后重新编译。'
        return '检查诊断；失败文件目前没有会话认领。'
      }
      if (meta.status === 'ok') return ''
      if (meta.timedOut === true) return '超时且进程树已强杀。若任务确实需要更久，调大 timeoutSeconds。'
      if (meta.crash?.severity === 'fatal') return '引擎崩溃。先用 ue_log 读崩溃报告，再重试同一命令。'
      return '会话非零退出。用 ue_log 读引擎侧原因。'
    }

    function parseTarget(argsRaw) {
      try {
        const parsed = JSON.parse(argsRaw)
        if (typeof parsed?.target === 'string') return parsed.target
        if (typeof parsed?.script === 'string') return 'python 脚本'
        return 'commandlet'
      } catch {
        return ''
      }
    }

    /**
     * A slot entry that throws is removed from the page, which looks exactly like a plugin that
     * never loaded. Catching the error and rendering it turns a silent blank into a message that
     * names the failure.
     */
    class SlotBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        try {
          console.error('[unreal-agentkit] slot entry failed', error, info)
        } catch {
          // Logging must never be the thing that throws.
        }
      }

      render() {
        if (this.state.error === null || this.state.error === undefined) return this.props.children
        const message = this.state.error && this.state.error.message
          ? this.state.error.message
          : String(this.state.error)
        return h('div', {
          style: {
            padding: '4px 8px',
            margin: '2px 0',
            border: `0.5px solid ${T.error}`,
            borderRadius: T.radiusSm,
            color: T.error,
            fontSize: '12px',
            lineHeight: '18px',
            overflowWrap: 'anywhere',
          },
          role: 'alert',
        }, `UE 卡片渲染失败：${message}`)
      }
    }

    /** Wrap a view so a failure inside it is displayed instead of removing the entry. */
    function guarded(Component, label) {
      return function Guarded(props) {
        return h(SlotBoundary, { key: label }, h(Component, props))
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        /*
         * Keyed by wire tool name: the entry replaces the generic row for that tool and never
         * renders for another one. `key` is matched exactly — a typo would silently fall back.
         */
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'ue_compile',
        }, guarded(CompileCard, 'compile')))

        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'ue_editor_session',
        }, guarded(EditorSessionCard, 'editor')))
      },
    }
  },
})