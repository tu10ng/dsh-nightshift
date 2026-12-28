import React from 'react'

import { listedRows, scopeText } from '../lib/scope.js'
import { currentPicture, evidenceRevision, foldLatest, isTableGoal, tableHead, tableKeys, thresholdText } from '../lib/table-goal.js'
import { SERVICE, blanksOf, degradationBase, orderValues } from '../lib/conditions.js'
import CSS from './style.css'
import { allowTeamReload, request } from './api.js'
import { LedgerEditor, HistoricalRun, EditableReport, useEdit, conditionEdit, definitionEdit, jobDocument, caseEdit, sourceOf, resultEdit, revisionEdit } from './LedgerEditor.jsx'
import { RunView } from './Current.jsx'
import { KnowledgeBase } from './Knowledge.jsx'
import { NightlyPage } from './Nightly.jsx'
import { useCellHistory } from './CellHistory.jsx'
import { PrTimeline } from './PrTimeline.jsx'
import { PersonalOrders, usePersonalOrders } from './PersonalOrders.jsx'
import { ServerPage, ServerStrip } from './Servers.jsx'
import { GOAL_LABEL, RUN_LABEL, goalTone } from './labels.js'
import { useJobColumns } from './JobColumns.jsx'
import { exportJobTable } from './jobTableExport.js'
import { TableGrid, latestLines } from './TableGoal.jsx'
import { Badge, Button, ConfirmButton, Empty, Markdown, Time, plainLine } from './ui.jsx'

function ReleaseStatus({ openSession, sessionLabel }) {
  const [open, setOpen] = React.useState(false)
  const [info, setInfo] = React.useState(null)
  const dialog = React.useRef(null)
  const [checking, setChecking] = React.useState(false)
  const [confirmed, setConfirmed] = React.useState(null)
  const [checkError, setCheckError] = React.useState('')
  React.useEffect(() => {
    if (checking) return
    let disposed = false
    const refresh = () => request('/version').then(value => {
      if (disposed) return
      if (confirmed && Date.now() <= confirmed.expires && value.version === confirmed.target) {
        allowTeamReload()
        setConfirmed(null)
      } else if (!value.forcing || value.target !== confirmed?.target || Date.now() > confirmed?.expires) setConfirmed(null)
      setInfo(value)
    }).catch(() => {})
    refresh()
    const timer = setInterval(refresh, confirmed ? 1000 : open ? 5000 : 60_000)
    return () => { disposed = true; clearInterval(timer) }
  }, [open, checking, confirmed])
  if (!info?.version) return null
  const pending = !info.development && info.target && info.version !== info.target
  const label = info.development ? `开发版 v${info.version}` : `v${info.version}`
  const check = async (force = false) => {
    if (force && !window.confirm(`强制更新本机夜班至团队指定的 v${info.target}？\n\n将跳过任务空闲检查。运行中的 Router、Worker 和夜航可能中断，本页未保存的编辑可能丢失。仍会等待写入完成。不会更改团队版本或其他成员的设置。`)) return
    setChecking(true)
    setCheckError('')
    try {
      const result = await request('/version', { method: 'POST', body: force ? { force: true, ticket: info.ticket } : undefined })
      setInfo(result)
      if (result.checkError) setCheckError(result.checkError)
      else if (force && result.forcing) setConfirmed({ target: info.target, expires: Date.now() + 45_000 })
    } catch (error) { setCheckError(error.message) }
    finally { setChecking(false) }
  }
  return <>
    <button type="button" className="nw-link" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }} onClick={() => { dialog.current.showModal(); setOpen(true) }}>
      {label}{pending || info.state === '更新失败' ? ` · ${info.state}` : ''}
    </button>
    <dialog ref={dialog} onClose={() => setOpen(false)} style={{ maxWidth: 'min(440px, 85vw)', padding: 24, border: '1px solid #8885', borderRadius: 12, colorScheme: 'light dark' }}>
      <strong>夜班 {label}</strong>
      {!info.development && <p>更新通道：{info.channel === 'preview' ? '预览' : info.channel === 'stable' ? '正式' : '待确认'}
        {info.channel === 'preview' && info.target && !info.target.includes('-preview.') ? '（当前跟随正式版）' : ''}</p>}
      {!info.development && info.previewCapable === false && <p>当前引导仅支持正式版。要加入预览，请先一次性换装最新的正式版引导包，再请管理员为本机开启预览。</p>}
      <p>{info.target ? `团队版本 v${info.target} · ` : ''}{info.state || '尚未取得团队版本'}</p>
      {info.blockers?.length ? <div aria-label="暂缓更新的原因" style={{ maxHeight: '32vh', overflow: 'auto' }}>
        {info.blockers.map(({ sessionId, reason, count }) => <p key={`${sessionId}:${reason}`}>
          {reason}{count ? ` × ${count}` : ''} {sessionId && (openSession ?
            <button type="button" className="nw-link" title={sessionId} onClick={() => { dialog.current.close(); openSession(sessionId) }}>{sessionLabel(sessionId)} ↗</button>
            : sessionLabel(sessionId))}
        </p>)}
      </div> : null}
      {info.reportError ? <p>上报失败，将自动重试：{info.reportError}</p> : null}
      {checkError ? <p role="alert">{checkError}</p> : null}
      <button type="button" className="nw-btn" disabled={checking || info.forcing} onClick={() => check()}>{checking ? '正在检查…' : '检查更新'}</button>{' '}
      {pending && info.ticket ? <button type="button" className="nw-btn" disabled={checking} onClick={() => check(true)}>{info.state === '更新失败' ? '强制重试' : '强制更新'}</button> : null}
      {info.forcing ? <p>正在等待写入完成并切换本机版本。30 秒内未能切换将恢复自动等待。</p>
        : info.state === '更新失败' ? <p>继续使用当前版本。{info.hot ? '' : '稍后自动重试。'}{info.error}</p>
        : info.hot ? <p>无需重启 DSH。空闲后自动切换，不必结束闲置计划；正在编辑的页面会等到保存或退出编辑后再更新。</p>
          : pending ? <p>无需手动安装。未结束的计划会保留当前版本，结束后下次启动 DSH 时切换。</p> : null}
      <div style={{ whiteSpace: 'pre-wrap', maxHeight: '45vh', overflow: 'auto', marginBottom: 16 }}>{info.notes}</div>
      <button className="nw-btn" type="button" onClick={() => dialog.current.close()}>关闭</button>
    </dialog>
  </>
}

/**
 * The shared 作业 page in the main column, opened from the left Sidebar.
 *
 * - 作业表: every job in one table; columns are the service, the conditions
 *   and the goals, cells the latest accepted result of each goal. Filters and
 *   sorting are the user's; picked jobs go to a shared 作业单 editor;
 *   导出 Excel saves the filtered jobs as a workbook (`jobTableExport.js`).
 *   A click on a result opens what it was before (`CellHistory.jsx`).
 * - A job: its history laid out by commit (rows are goals, columns are the
 *   commits its runs ran on), its definition, and its runs.
 * - 其他: runs filed under no job.
 *
 * The page shows what the ledger holds and judges nothing: a cell is marked
 * when its verdict differs from the commit before, and numbers show their
 * change, but whether that is a regression is the Router's call. The 作业单 can go to a new Router Session or the shared night.
 */

const ROOT = '/api/nightshift'
const OTHER = '__other__'

/** The overview, pushed over SSE on every change, polled if the stream fails. */
function useOverview() {
  const [data, setData] = React.useState(null)
  const [error, setError] = React.useState(null)
  React.useEffect(() => {
    let disposed = false
    let poll = null
    const load = () => request('/overview')
      .then(next => { if (!disposed) { setData(next); setError(null) } })
      .catch(cause => { if (!disposed) setError(cause.message) })
    const startPolling = () => {
      if (poll === null) poll = window.setInterval(load, 10_000)
    }
    let source = null
    if (typeof window.EventSource === 'function') {
      source = new window.EventSource(`${ROOT}/overview/stream`, { withCredentials: true })
      source.onopen = () => {
        if (poll !== null) window.clearInterval(poll)
        poll = null
      }
      source.onmessage = event => {
        try {
          setData(JSON.parse(event.data))
          setError(null)
        } catch {
          /* ignore a malformed frame */
        }
      }
      source.onerror = () => {
        void load()
        startPolling()
      }
    } else {
      void load()
      startPolling()
    }
    return () => {
      disposed = true
      if (poll !== null) window.clearInterval(poll)
      source?.close()
    }
  }, [])
  return { data, error }
}

// ------------------------------------------------------------ shaping

const shortHash = commit => String(commit ?? '').slice(0, 7)

/**
 * Each goal's latest accepted result over a job's runs (newest first); a table
 * goal of the job's is its current picture, the rows it lists each the latest
 * of their case, its verdict from them alone.
 */
function latestGoals(job) {
  const latest = {}
  for (const run of job.runs) {
    for (const [name, result] of Object.entries(run.goals ?? {})) foldLatest(latest, name, result, { runId: run.runId, executionId: run.executionId, endedAt: run.endedAt, ordinal: run.ordinal })
  }
  for (const goal of job.goals) {
    if (!isTableGoal(goal) || !latest[goal.name]) continue
    const picture = currentPicture(goal, latest[goal.name])
    if (picture) latest[goal.name] = picture
    else delete latest[goal.name]
  }
  return latest
}

/**
 * A job's runs as history columns, one per commit, newest first. Runs without
 * a recorded commit each get their own column. A column's goal results are its
 * newest run's, falling back to older runs of the same commit; a table goal
 * gathers its rows from all of them, the newest of each, since a run may test only some.
 */
