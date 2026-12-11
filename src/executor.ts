/**
 * Inbound executor: A2A message → Protocol Host → assistant reply.
 *
 * The session layer (mapping, creation, model, prompt, cancel) lives in the
 * Protocol Host; the executor keeps the A2A-side responsibilities: task
 * records, restart reconciliation, push webhooks, blocking budgets and the
 * per-context turn queue. The adapter supplies a session factory at host
 * registration so brand-new sessions carry the preset mount, workspace cwd
 * and title that inbound tasks need — the Host forwards the payload without
 * interpreting it (see the adoption design in this package's docs/design).
 */

import { randomUUID } from 'node:crypto'
import type {
  Message, SendMessageConfiguration, SendMessageResponse, Task, TaskState,
} from './protocol.js'
import { MessageRole, TASK_STATES, TERMINAL_STATES, partsToPrompt } from './protocol.js'
import type { StoredTask, TaskStore } from './store.js'

/** Structural slice of the Protocol Host contract this executor calls. */
export interface TurnResultLike {
  state: string
  replyText?: string | undefined
  artifacts?: readonly unknown[] | undefined
}
export interface ProtocolHostLike {
  ensureSession(
    key: { protocol: string; externalId: string },
    firstPrompt?: string,
    createOptions?: Record<string, unknown>,
  ): Promise<string>
  prompt(
    key: { protocol: string; externalId: string },
    request: { message: string },
  ): Promise<TurnResultLike>
  cancel(key: { protocol: string; externalId: string }): Promise<void>
}

export interface ExecutorOptions {
  /** Durable task registry; without it, task identity dies with the process. */
  store?: TaskStore | undefined
  /**
   * Harness-specific creation payload for a brand-new session (preset mount,
   * cwd, workspace, model, title). The Host consults it only when no mapping
   * exists — on a resume it is ignored, so computing it per turn is safe.
   */
  createOptions?: (firstPrompt?: string) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined
  /** Max ms to await a turn before returning TASK_STATE_WORKING (defensive). */
  /** Wait budget for blocking calls; elapsed budget detaches, never aborts. */
  blockTimeoutMs?: number | undefined
  /** Deprecated alias of blockTimeoutMs. */
  turnTimeoutMs?: number | undefined
  /**
   * First refusal for inbound messages that are not conversation.
   *
   * Called with the raw message before any prompt is derived. Returning a
   * response short-circuits the turn: the message is answered, never executed.
   * This is how a structured hand-off (an improvement request) reaches its
   * handler instead of competing with the operator's work in a session.
   */
  intercept?: (
    message: Message,
    context: { readonly taskId: string; readonly contextId: string },
  ) => SendMessageResponse | undefined
}

interface TaskRecord {
  readonly taskId: string
  readonly contextId: string
  /** The internal session id the Host mapped this context to. */
  sessionId?: string | undefined
  state: TaskState
  replyText: string
  error?: string | undefined
  startedAt: number
  settledAt?: number | undefined
  /** Caller-registered webhook (A2A push notification config). */
  pushUrl?: string | undefined
}

const A2A_PROTOCOL = 'a2a'
const hostKeyFor = (contextId: string): { protocol: string; externalId: string } => ({
  protocol: A2A_PROTOCOL,
  externalId: contextId,
})

/** Pull a webhook URL out of the A2A push-notification config (opaque shape). */
function pushUrlOf(config: unknown): string | undefined {
  if (!config || typeof config !== 'object') return undefined
  const candidate = (config as { url?: unknown; pushNotificationConfig?: { url?: unknown } })
  const url = typeof candidate.url === 'string' ? candidate.url : candidate.pushNotificationConfig?.url
  if (typeof url !== 'string') return undefined
  try { const parsed = new URL(url); return parsed.protocol === 'http:' || parsed.protocol === 'https' ? url : undefined }
  catch { return undefined }
}

export class InboundExecutor {
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly contextTasks = new Map<string, string[]>() // contextId → taskIds (ordered)
  private readonly tails = new Map<string, Promise<void>>()
  /** Contexts with a turn in flight; cancelled on teardown. */
  private readonly active = new Set<string>()
  /** True while the plugin is shutting down: in-flight work is not "finished". */
  private halting = false
  private taskSeq = 0

