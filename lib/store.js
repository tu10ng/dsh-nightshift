import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

/**
 * State layout version.
 *
 * v1 kept a mirrored chat transcript (`messages`) in every record and had no
 * explicit Router-mode flag, so "a record exists" doubled as "this Session is a
 * Router". v2 separates the two: `entered` is the mode, the record is only
 * durable orchestration state, and the conversation lives in the DSH Session
 * log alone.
 */
const STATE_VERSION = 2
const MAX_HISTORY = 50

function clone(value) {
  return structuredClone(value)
}

/** A Session's durable orchestration record; never a copy of its conversation. */
export function freshRouter(sessionId) {
  return {
    sessionId,
    /** Whether this Session is in Nightwatch Router mode. The ONLY role switch. */
    entered: false,
    enteredAt: null,
    phase: 'discussion',
    requirement: '',
    plan: null,
    finalReport: null,
    run: 0,
    schedule: null,
    history: [],
    /** Durable "result saved, Router not woken" marker; survives restarts. */
    noticePending: false,
    noticeText: null,
    noticeError: null,
    noticeFailedAt: null,
    /** Monotonic counter: a success only clears the failure it actually recovered. */
    noticeRevision: 0,
    updatedAt: Date.now(),
  }
}

/**
 * Whether a v1 record was really used as a Router.
 *
 * v1 created a record whenever anyone merely looked at the workbench, so the
 * presence of a record proves nothing. A record with a plan, a requirement, a
 * completed run, a schedule or a non-initial phase is real usage; one that only
 * holds the mirrored transcript of an idle conversation is not.
 */
function inferEntered(record) {
  if (record.entered === true) return true
  if (record.plan && typeof record.plan === 'object') return true
  if (typeof record.requirement === 'string' && record.requirement.trim() !== '') return true
  if (Array.isArray(record.history) && record.history.length > 0) return true
  if (record.schedule && typeof record.schedule === 'object') return true
  if (typeof record.phase === 'string' && record.phase !== 'discussion') return true
  return false
}

/**
 * Upgrade one v1 record without touching what it owns: plan, tasks, reports,
 * followups, acceptance notes, final report, run counter, schedule and history
 * are carried over verbatim. Only the mirrored transcript and the mirror
 * watermark are dropped, because DSH Session logs own the conversation.
 */
function migrateRecord(sessionId, value) {
  const record = { ...freshRouter(sessionId), ...value }
  record.sessionId = sessionId
  record.entered = inferEntered(value)
  record.enteredAt = null
  record.run = Number.isFinite(record.run) ? record.run : 0
  record.history = Array.isArray(record.history) ? record.history : []
  record.noticePending = record.noticePending === true
  record.updatedAt = Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now()
  // A task that predates one of these arrays must not break the reader.
  if (record.plan && Array.isArray(record.plan.tasks)) {
    record.plan.tasks = record.plan.tasks.map(task => ({
      ...task,
      deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
      reports: Array.isArray(task.reports) ? task.reports : [],
      followups: Array.isArray(task.followups) ? task.followups : [],
    }))
  }
  delete record.messages
  delete record.lastEventSeq
  return record
}

/**
 * Small durable store for orchestration state. DSH remains the owner of every
 * Agent Session log; this file only owns plans, task assignments and reports.
 *
 * Reading is pure: `get` never creates a record and never writes. Only
 * `mutate` writes, which is what keeps "opened the panel" from meaning
 * "became a Router".
 */
