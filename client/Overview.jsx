import React from 'react'

import CSS from './style.css'
import { request } from './api.js'
import { RunView } from './Current.jsx'
import { RESULT_LABEL, RUN_LABEL } from './labels.js'
import { Badge, Empty, Field, Markdown, Time, plainLine } from './ui.jsx'

/**
 * The shared page in the main column, opened from the left Sidebar: every job
 * with its runs from any Session, the work filed under 其他, and what is
 * running right now. Read-only; it links back to the Session that ran a run.
 */

const ROOT = '/api/nightshift'
const OTHER = '__other__'
const COLUMNS = 6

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

function span(ms) {
  if (ms == null) return ''
  const value = ms / 60_000
  return value < 10 ? `${Math.max(0.1, Math.round(value * 10) / 10)} 分` : `${Math.round(value)} 分`
}

const CELL = {
  done: ['完成', 'success'],
  failed: ['失败', 'error'],
  blocked: ['阻塞', 'error'],
  skipped: ['跳过', 'muted'],
  pending: ['未做', 'muted'],
  running: ['中断', 'muted'],
}

/** One task or step in one run: what came of it and how long it took. */
function cellOf(item, isTask) {
  if (!item) return { label: '—', tone: 'none' }
  if (isTask) {
    if (item.outcome) return { label: RESULT_LABEL[item.outcome], tone: item.outcome === 'done' ? 'success' : 'error', ms: item.ms }
    return { label: { skipped: '跳过', cancelled: '取消' }[item.status] ?? '未做', tone: 'muted' }
  }
  const [label, tone] = CELL[item.status] ?? ['—', 'none']
  return { label, tone, ms: item.ms }
}

/**
 * Rows are the tasks and steps of the job's runs, aligned by id; columns are
 * the latest runs, newest on the left. A cell that differs from the run to its
 * right is marked, so a change between consecutive runs stands out.
 */
