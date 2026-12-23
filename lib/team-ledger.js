import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { createLedger } from './ledger.js'
import { createLedgerChanges } from './ledger-changes.js'
import { fail, summarizeRun, upgradeRun } from './model.js'
import { carryNightlyJob } from './team-settings.js'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const shared = row => row.tasks.some(task => task.jobId)
const empty = () => ({ jobs: [], goals: [], features: [], declined: [], runs: [] })
const definitions = ['saveJob', 'saveGoal', 'saveFeature', 'decline', 'fill', 'merge', 'setArchived']
const edits = ['saveJob', 'saveFeature', 'saveGoal', 'editResults']
const writes = [...definitions, 'attach', 'editResults']
const conflict = () => fail('conflict', '团队作业或相关执行记录已经变化，请刷新并核对后再保存')
const changed = () => fail('identity-changed', '团队连接已变更，请重新读取作业表')
function runId(id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw fail('invalid-request', 'runId 不合法')
  return id
}
function jobId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw fail('invalid-request', '作业 id 不合法')
  return id
}

// An unrelated execution arriving while editing a definition is not a conflict.
// A result edit/attachment checks just its own rows as well as the definitions.
function expected(snapshot, action, params) {
  const { runs, ...catalog } = snapshot
  if (action === 'editResults' || action === 'attach') {
    const ids = action === 'attach' ? params[1].map(ref => String(ref).split('/')[0]) : [params[0]]
    const targets = new Set(ids.map(runId))
    return hash([catalog, runs.filter(row => targets.has(row.runId))])
  }
  return hash(catalog)
}

/** The server serializes calls. Paths, native sync primitives and arbitrary
 * method names are deliberately not part of the wire protocol. */
export async function ledgerDomain({ dir, logger }) {
  const ledger = createLedger({ dir, logger, keepAll: true })
  await ledger.load()
  const history = createLedgerChanges({ ledger, dir, logger })
  let cached
  ledger.subscribe(() => { cached = null })
  function snapshot() {
    if (!cached) {
      const data = { jobs: ledger.sync.jobs(), goals: ledger.goals(), features: ledger.features(), declined: ledger.declined(), runs: ledger.sync.rows().filter(shared) }
      cached = { data, version: hash(data) }
    }
    return cached
  }
  function entry({ row, run }, user) {
    if (!row || !run || runId(row.runId) !== run.id || !Array.isArray(run.plan?.tasks) || !run.tasks) throw fail('invalid-request', '缺少完整执行记录')
    const origin = { user, host: String(row.origin?.host ?? '') }
    upgradeRun(run)
    return { row: { ...summarizeRun(run, row.sessionId), origin }, run }
  }
  return async (action, args, user) => {
    if (action === 'snapshot') return { editProtocol: 1, ...(args.version === snapshot().version ? { version: args.version } : snapshot()) }
    if (action === 'changes') return history.changes(args)
    if (action === 'restore') {
      if (args.version !== snapshot().version) throw conflict()
      const result = await history.restore(args.id, { user, source: 'page', reason: '从修改记录恢复' })
      return { ...snapshot(), result }
    }
    // Keep v2 readers working. Use a new wire action for partial edits so an
    // older server can never interpret a patch as a complete result row.
    const editing = action === 'edit'
    if (editing) {
      if (!edits.includes(args.action)) throw fail('invalid-request', '不支持的编辑操作')
      action = args.action
    }
    if (action === 'jobVersion') {
      const id = jobId(args.id)
      if (!ledger.job(id) || !Number.isSafeInteger(args.version) || args.version < 1) throw fail('unknown-job', '没有该作业版本')
      return ledger.jobVersion(id, args.version)
    }
    if (action === 'readRun') {
      const id = runId(args.id)
      const row = ledger.row(id)
      const run = row && shared(row) && await ledger.sync.readRun(id)
      if (!run) throw fail('unknown-run', '没有这条执行的详细记录')
      return run
    }
    let result
    if (action === 'record') {
      const { row, run } = entry(args, user)
      if (!shared(row)) throw fail('invalid-request', '未归入作业的执行只保留在本机')
      const current = ledger.row(row.runId)
      if (!current) await ledger.sync.putExecution(row, run, {})
      else if (hash(current) !== hash(row) || hash(await ledger.sync.readRun(row.runId)) !== hash(run)) throw conflict()
    } else {
      const { params } = args
      if (!writes.includes(action) || !Array.isArray(params)) throw fail('invalid-request', '不支持的作业操作')
      if (args.expected !== expected(snapshot().data, action, params)) throw conflict()
      if (action === 'attach') {
        const imports = (args.imports ?? []).map(item => entry(item, user))
        if (imports.some(item => shared(item.row))) throw fail('invalid-request', '不能重复导入已归入作业的记录')
        result = await ledger.attach(params[0], params[1], imports)
      } else {
        const execute = () => ledger[action](...params)
        if (edits.includes(action)) {
          const input = action === 'editResults' ? params[2] : params[0]
          const reason = action === 'saveJob' ? input?.note : input?.reason
          const source = editing && args.source === 'page' ? 'page' : 'router'
          result = await history.mutate(action, params, { user, source, reason: String(reason ?? '').trim().slice(0, 1000) }, execute)
        } else result = await execute()
        if (action === 'merge') {
          try { await carryNightlyJob(dir, result.from.id, result.into.id, result.into.name) }
          catch (cause) {
            logger?.warn?.(`夜航名单迁移失败：${cause.message}`)
            throw fail('invalid-state', '作业已合并，但夜航名单更新失败，请检查名单，不要重复合并')
          }
        }
      }
    }
    return { ...snapshot(), result }
  }
}

