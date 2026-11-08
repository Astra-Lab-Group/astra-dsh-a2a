/**
 * Inbound executor: A2A message → a DSH agent session → assistant reply.
 *
 * Wiring mirrors the official ACP bridge (`packages/acp/acp/src/session.ts`):
 * `ctx.agents.create/resume` + `agent.send(userMessage, 'next-turn', true)` +
 * `agent.whenIdle()` + read `agent.session.deriveMessages()`. ONE A2A
 * `contextId` ⇒ ONE dsh session (`a2a-<contextId>`), so multi-turn A2A maps to
 * one conversation, exactly as the ACP session model does.
 *
 * The `agentPresets` join is mandatory: without it the spawned session
 * publishes against the empty global layer and has NO tools/prompt — inbound
 * tasks degenerate to bare text (verified failure mode in the reference
 * implementation).
 */

import type {
  Message, SendMessageConfiguration, SendMessageResponse, Task, TaskState,
} from './protocol.js';
import { MessageRole, TASK_STATES, TERMINAL_STATES, partsToPrompt, partsToText } from './protocol.js';
import type { StoredTask, TaskStore } from './store.js';

/** Minimal structural slices of dsh services we call (no cordis type coupling). */
export interface AgentPresetsLike {
  resolve(presetId?: string): Promise<{ id: string }>;
  mount(agentCtx: unknown, presetId: string): Promise<void> | void;
}
export interface WorkspaceLike {
  readonly id: string;
  attachSession(sessionId: string): Promise<void>;
}
/** Ensures a workspace exists for a cwd and attaches a session to it. */
export interface WorkspaceBinderLike {
  bind(sessionId: string): Promise<void>;
}

export interface AgentDefaultModelLike {
  currentSelection(): { provider?: string; model?: string; reasoningEffort?: string } | undefined;
}
export interface SessionTitleLike {
  rename(session: unknown, title: string): void;
}
/** dsh AgentHandle: the live agent plus its owner-disposable teardown. */
export interface AgentHandleLike {
  readonly agent: AgentRuntime;
  dispose?(): Promise<void>;
}
export interface AgentRegistryLike {
  create(options: Record<string, unknown>): Promise<AgentHandleLike>;
  resume(options: Record<string, unknown>): Promise<AgentHandleLike>;
}
export interface AgentRuntime {
  readonly id: string;
  readonly session: { deriveMessages(): Array<{ role: string; content: Array<{ type: string; text?: string }> }> };
  send(message: unknown, target: 'next-turn' | 'next-step', wakeup: boolean): void;
  whenIdle(): Promise<void>;
  cancel(cause: string): void;
}

export interface ExecutorOptions {
  /** Optional workspace binder: groups A2A sessions under one workspace. */
  workspace?: WorkspaceBinderLike;
  /** Durable task registry; without it, task identity dies with the process. */
  store?: TaskStore;
  /** Agent preset ID for inbound sessions (undefined = registry default). */
  agentPreset?: string;
  /** Absolute cwd for inbound sessions (profile-local subdir, not root). */
  cwd: string;
  presets?: AgentPresetsLike;
  defaultModel?: AgentDefaultModelLike;
  title?: SessionTitleLike;
  /** Max ms to await a turn before returning TASK_STATE_WORKING (defensive). */
  /** Wait budget for blocking calls; elapsed budget detaches, never aborts. */
  blockTimeoutMs?: number;
  /** Deprecated alias of blockTimeoutMs. */
  turnTimeoutMs?: number;
}

interface TaskRecord {
  readonly taskId: string;
  readonly contextId: string;
  state: TaskState;
  replyText: string;
  error?: string;
  startedAt: number;
  settledAt?: number;
  /** Caller-registered webhook (A2A push notification config). */
  pushUrl?: string;
}

const sessionIdForContext = (contextId: string): string => `a2a-${contextId}`;

/** Pull a webhook URL out of the A2A push-notification config (opaque shape). */
function pushUrlOf(config: unknown): string | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const candidate = (config as { url?: unknown; pushNotificationConfig?: { url?: unknown } });
  const url = typeof candidate.url === 'string' ? candidate.url : candidate.pushNotificationConfig?.url;
  if (typeof url !== 'string') return undefined;
  try { const parsed = new URL(url); return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : undefined; }
  catch { return undefined; }
}