export function createStore({ file, logger }) {
  let state = { version: STATE_VERSION, routers: {} }
  let loaded = false
  let loadPromise = null
  let queue = Promise.resolve()
  const listeners = new Set()

  async function load() {
    if (loaded) return
    if (loadPromise) return loadPromise
    loadPromise = loadOnce()
    try {
      await loadPromise
    } catch (error) {
      // Fail closed and stay retryable: a transient read/write failure must not
      // leave a half-loaded store behind, and must not quarantine a valid file.
      loadPromise = null
      throw error
    }
  }

  /** Move an unreadable/invalid file aside so a later save cannot overwrite it. */
  async function quarantine(reason, cause) {
    logger?.warn?.(`dsh-nightwatch: 状态文件无法使用，将保留原文件并改用空状态：${reason}`)
    try {
      await rename(file, `${file}.broken-${Date.now()}`)
    } catch (backupError) {
      throw new Error(`状态读取失败且无法备份原文件，拒绝后续覆盖：${backupError?.message ?? backupError}`, { cause })
    }
  }

  async function loadOnce() {
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        loaded = true
        return
      }
      // Unreadable is not corrupt: keep the file, refuse to start, allow retry.
      throw new Error(`状态文件读取失败（保留原文件，可重试）：${error?.message ?? error}`, { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      await quarantine(`JSON 解析失败：${error?.message ?? error}`, error)
      loaded = true
      return
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.routers || typeof parsed.routers !== 'object') {
      await quarantine('缺少 routers 对象', undefined)
      loaded = true
      return
    }
    const version = Number(parsed.version)
    if (version === STATE_VERSION) {
      state = parsed
      loaded = true
      return
    }
    if (version !== 1) {
      await quarantine(`不支持的存储版本 ${String(parsed.version)}`, undefined)
      loaded = true
      return
    }
    // v1 → v2. The write-back is a separate concern from reading: if it fails,
    // the original file stays untouched (it is still a valid v1 file), nothing
    // is marked loaded, and the next attempt re-reads and re-migrates.
    const routers = {}
    for (const [sessionId, value] of Object.entries(parsed.routers)) {
      if (!value || typeof value !== 'object') continue
      routers[sessionId] = migrateRecord(sessionId, value)
    }
    const previous = state
    state = { version: STATE_VERSION, routers }
    try {
      await persist()
    } catch (error) {
      state = previous
      throw new Error(`v1 状态升级写回失败（原文件保持 v1，未做任何重命名）：${error?.message ?? error}`, { cause: error })
    }
    loaded = true
    logger?.info?.(`dsh-nightwatch: 已把 ${Object.keys(routers).length} 条 v1 状态升级为 v2（保留计划、任务、报告、定时与历史）`)
  }

  async function persist() {
    await mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      await rename(tmp, file)
    } catch (error) {
      // A failed save must not leave a stray temp file next to the real state.
      try {
        await rm(tmp, { force: true })
      } catch (cleanupError) {
        logger?.warn?.(`dsh-nightwatch: 清理临时状态文件失败：${cleanupError?.message ?? cleanupError}`)
      }
      throw error
    }
  }

  function emit(sessionId) {
    for (const listener of [...listeners]) {
      try {
        listener({ frame: 'state', sessionId })
      } catch (error) {
        logger?.warn?.(`dsh-nightwatch: 状态监听器失败：${error?.message ?? error}`)
      }
    }
  }

  function router(sessionId) {
    return state.routers[sessionId] ?? null
  }

  /** Read a Session's record, or a default one, without creating anything. */
  async function get(sessionId) {
    await load()
    return clone(router(sessionId) ?? freshRouter(sessionId))
  }

  /** Read a Session's record synchronously (the store is loaded during apply). */
  function peek(sessionId) {
    return router(sessionId)
  }

  async function mutate(sessionId, fn) {
    const operation = queue.then(async () => {
      await load()
      const existing = router(sessionId)
      const before = existing ?? freshRouter(sessionId)
      const draft = clone(before)
      const result = await fn(draft)
      if (Array.isArray(draft.history) && draft.history.length > MAX_HISTORY) {
        draft.history = draft.history.slice(-MAX_HISTORY)
      }
      draft.updatedAt = Date.now()
      state.routers[sessionId] = draft
      try {
        await persist()
      } catch (error) {
        if (existing) state.routers[sessionId] = existing
        else delete state.routers[sessionId]
        throw error
      }
      emit(sessionId)
      return clone(result ?? draft)
    })
    queue = operation.catch(() => undefined)
    return operation
  }

  /** Whether durable orchestration state exists; says nothing about the mode. */
  function hasState(sessionId) {
    return Boolean(state.routers[sessionId])
  }

  /** Whether this Session is in Router mode. Read-only. */
  function enteredOf(sessionId) {
    return state.routers[sessionId]?.entered === true
  }

  function findWorker(workerSessionId) {
    for (const value of Object.values(state.routers)) {
      const task = value.plan?.tasks?.find(item => item.workerSessionId === workerSessionId)
      if (task) return { routerId: value.sessionId, taskId: task.id }
    }
    return null
  }

  function activeRouters() {
    return Object.values(state.routers)
  }

  return {
    load,
    get,
    peek,
    mutate,
    hasState,
    enteredOf,
    findWorker,
    activeRouters,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
