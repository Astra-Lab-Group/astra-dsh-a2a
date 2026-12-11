/**
 * Characterisation and decision tests for the inbound executor after the
 * Protocol Host adoption. Each test corresponds to a row of the behaviour
 * table in this package's docs/design/a2a-adoption; the stub host stands in for the
 * Protocol Host contract.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { InboundExecutor, type ExecutorOptions, type ProtocolHostLike } from '../src/executor.ts'
import { MessageRole, TASK_STATES, type Part } from '../src/protocol.ts'
import { TaskStore } from '../src/store.ts'
import { randomUUID } from 'node:crypto'

/** The first text part of a message, narrowing the Part union. */
const firstText = (parts: readonly Part[] | undefined): string | undefined => {
  const part = parts?.[0]
  return part !== undefined && 'text' in part ? part.text : undefined
}


function harnessStub() {
  const sessions: string[] = []
  const createOptions: Array<Record<string, unknown> | undefined> = []
  const prompts: Array<{ externalId: string; message: string }> = []
  const cancels: string[] = []
  /** Scripted prompt results, FIFO; a function resolves manually. */
  const pending = new Map<string, Array<(result: { state: string; replyText?: string }) => void>>()
  const script: Array<{ state: string; replyText?: string } | 'hang'> = []
  let next = 0
  const byKey = new Map<string, string>()
  const host: ProtocolHostLike = {
    ensureSession: async (key, _firstPrompt, options) => {
      // The Host dedups by (protocol, externalId) — the stub mirrors that.
      const k = `${key.protocol}\u0000${key.externalId}`
      const known = byKey.get(k)
      if (known) return known
      const id = `s${++next}`
      byKey.set(k, id)
      createOptions.push(options)
      sessions.push(id)
      return id
    },
    prompt: async (key, request) => {
      prompts.push({ externalId: key.externalId, message: request.message })
      const item = script.shift()
      if (!item) return { state: 'completed', replyText: `reply: ${request.message}` }
      if (item === 'hang') {
        return await new Promise((resolve) => {
          const list = pending.get(key.externalId) ?? []
          list.push(resolve)
          pending.set(key.externalId, list)
        })
      }
      return item
    },
    cancel: async (key) => {
      cancels.push(key.externalId)
      for (const resolve of pending.get(key.externalId) ?? []) resolve({ state: 'canceled' })
      pending.delete(key.externalId)
    },
  }
  return {
    host, sessions, createOptions, prompts, cancels, script, pending,
    resolvePending: (externalId: string, result: { state: string; replyText?: string }) => {
      for (const resolve of pending.get(externalId) ?? []) resolve(result)
      pending.delete(externalId)
    },
    sessionFor: (externalId: string) => `s${sessions.indexOf(externalId) + 1 || sessions.length}`,
  }
}

function message(contextId: string | undefined, text: string) {
  return {
    messageId: randomUUID(),
    role: MessageRole.user,
    parts: [{ type: 'text' as const, text }],
    ...(contextId ? { contextId } : {}),
    kind: 'message' as const,
  }
}

function executorWith(
  stub: ReturnType<typeof harnessStub>,
  store?: TaskStore,
  budget?: number,
  createOptions?: ExecutorOptions['createOptions'],
) {
  const opts: Omit<ExecutorOptions, 'host'> = {
    ...(store ? { store } : {}),
    ...(budget !== undefined ? { blockTimeoutMs: budget } : {}),
    ...(createOptions ? { createOptions } : {}),
  }
  return new InboundExecutor(stub.host, opts)
}

async function untilTerminal(executor: InboundExecutor, taskId: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = executor.getTask(taskId)
    if (task && !['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'].includes(task.status.state)) return
    await new Promise(r => setTimeout(r, 20))
  }
  assert.fail(`task ${taskId} never reached a terminal state`)
}