function Compare({ runs, onOpen }) {
  const shown = runs.slice(0, COLUMNS)
  const rows = []
  const seen = new Set()
  for (const run of shown) {
    for (const task of run.tasks ?? []) {
      if (!seen.has(task.id)) {
        seen.add(task.id)
        rows.push({ key: task.id, taskId: task.id, stepId: null, title: task.title })
      }
      for (const step of task.steps) {
        const key = `${task.id}/${step.id}`
        if (seen.has(key)) continue
        seen.add(key)
        rows.push({ key, taskId: task.id, stepId: step.id, title: step.title })
      }
    }
  }
  // Keep each task's steps under it even when a later run added them.
  rows.sort((a, b) => {
    const order = id => rows.findIndex(row => row.taskId === id && row.stepId === null)
    return order(a.taskId) - order(b.taskId) || (a.stepId === null ? -1 : b.stepId === null ? 1 : 0)
  })
  const lookup = (run, row) => {
    const task = run.tasks?.find(item => item.id === row.taskId)
    if (!task) return null
    return row.stepId === null ? task : task.steps.find(item => item.id === row.stepId) ?? null
  }
  if (rows.length === 0) return null
  return (
    <div className="nw-compare-wrap">
      <table className="nw-compare">
        <thead>
          <tr>
            <th />
            {shown.map(run => (
              <th key={run.runId}>
                <button type="button" className="nw-link" onClick={() => onOpen(run.runId)} title="查看这一次的完整记录">
                  第 {run.ordinal ?? run.number} 次
                </button>
                <div className="nw-dim"><Time value={run.endedAt} /></div>
                {run.status === 'stopped' ? <div className="nw-dim">已停止</div> : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.key} className={row.stepId === null ? 'nw-compare-task' : ''}>
              <th scope="row" title={row.title}>{row.title}</th>
              {shown.map((run, index) => {
                const cell = cellOf(lookup(run, row), row.stepId === null)
                // Compared like the Router's baseline: with the nearest older finished run; a stopped run is never marked.
                const base = run.status === 'finished' ? runs.slice(index + 1).find(item => item.status === 'finished') : null
                const older = base ? cellOf(lookup(base, row), row.stepId === null) : null
                const changed = older && older.tone !== 'none' && cell.tone !== 'none' && older.label !== cell.label
                return (
                  <td key={run.runId} className={`nw-cell nw-cell-${cell.tone}${changed ? ' nw-cell-changed' : ''}`} title={changed ? `上一次完成的执行（第 ${base.ordinal ?? base.number} 次）：${older.label}` : undefined}>
                    <span>{cell.label}</span>
                    {cell.ms != null ? <span className="nw-dim">{span(cell.ms)}</span> : null}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
              <span className="nw-dim"><Time value={run.endedAt} /></span>
            </div>
            {showSummary ? <div className="nw-history-summary">{plainLine(run.summary)}</div> : null}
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

function RunDetail({ runId, onBack, openSession, sessionLabel }) {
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
      <div className="nw-row nw-ov-bar">
        <button type="button" className="nw-link" onClick={onBack}>‹ 返回</button>
        {detail?.sessionId && openSession ? (
          <button type="button" className="nw-link" onClick={() => openSession(detail.sessionId)}>打开所在会话：{sessionLabel(detail.sessionId)} ↗</button>
        ) : null}
      </div>
      {error ? <p className="nw-error-text">{error}</p> : null}
      {!detail && !error ? <p className="nw-hint">正在读取…</p> : null}
      {detail ? (
        <>
          <Field label={`计划 v${detail.plan.version}`}><Markdown text={detail.plan.summary} /></Field>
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
              <strong>{item.jobId ? jobName(item.jobId) : plainLine(item.summary)}</strong>
              <span className="nw-dim"> · 已验收 {item.counts.accepted}/{item.counts.total}{item.active.length ? ` · 执行中：${item.active.join('、')}` : ''} · 开始于 <Time value={item.startedAt} /></span>
            </span>
            {openSession ? <button type="button" className="nw-link" onClick={() => openSession(item.sessionId)}>{sessionLabel(item.sessionId)} ↗</button> : null}
          </li>
        ))}
      </ul>
    </section>
  )
}

function JobPage({ job, runs, onOpen, sessionLabel }) {
  const finished = runs.filter(run => run.status === 'finished')
  return (
    <>
      <section className="nw-card">
        <div className="nw-card-head">
          <h3>{job ? job.name : '其他'}</h3>
          <span className="nw-dim">{runs.length} 次执行</span>
        </div>
        {job?.description ? <p className="nw-hint">{job.description}</p> : null}
        {!job ? <p className="nw-hint">没有归入作业的执行：临时的零散工作，或者作业出现之前的旧记录。Router 可以把其中的某几次归入作业。</p> : null}
      </section>
      {job && runs.length > 0 ? (
        <>
          <div className="nw-section-label">历次对比（左边最新；和上一次完成的执行不同的格子带标记{finished.length < runs.length ? '，已停止的执行不参与比较' : ''}）</div>
          <Compare runs={runs} onOpen={onOpen} />
        </>
      ) : null}
      <div className="nw-section-label">执行记录</div>
      {runs.length > 0 ? <RunRows runs={runs} onOpen={onOpen} sessionLabel={sessionLabel} showSummary={!job} /> : <Empty title="还没有执行记录" />}
    </>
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
  const [selected, setSelected] = React.useState(null)
  const [runId, setRunId] = React.useState(null)
  const sessionLabel = useSessionLabel(props.sessions)
  const openSession = typeof props.openSession === 'function' ? props.openSession : null

  const jobs = data?.jobs ?? []
  const current = selected ?? jobs[0]?.id ?? (data?.other.length ? OTHER : null)
  const job = jobs.find(item => item.id === current) ?? null
  const runs = current === OTHER ? data?.other ?? [] : job?.runs ?? []
  const jobName = id => jobs.find(item => item.id === id)?.name ?? id
  const pick = id => {
    setSelected(id)
    setRunId(null)
  }

  let main
  if (!data) main = error ? <p className="nw-error-text">{error}</p> : <p className="nw-hint">正在读取…</p>
  else if (runId) main = <RunDetail runId={runId} onBack={() => setRunId(null)} openSession={openSession} sessionLabel={sessionLabel} />
  else if (!current) main = <Empty title="还没有执行记录">在任意会话里输入 <code>/nightshift</code> 交给 Router。会反复跑的工作，Router 会归入一个作业，历次执行在这里对比。</Empty>
  else main = <JobPage job={current === OTHER ? null : job} runs={runs} onOpen={setRunId} sessionLabel={sessionLabel} />

  return (
    <div className="nw nw-ov">
      <style>{CSS}</style>
      <header className="nw-header">
        <strong>夜班</strong>
        <span className="nw-dim">所有会话的作业与执行记录</span>
      </header>
      <div className="nw-ov-body">
        <nav className="nw-ov-jobs" aria-label="作业">
          {jobs.map(item => {
            const latest = item.runs[0]
            const bad = latest && latest.counts.failed + latest.counts.blocked > 0
            return (
              <button key={item.id} type="button" className={item.id === current ? 'nw-on' : ''} onClick={() => pick(item.id)}>
                <span className="nw-ov-job-name">{item.name}</span>
                <span className="nw-dim">
                  {latest ? <>{bad ? <span className="nw-bad">有失败</span> : RUN_LABEL[latest.status]} · <Time value={latest.endedAt} /></> : '还没跑过'}
                  {item.runs.length ? ` · ${item.runs.length} 次` : ''}
                </span>
              </button>
            )
          })}
          {data?.other.length ? (
            <button type="button" className={current === OTHER ? 'nw-on' : ''} onClick={() => pick(OTHER)}>
              <span className="nw-ov-job-name">其他</span>
              <span className="nw-dim">{data.other.length} 次，未归入作业</span>
            </button>
          ) : null}
        </nav>
        <div className="nw-scroll">
          {data ? <Running items={data.running} jobName={jobName} openSession={openSession} sessionLabel={sessionLabel} /> : null}
          {main}
        </div>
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
