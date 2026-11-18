/**
 * Durable task records for inbound A2A tasks.
 *
 * A2A makes the SERVER the authority on task state: a caller that polls
 * GetTask must learn the truth even after the harness restarts. Keeping the
 * registry in memory alone turns every restart into 404s and silent hangs, so
 * records are persisted to one small JSON file and reloaded on boot.
 *
 * Writes are atomic (tmp + rename) so a crash mid-write cannot corrupt the
 * file. The file is bounded: only the newest MAX_RECORDS tasks are kept.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface StoredTask {
  taskId: string
  contextId: string
  /** The internal session id the Host mapped this context to. */
  sessionId?: string
  state: string
  replyText: string
  error?: string
  startedAt: number
  settledAt?: number
  /** Webhook URL registered by the caller (A2A push notification config). */
  pushUrl?: string
}

const MAX_RECORDS = 500

export class TaskStore {
  private readonly file: string

  constructor(file: string) {
    this.file = file
  }

  /** Read persisted records; a missing or corrupt file yields an empty list. */
  load(): StoredTask[] {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { tasks?: StoredTask[] } | null
      if (!Array.isArray(parsed?.tasks)) return []
      return parsed.tasks.filter((t): t is StoredTask =>
        Boolean(t) && typeof t.taskId === 'string' && typeof t.contextId === 'string' && typeof t.state === 'string')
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
      writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), tasks: list }), 'utf8')
      renameSync(tmp, this.file)
    } catch (err) {
      console.error('[astra-a2a] task store write failed:', (err as Error).message)
    }
  }
}
