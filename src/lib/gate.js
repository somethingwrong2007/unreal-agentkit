/**
 * Exclusive leases for the two resources an Unreal operation actually contends on.
 *
 * There are two, and conflating them was over-broad:
 *
 * **`engine:<root>` — builds only.** UnrealBuildTool is single-instance *per engine install*:
 * `BuildMode` declares `ToolModeOptions.SingleInstance`, and the mutex name comes from the UBT
 * assembly path (`GlobalSingleInstanceMutex.GetUniqueMutexForPath("UnrealBuildTool_Mutex", ...)`
 * in `UnrealBuildTool.cs:446`). Two builds against one engine serialize inside UBT itself, even
 * for different projects. Nothing can be done about that here, and pretending otherwise would
 * promise parallelism the toolchain cannot keep.
 *
 * **`project:<path>` — builds and editor sessions.** A running editor holds that project's
 * `UnrealEditor-<Name>.dll` open, so a build of *that* project fails to link (LNK1104). A build
 * of a *different* project links different DLLs and is unaffected.
 *
 * So a build takes both, and an editor takes only the project lease. An editor session on one
 * project no longer blocks a build of another — which it did while one lease per engine was the
 * whole model.
 *
 * **Order: project, then engine.** A caller that is blocked on its project must not be holding
 * the engine while it waits, or it would stall every other project's build. Taking the project
 * first means a blocked build holds nothing.
 *
 * The gate queues rather than failing, but a caller can bound its wait and get a structured
 * "busy" answer naming the holder, which is more useful than a link error discovered ten
 * minutes later.
 *
 * @module unreal-agentkit/lib/gate
 */

// @ts-check

/**
 * @typedef {'build'|'editor'} LeaseKind
 */

/**
 * @typedef {object} LeaseHolder
 * @property {LeaseKind} kind
 * @property {string} label What is running, for a human reading the result.
 * @property {number} since Epoch ms when the lease was taken.
 */

/**
 * One exclusive resource: a FIFO queue and the current holder.
 */
class EngineLease {
  /** @type {LeaseHolder|null} */
  holder = null

  /** @type {{ kind: LeaseKind, label: string, grant: () => void, queuedAt: number }[]} */
  queue = []

  /**
   * Take the lease, waiting for it when `waitMs` allows.
   *
   * @param {object} options
   * @param {LeaseKind} options.kind
   * @param {string} options.label
   * @param {number} [options.waitMs] How long to wait. 0 fails immediately when busy.
   * @returns {Promise<{ ok: true, release: () => void } | { ok: false, busy: LeaseHolder }>}
   */
  async acquire(options) {
    const waitMs = Math.max(0, options.waitMs ?? 0)

    if (this.holder === null && this.queue.length === 0) {
      this.holder = { kind: options.kind, label: options.label, since: Date.now() }
      return { ok: true, release: () => this.#release() }
    }

    if (waitMs === 0) {
      return { ok: false, busy: this.holder ?? { kind: 'build', label: 'queued operation', since: Date.now() } }
    }

    // Queue, then race the grant against the deadline.
    const granted = await new Promise((resolveGrant) => {
      /** @type {{ kind: LeaseKind, label: string, grant: () => void, queuedAt: number }} */
      const entry = {
        kind: options.kind,
        label: options.label,
        queuedAt: Date.now(),
        grant: () => {
          clearTimeout(timer)
          resolveGrant(true)
        },
      }
      const timer = setTimeout(() => {
        // Remove the abandoned waiter so it cannot take the lease later.
        const index = this.queue.indexOf(entry)
        if (index >= 0) this.queue.splice(index, 1)
        resolveGrant(false)
      }, waitMs)
      this.queue.push(entry)
    })

    if (!granted) {
      return { ok: false, busy: this.holder ?? { kind: 'build', label: 'queued operation', since: Date.now() } }
    }

    this.holder = { kind: options.kind, label: options.label, since: Date.now() }
    return { ok: true, release: () => this.#release() }
  }

  /**
   * Release and hand the lease to the next waiter, if any.
   */
  #release() {
    const next = this.queue.shift()
    if (next === undefined) {
      this.holder = null
      return
    }
    // The waiter's `grant` resolves its promise; it then sets `holder` itself.
    this.holder = null
    next.grant()
  }

  /**
   * Describe current contention without changing it.
   * @returns {{ held: LeaseHolder|null, waiting: number, waitingKinds: LeaseKind[] }}
   */
  snapshot() {
    return {
      held: this.holder,
      waiting: this.queue.length,
      waitingKinds: this.queue.map((entry) => entry.kind),
    }
  }
}

/**
 * Per-engine lease table.
 */
export class EngineGate {
  /** @type {Map<string, EngineLease>} */
  #leases = new Map()