function historyColumns(runs) {
  const columns = new Map()
  for (const run of runs) {
    // A single execution can supply evidence for several commits, even within one table.
    const columnFor = revision => {
      const commit = revision?.commit ?? null
      const key = commit ? `c:${commit}` : `r:${run.executionId}`
      let column = columns.get(key)
      if (!column) {
        column = { key, commit, branch: revision?.branch ?? '', at: revision?.committedAt ?? run.endedAt, runs: [], goals: Object.create(null) }
        columns.set(key, column)
      }
      if (column.runs.at(-1) !== run) column.runs.push(run)
      return column
    }
    for (const [name, result] of Object.entries(run.goals ?? {})) {
      const revision = evidenceRevision(result, run.revision)
      const entry = { ...result, revision, runId: run.runId, executionId: run.executionId, endedAt: run.endedAt }
      if (!result.rows || !Object.keys(result.rows).length) {
        columnFor(revision).goals[name] ??= entry
        continue
      }
      const touched = new Set()
      for (const [id, row] of Object.entries(result.rows)) {
        const measured = evidenceRevision(row, revision)
        const column = columnFor(measured)
        const kept = column.goals[name] ??= { ...entry, revision: measured, rows: Object.create(null) }
        if (!kept.rows) continue
        kept.rows[id] ??= { ...row, revision: measured, executionId: run.executionId, runId: run.runId, ordinal: run.ordinal }
        touched.add(kept)
      }
      for (const goal of touched) Object.assign(goal, tableHead(goal.rows))
    }
  }
  return [...columns.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
}

/** Goal rows: the definition's goals in order, then any that only old runs have. */
function goalRows(job, columns) {
  const rows = job.goals.map(goal => ({ name: goal.name, note: goal.note, current: true }))
  for (const column of columns) {
    for (const name of Object.keys(column.goals)) {
      if (!rows.some(row => row.name === name)) rows.push({ name, note: '', current: false })
    }
  }
  return rows
}

/** The change from `before` to `result`: the verdict, and the number when both have one. */
function changeOf(result, before) {
  if (!result || !before) return { changed: false, delta: null }
  const changed = result.status !== before.status
  let delta = null
  if (typeof result.number === 'number' && typeof before.number === 'number' && result.number !== before.number) {
    const pct = before.number !== 0 ? ((result.number - before.number) / Math.abs(before.number)) * 100 : null
    delta = { up: result.number > before.number, text: pct === null ? `${result.number - before.number > 0 ? '+' : ''}${result.number - before.number}` : `${Math.abs(pct) < 0.05 ? '0' : Math.abs(pct).toFixed(1)}%` }
  }
  return { changed, delta }
}

function resultTitle(name, result, extra = '') {
  if (!result) return `${name}：没有结果`
  return [
    `${name}：${GOAL_LABEL[result.status] ?? result.status} · ${result.value}`,
    result.revision?.commit ? `代码 ${result.revision.branch ? `${result.revision.branch}@` : ''}${shortHash(result.revision.commit)}` : '',
    result.endedAt ? `执行于 ${new Date(result.endedAt).toLocaleString('zh-CN', { hour12: false })}` : '',
    extra,
    result.note ? `\n${plainLine(result.note)}` : '',
  ].filter(Boolean).join('\n')
}

// --------------------------------------------------------- small parts

function GoalValue({ result, delta = null }) {
  if (!result) return <span className="nw-gval nw-gval-none">—</span>
  return (
    <span className="nw-gval">
      <i className={`nw-gdot nw-tone-${goalTone(result.status)}`} aria-label={GOAL_LABEL[result.status]} />
      <span className="nw-gtext">{result.value}</span>
      {delta ? <span className="nw-delta">{delta.up ? '↑' : '↓'}{delta.text}</span> : null}
    </span>
  )
}

/** A run this machine ran (or one from before runs said who ran them): its Session opens here. */
const ranHere = (origin, me) => !origin || !me || (origin.host === me.host && origin.user === me.user)
const inputsLine = inputs => Object.entries(inputs ?? {}).map(([name, value]) => `${name} ${value}`).join('，')
/** "输入 机器 191" for an execution of the job, for a cell's tooltip. */
const ranWith = (job, executionId) => {
  const line = inputsLine(job.runs.find(run => run.executionId === executionId)?.inputs)
  return line ? `输入 ${line}` : ''
}
/** What the job's latest execution that had inputs was given: the form's defaults. */
const lastInputs = job => job.runs.find(run => Object.keys(run.inputs ?? {}).length)?.inputs ?? {}

/** What one execution was given for its job's inputs (which machines and so on). */
function InputChips({ inputs, title = '这次执行的输入' }) {
  const given = Object.entries(inputs ?? {})
  if (given.length === 0) return null
  return (
    <span className="nw-inputs">
      {given.map(([name, value]) => <span key={name} className="nw-inputchip" title={`${title}：${name} ${value}`}><span className="nw-dim">{name}</span> <strong>{value}</strong></span>)}
    </span>
  )
}

function Conditions({ job, jobs, features }) {
  const bind = useEdit()
  const { conditions } = job
  if (!conditions.length) return null
  return (
    <span className="nw-conds">
      {conditions.map(item => <span key={item.name} className="nw-cond" {...bind(!job.archivedAt && (() => conditionEdit(job, item.name, tableOrder(jobs, features).values(item.name), features.find(entry => entry.name === item.name)?.blank)))}><span className="nw-dim">{item.name}</span> {item.value}</span>)}
    </span>
  )
}

/** A goal's numbers, oldest to newest, as a line; nothing when there are fewer than two. */
function Sparkline({ points }) {
  const values = points.filter(point => typeof point?.number === 'number')
  if (values.length < 2) return <span className="nw-spark-none" />
  const width = 64
  const height = 18
  const numbers = values.map(point => point.number)
  const min = Math.min(...numbers)
  const max = Math.max(...numbers)
  const x = index => 2 + (index * (width - 4)) / (values.length - 1)
  const y = value => (max === min ? height / 2 : 2 + ((max - value) * (height - 4)) / (max - min))
  const last = values.at(-1)
  return (
    <svg className="nw-spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <polyline points={values.map((point, index) => `${x(index)},${y(point.number)}`).join(' ')} />
      <circle className={`nw-tone-${goalTone(last.status)}`} cx={x(values.length - 1)} cy={y(last.number)} r="2.2" />
    </svg>
  )
}

function RerunButton({ job, rerun }) {
  return <button type="button" className="nw-btn" onClick={() => rerun.ask([job])} title="用这项作业填写作业单，为日常执行或夜航出任务">重新执行</button>
}

// ------------------------------------------------------------ 作业表

const FILTERS_KEY = 'dsh-nightshift.jobTable'
/** Sorted the table's own way: by the conditions, column by column (`tableOrder`). */
const DEFAULT_SORT = { key: 'default', dir: 1 }
const SORT_VERSION = 2
const NO_FILTERS = { query: '', conditions: {}, goal: 'all', sort: DEFAULT_SORT, sortVersion: SORT_VERSION, folded: [], foldedGroups: [], foldedServices: [] }

/** The table's filters, sort and folds, kept in this browser across visits; a sort kept from before the default order starts from it. */
function useFilters() {
  const [filters, setFilters] = React.useState(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(FILTERS_KEY) ?? '{}')
      if (saved.sortVersion !== SORT_VERSION) delete saved.sort
      return { ...NO_FILTERS, ...saved, sortVersion: SORT_VERSION }
    } catch {
      return NO_FILTERS
    }
  })
  React.useEffect(() => {
    try {
      window.localStorage.setItem(FILTERS_KEY, JSON.stringify(filters))
    } catch {
      /* private mode: filters just don't persist */
    }
  }, [filters])
  return [filters, setFilters]
}

const uniq = values => [...new Set(values)]
const conditionOf = (job, name) => job.conditions.find(item => item.name === name)?.value

/**
 * The job table's own order: the condition names as the oldest jobs write
 * them (服务, 机器, 分支), the columns; each name's values in its feature's
 * order (`orderValues`: those its 取值顺序 lists first, as listed, then by
 * name, numbers by size, 2 before 10, so alike values sit together; a job
 * without the condition where its default stands). Rows sort by the columns
 * left to right, but the features marked 组内对比 (形态, 通信方式) last. Jobs
 * alike in every other condition are one group (`groupOf`, a missing
 * condition counting as a value), so a group sits together. A job's value of a
 * feature (`valueOf`) is what it writes, else the feature's default where that
 * applies (形态 not written is 集中式): what filters and a column's sort see.
 */
function tableOrder(jobs, features) {
  const valueOf = (job, name) => conditionOf(job, name) ?? blanksOf(features, job.conditions).find(item => item.name === name)?.blank
  const names = []
  const values = new Map()
  for (const job of [...jobs].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))) {
    for (const item of job.conditions) {
      if (!values.has(item.name)) {
        names.push(item.name)
        values.set(item.name, new Set())
      }
      values.get(item.name).add(item.value)
    }
  }
  const ranks = new Map([...values].map(([name, set]) => [name, new Map(orderValues([...set, null], features.find(feature => feature.name === name)).map((value, index) => [value, index]))]))
  const inGroup = new Set(features.filter(feature => feature.inGroup).map(feature => feature.name))
  const fixed = names.filter(name => !inGroup.has(name))
  return {
    names,
    sortNames: [...fixed, ...names.filter(name => inGroup.has(name))],
    inGroup: names.filter(name => inGroup.has(name)),
    /** A job's group: its other conditions, as a key and in words; none while no feature is marked. */
    groupOf: job => (inGroup.size ? { key: JSON.stringify(fixed.map(name => conditionOf(job, name) ?? null)), label: fixed.map(name => conditionOf(job, name)).filter(Boolean).join(' · ') } : null),
    rank: (name, value) => ranks.get(name)?.get(value ?? null) ?? null,
    valueOf,
    /** The values some job has, in order, a feature's default where the jobs not writing it stand. */
    values: name => {
      const had = new Set(jobs.map(job => valueOf(job, name)))
      const blank = features.find(feature => feature.name === name)?.blank || undefined
      return uniq([...(ranks.get(name)?.keys() ?? [])].map(value => value ?? blank)).filter(value => value !== undefined && had.has(value))
    },
  }
}

const GOAL_FILTERS = [
  ['all', '全部'],
  ['fail', '有失败的目标'],
  ['warn', '有警告的目标'],
  ['pass', '目标全部通过'],
  ['none', '有目标还没结果'],
]

/** How many of the latest days are tinted. */
const RECENT = 5
/** The day an execution ended on, as 最近执行 shows it: a night counts whole for the morning it ended. */
const dayOf = time => (time > 0 ? new Date(time).toDateString() : null)

/**
 * The latest days the shown results and last executions are from, newest
 * first, each with those jobs. A day whose results have all been measured
 * again since shows nowhere and takes no place, nor does one without tests.
 */
function recentDays(rows) {
  const days = new Map()
  for (const { job, latest, last } of rows) {
    const results = job.goals.map(goal => latest[goal.name]).filter(Boolean)
    for (const { endedAt } of [last, ...results.flatMap(result => (result.rows ? Object.values(result.rows) : [result]))].filter(Boolean)) {
      const day = dayOf(endedAt)
      if (!day) continue
      if (!days.has(day)) days.set(day, { day, at: endedAt, jobs: new Set() })
      days.get(day).jobs.add(job)
    }
  }
  return [...days.values()].sort((a, b) => b.at - a.at).slice(0, RECENT)
}

