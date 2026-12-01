import React from 'react'

import CSS from './style.css'
import { request } from './api.js'
import { RunView } from './Current.jsx'
import { GOAL_LABEL, RUN_LABEL, goalTone } from './labels.js'
import { Badge, Empty, Markdown, Time, plainLine } from './ui.jsx'

/**
 * The shared 作业 page in the main column, opened from the left Sidebar.
 *
 * - 作业表: every job, grouped by service; columns are the group's conditions
 *   and goals, cells the latest accepted result of each goal.
 * - A job: its history laid out by commit (rows are goals, columns are the
 *   commits its runs ran on), its definition, and its runs.
 * - 其他: runs filed under no job.
 *
 * The page shows what the ledger holds and judges nothing: a cell is marked
 * when its verdict differs from the commit before, and numbers show their
 * change, but whether that is a regression is the Router's call. The one
 * action is 重新执行, which hands the job to a new Router Session.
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

/** Each goal's latest accepted result over a job's runs (newest first). */
function latestGoals(runs) {
  const latest = {}
  for (const run of runs) {
    for (const [name, result] of Object.entries(run.goals ?? {})) {
      latest[name] ??= { ...result, runId: run.runId, endedAt: run.endedAt }
    }
  }
  return latest
}

/**
 * A job's runs as history columns, one per commit, newest first. Runs without
 * a recorded commit each get their own column. A column's goal results are its
 * newest run's, falling back to older runs of the same commit.
 */
