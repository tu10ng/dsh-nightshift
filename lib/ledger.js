import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { fail, summarizeRun, text } from './model.js'

/**
 * The cross-Session ledger: jobs and every ended run, whichever Session ran it.
 *
 * - `jobs.json`: the jobs the Routers named, `{ id, name, description, createdAt, updatedAt }`.
 *   A job is one piece of recurring work ("192 每晚压测"); runs of it line up for comparison.
 * - `runs/index.json`: one row per ended run (`summarizeRun`), newest last, tagged with
 *   the Session that ran it and its job (null = 其他). Full runs stay in `runs/<runId>.json`.
 *
 * The Host files a run under whatever job its plan names; it never guesses one.
 * Each job, and 其他, keeps its latest MAX_PER_JOB runs.
 */

const VERSION = 1
const MAX_PER_JOB = 100
const MAX_JOBS = 500
const JOB_ID = /^[a-z0-9][a-z0-9-]{0,47}$/

async function writeAtomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, data, 'utf8')
    await rename(tmp, file)
  } catch (cause) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw cause
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
}

export function parseJobId(value, field = 'job') {
  const id = text(value, field, { max: 48 })
  if (!JOB_ID.test(id)) throw fail('invalid-request', `${field}「${id}」只能是小写字母、数字和连字符`)
  return id
}

export function createLedger({ dir, logger }) {
  const jobsFile = path.join(dir, 'jobs.json')
  const runsDir = path.join(dir, 'runs')
  const indexFile = path.join(runsDir, 'index.json')
  let jobs = []
  let runs = []
  let queue = Promise.resolve()
  const listeners = new Set()

  /**
   * Load both files. The first time there is no index, the Sessions' own
   * history rows (the old layout) are imported under 其他, read from their
   * archived run files; state.json itself is left as it was.
   */
  async function load({ legacy = [] } = {}) {
    jobs = (await readJson(jobsFile))?.jobs ?? []
    const index = await readJson(indexFile)
    if (index?.version === VERSION && Array.isArray(index.runs)) {
      runs = index.runs
      return
    }
    const imported = []
    for (const record of legacy) {
      for (const item of record.history ?? []) {
        const run = await readJson(path.join(runsDir, `${item.runId}.json`)).catch(() => null)
        if (run?.id) imported.push(summarizeRun(run, record.sessionId))
      }
    }
    runs = imported.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs })}\n`)
    if (imported.length > 0) logger?.info?.(`dsh-nightshift: 已把 ${imported.length} 条旧历史并入全局记录（归入「其他」）`)
  }

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 全局记录监听器失败：${cause?.message ?? cause}`)
      }
    }
  }

  /** Serialize a change to jobs and runs, keep each job's latest runs, persist, notify. */
  function mutate(fn) {
    const operation = queue.then(async () => {
      const draft = { jobs: structuredClone(jobs), runs: structuredClone(runs) }
      const result = await fn(draft)
      const kept = new Map()
      const dropped = []
      for (let index = draft.runs.length - 1; index >= 0; index -= 1) {
        const key = draft.runs[index].jobId ?? ''
        const count = (kept.get(key) ?? 0) + 1
        kept.set(key, count)
        if (count > MAX_PER_JOB) dropped.push(draft.runs[index].runId)
      }
      if (dropped.length > 0) draft.runs = draft.runs.filter(row => !dropped.includes(row.runId))
      await writeAtomic(jobsFile, `${JSON.stringify({ version: VERSION, jobs: draft.jobs })}\n`)
      await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs: draft.runs })}\n`)
      jobs = draft.jobs
      runs = draft.runs
      dropped.forEach(runId => void rm(path.join(runsDir, `${runId}.json`), { force: true }).catch(() => undefined))
      emit()
      return result
    })
    queue = operation.catch(() => undefined)
    return operation
  }

  const job = id => jobs.find(item => item.id === id) ?? null

  function requireJob(id) {
    const found = job(id)
    if (!found) throw fail('unknown-job', `没有作业 ${id}（用 nightshift_jobs 查看已有作业）`)
    return found
  }

  /** Create a job (`create`) or change an existing one's name / description. */
  function saveJob({ id, name, description, create }) {
    const jobId = parseJobId(id, 'job_id')
    return mutate(draft => {
      const existing = draft.jobs.find(item => item.id === jobId)
      if (create && existing) throw fail('invalid-state', `作业 ${jobId} 已存在`)
      if (!create && !existing) throw fail('unknown-job', `没有作业 ${jobId}`)
      const now = Date.now()
      if (existing) {
        if (name !== undefined) existing.name = text(name, 'name', { max: 100 })
        if (description !== undefined) existing.description = text(description, 'description', { max: 2_000, optional: true })
        existing.updatedAt = now
        return structuredClone(existing)
      }
      if (draft.jobs.length >= MAX_JOBS) throw fail('invalid-state', `作业最多 ${MAX_JOBS} 个`)
      const created = {
        id: jobId,
        name: text(name, 'name', { max: 100 }),
        description: text(description, 'description', { max: 2_000, optional: true }),
        createdAt: now,
        updatedAt: now,
      }
      draft.jobs.push(created)
      return structuredClone(created)
    })
  }

  /** File earlier runs under a job (or back under 其他 with null). */
  function attach(jobId, runIds) {
    return mutate(draft => {
      if (jobId !== null && !draft.jobs.some(item => item.id === jobId)) throw fail('unknown-job', `没有作业 ${jobId}`)
      const moved = []
      for (const runId of runIds) {
        const row = draft.runs.find(item => item.runId === runId)
        if (!row) throw fail('unknown-run', `没有执行记录 ${runId}`)
        row.jobId = jobId
        moved.push(row.runId)
      }
      return moved
    })
  }

  /** Index an ended run. Called while its Session's record is being committed. */
  function record(row) {
    return mutate(draft => {
      draft.runs = draft.runs.filter(item => item.runId !== row.runId)
      draft.runs.push(row)
    })
  }

  /**
   * A row with `ordinal`: its place among its job's runs, oldest first. Run
   * numbers count per Session, so they repeat within a job; this doesn't.
   */
  function numbered(row) {
    if (!row.jobId) return { ...row, ordinal: null }
    let ordinal = 0
    for (const item of runs) {
      if (item.jobId === row.jobId) ordinal += 1
      if (item.runId === row.runId) break
    }
    return { ...row, ordinal }
  }

  /** Rows newest first. `jobId` undefined = all, null = 其他. */
  function list({ jobId, sessionId } = {}) {
    return runs
      .map(numbered)
      .filter(row => jobId === undefined || (row.jobId ?? null) === jobId)
      .filter(row => sessionId === undefined || row.sessionId === sessionId)
      .slice()
      .reverse()
  }

  /**
   * What a run is compared with: the latest finished run of the same job, or,
   * for work filed under 其他, of the same plan. Stopped runs never count.
   */
  function baseline({ jobId, planId, excludeRunId = null }) {
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const row = runs[index]
      if (row.runId === excludeRunId || row.status !== 'finished') continue
      if (jobId ? row.jobId === jobId : !row.jobId && row.planId === planId) return structuredClone(numbered(row))
    }
    return null
  }

  return {
    load,
    job: id => structuredClone(job(id)),
    requireJob: id => structuredClone(requireJob(id)),
    jobs: () => structuredClone(jobs),
    saveJob,
    attach,
    record,
    list,
    row: runId => {
      const found = runs.find(item => item.runId === runId)
      return found ? structuredClone(numbered(found)) : null
    },
    baseline,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
