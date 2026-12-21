import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'

import { writeAtomic } from './atomic.js'
import { jobLabel } from './ledger.js'
import { fail } from './model.js'

const labels = { jobs: '作业', goals: '目标', features: '特性' }
const audited = new Set(['saveJob', 'saveFeature', 'saveGoal', 'editResults'])
const conflict = () => fail('conflict', '相关内容已变更，不能覆盖后续修改。请刷新后核对。')
const json = value => JSON.parse(JSON.stringify(value))
const changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => !equal(a[key], b[key]))
const fields = (value, keys) => Object.fromEntries(keys.map(key => [key, Object.hasOwn(value, key) ? value[key] : null]))

// Versions and change notes are append-only, not part of the value being restored.
function catalog(ledger) {
  const items = new Map()
  for (const [kind, list] of Object.entries({ jobs: ledger.sync.jobs(), goals: ledger.goals(), features: ledger.features() })) {
    list.forEach(({ createdAt, updatedAt, changes, version, ...value }, position) => {
      const key = kind === 'jobs' ? value.id : value.name
      items.set(`${labels[kind]} ${key}`, { kind, key, position, value: json(value) })
    })
  }
  return items
}

function definitions(before, after) {
  const entries = []
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name), b = after.get(name)
    if (equal(a?.value, b?.value)) continue
    const { kind, key, position } = a ?? b
    entries.push({ name, kind, key, position, before: a?.value ?? null, after: b?.value ?? null })
  }
  if (!entries.length) return null
  const main = entries.find(item => item.kind !== 'jobs') ?? entries[0]
  const label = main.kind === 'jobs' ? `作业「${jobLabel((main.after ?? main.before).conditions)}」` : main.name
  return { label, entries }
}

// Keep the index and the archive distinct: a legacy run may not have had
// exactly the same fields in both. Never save Worker logs in the audit file.
async function execution(ledger, runId) {
  const row = ledger.row(runId)
  const run = row && await ledger.sync.readRun(runId)
  return { row, run }
}
function contents({ row, run }, taskId) {
  if (!row || !run) return null
  const task = row.tasks.find(item => item.id === taskId)
  const state = task && run.tasks[taskId]
  const result = state?.results?.at(-1)
  return json({ jobId: task?.jobId, goals: task?.goals, revision: task?.revision,
    archiveGoals: state?.goals, archiveRevision: state?.revision,
    summary: result?.summary, report: result?.details, runSummary: run.plan.summary,
    indexSummary: row.summary, runReport: run.finalReport, hasFinalReport: row.hasFinalReport })
}
function results(runId, taskId, before, after) {
  if (!before || !after) throw fail('invalid-state', '缺少完整执行记录，无法核对修改')
  const keys = changedKeys(before, after)
  if (!keys.length) return null
  const pick = value => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
  return { label: `执行 ${runId}${taskId ? ` / ${taskId}` : ''}`, runId, taskId, jobId: after.jobId,
    keys, before: pick(before), after: pick(after) }
}
function put(object, field, source, key) {
  if (Object.hasOwn(source, key)) object[field] = source[key]
  else delete object[field]
}
async function restoreResults(ledger, { row, run }, { taskId, before, keys }) {
  const task = row.tasks.find(item => item.id === taskId)
  const state = task && run.tasks[taskId]
  const result = state?.results?.at(-1)
  const destinations = { goals: [task, 'goals'], revision: [task, 'revision'], archiveGoals: [state, 'goals'],
    archiveRevision: [state, 'revision'], summary: [result, 'summary'], report: [result, 'details'],
    runSummary: [run.plan, 'summary'], indexSummary: [row, 'summary'], runReport: [run, 'finalReport'], hasFinalReport: [row, 'hasFinalReport'] }
  for (const key of keys) {
    const [target, field] = destinations[key]
    if (!target) throw conflict()
    put(target, field, before, key)
  }
  row.editVersion = (row.editVersion ?? 0) + 1
  await ledger.sync.putExecution(row, run, {})
}