function summarize(prompt: string, max = 40): string {
  const text = prompt.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text || '(empty)';
  const cut = text.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

function lastAssistantText(agent: AgentRuntime): string {
  const history = agent.session.deriveMessages();
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === 'assistant') {
      const text = m.content
        .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      if (text) return text;
    }
  }
  return '';
}

/**
 * The inbound executor: owns context→agent lifecycle, serializes turns per
 * context, tracks A2A Task records for GetTask/ListTasks.
 */
export class InboundExecutor {
  private readonly handles = new Map<string, AgentRuntime>();
  /** Per-context AgentHandle.dispose (owner teardown; cancel alone won't release). */
  private readonly disposers = new Map<string, () => Promise<void>>();
  private readonly tails = new Map<string, Promise<void>>();
  /** True while the plugin is shutting down: in-flight work is not "finished". */
  private halting = false;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly contextTasks = new Map<string, string[]>(); // contextId → taskIds (ordered)
  private taskSeq = 0;

  constructor(
    private readonly registry: AgentRegistryLike,
    private readonly opts: ExecutorOptions,
  ) {
    this.restore();
  }

  /**
   * Reload persisted tasks. Anything still marked in-flight was killed by a
   * restart: the server is the authority on task state, so those records are
   * settled as FAILED with an explicit reason (never left dangling, never
   * silently completed) and the caller's webhook is told.
   */
  private restore(): void {
    const stored: StoredTask[] = this.opts.store?.load() ?? [];
    if (stored.length === 0) return;
    const settled = Date.now();
    let recovered = 0;
    for (const rec of stored) {
      const state = rec.state as TaskState;
      const inFlight = !TERMINAL_STATES.includes(state);
      // Repair records written by older builds: a COMPLETED task with no reply
      // and no artifact was an interrupted turn that got settled by the
      // shutdown path. The stored state is a lie; correct it on boot.
      const emptyCompletion = state === TASK_STATES.completed && (rec.replyText ?? '').trim().length === 0;
      const suspect = inFlight || emptyCompletion;
      const reason = inFlight
        ? 'server restarted while this task was in flight'
        : 'recorded as completed without any assistant output (interrupted turn)';
      const record: TaskRecord = {
        taskId: rec.taskId,
        contextId: rec.contextId,
        state: suspect ? TASK_STATES.failed : state,
        replyText: rec.replyText ?? '',
        ...(suspect ? { error: reason } : (rec.error ? { error: rec.error } : {})),
        startedAt: rec.startedAt,
        settledAt: suspect ? settled : rec.settledAt,
        ...(rec.pushUrl ? { pushUrl: rec.pushUrl } : {}),
      };
      this.tasks.set(record.taskId, record);
      const list = this.contextTasks.get(record.contextId) ?? [];
      list.push(record.taskId);
      this.contextTasks.set(record.contextId, list);
      if (suspect) {
        recovered++;
        void this.notifyTerminal(record);
      }
    }
    console.error('[astra-a2a] task store restored: %d records, %d in-flight marked failed', stored.length, recovered);
    this.persist();
  }

  /** Write the current registry to disk (no-op without a store). */
  private persist(): void {
    this.opts.store?.save([...this.tasks.values()].map((r) => ({
      taskId: r.taskId, contextId: r.contextId, state: r.state, replyText: r.replyText,
      ...(r.error ? { error: r.error } : {}), startedAt: r.startedAt,
      ...(r.settledAt ? { settledAt: r.settledAt } : {}),
      ...(r.pushUrl ? { pushUrl: r.pushUrl } : {}),
    })));
  }