function recentTitle({ at, jobs }) {
  const names = [...jobs].map(job => job.name)
  return [`${new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', weekday: 'short' })}：表里有这天测的 ${names.length} 个作业`, ...names.slice(0, 12), names.length > 12 ? '…' : ''].filter(Boolean).join('\n')
}

function goalMatch(filter, job, latest) {
  const results = job.goals.map(goal => latest[goal.name])
  if (filter === 'fail') return results.some(result => result?.status === 'fail')
  if (filter === 'warn') return results.some(result => result?.status === 'warn')
  if (filter === 'pass') return results.length > 0 && results.every(result => result?.status === 'pass')
  if (filter === 'none') return results.some(result => !result)
  return true
}

const STATUS_RANK = { fail: 0, warn: 1, untested: 2, pass: 3 }

/** What a row sorts by in a column; null sorts last either way. */
function sortValue(row, key, order) {
  if (key === 'name') return row.job.name
  if (key === 'last') return row.last?.endedAt ?? null
  if (key.startsWith('c:')) return order.valueOf(row.job, key.slice(2)) ?? null
  const result = row.latest[key.slice(2)]
  if (!result) return null
  return typeof result.number === 'number' ? result.number : STATUS_RANK[result.status] ?? null
}

function compareRows(a, b, { key, dir }, order) {
  if (key === 'default') {
    for (const name of order.sortNames) {
      const x = order.rank(name, conditionOf(a.job, name))
      const y = order.rank(name, conditionOf(b.job, name))
      if (x !== y) return x === null ? -1 : y === null ? 1 : x - y
    }
    return (a.job.createdAt ?? 0) - (b.job.createdAt ?? 0)
  }
  const x = sortValue(a, key, order)
  const y = sortValue(b, key, order)
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
  return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'zh-CN', { numeric: true })) * dir
}

/**
 * The sorted rows in their groups, in order: a group where its first row
 * sorts, its rows in the sort's order. Without groups each row is its own.
 */
function groupRows(rows, order) {
  const groups = new Map()
  for (const row of rows) {
    const group = order.groupOf(row.job)
    const key = group?.key ?? `job:${row.job.id}`
    if (!groups.has(key)) groups.set(key, { key, label: group?.label ?? '', rows: [] })
    groups.get(key).rows.push(row)
  }
  return [...groups.values()]
}

/**
 * The sorted rows by service, the way `groupRows` makes groups: a service
 * where its first row sorts, its rows in their groups, so a service and each
 * group in it sit together under any sort. Its key is the value (null: none).
 */
function serviceRows(rows, order) {
  const services = new Map()
  for (const row of rows) {
    const value = conditionOf(row.job, SERVICE) ?? null
    const key = JSON.stringify(value)
    if (!services.has(key)) services.set(key, { key, label: value ?? `没有${SERVICE}`, rows: [] })
    services.get(key).rows.push(row)
  }
  return [...services.values()].map(service => ({ ...service, groups: groupRows(service.rows, order) }))
}

/**
 * A multi-pick filter over one column's values; nothing picked means all.
 * Its menu is open while the table says so (`open`, one at a time).
 */
function PickFilter({ label, values, picked, onChange, open, onOpen }) {
  if (values.length === 0) return null
  const toggle = value => onChange(picked.includes(value) ? picked.filter(item => item !== value) : [...picked, value])
  return (
    <details className={`nw-filter${picked.length ? ' nw-filter-on' : ''}`} open={open}>
      <summary onClick={event => { event.preventDefault(); onOpen(!open) }}>{label}{picked.length ? `：${picked.length === 1 ? picked[0] : `${picked.length} 项`}` : ''}</summary>
      {open ? (
        <div className="nw-filter-menu">
          {values.map(value => (
            <label key={value} className="nw-check"><input type="checkbox" checked={picked.includes(value)} onChange={() => toggle(value)} /> {value}</label>
          ))}
          {picked.length ? <button type="button" className="nw-link" onClick={() => onChange([])}>全部</button> : null}
        </div>
      ) : null}
    </details>
  )
}

/**
 * Every job in one table. Rows are jobs; columns are the service, every
 * condition and every goal the shown jobs have, so jobs that share a goal
 * name line up for comparison. Filters narrow the rows and the columns follow:
 * a column no shown job has disappears. Headers sort; rows can be picked and
 * added to a 作业单. The jobs of a service have a bracket on the
 * far left, and inside it jobs differing only in features marked 组内对比 are
 * a group with a bracket of its own; either folds to its first row with a click.
 * Archived jobs are hidden until asked for, each visit; shown, they stand
 * greyed among the others. Picked jobs are archived or taken back at once.
 */