function canRestore(change, current) {
  if (change.entries) return change.entries.every(({ name, kind, before, after }) =>
    !(kind === 'jobs' && !before) && equal(current.get(name)?.value ?? null, after))
  const value = contents(current, change.taskId)
  return Boolean(value && value.jobId === change.jobId && change.keys.every(key => equal(value[key], change.after[key])))
}
function display(change, side) {
  if (change.entries) return Object.fromEntries(change.entries.map(entry => [entry.name,
    entry.before && entry.after ? fields(entry[side], changedKeys(entry.before, entry.after)) : entry[side]]))
  const keys = change.keys.filter(key => !['indexSummary', 'archiveGoals', 'archiveRevision', 'hasFinalReport'].includes(key))
  const value = fields(change[side], keys)
  if (value.goals) value.goals = fields(value.goals, changedKeys(change.before.goals ?? {}, change.after.goals ?? {}))
  return value
}

// ledgerDomain serializes calls. Store one immutable file per mutation; listing
// a page only reads that page, never the full history of documents and reports.
export function createLedgerChanges({ ledger, dir, logger }) {
  const folder = path.join(dir, 'ledger-changes')
  const file = id => path.join(folder, `${id}.json`)
  const valid = id => typeof id === 'string' && /^\d+-[a-f0-9-]{36}$/.test(id)
  let last = 0
  async function read(id) {
    if (valid(id)) {
      try { return JSON.parse(await readFile(file(id), 'utf8')) }
      catch (cause) { if (cause.code !== 'ENOENT') throw cause }
    }
    throw fail('invalid-request', '没有这条修改记录')
  }
  async function mutate(action, params, { user, source, reason }, execute, restoredFrom = null) {
    if (!audited.has(action)) return execute()
    const result = action === 'editResults'
    const snapshot = async () => result ? contents(await execution(ledger, params[0]), params[1]) : catalog(ledger)
    const before = await snapshot()
    const value = await execute()
    try {
      const after = await snapshot()
      const change = result ? results(params[0], params[1], before, after) : definitions(before, after)
      if (change) {
        const at = Date.now()
        last = Math.max(last + 1, at)
        const id = `${last}-${randomUUID()}`
        const note = reason || (result ? params[2]?.reason : params[0]?.reason || params[0]?.note) || ''
        await writeAtomic(file(id), `${JSON.stringify({ id, at, user, source, action, reason: String(note).slice(0, 1000), restoredFrom, ...change })}\n`)
      }
    } catch (cause) {
      logger?.warn?.(`保存修改记录失败：${cause.message}`)
      throw fail('invalid-state', '团队数据已保存，但修改记录写入失败。请检查服务器存储，不要重复提交。')
    }
    return value
  }
  async function changes({ offset = 0, limit = 50, id } = {}) {
    offset = Number.isSafeInteger(offset) && offset > 0 && !id ? offset : 0
    limit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50
    const ids = id ? [id] : (await readdir(folder).catch(cause => {
      if (cause.code === 'ENOENT') return []
      throw cause
    })).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(valid).sort().reverse()
    const runs = new Map(), page = []
    let definitions
    for (const key of ids.slice(offset, offset + limit)) {
      const change = await read(key)
      const { id, at, user, source, action, reason, restoredFrom, label, runId, taskId } = change
      if (runId && !runs.has(runId)) runs.set(runId, await execution(ledger, runId))
      const current = runId ? runs.get(runId) : (definitions ??= catalog(ledger))
      page.push({ id, at, user, source, action, label, reason, restoredFrom, runId, taskId,
        before: display(change, 'before'), after: display(change, 'after'), canRestore: canRestore(change, current) })
    }
    return { changes: page, total: ids.length, offset, nextOffset: offset + page.length < ids.length ? offset + page.length : null }
  }
  async function restore(id, metadata) {
    const change = await read(id)
    const { runId, taskId, label, entries } = change
    const current = runId ? await execution(ledger, runId) : catalog(ledger)
    if (!canRestore(change, current)) throw conflict()
    const reason = metadata.reason || `恢复「${label}」修改前的内容`
    await mutate(change.action, [runId, taskId], { ...metadata, reason }, () => runId
      ? restoreResults(ledger, current, change)
      : ledger.sync.restoreDefinitions(entries.map(item => ({ ...item, value: item.before })), reason), id)
    return { text: `已恢复${label}，本次恢复已记入修改记录。` }
  }
  return { mutate, changes, restore }
}