describe('InboundExecutor on the Protocol Host', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'a2a-exec-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('maps one contextId to one session and reuses it across tasks', async () => {
    const stub = harnessStub()
    const executor = executorWith(stub)
    const first = await executor.execute(message(undefined, 'turn one'), undefined)
    assert.ok(first.task)
    const contextId = first.task.contextId
    await executor.execute(message(contextId, 'turn two'), undefined)
    assert.equal(stub.sessions.length, 1)
    assert.equal(stub.prompts.length, 2)
    assert.deepEqual(stub.prompts.map(p => p.message), ['turn one', 'turn two'])
  })

  it('passes the creation payload on creation only and records the session id on disk', async () => {
    const stub = harnessStub()
    const store = new TaskStore(join(dir, 'tasks.json'))
    const executor = executorWith(stub, store, undefined, (firstPrompt?: string) => (
      { cwd: '/tmp/a2a', title: `A2A: ${firstPrompt}` }
    ))
    const first = await executor.execute(message(undefined, 'turn one'), undefined)
    assert.ok(first.task, 'SendMessageResponse.task is required')
    await executor.execute(message(first.task.contextId, 'turn two'), undefined)
    // One candidate payload per turn; only a creation consumes it.
    assert.deepEqual(stub.createOptions, [{ cwd: '/tmp/a2a', title: 'A2A: turn one' }])
    const stored = store.load()
    assert.equal(stored.find(r => r.taskId === first.task!.id)?.sessionId, stub.sessions[0])
  })

  it('settles a completed turn with artifacts', async () => {
    const stub = harnessStub()
    const executor = executorWith(stub)
    const response = await executor.execute(message(undefined, 'hello'), undefined)
    assert.ok(response.task, 'SendMessageResponse.task is required')
    assert.equal(response.task.status.state, TASK_STATES.completed)
    const artifactText = (response.task.artifacts?.[0]?.parts?.[0] as { text?: string }).text
    assert.equal(artifactText, 'reply: hello')
  })

  it('settles an empty reply as FAILED with an explicit error', async () => {
    const stub = harnessStub()
    stub.script.push({ state: 'completed', replyText: '' })
    const executor = executorWith(stub)
    const response = await executor.execute(message(undefined, 'hello'), undefined)
    assert.ok(response.task)
    assert.equal(response.task.status.state, TASK_STATES.failed)
    assert.equal(firstText(response.task.status.message?.parts), 'turn ended without assistant output')
  })

  it('cancelTask marks CANCELED and asks the host to cancel', async () => {
    const stub = harnessStub()
    stub.script.push('hang')
    const executor = executorWith(stub)
    const started = executor.execute(message('c-ctx', 'long run'), undefined)
    await new Promise(r => setTimeout(r, 30))
    const firstTask = executor.listTasks()[0]
    assert.ok(firstTask)
    const taskId = firstTask.id
    const cancelled = executor.cancelTask(taskId)
    assert.equal(cancelled?.status.state, TASK_STATES.canceled)
    await started
    assert.ok(stub.cancels.includes('c-ctx'))
  })

  it('an aborted send settles CANCELED, not FAILED', async () => {
    const stub = harnessStub()
    stub.script.push('hang')
    const executor = executorWith(stub)
    const controller = new AbortController()
    const started = executor.execute(message(undefined, 'hello'), undefined, controller.signal)
    await new Promise(r => setTimeout(r, 30))
    controller.abort()
    const firstTask = executor.listTasks()[0]
    assert.ok(firstTask)
    const taskId = firstTask.id
    await started.catch(() => {})
    await untilTerminal(executor, taskId)
    assert.equal(executor.getTask(taskId)?.status.state, TASK_STATES.canceled)
    assert.ok(stub.cancels.length >= 1)
  })

  it('wait-budget timeout detaches the task, which still completes', async () => {
    const stub = harnessStub()
    stub.script.push({ state: 'completed', replyText: 'slow reply' })
    // The scripted result resolves on demand; hold it until we assert detached.
    stub.script.length = 0
    stub.script.push('hang')
    const executor = executorWith(stub, undefined, 60)
    const response = await executor.execute(message(undefined, 'hello'), undefined)
    assert.ok(response.task)
    assert.equal(response.task.status.state, TASK_STATES.working)
    assert.equal((response.task.metadata as Record<string, unknown>)?.detached, true)
    stub.resolvePending(stub.prompts[0]?.externalId ?? '', { state: 'completed', replyText: 'slow reply' })
    const taskId = response.task.id
    await untilTerminal(executor, taskId)
    assert.equal(executor.getTask(taskId)?.status.state, TASK_STATES.completed)
  })

  it('restart reconciliation settles in-flight tasks as FAILED with a reason', async () => {
    const file = join(dir, 'tasks.json')
    const first = executorWith(harnessStub(), new TaskStore(file))
    const started = first.execute(message(undefined, 'doomed'), { returnImmediately: true })
    await started
    const firstTask = first.listTasks()[0]
    assert.ok(firstTask)
    const taskId = firstTask.id
    // The harness restarts: the executor object is dropped without teardown.
    const store = new TaskStore(file)
    const executor = executorWith(harnessStub(), store)
    const task = executor.getTask(taskId)
    assert.equal(task?.status.state, TASK_STATES.failed)
    assert.match(firstText(task?.status.message?.parts) ?? '', /restarted/)
  })

  it('interrupted-completion repair: COMPLETED without output becomes FAILED', async () => {
    const file = join(dir, 'tasks.json')
    const store = new TaskStore(file)
    store.save([{
      taskId: 't-legacy', contextId: 'c-legacy', state: TASK_STATES.completed,
      replyText: '', startedAt: Date.now(),
    }])
    const executor = executorWith(harnessStub(), store)
    const task = executor.getTask('t-legacy')
    assert.equal(task?.status.state, TASK_STATES.failed)
    assert.match(firstText(task?.status.message?.parts) ?? '', /interrupted/)
  })

  it('disposeAll leaves in-flight records WORKING for boot reconciliation', async () => {
    const stub = harnessStub()
    stub.script.push('hang')
    const store = new TaskStore(join(dir, 'a2a-tasks.json'))
    const executor = executorWith(stub, store)
    void executor.execute(message('c-ctx', 'hello'), undefined)
    await new Promise(r => setTimeout(r, 30))
    await executor.disposeAll()
    // The in-memory record settles, but the halting flag skips the persist:
    // the on-disk record stays WORKING so boot reconciliation repairs it.
    const onDisk = store.load()[0]
    assert.ok(onDisk)
    assert.equal(onDisk.state, TASK_STATES.working)
    assert.ok(stub.cancels.includes('c-ctx'))
  })

  it('empty prompt short-circuits without touching the host', async () => {
    const stub = harnessStub()
    const executor = executorWith(stub)
    const response = await executor.execute(message(undefined, '   '), undefined)
    const notice = (response.message!.parts?.[0] as { text?: string }).text
    assert.equal(notice, 'No prompt provided.')
    assert.equal(stub.prompts.length, 0)
    assert.equal(stub.sessions.length, 0)
  })
})
