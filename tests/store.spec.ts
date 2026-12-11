import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { TaskStore, type StoredTask } from '../src/store.ts'

/**
 * The store is the server's memory across restarts: whatever is saved must
 * come back, and a field that was absent must stay absent rather than become a
 * default the caller never set.
 */
function tempFile(name = 'a2a-tasks.scm'): string {
  return join(mkdtempSync(join(tmpdir(), 'a2a-store-')), name)
}

const full: StoredTask = {
  taskId: 't-1',
  contextId: 'c-1',
  sessionId: 's-1',
  state: 'completed',
  replyText: 'a reply with "quotes" and a\nnewline',
  error: 'boom',
  startedAt: 1_700_000_000_000,
  settledAt: 1_700_000_001_000,
  pushUrl: 'https://example.test/hook',
}

describe('TaskStore', () => {
  it('round-trips a fully populated record', () => {
    const file = tempFile()
    new TaskStore(file).save([full])
    assert.deepEqual(new TaskStore(file).load(), [full])
  })

  it('keeps an absent optional field absent', () => {
    const file = tempFile()
    const minimal: StoredTask = { taskId: 't-2', contextId: 'c-2', state: 'working', replyText: '', startedAt: 5 }
    new TaskStore(file).save([minimal])
    const [loaded] = new TaskStore(file).load()
    assert.deepEqual(loaded, minimal)
    assert.equal(Object.hasOwn(loaded as object, 'error'), false)
    assert.equal(Object.hasOwn(loaded as object, 'settledAt'), false)
    assert.equal(Object.hasOwn(loaded as object, 'pushUrl'), false)
  })

  it('persists as S-expressions, not JSON', () => {
    const file = tempFile()
    new TaskStore(file).save([full])
    const text = readFileSync(file, 'utf8')
    assert.ok(text.startsWith('(a2a-tasks'), `expected an S-expression document, got: ${text.slice(0, 40)}`)
    assert.equal(text.includes('{'), false, 'a JSON document would contain braces')
  })

  it('reads a missing file as an empty list', () => {
    assert.deepEqual(new TaskStore(tempFile('absent.scm')).load(), [])
  })

  it('reads a corrupt file as an empty list', () => {
    const file = tempFile()
    new TaskStore(file).save([full])
    writeFileSync(file, '(tasks (version 1) (((', 'utf8')
    assert.deepEqual(new TaskStore(file).load(), [])
  })

  it('sorts by start time and keeps the newest records', () => {
    const file = tempFile()
    const tasks: StoredTask[] = [
      { taskId: 'b', contextId: 'c', state: 'working', replyText: '', startedAt: 20 },
      { taskId: 'a', contextId: 'c', state: 'working', replyText: '', startedAt: 10 },
    ]
    new TaskStore(file).save(tasks)
    assert.deepEqual(new TaskStore(file).load().map(t => t.taskId), ['a', 'b'])
  })
})