  /**
   * @param {string} key Already composed as `engine:<root>` or `project:<path>`.
   * @returns {EngineLease}
   */
  #leaseFor(key) {
    let lease = this.#leases.get(key)
    if (lease === undefined) {
      lease = new EngineLease()
      this.#leases.set(key, lease)
    }
    return lease
  }

  /**
   * Run `body` while holding the leases this operation needs.
   *
   * A build takes the project and the engine; an editor takes the project only. Project is
   * acquired first so a blocked caller never holds the engine while it waits.
   *
   * @template T
   * @param {object} options
   * @param {string} options.engineRoot
   * @param {string} [options.projectDir] Required for editor sessions; without it only the engine
   *   lease is taken, which is the old, coarser behaviour.
   * @param {LeaseKind} options.kind
   * @param {string} options.label
   * @param {number} [options.waitMs]
   * @param {() => Promise<T>} body
   * @returns {Promise<{ ok: true, value: T } | { ok: false, busy: LeaseHolder, resource: string }>}
   */
  async run(options, body) {
    /** @type {{ key: string, resource: string }[]} */
    const wanted = []
    const hasProject = typeof options.projectDir === 'string' && options.projectDir.length > 0

    // Project first: it is the one a caller is most likely to be blocked on, and holding the
    // engine while waiting for it would stall every other project.
    if (hasProject) {
      wanted.push({ key: `project:${normalizeEngineKey(options.projectDir)}`, resource: 'project' })
    }

    // A build always contends for the engine (UBT's mutex). An editor contends for it only when it
    // has no project to scope itself to — a caller that forgets to pass one would otherwise take no
    // lease at all and silently lose the LNK1104 protection, so the coarse lease is the safe
    // fallback rather than the silent hole.
    if (options.kind === 'build' || !hasProject) {
      wanted.push({ key: `engine:${normalizeEngineKey(options.engineRoot)}`, resource: 'engine' })
    }

    /** @type {{ release: () => void }[]} */
    const held = []
    for (const entry of wanted) {
      const lease = this.#leaseFor(entry.key)
      const acquired = await lease.acquire({
        kind: options.kind,
        label: options.label,
        waitMs: options.waitMs,
      })
      if (!acquired.ok) {
        // Give back everything already taken, newest first, so a partial acquisition never
        // outlives the call that made it.
        for (const previous of held.reverse()) previous.release()
        return { ok: false, busy: acquired.busy, resource: entry.resource }
      }
      held.push(acquired)
    }

    try {
      const value = await body()
      return { ok: true, value }
    } finally {
      for (const previous of held) previous.release()
    }
  }

  /**
   * Every resource with a held or queued lease.
   * @returns {{ resource: string, held: LeaseHolder|null, waiting: number }[]}
   */
  snapshot() {
    /** @type {{ resource: string, held: LeaseHolder|null, waiting: number }[]} */
    const out = []
    for (const [resource, lease] of this.#leases) {
      const state = lease.snapshot()
      if (state.held === null && state.waiting === 0) continue
      out.push({ resource, held: state.held, waiting: state.waiting })
    }
    return out
  }
}

/**
 * Canonical engine identity.
 *
 * Windows paths are case-insensitive, `\` and `/` name the same directory, and a
 * trailing separator is noise. Two spellings of one engine must map to one lease, or
 * the gate silently allows the collision it exists to prevent.
 *
 * @param {string} engineRoot
 * @returns {string}
 */
export function normalizeEngineKey(engineRoot) {
  return engineRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Human description of a busy lease, for a result the caller can act on.
 *
 * @param {LeaseHolder} holder
 * @param {string} wanted What the caller tried to do.
 * @returns {string}
 */
export function describeBusy(holder, wanted, resource) {
  const seconds = Math.max(1, Math.round((Date.now() - holder.since) / 1000))
  const held = holder.kind === 'editor'
    ? 'an editor session'
    : 'a build'

  if (resource === 'project') {
    // The narrow, actionable case: the same project is in use.
    return `${wanted} cannot start: ${held} is using this project (${holder.label}, ${seconds}s). `
      + 'An editor session holds the project\'s module DLLs, so a build of the same project cannot link. '
      + 'Wait for it to finish, or raise waitSeconds. A build of a different project is unaffected.'
  }

  return `${wanted} cannot start: ${held} is building against this engine (${holder.label}, ${seconds}s). `
    + 'UnrealBuildTool is single-instance per engine install, so builds against one engine serialize '
    + 'even across projects. Wait for it to finish or raise waitSeconds; an editor session on another '
    + 'project is not what is blocking you.'
}