  /**
   * POST the terminal state to the caller's webhook (A2A push notification).
   * Best effort with one retry; delivery problems must never fail the task.
   */
  private async notifyTerminal(rec: TaskRecord): Promise<void> {
    const url = rec.pushUrl;
    if (!url) return;
    const body = JSON.stringify({
      kind: 'task-status',
      taskId: rec.taskId,
      contextId: rec.contextId,
      state: rec.state,
      ...(rec.error ? { reason: rec.error } : {}),
      ...(rec.settledAt ? { timestamp: new Date(rec.settledAt).toISOString() } : {}),
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body,
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) return;
        console.error('[astra-a2a] webhook %s attempt %d → HTTP %d', url, attempt, res.status);
      } catch (err) {
        console.error('[astra-a2a] webhook %s attempt %d failed: %s', url, attempt, (err as Error).message);
      }
      if (attempt === 1) await new Promise((r) => setTimeout(r, 2_000));
    }
  }

  /** Register/replace the caller's webhook for a task. */
  setPushConfig(taskId: string, url: string): { id: string; url: string } | undefined {
    const rec = this.tasks.get(taskId);
    if (!rec) return undefined;
    rec.pushUrl = url;
    this.persist();
    return { id: 'default', url };
  }

  getPushConfig(taskId: string): { id: string; url: string } | undefined {
    const rec = this.tasks.get(taskId);
    return rec?.pushUrl ? { id: 'default', url: rec.pushUrl } : undefined;
  }

  deletePushConfig(taskId: string): boolean {
    const rec = this.tasks.get(taskId);
    if (!rec?.pushUrl) return false;
    delete rec.pushUrl;
    this.persist();
    return true;
  }

  /** Resolve (or create) the agent for an A2A context — one session per context. */
  private async agentFor(contextId: string): Promise<{ agent: AgentRuntime; opened: boolean }> {
    const existing = this.handles.get(contextId);
    if (existing) return { agent: existing, opened: false };

    const sessionId = sessionIdForContext(contextId);
    const preset = await this.resolvePreset();
    const model = this.opts.defaultModel?.currentSelection();

    const setup = preset
      ? async (agentCtx: unknown): Promise<void> => {
          await this.opts.presets!.mount(agentCtx, preset);
          console.error('[astra-a2a] mounted preset=%s for session=%s', preset, sessionId);
          // 诊断: 官方 inspectCompositions — 看该 Agent 绑定的真实 revision + active modules
          const inspect = (this.opts.presets as unknown as { inspectCompositions?: (ctx: unknown) => Array<{ id: string; modules: Array<{ moduleName: string }>; leakedServices: string[] }> }).inspectCompositions;
          if (typeof inspect === 'function') {
            try {
              const comps = inspect.call(this.opts.presets, agentCtx);
              for (const c of comps) {
                console.error('[astra-a2a] inspect id=%s leaked=%j modules=%s', c.id, c.leakedServices, c.modules.map((m) => m.moduleName).join(','));
              }
            } catch (e) { console.error('[astra-a2a] inspect failed:', (e as Error).message); }
          } else { console.error('[astra-a2a] inspectCompositions NOT available on presets svc'); }
        }
      : undefined;
    const meta: Record<string, unknown> = { cwd: this.opts.cwd };
    if (preset) meta.agentPreset = preset;
    const agentOptions = model?.model && model.provider
      ? { provider: model.provider, model: model.model,
          ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
      : undefined;

    const base: Record<string, unknown> = { sessionId, meta };
    if (agentOptions) base.agentOptions = agentOptions;
    if (setup) base.setup = setup;

    let handle: AgentHandleLike;
    try {
      handle = await this.registry.create(base);
    } catch (err) {
      // dsh create() rejects when the id is taken; wording varies by version
      // ("already exists" / "already owns" / "persisted"). Fall back to resume.
      const msg = (err as Error).message;
      console.error('[astra-a2a] agents.create failed:', msg, '| stack:', (err as Error).stack);
      if (/already|persisted|exists/i.test(msg)) {
        const resumeBase: Record<string, unknown> = { resumeSessionId: sessionId };
        if (agentOptions) resumeBase.agentOptions = agentOptions;
        if (setup) resumeBase.setup = setup;
        try {
          handle = await this.registry.resume(resumeBase);
        } catch (rerr) {
          console.error('[astra-a2a] agents.resume failed:', (rerr as Error).message);
          throw rerr;
        }
      } else {
        throw err;
      }
    }
    // Group A2A sessions under one workspace (best-effort; never blocks a turn).
    if (this.opts.workspace) {
      try { await this.opts.workspace.bind(sessionId); }
      catch (err) { console.error('[astra-a2a] workspace bind failed:', (err as Error).message); }
    }
    // create/resume return an AgentHandle — the live agent is `.agent`.
    const agent = handle.agent;
    this.handles.set(contextId, agent);
    if (typeof handle.dispose === 'function') {
      this.disposers.set(contextId, () => handle.dispose!().catch(() => undefined));
    }
    return { agent, opened: true };
  }

  private async resolvePreset(): Promise<string | undefined> {
    if (!this.opts.presets) return undefined;
    try {
      const resolved = await this.opts.presets.resolve(this.opts.agentPreset);
      if (!resolved?.id) throw new Error('preset roster resolved to no id');
      console.error('[astra-a2a] resolvePreset requested=%s resolved=%s broken=%s',
        this.opts.agentPreset ?? '(default)', resolved.id, (resolved as { broken?: unknown }).broken);
      return resolved.id;
    } catch (err) {
      // Fail loud: a session without a preset is tool-less (degenerates to text).
      throw new Error(`astra-a2a: failed to resolve agent preset: ${(err as Error).message}`);
    }
  }

  /**
   * Run one A2A turn: append user message, await idle, read assistant text.
   *
   * There is deliberately NO timeout here. A turn is a unit of work, not a
   * request: cutting it off because a caller stopped waiting leaves the task
   * record lying about reality. The blocking wait budget lives in `execute`;
   * cancellation comes only from an explicit CancelTask or a client disconnect,
   * and both are recorded as CANCELED rather than FAILED.
   */
  private async runTurn(
    contextId: string,
    prompt: string,
    signal: AbortSignal | undefined,
    flags: { aborted: boolean },
  ): Promise<string> {
    const { agent, opened } = await this.agentFor(contextId);
    const onAbort = (): void => {
      flags.aborted = true;
      try { agent.cancel('a2a-canceled'); } catch { /* already done */ }
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const userMessage = Object.freeze({
      id: crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'plugin:astra-a2a' },
    });
    agent.send(userMessage, 'next-turn', true);

    if (opened) {
      try { this.opts.title?.rename(agent.session, `A2A: ${summarize(prompt)}`); } catch { /* cosmetic */ }
    }

    try {
      await agent.whenIdle();
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return lastAssistantText(agent);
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
    const prompt = partsToPrompt(message.parts);
    if (!prompt) {
      return {
        message: {
          messageId: crypto.randomUUID(),
          role: MessageRole.agent,
          parts: [{ text: 'No prompt provided.' }],
        },
      };
    }
    const contextId = message.contextId || crypto.randomUUID();
    const taskId = `a2a-task-${++this.taskSeq}-${crypto.randomUUID().slice(0, 8)}`;

    // The caller may register a webhook up front (A2A push notification config).
    const pushUrl = pushUrlOf(configuration?.pushNotificationConfig);
    const record: TaskRecord = {
      taskId, contextId, state: TASK_STATES.working, replyText: '', startedAt: Date.now(),
      ...(pushUrl ? { pushUrl } : {}),
    };
    this.tasks.set(taskId, record);
    const list = this.contextTasks.get(contextId) ?? [];
    list.push(taskId);
    this.contextTasks.set(contextId, list);
    this.persist();

    // Serialize turns per context so concurrent tasks never interleave.
    const prior = this.tails.get(contextId) ?? Promise.resolve();
    const flags = { aborted: false };
    const turn = prior.then(async () => {
      try {
        const reply = await this.runTurn(contextId, prompt, signal, flags);
        // A CancelTask settles the record before the turn unwinds; never
        // overwrite a terminal state that another path already decided.
        if (!TERMINAL_STATES.includes(record.state)) {
          if (flags.aborted) {
            // Stopped by the caller: partial work may exist, and calling that a
            // failure misleads retries.
            record.state = TASK_STATES.canceled;
          } else if (reply.trim().length === 0) {
            // A turn that ends with no assistant text did not succeed; recording
            // it as COMPLETED hides an interrupted or empty run.
            record.error = 'turn ended without assistant output';
            record.state = TASK_STATES.failed;
          } else {
            record.replyText = reply;
            record.state = TASK_STATES.completed;
          }
        }
      } catch (err) {
        if (!TERMINAL_STATES.includes(record.state)) {
          record.error = (err as Error).message;
          record.state = flags.aborted ? TASK_STATES.canceled : TASK_STATES.failed;
        }
      } finally {
        if (!this.halting) {
          record.settledAt = Date.now();
          this.persist();
          void this.notifyTerminal(record);
        }
      }
    }).catch(() => { /* record already set */ });
    this.tails.set(contextId, turn.then(() => undefined, () => undefined));

    // Blocking semantics: wait for completion unless returnImmediately.
    // `turnTimeoutMs` is a WAIT BUDGET, not a death sentence: when it elapses
    // the caller gets the task back in WORKING state with `metadata.detached`,
    // the turn keeps running, and its eventual settle updates the record and
    // fires the webhook. Callers either poll GetTask or wait for the push.
    const blocking = configuration?.returnImmediately !== true;
    let detached = false;
    if (blocking) {
      const budget = configuration?.blockingTimeoutMs
        ?? this.opts.blockTimeoutMs
        ?? this.opts.turnTimeoutMs
        ?? 120_000;
      const outcome = await settleWithin(turn, budget);
      if (outcome === 'timeout') {
        detached = true;
        this.persist();
        console.error(
          '[astra-a2a] wait budget %dms elapsed for task=%s (context=%s); turn continues, terminal state will follow',
          budget, taskId, contextId,
        );
      }
    }

    return { task: this.toTask(record, configuration?.historyLength, detached) };
  }

  getTask(taskId: string, historyLength?: number): Task | undefined {
    const rec = this.tasks.get(taskId);
    return rec ? this.toTask(rec, historyLength) : undefined;
  }

  listTasks(): Task[] {
    return [...this.tasks.values()].map((r) => this.toTask(r));
  }

  cancelTask(taskId: string): Task | undefined {
    const rec = this.tasks.get(taskId);
    if (!rec) return undefined;
    if (TERMINAL_STATES.includes(rec.state)) return this.toTask(rec);
    rec.state = TASK_STATES.canceled;
    rec.settledAt = Date.now();
    const agent = this.handles.get(rec.contextId);
    if (agent) { try { agent.cancel('a2a-canceled'); } catch { /* noop */ } }
    this.persist();
    void this.notifyTerminal(rec);
    return this.toTask(rec);
  }

  /** Dispose all live handles (plugin teardown). */
  async disposeAll(): Promise<void> {
    // From here on every still-running turn is an INTERRUPTION, not a result:
    // cancelling makes whenIdle() resolve, and settling then would record an
    // empty reply as COMPLETED. Leave those records WORKING so boot
    // reconciliation settles them as FAILED with an explicit reason.
    this.halting = true;
    for (const agent of this.handles.values()) {
      try { agent.cancel('a2a-dispose'); } catch { /* noop */ }
    }
    await Promise.allSettled([...this.disposers.values()].map((d) => d()));
    this.disposers.clear();
    this.handles.clear();
    await Promise.allSettled([...this.tails.values()]);
  }

  private toTask(rec: TaskRecord, historyLength?: number, detached = false): Task {
    const statusMessage: Message | undefined = rec.error
      ? { messageId: rec.taskId, role: MessageRole.agent, parts: [{ text: rec.error }] }
      : undefined;
    const status = {
      state: rec.state,
      ...(statusMessage ? { message: statusMessage } : {}),
      ...(rec.settledAt ? { timestamp: new Date(rec.settledAt).toISOString() } : {}),
    };
    const artifacts = rec.state === TASK_STATES.completed && rec.replyText
      ? [{ artifactId: `art-${rec.taskId}`, parts: [{ text: rec.replyText }] }]
      : undefined;
    return {
      id: rec.taskId,
      contextId: rec.contextId,
      status,
      ...(artifacts ? { artifacts } : {}),
      ...(historyLength ? { history: this.historyFor(rec.contextId, historyLength) } : {}),
      ...(detached
        ? { metadata: { detached: true, note: 'turn still running; poll GetTask or wait for the push notification' } }
        : {}),
    };
  }

  private historyFor(contextId: string, limit: number): Message[] {
    const agent = this.handles.get(contextId);
    if (!agent) return [];
    try {
      const history = agent.session.deriveMessages();
      return history.slice(-limit).map((m, i) => ({
        messageId: `${contextId}-${i}`,
        role: m.role === 'assistant' ? MessageRole.agent : MessageRole.user,
        parts: [{ text: partsToText(m.content.map((b) => ({ text: b.text ?? '' } as { text: string }))) }],
        contextId,
      }));
    } catch {
      return [];
    }
  }
}

/** Reject after `ms`; leave the underlying turn running (task stays WORKING). */
/**
 * Wait at most `ms` for a promise, without touching it. Used for the caller's
 * blocking budget: elapsing means "stop waiting", never "abort the work".
 */
function settleWithin(p: Promise<unknown>, ms: number): Promise<'settled' | 'timeout'> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    p.then(
      () => { clearTimeout(t); resolve('settled'); },
      () => { clearTimeout(t); resolve('settled'); },
    );
  });
}
