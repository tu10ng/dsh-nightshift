import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { renameRetry, writeAtomic } from './atomic.js'
import { fail, freshSession, upgradeRecord, upgradeRun } from './model.js'

const STATE_VERSION = 4

/**
 * Durable Nightshift state.
 *
 * `state.json` holds every Session's plan, with its tasks' execution while
 * it runs; an ended plan is archived as a run record to `runs/<runId>.json`
 * (and indexed by the ledger) so the hot file stays small. Records from before
 * the ledger may still carry a `history` list; the ledger imports it once and
 * nothing reads it after that. Records of v3 (a versioned plan and its run
 * apart) are upgraded as they are read (`upgradeRecord`). All writes go
 * through `mutate`, which serializes on one queue, persists, then notifies
 * subscribers. Reads never create records.
 */
export function createStore({ dir, logger }) {
  const file = path.join(dir, 'state.json')
  const runsDir = path.join(dir, 'runs')
  let state = { version: STATE_VERSION, sessions: {} }
  let queue = Promise.resolve()
  const listeners = new Set()
  /** workerSessionId → { sessionId, runId, taskId } for the running plans. */
  const workers = new Map()

  function reindex(sessionId) {
    for (const [workerId, owner] of workers) {
      if (owner.sessionId === sessionId) workers.delete(workerId)
    }
    const plan = state.sessions[sessionId]?.plan
    if (!plan?.states) return
    for (const [taskId, task] of Object.entries(plan.states)) {
      if (task.worker?.sessionId) workers.set(task.worker.sessionId, { sessionId, runId: plan.id, taskId })
    }
  }

  async function load() {
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (cause) {
      if (cause?.code === 'ENOENT') return
      throw cause
    }
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      /* handled below */
    }
    const known = parsed?.version === STATE_VERSION || parsed?.version === 3
    if (!known || typeof parsed.sessions !== 'object' || parsed.sessions === null) {
      // Older layouts are not migrated; keep the file aside instead of overwriting it.
      const backup = `${file}.bak-${Date.now()}`
      await renameRetry(file, backup)
      logger?.warn?.(`dsh-nightshift: 状态文件不是 v${STATE_VERSION}，已另存为 ${backup} 并以空状态启动`)
      return
    }
    state = parsed
    for (const record of Object.values(state.sessions)) {
      if (parsed.version === 3) upgradeRecord(record)
      delete record.schedule
    }
    state.version = STATE_VERSION
    Object.keys(state.sessions).forEach(reindex)
  }

  const persist = () => writeAtomic(file, `${JSON.stringify(state)}\n`)

  function emit(sessionId) {
    for (const listener of [...listeners]) {
      try {
        listener(sessionId)
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 状态监听器失败：${cause?.message ?? cause}`)
      }
    }
  }

  /** A copy of the Session record, or a fresh default that is not stored. */
  function get(sessionId) {
    return structuredClone(state.sessions[sessionId] ?? freshSession(sessionId))
  }

  /** The stored record itself, for synchronous read-only checks. */
  function peek(sessionId) {
    return state.sessions[sessionId] ?? null
  }

  /**
   * Run `fn` on a draft of the record and commit it. A throw discards the
   * draft. `fn` may be async (e.g. to archive a run) but must not call
   * `mutate` itself.
   */
  let writes = 0
  function mutate(sessionId, fn) {
    writes++
    const operation = queue.then(async () => {
      const previous = state.sessions[sessionId]
      const draft = structuredClone(previous ?? freshSession(sessionId))
      const result = await fn(draft)
      draft.updatedAt = Date.now()
      state.sessions[sessionId] = draft
      try {
        await persist()
      } catch (cause) {
        if (previous) state.sessions[sessionId] = previous
        else delete state.sessions[sessionId]
        throw cause
      }
      reindex(sessionId)
      emit(sessionId)
      return result
    })
    queue = operation.catch(() => undefined)
    return operation.finally(() => { writes-- })
  }

  async function archiveRun(run) {
    await writeAtomic(path.join(runsDir, `${run.id}.json`), `${JSON.stringify(run)}\n`)
  }

  async function readRun(runId) {
    if (!/^[0-9a-f-]{36}$/.test(String(runId))) throw fail('invalid-request', 'runId 不合法')
    try {
      return upgradeRun(JSON.parse(await readFile(path.join(runsDir, `${runId}.json`), 'utf8')))
    } catch (cause) {
      if (cause?.code === 'ENOENT') throw fail('unknown-run', '没有这条历史记录')
      throw cause
    }
  }

  return {
    load,
    get,
    peek,
    mutate,
    writing: () => writes > 0,
    archiveRun,
    readRun,
    sessions: () => Object.values(state.sessions),
    workerOf: workerSessionId => workers.get(workerSessionId) ?? null,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