function JobTable({ jobs, archived, held, features, running, other, onOpenJob, onOpenRun, onOpenOther, rerun, gaps, broken, fill, archive }) {
  const [filters, setFilters] = useFilters()
  const [picked, setPicked] = React.useState([])
  const [showArchived, setShowArchived] = React.useState(false)
  // The open filter menu: one at a time, closed by a click outside the menus or Esc.
  const [openFilter, setOpenFilter] = React.useState(null)
  React.useEffect(() => {
    if (!openFilter) return undefined
    const away = event => { if (!event.target.closest?.('.nw-filter')) setOpenFilter(null) }
    const escape = event => { if (event.key === 'Escape') setOpenFilter(null) }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', escape)
    }
  }, [openFilter])
  const runningJobs = new Set(running.flatMap(item => item.jobIds))
  const set = patch => setFilters(current => ({ ...current, ...patch }))

  const everyJob = [...jobs, ...archived]
  const listed = showArchived ? everyJob : jobs
  const rows = listed.map(job => ({ job, latest: latestGoals(job), last: job.runs[0] ?? null }))
  // A table goal's 劣化: its group's base job and that job's current rows.
  const latestOf = new Map(rows.map(row => [row.job.id, row.latest]))
  // Recent results are tinted by the day they are from; a filter changes no tint.
  const recent = recentDays(rows)
  const recentOf = result => recent.findIndex(({ day }) => day === dayOf(result?.endedAt)) + 1 || undefined
  const degradeOf = (goal, job) => {
    const found = degradationBase(goal, job, jobs, features)
    return found?.base && !found.self ? { ...found, rows: latestOf.get(found.base.id)?.[goal.name]?.rows ?? {} } : found
  }
  const order = tableOrder(listed, features)
  const conditionNames = order.names
  const needle = filters.query.trim().toLowerCase()
  const visible = rows.filter(({ job, latest }) => {
    if (needle && ![job.old?.name ?? '', ...job.conditions.flatMap(item => [item.name, item.value]), ...job.goals.map(goal => goal.name)].some(value => String(value).toLowerCase().includes(needle))) return false
    for (const [name, values] of Object.entries(filters.conditions)) {
      if (values.length && !values.includes(order.valueOf(job, name))) return false
    }
    return goalMatch(filters.goal, job, latest)
  }).sort((a, b) => compareRows(a, b, filters.sort, order))
  // Folded services and groups show their first row; a fold is kept while some job has that service or group.
  const services = serviceRows(visible, order)
  const groups = services.flatMap(service => service.groups).filter(group => group.rows.length > 1)
  const foldedGroups = filters.foldedGroups ?? []
  const isGroupFolded = group => foldedGroups.includes(group.key)
  const liveKeys = new Set(everyJob.map(job => order.groupOf(job)?.key).filter(Boolean))
  const setFolds = keys => set({ foldedGroups: uniq(keys).filter(key => liveKeys.has(key)) })
  const toggleGroup = group => setFolds(isGroupFolded(group) ? foldedGroups.filter(key => key !== group.key) : [...foldedGroups, group.key])
  const allFolded = groups.length > 0 && groups.every(isGroupFolded)
  const manyServices = services.filter(service => service.rows.length > 1)
  const foldedServices = filters.foldedServices ?? []
  const isServiceFolded = service => foldedServices.includes(service.key)
  const liveServices = new Set(everyJob.map(job => JSON.stringify(conditionOf(job, SERVICE) ?? null)))
  const setServiceFolds = keys => set({ foldedServices: uniq(keys).filter(key => liveServices.has(key)) })
  const toggleService = service => setServiceFolds(isServiceFolded(service) ? foldedServices.filter(key => key !== service.key) : [...foldedServices, service.key])
  const allServicesFolded = manyServices.length > 0 && manyServices.every(isServiceFolded)
  // A folded service is its first row alone, its groups' brackets hidden; open, its groups fold as they were.
  const shown = services.flatMap(service => {
    const many = service.rows.length > 1 ? service : null
    if (many && isServiceFolded(many)) return [{ ...service.rows[0], group: null, at: 0, service: many, serviceAt: 0, serviceSpan: 1 }]
    const rows = service.groups.flatMap(group => {
      const inner = group.rows.length > 1 ? group : null
      const list = inner && isGroupFolded(inner) ? group.rows.slice(0, 1) : group.rows
      return list.map((row, at) => ({ ...row, group: inner, at }))
    })
    return rows.map((row, serviceAt) => ({ ...row, service: many, serviceAt, serviceSpan: rows.length }))
  })
  // A job is its conditions: their columns come first, the first one holding the pick and the way to the job.
  const conditionCols = conditionNames.filter(name => visible.some(({ job }) => order.valueOf(job, name) !== undefined))
  const [firstCol, ...restCols] = conditionCols
  const goalCols = uniq(visible.flatMap(({ job }) => job.goals.map(goal => goal.name)))
  const tables = new Map(visible.flatMap(({ job }) => job.goals.filter(isTableGoal).map(goal => [goal.name, goal])))
  const tableCols = new Set(tables.keys())
  const folded = filters.folded ?? []
  const layout = useJobColumns({ firstCol, restCols, goalCols, tables, folded, brackets: Number(groups.length > 0) + Number(manyServices.length > 0), visible: visible.length > 0 },
    [jobs, archived, showArchived, filters, running, features])
  const filtered = needle || Object.values(filters.conditions).some(values => values.length) || filters.goal !== 'all'

  const bind = useEdit()
  const past = useCellHistory({ jobs: everyJob, onOpenRun })
  const conditionCell = (job, name) => bind(name && !job.archivedAt && (() => conditionEdit(job, name, order.values(name), features.find(item => item.name === name)?.blank)), JSON.stringify([job.id, 'condition', name]))
  const metricCell = (job, name) => (line, metric) => past.bind(bind(() => resultEdit(sourceOf(job, name, line.row), name, line, metric), JSON.stringify([job.id, 'metric', name, line.id, metric.name])), job, name, line, metric)
  const goalCell = (job, name, result) => result && past.bind(bind(() => resultEdit(sourceOf(job, name, result), name), JSON.stringify([job.id, 'goal', name])), job, name)
  const visibleIds = shown.map(({ job }) => job.id)
  // Picked jobs go to the 作业单 in the table's order: as shown (folded rows in place), then any the filters now hide.
  const rowsOf = list => serviceRows(list, order).flatMap(service => service.groups.flatMap(group => group.rows))
  const hidden = rows.filter(row => !visible.includes(row)).sort((a, b) => compareRows(a, b, filters.sort, order))
  const pickedJobs = [...rowsOf(visible), ...rowsOf(hidden)].map(({ job }) => job).filter(job => picked.includes(job.id))
  const pickedLive = pickedJobs.filter(job => !job.archivedAt)
  const pickedArchived = pickedJobs.filter(job => job.archivedAt)
  const pickedHeld = pickedLive.filter(job => held[job.id])
  const setArchived = async (list, value) => {
    if (await archive.run(list, value)) setPicked(current => current.filter(id => !list.some(job => job.id === id)))
  }
  const allPicked = visibleIds.length > 0 && visibleIds.every(id => picked.includes(id))
  const togglePick = id => setPicked(current => (current.includes(id) ? current.filter(item => item !== id) : [...current, id]))

  /** A sortable header: a click sorts by it, again reverses. */
  const head = (sortKey, label, { className = '', title = '点击排序', extra = null } = {}) => {
    const on = filters.sort.key === sortKey
    const column = layout.byKey.get(sortKey)
    return (
      <th key={sortKey} className={className} style={column.style} data-frozen={column.style ? '' : undefined} aria-sort={on ? (filters.sort.dir > 0 ? 'ascending' : 'descending') : undefined}>
        <button type="button" className="nw-sort" title={title} onClick={() => set({ sort: { key: sortKey, dir: on ? -filters.sort.dir : sortKey === 'last' ? -1 : 1 } })}>
          {label}<span className="nw-sort-mark" aria-hidden="true">{on ? (filters.sort.dir > 0 ? '▲' : '▼') : ''}</span>
        </button>
        {extra}
        {layout.grip(column)}
      </th>
    )
  }

  return (
    <>
      <div className="nw-jt-bar">
        <input className="nw-input nw-jt-search" type="search" placeholder="搜索条件、目标" value={filters.query} onChange={event => set({ query: event.target.value })} />
        {conditionNames.map(name => (
          <PickFilter
            key={name}
            label={name}
            values={order.values(name)}
            picked={filters.conditions[name] ?? []}
            onChange={value => set({ conditions: { ...filters.conditions, [name]: value } })}
            open={openFilter === name}
            onOpen={open => setOpenFilter(open ? name : null)}
          />
        ))}
        <select className="nw-input" value={filters.goal} onChange={event => set({ goal: event.target.value })} aria-label="按目标结果筛选">
          {GOAL_FILTERS.map(([value, label]) => <option key={value} value={value}>{value === 'all' ? '目标：全部' : label}</option>)}
        </select>
        {filtered ? <button type="button" className="nw-link" onClick={() => set({ query: '', conditions: {}, goal: 'all' })}>清除筛选</button> : null}
        {filters.sort.key !== 'default' ? <button type="button" className="nw-link" title={`按条件一列一列排：同一个服务的作业挨在一起，每列的值按名字排${order.inGroup.length ? `；${order.inGroup.join('、')}最后排` : ''}`} onClick={() => set({ sort: DEFAULT_SORT })}>默认排序</button> : null}
        {manyServices.length ? <button type="button" className="nw-link" title={`同一个${SERVICE}的作业是一组`} onClick={() => setServiceFolds(allServicesFolded ? foldedServices.filter(key => !manyServices.some(service => service.key === key)) : [...foldedServices, ...manyServices.map(service => service.key)])}>{allServicesFolded ? `${SERVICE}全部展开` : `${SERVICE}全部折叠`}</button> : null}
        {groups.length ? <button type="button" className="nw-link" title={`别的条件都相同、只差${order.inGroup.join('、')}的作业是一组`} onClick={() => setFolds(allFolded ? foldedGroups.filter(key => !groups.some(group => group.key === key)) : [...foldedGroups, ...groups.map(group => group.key)])}>{allFolded ? '全部展开' : '全部折叠'}</button> : null}
        {layout.reset ? <button type="button" className="nw-link" onClick={layout.reset}>恢复默认列宽</button> : null}
        <span className="nw-dim nw-push">点结果看历史 · 显示 {visible.length}/{listed.length} 个作业</span>
        <button
          type="button"
          className="nw-btn"
          disabled={visible.length === 0}
          title={`把${filtered ? '筛选出的' : '显示的'} ${visible.length} 个作业导出成 Excel，按表里的顺序，折叠的也展开：「作业表」一张，每个表格目标各一张${showArchived && archived.length ? '；显示着的已归档作业也在内' : ''}`}
          onClick={() => exportJobTable({ rows: rowsOf(visible), conditionCols, goalCols, tableCols, valueOf: order.valueOf, degradeOf })}
        >
          导出 Excel
        </button>
        {archived.length ? (
          <label className="nw-check nw-dim" title="不再测的作业：定义和历史都在，默认不显示">
            <input type="checkbox" checked={showArchived} onChange={() => setShowArchived(value => !value)} /> 显示已归档（{archived.length}）
          </label>
        ) : null}
        <button
          type="button"
          className="nw-btn"
          disabled={(!gaps && !broken) || fill.pending}
          title={broken ? `有 ${broken} 个作业的条件没写全（多半是加某个特性以前建的）：新开一个会话，Router 先和你把它们补齐，再按服务汇总还缺的组合` : gaps ? `按特性的取值排列组合，还有 ${gaps} 个组合没有作业：新开一个会话，Router 按服务汇总给你看；你说要排除的规则（如某种机器只有某个服务用），剩下的它一次补上` : '特性的取值排列组合都有作业了，或是规则排除了'}
          onClick={fill.run}
        >
          {fill.pending ? <span className="nw-spin" aria-hidden="true" /> : null}
          补充作业{broken ? '（先补齐条件）' : gaps ? `（${gaps}）` : ''}
        </button>
        {pickedArchived.length ? (
          <button type="button" className="nw-btn" disabled={Boolean(archive.pending)} title="放回作业表：又能执行、加进夜航" onClick={() => setArchived(pickedArchived, false)}>
            取消归档（{pickedArchived.length}）
          </button>
        ) : null}
        {pickedLive.length ? (
          // The reason sits on a wrapper: a disabled button shows no tooltip.
          <span title={pickedHeld.length ? `不能归档：\n${pickedHeld.map(job => `${job.name}：${held[job.id]}`).join('\n')}` : '选中的作业不再测了：作业表默认不显示，Router 也用不了，定义和历史都保留，随时可以取消归档'}>
            <button type="button" className="nw-btn" disabled={pickedHeld.length > 0 || Boolean(archive.pending)} onClick={() => setArchived(pickedLive, true)}>
              {archive.pending === 'archive' ? <span className="nw-spin" aria-hidden="true" /> : null}
              归档（{pickedLive.length}）
            </button>
          </span>
        ) : null}
        <Button tone="primary" onClick={() => rerun.ask(pickedLive)}>
          {pickedLive.length ? `新建作业单（${pickedLive.length}）` : '＋ 新建作业单'}
        </Button>
        {pickedLive.length > 0 && <>
          <select className="nw-input" aria-label="添加到已有作业单" value="" onChange={event => rerun.ask(pickedLive, event.target.value)}>
            <option value="" disabled>添加到已有作业单…</option>
            {rerun.rows.filter(row => !row.sessionId).map(row => <option key={row.id} value={row.id} disabled={row.entries.length + pickedLive.length > 64}>
              {row.title || '未命名作业单'}（{row.entries.length} 项）{row.entries.length + pickedLive.length > 64 && ' · 超过 64 项'}
            </option>)}
            {!rerun.rows.some(row => !row.sessionId) && <option disabled>暂无编辑中的作业单</option>}
          </select>
          <Button small onClick={() => setPicked([])}>取消选择</Button>
        </>}
      </div>
      {visible.length === 0 ? <Empty title="没有符合筛选的作业" /> : (
        <div className="nw-table-wrap nw-jt-frame" ref={layout.frame}>
          <table style={{ width: layout.width }} className={`nw-jt${manyServices.length ? ' nw-jt-by-service' : ''}`}>
            {layout.cols}
            <thead>
              <tr>
                {manyServices.length ? <th className="nw-jt-grp nw-jt-grp-svc" aria-label={`按${SERVICE}分组`} /> : null}
                {groups.length ? <th className="nw-jt-grp" aria-label="分组" /> : null}
                <th className="nw-jt-name" style={layout.first.style} data-frozen={layout.first.style ? '' : undefined}>
                  <span className="nw-jt-name-in">
                    <input type="checkbox" aria-label="全选显示的作业" checked={allPicked} onChange={() => setPicked(current => (allPicked ? current.filter(id => !visibleIds.includes(id)) : uniq([...current, ...visibleIds])))} />
                    {firstCol ? (
                      <button type="button" className="nw-sort" title="点击排序" onClick={() => set({ sort: { key: `c:${firstCol}`, dir: filters.sort.key === `c:${firstCol}` ? -filters.sort.dir : 1 } })}>
                        {firstCol}<span className="nw-sort-mark" aria-hidden="true">{filters.sort.key === `c:${firstCol}` ? (filters.sort.dir > 0 ? '▲' : '▼') : ''}</span>
                      </button>
                    ) : '作业'}
                  </span>
                  {layout.grip(layout.first)}
                </th>
                {restCols.map(name => head(`c:${name}`, name))}
                {goalCols.map((name, index) => {
                  if (!tableCols.has(name)) return head(`g:${name}`, name, { className: index === 0 ? 'nw-jt-goals' : '', title: '最近一次验收的结果；点击按数值排序' })
                  const isFolded = folded.includes(name)
                  return head(`g:${name}`, name, {
                    className: `nw-jt-tg${index === 0 ? ' nw-jt-goals' : ''}`,
                    title: '表格目标：每个测试集最近一次验收的结果，没在最近一次里测的沿用更早的；点击按结果排序',
                    extra: (
                      <button type="button" className="nw-jt-fold" title={isFolded ? '展开这一列' : '折叠这一列'} aria-label={isFolded ? `展开「${name}」` : `折叠「${name}」`} onClick={() => set({ folded: isFolded ? folded.filter(item => item !== name) : [...folded, name] })}>
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d={isFolded ? 'M6 4l4 4-4 4' : 'M10 4l-4 4 4 4'} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                      </button>
                    ),
                  })
                })}
                {head('last', '最近执行', {
                  title: recent.length ? `点击排序。底色标的是结果来自最近 ${recent.length} 个测试日里的哪一天，越深越新` : undefined,
                  extra: recent.length ? <span className="nw-jt-recent">{recent.map((day, index) => <i key={day.day} data-recent={index + 1} title={recentTitle(day)} />)}</span> : null,
                })}
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map(({ job, latest, last, group, at, service, serviceAt, serviceSpan }) => (
                <tr key={job.id} className={`${picked.includes(job.id) ? 'nw-jt-picked' : ''}${group && at < group.rows.length - 1 && !isGroupFolded(group) ? ' nw-jt-in-group' : ''}${job.archivedAt ? ' nw-jt-archived' : ''}`}>
                  {manyServices.length ? <GroupCell group={service} at={serviceAt} span={serviceSpan} folded={service ? isServiceFolded(service) : false} onToggle={() => toggleService(service)} what={service ? `${SERVICE}「${service.label}」的 ${service.rows.length} 个作业` : ''} className="nw-jt-grp-svc" /> : null}
                  {groups.length ? <GroupCell group={group} at={at} span={group?.rows.length} folded={group ? isGroupFolded(group) : false} onToggle={() => toggleGroup(group)} what={group ? `${group.label ? `「${group.label}」` : ''}这一组 ${group.rows.length} 个作业` : ''} /> : null}
                  <th scope="row" className="nw-jt-name" style={layout.first.style} data-frozen={layout.first.style ? '' : undefined}>
                    <div className="nw-jt-name-in">
                      <input type="checkbox" aria-label={`选中「${job.name}」`} checked={picked.includes(job.id)} onChange={() => togglePick(job.id)} />
                      <span className="nw-jt-open" {...conditionCell(job, firstCol)} title={`${job.name} · 双击编辑条件`}>{firstCol ? conditionOf(job, firstCol) ?? '—' : job.name}</span>
                      <button type="button" className="nw-link" onClick={() => onOpenJob(job.id)} title={`${job.name}：查看历史、定义和执行记录`} aria-label={`查看${job.name}详情`}>详情 ›</button>
                      {runningJobs.has(job.id) ? <Badge tone="brand">执行中</Badge> : null}
                      {job.archivedAt ? <Badge tone="muted">已归档</Badge> : null}
                      {service && isServiceFolded(service) ? <button type="button" className="nw-link nw-dim nw-jt-more" onClick={() => toggleService(service)} title={`展开这个${SERVICE}`}>另 {service.rows.length - 1} 个</button> : group && isGroupFolded(group) ? <button type="button" className="nw-link nw-dim nw-jt-more" onClick={() => toggleGroup(group)} title="展开这一组">另 {group.rows.length - 1} 个</button> : null}
                    </div>
                    {job.old ? <div className="nw-dim nw-jt-old" title="迁移到团队目标以前的名称；迁移完就不再显示">原名 {job.old.name}</div> : null}
                  </th>
                  {restCols.map(name => {
                    const blank = conditionOf(job, name) === undefined ? order.valueOf(job, name) : ''
                    const style = layout.byKey.get(`c:${name}`).style
                    return (
                      <td key={`c-${name}`} {...conditionCell(job, name)} className="nw-jt-cond" style={style} data-frozen={style ? '' : undefined} title={blank ? `没写，就是「${blank}」` : conditionOf(job, name)}>
                        {conditionOf(job, name) ?? ''}
                      </td>
                    )
                  })}
                  {goalCols.map((name, index) => {
                    const goal = job.goals.find(item => item.name === name)
                    const own = Boolean(goal)
                    if (isTableGoal(goal)) {
                      return (
                        <td key={`g-${name}`} data-recent={folded.includes(name) ? recentOf(latest[name]) : undefined} className={`nw-jt-tg${index === 0 ? ' nw-jt-goals' : ''}`}>
                          <TableGrid goal={goal} parts={layout.byKey.get(`g:${name}`).parts} grip={layout.grip} lines={latestLines(goal, latest[name])} folded={folded.includes(name)} sources={false} recentOf={recentOf} degrade={degradeOf(goal, job)} editMetric={metricCell(job, name)} editCases={bind(!job.archivedAt && (() => caseEdit(job, goal)))} />
                        </td>
                      )
                    }
                    return (
                      <td key={`g-${name}`} {...goalCell(job, name, own && latest[name])} data-recent={own ? recentOf(latest[name]) : undefined} className={`${index === 0 ? 'nw-jt-goals' : ''}${own ? '' : ' nw-jt-na'}`} title={own ? resultTitle(name, latest[name], ranWith(job, latest[name]?.executionId)) : '这个作业没有这个目标'}>
                        {own ? <GoalValue result={latest[name]} /> : null}
                      </td>
                    )
                  })}
                  <td className="nw-jt-last" data-recent={recentOf(last)}>
                    {last ? <><Time value={last.endedAt} />{last.status === 'stopped' ? <span className="nw-dim"> · 已停止</span> : null}</> : <span className="nw-dim">还没跑过</span>}
                    {last?.revision?.commit || revisionEdit(last) ? <div className="nw-dim nw-mono" {...bind(last.tasks.length === 1 && (() => revisionEdit(last)))}>{shortHash(last.revision?.commit) || '版本未统一'}</div> : null}
                  </td>
                  <td className="nw-jt-act">
                    {job.archivedAt
                      ? <button type="button" className="nw-btn" disabled={Boolean(archive.pending)} title="放回作业表：又能执行、加进夜航" onClick={() => setArchived([job], false)}>取消归档</button>
                      : <RerunButton job={job} rerun={rerun} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {past.layer}
      {other.length ? (
        <button type="button" className="nw-ov-other" onClick={onOpenOther}>
          <strong>其他</strong>
          <span className="nw-dim">{other.length} 次执行里有没归入作业的任务（临时的零散工作，或作业出现之前的旧记录）›</span>
        </button>
      ) : null}
    </>
  )
}

/**
 * A row's place in its group (or service), left of the name: an open group's
 * first row holds a bracket spanning its `span` rows shown with ⊟ on it; a
 * folded one ⊞; a job alone nothing.
 */
function GroupCell({ group, at, span, folded, onToggle, what, className = '' }) {
  if (!group) return <td className={`nw-jt-grp ${className}`} />
  if (!folded && at > 0) return null
  return (
    <td className={`nw-jt-grp ${className}${folded ? '' : ' nw-jt-grp-open'}`} rowSpan={folded ? 1 : span}>
      {folded ? null : <span className="nw-jt-bracket" aria-hidden="true" />}
      <button type="button" className="nw-jt-grp-btn" onClick={onToggle} title={folded ? `展开${what}` : `折叠${what}，只显示第一行`} aria-label={folded ? `展开${what}` : `折叠${what}`} aria-expanded={!folded}>
        <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="0.75" y="0.75" width="10.5" height="10.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d={folded ? 'M3.5 6h5M6 3.5v5' : 'M3.5 6h5'} stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>
      </button>
    </td>
  )
}

/**
 * 补充作业's rules, under the table: values that go only with some conditions
 * (changed through the Router), and the
 * combinations the team doesn't want, each taken back with a click.
 */
function DeclinedList({ declined, features, undo }) {
  const values = features.flatMap(feature => (feature.valueWhen ?? []).map(item => ({ feature: feature.name, ...item })))
  if (!declined.length && !values.length) return null
  return (
    <details className="nw-declined">
      <summary>补充作业的规则 {values.length + declined.length}<span className="nw-dim"> · 排除的组合补充作业时不再列出，也建不成作业</span></summary>
      <ul className="nw-ov-list">
        {values.map(item => (
          <li key={`${item.feature}=${item.value}`}>
            <span className="nw-ov-grow">
              <strong>{item.feature} = {item.value}</strong> 只用于 <strong>{item.when.map(rule => `${rule.name} = ${rule.values.join(' 或 ')}`).join('，')}</strong>
              <span className="nw-dim"> · 取值的适用条件，在对话里让 Router 改</span>
            </span>
          </li>
        ))}
        {declined.map(item => (
          <li key={item.id}>
            <span className="nw-ov-grow">
              <strong>{item.conditions.map(condition => `${condition.name} = ${condition.value}`).join('，')}</strong> 不要
              <span className="nw-dim"> · {item.reason}</span>
            </span>
            <button type="button" className="nw-btn nw-btn-sm" disabled={undo.pending === item.id} onClick={() => undo.run(item.id)} title="撤销：这个组合又会在补充作业时列出来">撤销</button>
          </li>
        ))}
      </ul>
    </details>
  )
}

// ------------------------------------------------------------- a job

/**
 * The job's history by commit. Each cell is compared with the next older
 * commit: a changed verdict is marked, a changed number shows by how much.
 * Two column heads picked side by side show every goal's before and after.
 */
function History({ job, onOpenRun }) {
  const bind = useEdit()
  const columns = React.useMemo(() => historyColumns(job.runs), [job.runs])
  const rows = React.useMemo(() => goalRows(job, columns), [job, columns])
  const [onlyChanged, setOnlyChanged] = React.useState(false)
  const [picked, setPicked] = React.useState([])
  const [focus, setFocus] = React.useState(null)

  if (columns.length === 0) {
    return <Empty title="还没有目标结果">作业的执行验收之后，各目标的结果按 commit 排在这里。</Empty>
  }
  const older = (index, name) => columns.slice(index + 1).find(column => column.goals[name])?.goals[name] ?? null
  const changedRow = name => columns.some((column, index) => {
    const { changed, delta } = changeOf(column.goals[name], older(index, name))
    return changed || delta
  })
  const shown = onlyChanged ? rows.filter(row => changedRow(row.name)) : rows
  const toggle = key => setPicked(current => (current.includes(key) ? current.filter(item => item !== key) : [...current, key].slice(-2)))
  const pickedColumns = picked.map(key => columns.find(column => column.key === key)).filter(Boolean)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const focused = focus ? { column: columns.find(column => column.key === focus.key), row: rows.find(row => row.name === focus.name) } : null

  return (
    <>
      <div className="nw-row nw-hist-bar">
        <label className="nw-check"><input type="checkbox" checked={onlyChanged} onChange={event => setOnlyChanged(event.target.checked)} /> 只看有变化的目标</label>
        <span className="nw-dim">左边最新。和更早一个 commit 相比结论变了的格子带标记；点两个 commit 的表头并排对比，点格子看说明。</span>
      </div>
      <div className="nw-table-wrap">
        <table className="nw-hist">
          <thead>
            <tr>
              <th className="nw-hist-goal">目标</th>
              <th className="nw-hist-trend">趋势</th>
              {columns.map(column => (
                <th key={column.key} className={picked.includes(column.key) ? 'nw-col-on' : ''}>
                  <button type="button" className="nw-col" onClick={() => toggle(column.key)} aria-pressed={picked.includes(column.key)} title={column.commit ? `${column.branch ? `${column.branch} · ` : ''}${column.commit}` : '这部分结果没有记录 commit'}>
                    <span className="nw-mono">{column.commit ? shortHash(column.commit) : '无 commit'}</span>
                    {column.branch && column.branch !== job.conditions.find(item => /分支|branch/i.test(item.name))?.value ? <span className="nw-dim">{column.branch}</span> : null}
                    <span className="nw-dim"><Time value={column.at} /></span>
                    {column.runs.length > 1 ? <span className="nw-dim">跑了 {column.runs.length} 次</span> : null}
                    {uniq(column.runs.map(run => inputsLine(run.inputs)).filter(Boolean)).map(line => <span key={line} className="nw-dim">{line}</span>)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map(row => (
              <tr key={row.name} className={row.current ? '' : 'nw-hist-old'}>
                <th scope="row" className="nw-hist-goal" title={row.current ? row.note || row.name : `${row.name}：已不在当前定义里`}>
                  {row.name}{row.current ? null : <span className="nw-dim">（已移除）</span>}
                </th>
                <td className="nw-hist-trend"><Sparkline points={[...columns].reverse().map(column => column.goals[row.name])} /></td>
                {columns.map((column, index) => {
                  const result = column.goals[row.name]
                  const { changed, delta } = changeOf(result, older(index, row.name))
                  const on = focus?.key === column.key && focus?.name === row.name
                  return (
                    <td
                      key={column.key}
                      className={`nw-hcell${changed ? ` nw-hcell-changed nw-hcell-${goalTone(result.status)}` : ''}${on ? ' nw-hcell-on' : ''}${picked.includes(column.key) ? ' nw-col-on' : ''}`}
                      title={resultTitle(row.name, result, result ? ranWith(job, result.executionId) : '')}
                    >
                      {result ? (
                        <button type="button" className="nw-hcell-btn" {...bind(!result.rows && (() => resultEdit(sourceOf(job, row.name, result), row.name)), JSON.stringify([job.id, column.key, row.name]))} onClick={event => setFocus(on && event.detail < 2 ? null : { key: column.key, name: row.name })}>
                          <GoalValue result={result} delta={delta} />
                        </button>
                      ) : <span className="nw-gval-none">—</span>}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {onlyChanged && shown.length === 0 ? <p className="nw-hint">各目标在这些 commit 之间都没有变化。</p> : null}
      {focused?.column && focused.row && focused.column.goals[focused.row.name] ? (
        <CellDetail job={job} name={focused.row.name} column={focused.column} onOpenRun={onOpenRun} onClose={() => setFocus(null)} />
      ) : null}
      {pickedColumns.length === 2 ? <Compare rows={rows} a={pickedColumns[0]} b={pickedColumns[1]} onOpenRun={onOpenRun} onClear={() => setPicked([])} /> : null}
      {pickedColumns.length === 1 ? <p className="nw-hint">再点一个 commit 的表头，并排对比两者。</p> : null}
    </>
  )
}

function columnLabel(column) {
  return column.commit ? shortHash(column.commit) : '无 commit'
}

function CellDetail({ job, name, column, onOpenRun, onClose }) {
  const bind = useEdit()
  const result = column.goals[name]
  const lines = Object.entries(result.rows ?? {}).map(([id, row]) => ({ id, row, key: row.key ?? { 测试集: id } }))
  const keys = uniq(lines.flatMap(line => Object.keys(line.key))).map(name => ({ name }))
  const definition = job.goals.find(goal => goal.name === name)
  const metrics = uniq([...lines.flatMap(line => Object.keys(line.row.values ?? {})), ...(definition?.metrics ?? []).map(item => item.name)]).map(name => definition?.metrics?.find(item => item.name === name) ?? { name })
  const table = { name, keys, metrics }
  return (
    <section className="nw-card nw-cell-detail">
      <div className="nw-card-head">
        <h3>{name} · <span className="nw-mono">{columnLabel(column)}</span></h3>
        <Badge tone={goalTone(result.status)}>{GOAL_LABEL[result.status]}</Badge>
        <span className="nw-dim"><Time value={result.endedAt} /></span>
        <button type="button" className="nw-x" onClick={onClose} aria-label="关闭">×</button>
      </div>
      {lines.length ? <>
        <div className="nw-table-wrap"><TableGrid goal={table} lines={lines} showRevision editMetric={(line, metric) => bind(() => resultEdit(sourceOf(job, name, line.row), name, line, metric))} /></div>
        {uniq(lines.map(line => line.row.executionId)).map(id => {
          const run = job.runs.find(item => item.executionId === id)
          return run && <div key={id}><button type="button" className="nw-link" onClick={() => onOpenRun(run.runId)}>查看第 {run.ordinal} 次执行 ›</button></div>
        })}
      </> : <>
        <div {...bind(() => resultEdit(sourceOf(job, name, result), name))}>
          <div className="nw-cell-value">{result.value}{typeof result.number === 'number' ? <span className="nw-dim">（数值 {result.number}）</span> : null}</div>
          {result.note ? <Markdown text={result.note} /> : <p className="nw-hint">没有说明。</p>}
        </div>
        <button type="button" className="nw-link" onClick={() => onOpenRun(result.runId)}>查看这一次执行 ›</button>
      </>}
    </section>
  )
}

/** Two commits side by side, older on the left; every goal's before, after and change. */
function Compare({ rows, a, b, onOpenRun, onClear }) {
  return (
    <section className="nw-card nw-cmp">
      <div className="nw-card-head">
        <h3>对比 <span className="nw-mono">{columnLabel(a)}</span> → <span className="nw-mono">{columnLabel(b)}</span></h3>
        <button type="button" className="nw-link" onClick={onClear}>清除</button>
      </div>
      <div className="nw-table-wrap">
        <table className="nw-cmp-table">
          <thead>
            <tr>
              <th>目标</th>
              <th><span className="nw-mono">{columnLabel(a)}</span> <span className="nw-dim"><Time value={a.at} /></span></th>
              <th><span className="nw-mono">{columnLabel(b)}</span> <span className="nw-dim"><Time value={b.at} /></span></th>
              <th>变化</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => {
              const before = a.goals[row.name]
              const after = b.goals[row.name]
              const { changed, delta } = changeOf(after, before)
              return (
                <tr key={row.name} className={changed ? `nw-cmp-changed nw-hcell-${goalTone(after.status)}` : ''}>
                  <th scope="row">{row.name}</th>
                  <td>
                    <GoalValue result={before} />
                    {before?.note ? <div className="nw-cmp-note">{plainLine(before.note)}</div> : null}
                  </td>
                  <td>
                    <GoalValue result={after} />
                    {after?.note ? <div className="nw-cmp-note">{plainLine(after.note)}</div> : null}
                  </td>
                  <td><div className="nw-cmp-delta">
                    {!before || !after ? <span className="nw-dim">{!before && after ? '新增' : before && !after ? '这次没有结果' : ''}</span> : null}
                    {changed ? <span>{GOAL_LABEL[before.status]} → {GOAL_LABEL[after.status]}</span> : null}
                    {delta ? <span className="nw-delta">{delta.up ? '↑' : '↓'}{delta.text}</span> : null}
                    {before && after && !changed && !delta ? <span className="nw-dim">没变</span> : null}
                  </div></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="nw-row">
        {[a, b].map(column => (
          <button key={column.key} type="button" className="nw-link" onClick={() => onOpenRun(column.runs[0].runId)}>
            <span className="nw-mono">{columnLabel(column)}</span> 的执行 ›
          </button>
        ))}
      </div>
    </section>
  )
}

/** A table goal's 劣化 for a job, in words: which job of its group it is compared with. */
function DegradationLine({ goal, job, jobs, features }) {
  const found = degradationBase(goal, job, jobs, features)
  if (!found) return null
  const metrics = goal.degradation.metrics.join('、')
  return (
    <div className="nw-dim nw-goal-rows">
      劣化（{metrics}，正值是劣化、负值是优化{goal.degradation.threshold ? `，${thresholdText(goal.degradation)}` : ''}）：{found.self ? `这个作业是组里的基准（${found.what}）` : found.base ? `和组里的基准「${found.base.name}」逐行比（${found.what}）` : `算不了，${found.why}`}
    </div>
  )
}

function Definition({ job, jobs, features }) {
  const bind = useEdit()
  const goalProps = goal => bind(!old.has(goal.name) && (() => definitionEdit(goal)))
  const last = lastInputs(job)
  const old = new Set((job.old?.goals ?? []).map(goal => goal.name))
  return (
    <>
      {job.inputs?.length ? (
        <section className="nw-card">
          <div className="nw-card-head"><h3>每次执行要填</h3><span className="nw-dim">来自条件的特性；「重新执行」时填，或者由 Router 在对话里问你</span></div>
          <ul className="nw-goal-list">
            {job.inputs.map(item => (
              <li key={item.name}>
                <span {...bind(() => definitionEdit(features.find(feature => feature.name === item.name), true))}><strong>{item.name}</strong><span className="nw-dim">（条件 {item.condition}）：{item.input}</span></span>
                {last[item.name] ? <span className="nw-dim"> · 上一次用的 <InputChips inputs={{ [item.name]: last[item.name] }} /></span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="nw-card">
        <div className="nw-card-head"><h3>目标</h3><span className="nw-dim">{job.goals.length} 个 · 团队共用的目标里适用于这个作业的</span></div>
        {job.goals.length ? (
          <ul className="nw-goal-list">
            {job.goals.map(goal => (
              <li key={goal.name}>
                <span {...goalProps(goal)}><strong>{goal.name}</strong>{goal.note ? <span className="nw-dim">：{goal.note}</span> : null}</span>
                {old.has(goal.name) ? <> <Badge tone="warn">旧目标</Badge><span className="nw-dim"> 迁移前作业自带的，团队目标里还没有</span></> : null}
                {goal.when?.length ? <span className="nw-dim"> · 只用于 {goal.when.map(rule => `${rule.name} 为 ${rule.values.join(' 或 ')}`).join('，并且 ')}</span> : null}
                {isTableGoal(goal) ? (
                  <div className="nw-dim nw-goal-rows" {...bind(!job.archivedAt && !old.has(goal.name) && (() => caseEdit(job, goal)))}>
                    {listedRows(goal).length ? `这个作业测的行（${tableKeys(goal).map(column => column.name).join(' · ')}）：${listedRows(goal).join('、')}${goal.open ? '；也接受没列的行' : ''}` : '这个作业没列行，测了什么就记什么'}
                  </div>
                ) : null}
                {isTableGoal(goal) && goal.degradation ? <DegradationLine goal={goal} job={job} jobs={jobs} features={features} /> : null}
                {goal.doc ? (
                  <details className="nw-goal-how">
                    <summary>怎么测</summary>
                    <div {...goalProps(goal)}><Markdown text={goal.doc} /></div>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        ) : <p className="nw-hint">没有适用的团队目标。Router 会在和你商定后加上。</p>}
      </section>
      <section className="nw-card">
        <div className="nw-card-head"><h3>作业文档</h3></div>
        <div {...bind(!job.archivedAt && (() => jobDocument(job)))}>{job.doc ? <Markdown text={job.doc} /> : <p className="nw-hint">空。</p>}</div>
      </section>
      <section className="nw-card">
        <div className="nw-card-head"><h3>更新记录</h3><span className="nw-dim">现在是 v{job.version}</span></div>
        {job.changes.length ? (
          <ul className="nw-change-list">
            {[...job.changes].reverse().map(item => (
              <li key={`${item.version}-${item.at}`}><span className="nw-dim">v{item.version} · <Time value={item.at} /></span> {item.note}</li>
            ))}
          </ul>
        ) : <p className="nw-hint">没有记录（较早的作业）。</p>}
      </section>
    </>
  )
}

function RunRows({ runs, onOpen, runBy, showSummary }) {
  return (
    <ul className="nw-history">
      {runs.map(run => (
        <li key={run.executionId ?? run.runId}>
          <button type="button" onClick={() => onOpen(run.runId)}>
            <div className="nw-history-head">
              {run.ordinal ? <strong>第 {run.ordinal} 次</strong> : null}
              {run.executionId && runs.some(other => other !== run && other.runId === run.runId) ? <span className="nw-dim" title="这一轮里同一作业跑了几项任务，每项是一次执行">{plainLine(run.title)}</span> : null}
              <Badge tone={run.status === 'finished' ? 'success' : 'muted'}>{RUN_LABEL[run.status]}</Badge>
              {run.revision?.commit ? <span className="nw-mono nw-commit">{run.revision.branch ? `${run.revision.branch}@` : ''}{shortHash(run.revision.commit)}</span> : null}
              <InputChips inputs={run.inputs} />
              <span className="nw-dim"><Time value={run.endedAt} /></span>
            </div>
            {showSummary ? <div className="nw-history-summary">{plainLine(run.summary)}</div> : null}
            {run.scope ? <div className="nw-dim" title="这次执行只测了这些，其余沿用以前的结果">只测：{scopeText(run.scope)}</div> : null}
            {Object.keys(run.goals ?? {}).length ? (
              <div className="nw-history-goals">
                {Object.entries(run.goals).map(([name, result]) => <span key={name} title={resultTitle(name, result)}><i className={`nw-gdot nw-tone-${goalTone(result.status)}`} />{name}</span>)}
              </div>
            ) : null}
            <div className="nw-dim">
              {runBy(run)} · {run.counts.total} 项任务 · 已验收 {run.counts.accepted}
              {run.counts.failed + run.counts.blocked > 0 ? <span className="nw-bad"> · 失败/阻塞 {run.counts.failed + run.counts.blocked}</span> : null}
            </div>
          </button>
        </li>
      ))}
    </ul>
  )
}

const JOB_TABS = [['history', '历史'], ['definition', '定义'], ['runs', '执行记录']]

/** A job's page; an archived one reads the same, but is only taken back, not run. `held`: why it can't be archived now. */
function JobPage({ job, jobs, features, tab, setTab, onOpenRun, runBy, rerun, held, archive }) {
  return (
    <>
      <section className="nw-card nw-job-head">
        <div className="nw-card-head">
          <h3>{job.name}</h3>
          <span className="nw-version">定义 v{job.version}</span>
          {job.archivedAt ? <span className="nw-version" title="不再测：Router 用不了，作业表默认不显示"><Badge>已归档</Badge> <Time value={job.archivedAt} /></span> : null}
          <span className="nw-push nw-row">
            {job.archivedAt ? (
              <Button small busy={Boolean(archive.pending)} disabled={Boolean(archive.pending)} onClick={() => archive.run([job], false)}>取消归档</Button>
            ) : (
              <>
                <span title={held ?? '不再测了：作业表默认不显示，Router 也用不了；定义和历史都保留，随时可以取消归档'}>
                  <Button small busy={Boolean(archive.pending)} disabled={Boolean(held) || Boolean(archive.pending)} onClick={() => archive.run([job], true)}>归档</Button>
                </span>
                <RerunButton job={job} rerun={rerun} />
              </>
            )}
          </span>
        </div>
        <div className="nw-row nw-job-meta">
          <Conditions job={job} jobs={jobs} features={features} />
          {job.old ? <span className="nw-dim" title="迁移到团队目标以前的名称；迁移完就不再显示">原名 {job.old.name}</span> : null}
        </div>
      </section>
      <nav className="nw-tabs nw-subtabs" aria-label="作业视图">
        {JOB_TABS.map(([key, label]) => (
          <button key={key} type="button" className={tab === key ? 'nw-on' : ''} onClick={() => setTab(key)}>
            {label}{key === 'runs' ? ` ${job.runs.length}` : ''}
          </button>
        ))}
      </nav>
      {tab === 'history' ? <History job={job} onOpenRun={onOpenRun} /> : null}
      {tab === 'definition' ? <Definition job={job} jobs={jobs} features={features} /> : null}
      {tab === 'runs' ? (job.runs.length ? <RunRows runs={job.runs} onOpen={onOpenRun} runBy={runBy} /> : <Empty title="还没有执行记录" />) : null}
    </>
  )
}

function RunDetail({ runId, targetTaskId, openSession, sessionLabel, editBase }) {
  const [detail, setDetail] = React.useState(null)
  const [error, setError] = React.useState(null)
  React.useEffect(() => {
    let cancelled = false
    setError(null)
    request(`/run?runId=${encodeURIComponent(runId)}`).then(
      data => { if (!cancelled) setDetail(data) },
      cause => { if (!cancelled) { setError(cause.message); setDetail(null) } },
    )
    return () => { cancelled = true }
  }, [runId, editBase])
  return (
    <>
      {error ? <p className="nw-error-text">{error}</p> : null}
      {!detail && !error ? <p className="nw-hint">正在读取…</p> : null}
      {detail ? (
        <HistoricalRun.Provider value={detail.shared && detail.editBase ? detail : null}>
          <section className="nw-card">
            <div className="nw-card-head">
              <h3>计划</h3>
              <span className="nw-push nw-row">
                {detail.mine === false && detail.origin ? <span className="nw-dim">{detail.origin.user}（{detail.origin.host}）跑的</span> : null}
                {detail.mine !== false && detail.sessionId && openSession ? (
                  <button type="button" className="nw-link" onClick={() => openSession(detail.sessionId)}>打开所在会话：{sessionLabel(detail.sessionId)} ↗</button>
                ) : null}
              </span>
            </div>
            <EditableReport field="runSummary" label="整轮摘要" value={detail.summary}><Markdown text={detail.summary} /></EditableReport>
          </section>
          <RunView run={detail} targetTaskId={targetTaskId} services={null} parentSessionId={detail.mine === false ? null : detail.sessionId} />
        </HistoricalRun.Provider>
      ) : null}
    </>
  )
}

/** Stop a run from the shared page, as its panel's 停止 does: in-flight tasks are cancelled, its Worker and Router interrupted. */
function StopRun({ item, onError }) {
  const [stopping, setStopping] = React.useState(false)
  const busy = item.counts.running + item.counts.review
  return (
    <ConfirmButton
      small
      tone="danger"
      question={busy > 0 ? `取消 ${busy} 项进行中的任务？` : '停止这次执行？'}
      confirmLabel="停止"
      busy={stopping}
      onConfirm={async () => {
        setStopping(true)
        onError(null)
        try {
          await request('/action', { method: 'POST', body: { action: 'stop', sessionId: item.sessionId } })
        } catch (cause) {
          onError(`停止失败：${cause.message}`)
        } finally {
          setStopping(false)
        }
      }}
    >
      停止
    </ConfirmButton>
  )
}

function Running({ items, jobName, openSession, sessionLabel, onError }) {
  if (items.length === 0) return null
  return (
    <section className="nw-card nw-ov-running">
      <div className="nw-card-head"><h3>正在执行</h3><Badge tone="brand">{items.length}</Badge></div>
      <ul className="nw-ov-list">
        {items.map(item => (
          <li key={item.runId}>
            <span className="nw-spin" aria-hidden="true" />
            <span className="nw-ov-grow">
              <strong>{item.jobIds.length ? item.jobIds.map(jobName).join('、') : plainLine(item.summary)}</strong>
              <span className="nw-dim"> · 已验收 {item.counts.accepted}/{item.counts.total}{item.active.length ? ` · 执行中：${item.active.join('、')}` : ''} · 开始于 <Time value={item.startedAt} /></span>
            </span>
            {openSession ? <button type="button" className="nw-link" onClick={() => openSession(item.sessionId)}>{sessionLabel(item.sessionId)} ↗</button> : null}
            <StopRun item={item} onError={onError} />
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Session titles from DSH's own Session list, falling back to a short id. */
function useSessionLabel(sessions) {
  const list = sessions?.list ?? null
  const subscribe = React.useCallback(listener => (typeof list?.subscribe === 'function' ? list.subscribe(listener) : () => {}), [list])
  const read = React.useCallback(() => {
    try {
      return list?.getSnapshot?.() ?? null
    } catch {
      return null
    }
  }, [list])
  const snapshot = React.useSyncExternalStore(subscribe, read, read)
  return React.useCallback(id => {
    const title = snapshot?.byId?.[id]?.title
    return typeof title === 'string' && title.trim() ? title.trim() : `会话 ${String(id ?? '').slice(0, 8)}`
  }, [snapshot])
}

const SECTION_KEY = 'dsh-nightshift.section'
const SECTIONS = [['jobs', '作业表'], ['orders', '作业单'], ['timeline', 'PR 时间线'], ['nightly', '夜航'], ['servers', '服务器'], ['knowledge', '知识库']]

/** Which section of the 夜班 page is open, kept in the browser. */
function useSection() {
  const [section, setSection] = React.useState(() => {
    try {
      const kept = window.localStorage.getItem(SECTION_KEY)
      return SECTIONS.some(([id]) => id === kept) ? kept : 'jobs'
    } catch {
      return 'jobs'
    }
  })
  const pick = next => {
    setSection(next)
    try {
      window.localStorage.setItem(SECTION_KEY, next)
    } catch {
      /* private mode */
    }
  }
  return [section, pick]
}

export function NightshiftOverview(props) {
  const [section, setSection] = useSection()
  const { data, error } = useOverview()
  // Where the page is: the table, a job (with its tab), 其他, and optionally one run on top.
  const [place, setPlace] = React.useState({ jobId: null, tab: 'history', runId: null })
  const sessionLabel = useSessionLabel(props.sessions)
  const runBy = run => (ranHere(run.origin, data?.me) ? sessionLabel(run.sessionId) : `${run.origin.user}（${run.origin.host}）`)
  const openSession = typeof props.openSession === 'function' ? props.openSession : null
  const rerun = usePersonalOrders(data?.connectionId, setSection)
  const [jobError, setJobError] = React.useState(null)
  // 补充作业: a new Router Session goes through the combinations without a job; the page opens it.
  const [filling, setFilling] = React.useState(false)
  const fill = {
    pending: filling,
    run: async () => {
      setFilling(true)
      setJobError(null)
      try {
        const { sessionId } = await request('/fill-jobs', { method: 'POST', body: {} })
        openSession?.(sessionId)
      } catch (cause) {
        setJobError(`补充作业失败：${cause.message}`)
      } finally {
        setFilling(false)
      }
    },
  }
  const [undoing, setUndoing] = React.useState(null)
  const undo = {
    pending: undoing,
    run: async id => {
      setUndoing(id)
      setJobError(null)
      try {
        await request('/declined', { method: 'POST', body: { id } })
      } catch (cause) {
        setJobError(`撤销失败：${cause.message}`)
      } finally {
        setUndoing(null)
      }
    },
  }
  // 归档 / 取消归档: jobs out of the table and the Routers' reach, or back; true when done. `pending`: which.
  const [archiving, setArchiving] = React.useState(null)
  const archive = {
    pending: archiving,
    run: async (list, archived) => {
      setArchiving(archived ? 'archive' : 'unarchive')
      setJobError(null)
      try {
        await request('/job', { method: 'POST', body: { action: archived ? 'archive' : 'unarchive', jobs: list.map(item => item.id) } })
        return true
      } catch (cause) {
        setJobError(`${archived ? '归档' : '取消归档'}失败：${cause.message}`)
        return false
      } finally {
        setArchiving(null)
      }
    },
  }

  const jobs = data?.jobs ?? []
  const archived = data?.archived ?? []
  const job = place.jobId && place.jobId !== OTHER ? [...jobs, ...archived].find(item => item.id === place.jobId) ?? null : null
  const jobName = id => [...jobs, ...archived].find(item => item.id === id)?.name ?? id
  const go = next => setPlace(current => ({ ...current, runId: null, targetTaskId: null, ...next }))

  const openReference = (kind, id, targetTaskId) => {
    go(kind === 'job' ? { jobId: id, tab: 'history' } : { jobId: null, runId: id, targetTaskId })
    setSection('jobs')
  }
  React.useEffect(() => props.listenReferences?.(openReference), [props.listenReferences])

  const crumbs = [{ label: SECTIONS.find(([id]) => id === section)[1], onClick: section === 'jobs' && (place.jobId || place.runId) ? () => go({ jobId: null }) : null }]
  if (section === 'jobs' && place.jobId === OTHER) crumbs.push({ label: '其他', onClick: place.runId ? () => go({}) : null })
  if (section === 'jobs' && job) crumbs.push({ label: job.name, onClick: place.runId ? () => go({}) : null })
  if (section === 'jobs' && place.runId) crumbs.push({ label: '一次执行', onClick: null })

  let main
  if (error || data?.connected === false) main = <Empty title={error || '尚未连接团队服务'}><Button small onClick={() => setSection('knowledge')}>打开知识库，配置团队连接</Button></Empty>
  else if (!data) main = <p className="nw-hint">正在读取…</p>
  else if (place.runId) main = <RunDetail key={place.runId} editBase={data.editBase} runId={place.runId} targetTaskId={place.targetTaskId} openSession={openSession} sessionLabel={sessionLabel} />
  else if (place.jobId && place.jobId !== OTHER && !job) main = <Empty title="未找到引用的作业">{place.jobId} · <button type="button" className="nw-link" onClick={() => go({ jobId: null })}>返回作业表</button></Empty>
  else if (place.jobId === OTHER) {
    main = data.other.length
      ? <RunRows runs={data.other} onOpen={runId => setPlace(current => ({ ...current, runId }))} runBy={runBy} showSummary />
      : <Empty title="「其他」里没有执行记录" />
  } else if (job) {
    main = <JobPage job={job} jobs={jobs} features={data.features ?? []} tab={place.tab} setTab={tab => go({ tab })} onOpenRun={runId => setPlace(current => ({ ...current, runId }))} runBy={runBy} rerun={rerun} held={data.held?.[job.id] ?? null} archive={archive} />
  } else if (jobs.length === 0 && archived.length === 0 && data.other.length === 0) {
    main = <Empty title="还没有作业"><button type="button" className="nw-btn" onClick={() => rerun.ask([])}>＋ 作业单</button>在任意会话里输入 <code>/nightshift</code> 交给 Router。会反复跑的工作，Router 会和你商定成一个作业（服务、条件、目标），每次的结果按 commit 记在这里。</Empty>
  } else {
    main = <JobTable jobs={jobs} archived={archived} held={data.held ?? {}} features={data.features ?? []} running={data.running} other={data.other} onOpenJob={jobId => go({ jobId, tab: 'history' })} onOpenRun={run => go({ jobId: null, runId: run.runId, targetTaskId: run.taskId })} onOpenOther={() => go({ jobId: OTHER })} rerun={rerun} gaps={data.gaps ?? 0} broken={data.broken ?? 0} fill={fill} archive={archive} />
  }

  return (
    <div className="nw nw-ov">
      <style>{CSS}</style>
      <header className="nw-header">
        <strong>夜班</strong>
        <nav className="nw-crumbs" aria-label="位置">
          {crumbs.map((crumb, index) => (
            <React.Fragment key={index}>
              {index > 0 ? <span className="nw-dim">›</span> : null}
              {crumb.onClick ? <button type="button" className="nw-link" onClick={crumb.onClick}>{crumb.label}</button> : <span>{crumb.label}</span>}
            </React.Fragment>
          ))}
        </nav>
        <ReleaseStatus openSession={openSession} sessionLabel={sessionLabel} />
      </header>
      <div className="nw-ov-body">
      <nav className="nw-ov-side" aria-label="夜班">
        {SECTIONS.map(([id, label]) => (
          <button key={id} type="button" className={section === id ? 'nw-on' : ''} aria-current={section === id ? 'page' : undefined} onClick={() => {
            // Clicking 作业表 while on it goes back to the table.
            if (id === 'jobs' && section === 'jobs') go({ jobId: null })
            rerun.cancelChoice()
            setSection(id)
          }}>{label}</button>
        ))}
      </nav>
      {section === 'orders' ? (
        <div className="nw-scroll">{error || !data?.connected ? main : <PersonalOrders key={data.connectionId} orders={rerun} data={data} openSession={openSession} navigate={setSection} />}</div>
      ) : section === 'timeline' ? (
        <div className="nw-scroll">{error || !data?.connected ? main : (
          <PrTimeline key={data.connectionId} connectionId={data.connectionId} jobs={jobs} onOpenRun={id => openReference('run', id)} />
        )}</div>
      ) : section === 'servers' ? (
        <div className="nw-scroll"><ServerPage onConnect={() => setSection('knowledge')} onReference={openReference} openSession={openSession} /></div>
      ) : section === 'knowledge' ? <div className="nw-scroll"><KnowledgeBase full openSession={openSession} onReference={openReference} /></div> : section === 'nightly' ? (
        <div className="nw-scroll"><NightlyPage onAddNight={rerun.addNight} openSession={openSession} sessionLabel={sessionLabel} /></div>
      ) : (
      <div className="nw-scroll">
        {jobError ? (
          <div className="nw-alert nw-alert-error" role="alert"><span>{jobError}</span><button type="button" className="nw-x" onClick={() => setJobError(null)} aria-label="关闭">×</button></div>
        ) : null}
        {data?.connected && !error && !place.jobId && !place.runId ? <ServerStrip onOpen={() => setSection('servers')} /> : null}
        {data ? <Running items={data.running} jobName={jobName} openSession={openSession} sessionLabel={sessionLabel} onError={setJobError} /> : null}
        <LedgerEditor data={data}>{main}</LedgerEditor>
        {data && !place.jobId && !place.runId ? <DeclinedList declined={data.declined ?? []} features={data.features ?? []} undo={undo} /> : null}
      </div>
      )}
      </div>
    </div>
  )
}

/** The left Sidebar row's glyph: the panel icon's crescent. */
export function NightshiftGlyph({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M10.2 2.2a5.6 5.6 0 1 0 4 9.6A6.2 6.2 0 0 1 10.2 2.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  )
}