/** Only the index of unfiled runs is local. Their details are already archived
 * by the Session store. Import the old local-only rows once, not per team. */
async function privateIndex(dir, legacy, logger) {
  if (!dir) return []
  try { return JSON.parse(await readFile(path.join(dir, 'private-runs', 'index.json'), 'utf8')) }
  catch (cause) { if (cause.code !== 'ENOENT') throw cause }
  const old = createLedger({ dir, logger })
  await old.load({ legacy, historyOnly: true })
  return old.sync.rows().filter(row => !shared(row)).map(row => ({ row, owner: null }))
}

/** Synchronous queries run against one in-memory native ledger. Refreshes and
 * mutations use one queue so late HTTP replies never roll the snapshot back. */
export async function createTeamLedger({ client, dir, legacy = [], logger, personal }) {
  const memory = createLedger({ memoryOnly: true, logger })
  const identity = () => client.view?.().connectionId
  let local = await privateIndex(dir, legacy, logger)
  // A background page refresh must not advance another Router's edit base.
  const agents = new AsyncLocalStorage()
  const pages = new AsyncLocalStorage()
  const observed = new Map()
  const runBases = new Map()
  function rememberRuns(ids) {
    const agent = agents.getStore()
    if (!agent) return
    const seen = runBases.get(agent) ?? new Map()
    runBases.delete(agent)
    if (runBases.size >= 128) runBases.delete(runBases.keys().next().value)
    for (const id of new Set(ids)) {
      seen.delete(id)
      if (seen.size >= 64) seen.delete(seen.keys().next().value)
      seen.set(id, expected(current, 'editResults', [id]))
    }
    runBases.set(agent, seen)
  }
  function remember() {
    const id = agents.getStore()
    if (!id) return
    observed.delete(id)
    if (observed.size >= 128) observed.delete(observed.keys().next().value)
    observed.set(id, expected(current, 'saveJob'))
  }
  let current = empty()
  let version, owner, generation = 0, editable = false
  const editBase = () => editable && owner && owner === identity() && version ? hash([owner, version]) : null
  function checkBase(base) {
    if (!editable) throw fail('version-mismatch', '团队服务不支持编辑，请更新服务并刷新页面')
    if (!base || base !== editBase()) throw conflict()
  }
  function withPage(base, fn) {
    checkBase(base)
    return pages.run(base, fn)
  }
  let queue = Promise.resolve()
  function serial(fn) {
    const id = identity(), epoch = generation
    function check() { if (epoch !== generation || identity() !== id) throw changed() }
    const work = queue.then(() => { check(); return fn(id, check) })
    queue = work.catch(() => {})
    return work
  }
  function clear() {
    generation++
    observed.clear()
    runBases.clear()
    editable = false
    version = owner = undefined
    current = empty()
    memory.replaceSnapshot(current)
  }
  async function saveLocal(next) {
    if (dir) await writeAtomic(path.join(dir, 'private-runs', 'index.json'), `${JSON.stringify(next)}\n`)
    local = next
  }
  function publish() {
    const runs = [...current.runs, ...local.filter(item => item.owner === owner).map(item => item.row)]
    runs.sort((a, b) => a.endedAt - b.endedAt)
    memory.replaceSnapshot({ ...current, runs })
  }
  async function apply(response, id, check) {
    check()
    if (!response.data) return
    const filed = new Set(response.data.runs.map(row => row.runId))
    const next = local.map(item => item.owner === null ? { ...item, owner: id } : item)
      .filter(item => item.owner !== id || !filed.has(item.row.runId))
    if (next.length !== local.length || next.some((item, i) => item !== local[i])) await saveLocal(next)
    check()
    current = response.data
    owner = id
    version = response.version
    publish()
  }
  async function refreshNow(id, check) {
    const response = await client.call('ledger', 'snapshot', { version: owner === id ? version : undefined }, id)
    check()
    editable = response.editProtocol === 1
    await apply(response, id, check)
  }
  function changes({ id, offset, limit } = {}) {
    return serial(async (connection, check) => {
      const result = await client.call('ledger', 'changes', { id, offset, limit }, connection)
      check()
      return result
    })
  }
  function restore(id) {
    const base = pages.getStore()
    return serial(async (connection, check) => {
      checkBase(base)
      const response = await client.call('ledger', 'restore', { id, version }, connection)
      await apply(response, connection, check)
      return response.result
    })
  }
  async function privateRun(id) {
    return upgradeRun(JSON.parse(await readFile(path.join(dir, 'runs', `${runId(id)}.json`), 'utf8')))
  }
  function readRun(id) {
    if (local.some(item => item.owner === owner && item.row.runId === id)) return privateRun(id)
    return client.call('ledger', 'readRun', { id }, owner)
  }
  function record(row, run, connectionId = identity()) {
    return serial(async (id, check) => {
      if (id !== connectionId) throw changed()
      runId(row.runId)
      if (!shared(row)) {
        if (!current.runs.some(item => item.runId === row.runId)) {
          // A run continued after it finished is filed again.
          await saveLocal([...local.filter(item => item.owner !== id || item.row.runId !== row.runId), { row, owner: id }])
          check()
          owner = id
          publish()
        }
        return
      }
      await apply(await client.call('ledger', 'record', { row, run }, id), id, check)
    })
  }
  function write(action, params, redact = value => value) {
    // Capture the version the caller actually observed, not a later queued refresh.
    const before = version && owner === identity() ? current : null
    const base = pages.getStore()
    const agent = agents.getStore()
    const editing = edits.includes(action)
    const seen = action === 'editResults' ? runBases.get(agent)?.get(params[0]) : observed.get(agent)
    return serial(async (id, check) => {
      if (!before || (editing && !editable)) await refreshNow(id, check)
      if (editing && !editable) throw fail('version-mismatch', '请先升级团队服务，再编辑作业或结果')
      if (base) checkBase(base)
      if (agent && action === 'editResults' && !seen) throw fail('invalid-state', '请先用 nightshift_history 读取要修改的执行记录')
      if (editing) {
        const texts = []
        JSON.stringify(params, (_, value) => {
          if (typeof value === 'string') texts.push(value)
          return value
        })
        personal?.refuseLeaks(texts.join('\n'))
      }
      const args = { params, expected: expected(before ?? current, action, params) }
      if (definitions.includes(action) || action === 'editResults') args.expected = seen ?? args.expected
      if (action === 'attach') {
        const ids = new Set(params[1].map(ref => String(ref).split('/')[0]))
        args.imports = []
        for (const item of local.filter(item => item.owner === id && ids.has(item.row.runId))) {
          const run = await redact(await privateRun(item.row.runId))
          const { runId, sessionId, origin } = item.row
          args.imports.push({ row: { runId, sessionId, origin }, run })
        }
      }
      check()
      if (editing) Object.assign(args, { action, source: base ? 'page' : 'router' })
      const response = await client.call('ledger', editing ? 'edit' : action, args, id)
      await apply(response, id, check)
      if (action === 'editResults') rememberRuns([params[0]])
      else remember()
      return response.result
    })
  }
  const { load, replaceSnapshot, sync, ...queries } = memory
  return {
    ...queries,
    ...Object.fromEntries(definitions.map(action => [action, (...params) => write(action, params)])),
    attach: (job, refs, redact) => write('attach', [job, refs], redact),
    editResults: (...params) => write('editResults', params),
    jobVersion: (id, version) => client.call('ledger', 'jobVersion', { id, version: Number(version) }, owner),
    withAgent: (id, callback) => agents.run(id, callback),
    close() { agents.disable(); pages.disable() },
    remember, rememberRuns, changes, restore, editBase, withPage,
    refresh: () => serial(refreshNow), clear, record, readRun,
  }
}
