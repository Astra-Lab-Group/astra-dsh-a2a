/**
 * Durable task records for inbound A2A tasks.
 *
 * A2A makes the SERVER the authority on task state: a caller that polls
 * GetTask must learn the truth even after the harness restarts. Keeping the
 * registry in memory alone turns every restart into 404s and silent hangs, so
 * records are persisted and reloaded on boot.
 *
 * The format is the repository's configuration SSOT format (S-expressions),
 * read directly through the data-subset reader and written through the shared
 * writer. A2A owes nothing to upstream DSH compatibility, so the internal
 * convention governs.
 *
 * Writes are atomic (tmp + rename) so a crash mid-write cannot corrupt the
 * file. The file is bounded: only the newest MAX_RECORDS tasks are kept.
 *
 * @module @astra-lab-group/astra-dsh-a2a/store
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  head,
  readAll,
  sym,
  textOf,
  write,
  type Raw,
  type Writable,
} from '@astra-lab-group/astra-dsh-util-sexp'

export interface StoredTask {
  taskId: string
  contextId: string
  /** The internal session id the Host mapped this context to. */
  sessionId?: string | undefined
  state: string
  replyText: string
  error?: string | undefined
  startedAt: number
  settledAt?: number | undefined
  /** Webhook URL registered by the caller (A2A push notification config). */
  pushUrl?: string | undefined
}

const MAX_RECORDS = 500

/** The value of `(name value)` inside a field list. */
function field(node: Raw, name: string): Raw | undefined {
  if (!Array.isArray(node)) return undefined
  for (const child of node) {
    if (Array.isArray(child) && head(child) === name && child.length === 2) return child[1]
  }
  return undefined
}

/** The first `(name …)` child of a field list, whatever its arity. */
function child(node: Raw, name: string): readonly Raw[] | undefined {
  if (!Array.isArray(node)) return undefined
  return node.find((entry): entry is readonly Raw[] => Array.isArray(entry) && head(entry) === name)
}

/** Every `(name …)` child of a field list. */
function children(node: Raw, name: string): readonly (readonly Raw[])[] {
  if (!Array.isArray(node)) return []
  return node.filter((entry): entry is readonly Raw[] => Array.isArray(entry) && head(entry) === name)
}

/** Optional text field; absent and non-text values both read as undefined. */
function optionalText(node: Raw, name: string): string | undefined {
  const value = field(node, name)
  if (value === undefined || typeof value === 'boolean' || Array.isArray(value)) return undefined
  return textOf(value)
}

/** Optional number field. */
function optionalNumber(node: Raw, name: string): number | undefined {
  const value = field(node, name)
  return typeof value === 'number' ? value : undefined
}

function record(node: Raw): StoredTask | undefined {
  const taskId = optionalText(node, 'task-id')
  const contextId = optionalText(node, 'context-id')
  const state = optionalText(node, 'state')
  if (taskId === undefined || contextId === undefined || state === undefined) return undefined
  const sessionId = optionalText(node, 'session-id')
  const error = optionalText(node, 'error')
  const settledAt = optionalNumber(node, 'settled-at')
  const pushUrl = optionalText(node, 'push-url')
  return {
    taskId,
    contextId,
    state,
    replyText: optionalText(node, 'reply-text') ?? '',
    startedAt: optionalNumber(node, 'started-at') ?? 0,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(error === undefined ? {} : { error }),
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(pushUrl === undefined ? {} : { pushUrl }),
  }
}

/** One record as an S-expression node. */
function recordNode(task: StoredTask): Writable {
  return [
    sym('task'),
    [sym('task-id'), task.taskId],
    [sym('context-id'), task.contextId],
    ...(task.sessionId === undefined ? [] : [[sym('session-id'), task.sessionId]]),
    [sym('state'), task.state],
    [sym('reply-text'), task.replyText],
    ...(task.error === undefined ? [] : [[sym('error'), task.error]]),
    [sym('started-at'), task.startedAt],
    ...(task.settledAt === undefined ? [] : [[sym('settled-at'), task.settledAt]]),
    ...(task.pushUrl === undefined ? [] : [[sym('push-url'), task.pushUrl]]),
  ]
}

export class TaskStore {
  private readonly file: string

  constructor(file: string) {
    this.file = file
  }

  /** Read persisted records; a missing or corrupt file yields an empty list. */
  load(): StoredTask[] {
    try {
      const forms = readAll(readFileSync(this.file, 'utf8'))
      const document = forms[0]
      if (!Array.isArray(document) || head(document) !== 'a2a-tasks') return []
      // The records live in `(tasks (task …) (task …))`, mirroring the ledger's
      // `(ledger (schema N) (entries (entry …)))`: a document head, then one
      // collection field — the head must not share the collection's name.
      const collection = child(document, 'tasks')
      if (collection === undefined) return []
      return children(collection, 'task').flatMap((node) => {
        const parsed = record(node)
        return parsed === undefined ? [] : [parsed]
      })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') console.error('[astra-a2a] task store read failed:', (err as Error).message)
      return []
    }
  }

  /** Persist records atomically. Failures are logged, never thrown. */
  save(tasks: Iterable<StoredTask>): void {
    const list = [...tasks]
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-MAX_RECORDS)
    const tmp = `${this.file}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const document: Writable = [
        sym('a2a-tasks'),
        [sym('version'), 1],
        [sym('saved-at'), Date.now()],
        [sym('tasks'), ...list.map(recordNode)],
      ]
      writeFileSync(tmp, `${write(document)}\n`, 'utf8')
      renameSync(tmp, this.file)
    } catch (err) {
      console.error('[astra-a2a] task store write failed:', (err as Error).message)
    }
  }
}