  readonly host: ProtocolHostLike
  readonly opts: ExecutorOptions

  constructor(host: ProtocolHostLike, opts: ExecutorOptions) {
    this.host = host
    this.opts = opts
    this.restore()
  }

  /**
   * Reload persisted tasks. Anything still marked in-flight was killed by a
   * restart: the server is the authority on task state, so those records are
   * settled as FAILED with an explicit reason (never left dangling, never
   * silently completed) and the caller's webhook is told.
   */
  private restore(): void {
    const stored: StoredTask[] = this.opts.store?.load() ?? []
    if (stored.length === 0) return
    const settled = Date.now()
    let recovered = 0
    for (const rec of stored) {
      const state = rec.state as TaskState
      const inFlight = !TERMINAL_STATES.includes(state)
      // Repair records written by older builds: a COMPLETED task with no reply
      // and no artifact was an interrupted turn that got settled by the
      // shutdown path. The stored state is a lie; correct it on boot.
      const emptyCompletion = state === TASK_STATES.completed && (rec.replyText ?? '').trim().length === 0
      const suspect = inFlight || emptyCompletion
      const reason = inFlight
        ? 'server restarted while this task was in flight'
        : 'recorded as completed without any assistant output (interrupted turn)'
      const record: TaskRecord = {
        taskId: rec.taskId,
        contextId: rec.contextId,
        ...(rec.sessionId === undefined ? {} : { sessionId: rec.sessionId }),
        state: suspect ? TASK_STATES.failed : state,
        replyText: rec.replyText ?? '',
        ...(suspect ? { error: reason } : rec.error === undefined ? {} : { error: rec.error }),
        startedAt: rec.startedAt,
        settledAt: suspect ? settled : rec.settledAt,
        ...(rec.pushUrl === undefined ? {} : { pushUrl: rec.pushUrl }),
      }
      this.tasks.set(record.taskId, record)
      const list = this.contextTasks.get(record.contextId) ?? []
      list.push(record.taskId)
      this.contextTasks.set(record.contextId, list)
      if (suspect) recovered += 1
      void this.notifyTerminal(record)
    }
    console.error('[astra-a2a] task store restored: %d records, %d in-flight marked failed', stored.length, recovered)
    this.persist()
  }

  /** Write the current registry to disk (no-op without a store). */
  private persist(): void {
    this.opts.store?.save([...this.tasks.values()].map(r => ({
      taskId: r.taskId, contextId: r.contextId, state: r.state, replyText: r.replyText,
      sessionId: r.sessionId,
      ...(r.error ? { error: r.error } : {}), startedAt: r.startedAt,
      ...(r.settledAt ? { settledAt: r.settledAt } : {}),
      ...(r.pushUrl ? { pushUrl: r.pushUrl } : {}),
    })))
  }