function historyColumns(runs) {
  const columns = new Map()
  for (const run of runs) {
    if (Object.keys(run.goals ?? {}).length === 0) continue
    const commit = run.revision?.commit ?? null
    const key = commit ? `c:${commit}` : `r:${run.runId}`
    let column = columns.get(key)
    if (!column) {
      column = { key, commit, branch: run.revision?.branch ?? '', at: run.revision?.committedAt ?? run.endedAt, runs: [], goals: {} }
      columns.set(key, column)
    }
    column.runs.push(run)
    for (const [name, result] of Object.entries(run.goals)) column.goals[name] ??= { ...result, runId: run.runId, endedAt: run.endedAt }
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

function Conditions({ conditions }) {
  if (!conditions.length) return null
  return (
    <span className="nw-conds">
      {conditions.map(item => <span key={item.name} className="nw-cond"><span className="nw-dim">{item.name}</span> {item.value}</span>)}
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
  const busy = rerun.pending === job.id
  return (
    <button type="button" className="nw-btn" disabled={Boolean(rerun.pending)} onClick={() => rerun.start(job)} title="新开一个会话，让 Router 按这个作业出计划；你在那个会话里确认后才执行">
      {busy ? <span className="nw-spin" aria-hidden="true" /> : null}
      重新执行
    </button>
  )
}

/** 重新执行: the Host opens a new Router Session for the job, the page switches to it. */
function useRerun(openSession) {
  const [pending, setPending] = React.useState(null)
  const [error, setError] = React.useState(null)
  const start = React.useCallback(async job => {
    setPending(job.id)
    setError(null)
    try {
      const { sessionId } = await request('/rerun', { method: 'POST', body: { job: job.name } })
      openSession?.(sessionId)
    } catch (cause) {
      setError(`重新执行「${job.name}」失败：${cause.message}`)
    } finally {
      setPending(null)
    }
  }, [openSession])
  return { pending, error, start, clear: () => setError(null) }
}

// ------------------------------------------------------------ 作业表

function JobTable({ jobs, running, other, onOpenJob, onOpenOther, rerun }) {
  const groups = new Map()
  for (const job of jobs) {
    const key = job.service || '（未写服务）'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(job)
  }
  const runningJobs = new Set(running.flatMap(item => item.jobIds))
  return (
    <>
      {[...groups.entries()].map(([service, members]) => {
        const conditions = [...new Set(members.flatMap(job => job.conditions.map(item => item.name)))]
        const goals = [...new Set(members.flatMap(job => job.goals.map(goal => goal.name)))]
        return (
          <section key={service} className="nw-card nw-jt-group">
            <div className="nw-card-head"><h3>{service}</h3><span className="nw-dim">{members.length} 个作业</span></div>
            <div className="nw-table-wrap">
              <table className="nw-jt">
                <thead>
                  <tr>
                    <th rowSpan={2} className="nw-jt-name">作业</th>
                    {conditions.length ? <th colSpan={conditions.length} className="nw-jt-sec">条件</th> : null}
                    {goals.length ? <th colSpan={goals.length} className="nw-jt-sec nw-jt-goals">目标（最近一次验收的结果）</th> : null}
                    <th rowSpan={2}>最近执行</th>
                    <th rowSpan={2} />
                  </tr>
                  <tr>
                    {conditions.map(name => <th key={`c-${name}`}>{name}</th>)}
                    {goals.map((name, index) => <th key={`g-${name}`} className={index === 0 ? 'nw-jt-goals' : ''}>{name}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {members.map(job => {
                    const latest = latestGoals(job.runs)
                    const last = job.runs[0]
                    return (
                      <tr key={job.id}>
                        <th scope="row" className="nw-jt-name">
                          <div className="nw-jt-name-in">
                            <button type="button" className="nw-link nw-jt-open" onClick={() => onOpenJob(job.id)} title="查看历史、定义和执行记录">{job.name}</button>
                            {runningJobs.has(job.id) ? <Badge tone="brand">执行中</Badge> : null}
                          </div>
                        </th>
                        {conditions.map(name => <td key={`c-${name}`} className="nw-jt-cond">{job.conditions.find(item => item.name === name)?.value ?? ''}</td>)}
                        {goals.map((name, index) => {
                          const own = job.goals.some(goal => goal.name === name)
                          return (
                            <td key={`g-${name}`} className={`${index === 0 ? 'nw-jt-goals' : ''}${own ? '' : ' nw-jt-na'}`} title={own ? resultTitle(name, latest[name]) : '这个作业没有这个目标'}>
                              {own ? <GoalValue result={latest[name]} /> : null}
                            </td>
                          )
                        })}
                        <td className="nw-jt-last">
                          {last ? <><Time value={last.endedAt} />{last.status === 'stopped' ? <span className="nw-dim"> · 已停止</span> : null}</> : <span className="nw-dim">还没跑过</span>}
                          {last?.revision?.commit ? <div className="nw-dim nw-mono">{shortHash(last.revision.commit)}</div> : null}
                        </td>
                        <td className="nw-jt-act"><RerunButton job={job} rerun={rerun} /></td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )
      })}
      {other.length ? (
        <button type="button" className="nw-ov-other" onClick={onOpenOther}>
          <strong>其他</strong>
          <span className="nw-dim">{other.length} 次没有归入作业的执行（临时的零散工作，或作业出现之前的旧记录）›</span>
        </button>
      ) : null}
    </>
  )
}

// ------------------------------------------------------------- a job

/**
 * The job's history by commit. Each cell is compared with the next older
 * commit: a changed verdict is marked, a changed number shows by how much.
 * Two column heads picked side by side show every goal's before and after.
 */
function History({ job, onOpenRun }) {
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
                  <button type="button" className="nw-col" onClick={() => toggle(column.key)} aria-pressed={picked.includes(column.key)} title={column.commit ? `${column.branch ? `${column.branch} · ` : ''}${column.commit}` : '这次执行没有记录 commit'}>
                    <span className="nw-mono">{column.commit ? shortHash(column.commit) : '无 commit'}</span>
                    {column.branch && column.branch !== job.conditions.find(item => /分支|branch/i.test(item.name))?.value ? <span className="nw-dim">{column.branch}</span> : null}
                    <span className="nw-dim"><Time value={column.at} /></span>
                    {column.runs.length > 1 ? <span className="nw-dim">跑了 {column.runs.length} 次</span> : null}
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
                      title={resultTitle(row.name, result)}
                    >
                      {result ? (
                        <button type="button" className="nw-hcell-btn" onClick={() => setFocus(on ? null : { key: column.key, name: row.name })}>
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
      {focused?.column && focused.row ? (
        <CellDetail name={focused.row.name} column={focused.column} onOpenRun={onOpenRun} onClose={() => setFocus(null)} />
      ) : null}
      {pickedColumns.length === 2 ? <Compare rows={rows} a={pickedColumns[0]} b={pickedColumns[1]} onOpenRun={onOpenRun} onClear={() => setPicked([])} /> : null}
      {pickedColumns.length === 1 ? <p className="nw-hint">再点一个 commit 的表头，并排对比两者。</p> : null}
    </>
  )
}

function columnLabel(column) {
  return column.commit ? shortHash(column.commit) : '无 commit'
}

function CellDetail({ name, column, onOpenRun, onClose }) {
  const result = column.goals[name]
  return (
    <section className="nw-card nw-cell-detail">
      <div className="nw-card-head">
        <h3>{name} · <span className="nw-mono">{columnLabel(column)}</span></h3>
        <Badge tone={goalTone(result.status)}>{GOAL_LABEL[result.status]}</Badge>
        <span className="nw-dim"><Time value={result.endedAt} /></span>
        <button type="button" className="nw-x" onClick={onClose} aria-label="关闭">×</button>
      </div>
      <div className="nw-cell-value">{result.value}{typeof result.number === 'number' ? <span className="nw-dim">（数值 {result.number}）</span> : null}</div>
      {result.note ? <Markdown text={result.note} /> : <p className="nw-hint">没有说明。</p>}
      <button type="button" className="nw-link" onClick={() => onOpenRun(result.runId)}>查看这一次执行 ›</button>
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

function Definition({ job }) {
  return (
    <>
      <section className="nw-card">
        <div className="nw-card-head"><h3>目标</h3><span className="nw-dim">{job.goals.length} 个</span></div>
        {job.goals.length ? (
          <ul className="nw-goal-list">
            {job.goals.map(goal => <li key={goal.name}><strong>{goal.name}</strong>{goal.note ? <span className="nw-dim">：{goal.note}</span> : null}</li>)}
          </ul>
        ) : <p className="nw-hint">还没有目标。Router 会在和你商定后加上。</p>}
      </section>
      <section className="nw-card">
        <div className="nw-card-head"><h3>作业文档</h3></div>
        {job.doc ? <Markdown text={job.doc} /> : <p className="nw-hint">空。</p>}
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

function RunRows({ runs, onOpen, sessionLabel, showSummary }) {
  return (
    <ul className="nw-history">
      {runs.map(run => (
        <li key={run.runId}>
          <button type="button" onClick={() => onOpen(run.runId)}>
            <div className="nw-history-head">
              <strong>{run.ordinal ? `第 ${run.ordinal} 次` : `第 ${run.number} 轮`}</strong>
              <Badge tone={run.status === 'finished' ? 'success' : 'muted'}>{RUN_LABEL[run.status]}</Badge>
              {run.revision?.commit ? <span className="nw-mono nw-commit">{run.revision.branch ? `${run.revision.branch}@` : ''}{shortHash(run.revision.commit)}</span> : null}
              <span className="nw-dim"><Time value={run.endedAt} /></span>
            </div>
            {showSummary ? <div className="nw-history-summary">{plainLine(run.summary)}</div> : null}
            {Object.keys(run.goals ?? {}).length ? (
              <div className="nw-history-goals">
                {Object.entries(run.goals).map(([name, result]) => <span key={name} title={resultTitle(name, result)}><i className={`nw-gdot nw-tone-${goalTone(result.status)}`} />{name}</span>)}
              </div>
            ) : null}
            <div className="nw-dim">
              {sessionLabel(run.sessionId)} · {run.counts.total} 项任务 · 已验收 {run.counts.accepted}
              {run.counts.failed + run.counts.blocked > 0 ? <span className="nw-bad"> · 失败/阻塞 {run.counts.failed + run.counts.blocked}</span> : null}
            </div>
          </button>
        </li>
      ))}
    </ul>
  )
}

const JOB_TABS = [['history', '历史'], ['definition', '定义'], ['runs', '执行记录']]

function JobPage({ job, tab, setTab, onOpenRun, sessionLabel, rerun }) {
  return (
    <>
      <section className="nw-card nw-job-head">
        <div className="nw-card-head">
          <h3>{job.name}</h3>
          <span className="nw-version">定义 v{job.version}</span>
          <span className="nw-push"><RerunButton job={job} rerun={rerun} /></span>
        </div>
        <div className="nw-row nw-job-meta">
          <span>{job.service || <span className="nw-dim">（未写服务）</span>}</span>
          <Conditions conditions={job.conditions} />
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
      {tab === 'definition' ? <Definition job={job} /> : null}
      {tab === 'runs' ? (job.runs.length ? <RunRows runs={job.runs} onOpen={onOpenRun} sessionLabel={sessionLabel} /> : <Empty title="还没有执行记录" />) : null}
    </>
  )
}

function RunDetail({ runId, openSession, sessionLabel }) {
  const [detail, setDetail] = React.useState(null)
  const [error, setError] = React.useState(null)
  React.useEffect(() => {
    let cancelled = false
    setDetail(null)
    setError(null)
    request(`/run?runId=${encodeURIComponent(runId)}`).then(
      data => { if (!cancelled) setDetail(data) },
      cause => { if (!cancelled) setError(cause.message) },
    )
    return () => { cancelled = true }
  }, [runId])
  return (
    <>
      {error ? <p className="nw-error-text">{error}</p> : null}
      {!detail && !error ? <p className="nw-hint">正在读取…</p> : null}
      {detail ? (
        <>
          <section className="nw-card">
            <div className="nw-card-head">
              <h3>计划 v{detail.plan.version}</h3>
              {detail.sessionId && openSession ? (
                <button type="button" className="nw-link nw-push" onClick={() => openSession(detail.sessionId)}>打开所在会话：{sessionLabel(detail.sessionId)} ↗</button>
              ) : null}
            </div>
            <Markdown text={detail.plan.summary} />
          </section>
          <RunView run={detail} services={null} parentSessionId={detail.sessionId} />
        </>
      ) : null}
    </>
  )
}

function Running({ items, jobName, openSession, sessionLabel }) {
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

export function NightshiftOverview(props) {
  const { data, error } = useOverview()
  // Where the page is: the table, a job (with its tab), 其他, and optionally one run on top.
  const [place, setPlace] = React.useState({ jobId: null, tab: 'history', runId: null })
  const sessionLabel = useSessionLabel(props.sessions)
  const openSession = typeof props.openSession === 'function' ? props.openSession : null
  const rerun = useRerun(openSession)

  const jobs = data?.jobs ?? []
  const job = place.jobId && place.jobId !== OTHER ? jobs.find(item => item.id === place.jobId) ?? null : null
  const jobName = id => jobs.find(item => item.id === id)?.name ?? id
  const go = next => setPlace(current => ({ ...current, runId: null, ...next }))

  const crumbs = [{ label: '作业表', onClick: place.jobId || place.runId ? () => go({ jobId: null }) : null }]
  if (place.jobId === OTHER) crumbs.push({ label: '其他', onClick: place.runId ? () => go({}) : null })
  if (job) crumbs.push({ label: job.name, onClick: place.runId ? () => go({}) : null })
  if (place.runId) crumbs.push({ label: '一次执行', onClick: null })

  let main
  if (!data) main = error ? <p className="nw-error-text">{error}</p> : <p className="nw-hint">正在读取…</p>
  else if (place.runId) main = <RunDetail runId={place.runId} openSession={openSession} sessionLabel={sessionLabel} />
  else if (place.jobId === OTHER) {
    main = data.other.length
      ? <RunRows runs={data.other} onOpen={runId => setPlace(current => ({ ...current, runId }))} sessionLabel={sessionLabel} showSummary />
      : <Empty title="「其他」里没有执行记录" />
  } else if (job) {
    main = <JobPage job={job} tab={place.tab} setTab={tab => go({ tab })} onOpenRun={runId => setPlace(current => ({ ...current, runId }))} sessionLabel={sessionLabel} rerun={rerun} />
  } else if (jobs.length === 0 && data.other.length === 0) {
    main = <Empty title="还没有作业">在任意会话里输入 <code>/nightshift</code> 交给 Router。会反复跑的工作，Router 会和你商定成一个作业（服务、条件、目标），每次的结果按 commit 记在这里。</Empty>
  } else {
    main = <JobTable jobs={jobs} running={data.running} other={data.other} onOpenJob={jobId => go({ jobId, tab: 'history' })} onOpenOther={() => go({ jobId: OTHER })} rerun={rerun} />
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
      </header>
      <div className="nw-scroll">
        {rerun.error ? (
          <div className="nw-alert nw-alert-error" role="alert"><span>{rerun.error}</span><button type="button" className="nw-x" onClick={rerun.clear} aria-label="关闭">×</button></div>
        ) : null}
        {data ? <Running items={data.running} jobName={jobName} openSession={openSession} sessionLabel={sessionLabel} /> : null}
        {main}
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