  /**
   * POST the terminal state to the caller's webhook (A2A push notification).
   * Best effort with one retry; delivery problems must never fail the task.
   */
  private async notifyTerminal(rec: TaskRecord): Promise<void> {
    const url = rec.pushUrl
    if (!url) return
    const body = JSON.stringify({
      kind: 'task-status',
      taskId: rec.taskId,
      contextId: rec.contextId,
      state: rec.state,
      ...(rec.error ? { reason: rec.error } : {}),
      ...(rec.settledAt ? { timestamp: new Date(rec.settledAt).toISOString() } : {}),
    })
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body,
          signal: AbortSignal.timeout(5_000),
        })
        if (res.ok) return
        console.error('[astra-a2a] webhook %s attempt %d → HTTP %d', url, attempt, res.status)
      } catch (err) {
        console.error('[astra-a2a] webhook %s attempt %d failed: %s', url, attempt, (err as Error).message)
      }
      if (attempt === 1) await new Promise(r => setTimeout(r, 2_000))
    }
  }

  /** Register/replace the caller's webhook for a task. */
  setPushConfig(taskId: string, url: string): { id: string; url: string } | undefined {
    const rec = this.tasks.get(taskId)
    if (!rec) return undefined
    rec.pushUrl = url
    this.persist()
    return { id: rec.taskId, url }
  }

  getPushConfig(taskId: string): { id: string; url: string } | undefined {
    const rec = this.tasks.get(taskId)
    return rec?.pushUrl ? { id: 'default', url: rec.pushUrl } : undefined
  }

  deletePushConfig(taskId: string): boolean {
    const rec = this.tasks.get(taskId)
    if (!rec?.pushUrl) return false
    delete rec.pushUrl
    this.persist()
    return true
  }

  private async runTurn(
    contextId: string,
    prompt: string,
    signal: AbortSignal | undefined,
    flags: { aborted: boolean },
  ): Promise<string> {
    const key = hostKeyFor(contextId)
    const onAbort = (): void => {
      flags.aborted = true
      void this.host.cancel(key).catch(() => { /* already terminal */ })
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const result = await this.host.prompt(key, { message: prompt })
      return result.replyText ?? ''
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Execute one inbound SendMessage. Returns the A2A response (Task) and
   * records it for GetTask/ListTasks.
   */
  async execute(
    message: Message,
    configuration: SendMessageConfiguration | undefined,
    signal?: AbortSignal,
  ): Promise<SendMessageResponse> {
    // A message carrying a structured hand-off is answered, not executed: it is
    // an artefact to route, not a question for the session.
    const intercepted = this.opts.intercept?.(message, {
      taskId: `a2a-intercept-${randomUUID().slice(0, 8)}`,
      contextId: message.contextId || randomUUID(),
    })
    if (intercepted !== undefined) return intercepted

    const prompt = partsToPrompt(message.parts)
    if (!prompt) {
      return {
        message: {
          messageId: randomUUID(),
          role: MessageRole.agent,
          parts: [{ text: 'No prompt provided.' }],
        },
      }
    }
    const contextId = message.contextId || randomUUID()
    const taskId = `a2a-task-${++this.taskSeq}-${randomUUID().slice(0, 8)}`

    // The caller may register a webhook up front (A2A push notification config).
    const pushUrl = pushUrlOf(configuration?.pushNotificationConfig)
    const record: TaskRecord = {
      taskId, contextId, state: TASK_STATES.working,
      replyText: '', startedAt: Date.now(),
      ...(pushUrl ? { pushUrl } : {}),
    }
    this.tasks.set(taskId, record)
    const list = this.contextTasks.get(contextId) ?? []
    list.push(taskId)
    this.contextTasks.set(contextId, list)
    this.persist()

    // Serialize turns per context so concurrent tasks never interleave.
    const prior = this.tails.get(contextId) ?? Promise.resolve()
    const flags = { aborted: false }
    const turn = prior.then(async () => {
      this.active.add(contextId)
      try {
        // The Host owns the mapping: resume the session for this context or
        // create one. The payload reaches creation only (the Host ignores it
        // on a resume), so building it per turn is safe; the mapped session id
        // goes back onto the record for cross-correlation.
        const createOptions = this.opts.createOptions
          ? await this.opts.createOptions(prompt)
          : undefined
        const sessionId = await this.host.ensureSession(hostKeyFor(contextId), prompt, createOptions)
        record.sessionId = sessionId
        const reply = await this.runTurn(contextId, prompt, signal, flags)
        // A CancelTask settles the record before the turn unwinds; never
        // overwrite a terminal state that another path already decided.
        if (!TERMINAL_STATES.includes(record.state)) {
          if (flags.aborted) {
            // Stopped by the caller: partial work may exist, and calling that a
            // failure misleads retries.
            record.state = TASK_STATES.canceled
          } else if (reply.trim().length === 0) {
            // A turn that ends with no assistant text did not succeed; recording
            // it as COMPLETED hides an interrupted or empty run.
            record.error = 'turn ended without assistant output'
            record.state = TASK_STATES.failed
          } else {
            record.replyText = reply
            record.state = TASK_STATES.completed
          }
        }
      } catch (err) {
        if (!TERMINAL_STATES.includes(record.state)) {
          record.error = (err as Error).message
          record.state = flags.aborted ? TASK_STATES.canceled : TASK_STATES.failed
        }
      } finally {
        this.active.delete(contextId)
        if (!this.halting) {
          record.settledAt = Date.now()
          this.persist()
          void this.notifyTerminal(record)
        }
      }
    }).catch(() => { /* record already set */ })
    this.tails.set(contextId, turn.then(() => undefined, () => undefined))

    // Blocking semantics: wait for completion unless returnImmediately.
    // `turnTimeoutMs` is a WAIT BUDGET, not a death sentence: when it elapses
    // the caller gets the task back in WORKING state with a detached marker and
    // fires the webhook. Callers either poll GetTask or wait for the push.
    const blocking = configuration?.returnImmediately !== true
    let detached = false
    if (blocking) {
      const budget = configuration?.blockingTimeoutMs
        ?? this.opts.blockTimeoutMs
        ?? this.opts.turnTimeoutMs
        ?? 120_000
      const outcome = await settleWithin(turn, budget)
      if (outcome === 'timeout') {
        detached = true
        this.persist()
        console.error(
          '[astra-a2a] wait budget %dms elapsed for task=%s (context=%s); turn continues, terminal state will follow',
          budget, taskId, contextId,
        )
      }
    }

    return { task: this.toTask(record, configuration?.historyLength, detached) }
  }

  getTask(taskId: string, historyLength?: number): Task | undefined {
    const rec = this.tasks.get(taskId)
    return rec ? this.toTask(rec, historyLength) : undefined
  }

  listTasks(): Task[] {
    return [...this.tasks.values()].map(r => this.toTask(r))
  }

  cancelTask(taskId: string): Task | undefined {
    const rec = this.tasks.get(taskId)
    if (!rec) return undefined
    if (TERMINAL_STATES.includes(rec.state)) return this.toTask(rec)
    rec.state = TASK_STATES.canceled
    rec.settledAt = Date.now()
    void this.host.cancel(hostKeyFor(rec.contextId)).catch(() => { /* already terminal */ })
    this.persist()
    void this.notifyTerminal(rec)
    return this.toTask(rec)
  }

  /** Plugin teardown: every still-running turn is an interruption. */
  async disposeAll(): Promise<void> {
    // From here on every still-running turn is an INTERRUPTION, not a result:
    // cancelling makes the prompt resolve, and settling then would record an
    // empty reply as COMPLETED. Leave those records WORKING so boot
    // reconciliation settles them as FAILED with an explicit reason.
    this.halting = true
    for (const contextId of this.active) {
      try { await this.host.cancel(hostKeyFor(contextId)) } catch { /* noop */ }
    }
    await Promise.allSettled([...this.tails.values()])
  }

  private toTask(rec: TaskRecord, _historyLength?: number, detached = false): Task {
    const statusMessage: Message | undefined = rec.error
      ? { messageId: rec.taskId, role: MessageRole.agent, parts: [{ text: rec.error }] }
      : undefined
    const status = {
      state: rec.state,
      ...(statusMessage ? { message: statusMessage } : {}),
      ...(rec.settledAt ? { timestamp: new Date(rec.settledAt).toISOString() } : {}),
    }
    const artifacts = rec.state === TASK_STATES.completed && rec.replyText
      ? [{ artifactId: `art-${rec.taskId}`, parts: [{ text: rec.replyText }] }]
      : undefined
    return {
      id: rec.taskId,
      contextId: rec.contextId,
      status,
      ...(artifacts ? { artifacts } : {}),
      // History over the Host boundary is a future backend capability; the
      // parameter stays accepted so callers see no shape change.
      ...(detached
        ? { metadata: { detached: true, note: 'turn still running; poll GetTask or wait for the push notification' } }
        : {}),
    }
  }
}

function settleWithin(p: Promise<unknown>, ms: number): Promise<'settled' | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms)
    p.finally(() => { clearTimeout(timer); resolve('settled') })
  })
}
