import React from 'react'

import { RUN_LABEL, taskTone } from './labels.js'
import { TaskList } from './TaskCard.jsx'
import { Badge, Clamp, Disclosure, Empty, Field, Markdown, Time, plainLine, previewLine } from './ui.jsx'

function PlanCard({ plan, openOverview }) {
  return (
    <section className="nw-card">
      <div className="nw-card-head">
        <h3>计划 v{plan.version}</h3>
        <Badge tone={plan.status === 'draft' ? 'warn' : 'brand'}>{plan.status === 'draft' ? '待确认' : '已确认'}</Badge>
        <span className="nw-dim"><Time value={plan.confirmedAt ?? plan.createdAt} /></span>
      </div>
      <Markdown text={plan.summary} />
      <Disclosure summary="完整需求">
        <Clamp text={plan.requirement} lines={12} />
      </Disclosure>
      {plan.templates.length ? (
        <div className="nw-dim">参考模板：{plan.templates.map(item => item.name).join('、')}</div>
      ) : null}
      <JobLine job={plan.job} openOverview={openOverview} />
    </section>
  )
}

/**
 * Which job the plan is filed under, as the plan saw it: service, conditions,
 * goals. Confirming the plan confirms running this definition; its history is
 * on the shared page.
 */
function JobLine({ job, openOverview }) {
  if (!job) return <div className="nw-dim">未归入作业（记在「其他」）</div>
  return (
    <div className="nw-jobline">
      <div className="nw-jobline-head">
        <span className="nw-dim">作业</span>
        <strong>{job.name}</strong>
        {job.version ? <span className="nw-version">v{job.version}</span> : null}
        {openOverview ? <button type="button" className="nw-link nw-push" onClick={openOverview}>历史 ↗</button> : null}
      </div>
      {job.service || job.conditions?.length ? (
        <div className="nw-jobline-conds">
          {job.service ? <span>{job.service}</span> : null}
          {(job.conditions ?? []).map(item => <span key={item.name} className="nw-cond"><span className="nw-dim">{item.name}</span> {item.value}</span>)}
        </div>
      ) : null}
      {job.goals?.length ? <div className="nw-dim">目标：{job.goals.map(goal => goal.name).join('、')}</div> : null}
    </div>
  )
}

const LEGEND = [
  ['accepted', '已验收', 'success'],
  ['review', '待验收', 'warn'],
  ['running', '执行中', 'brand'],
  ['pending', '未开始', 'muted'],
  ['skipped', '跳过', 'muted'],
  ['cancelled', '取消', 'muted'],
]

function RunSummary({ run, openOverview }) {
  const { counts } = run
  const bad = counts.failed + counts.blocked
  return (
    <section className="nw-card">
      <div className="nw-card-head">
        <h3>{run.ordinal ? `作业第 ${run.ordinal} 次` : `第 ${run.number} 轮`}</h3>
        <Badge tone={run.status === 'running' ? 'brand' : run.status === 'finished' ? 'success' : 'muted'}>{RUN_LABEL[run.status]}</Badge>
        <span className="nw-dim">
          <Time value={run.startedAt} />
          {run.endedAt ? <> – <Time value={run.endedAt} /></> : null}
        </span>
      </div>
      <div className="nw-segbar" role="img" aria-label={`共 ${counts.total} 项，已验收 ${counts.accepted} 项`}>
        {run.tasks.map(task => <span key={task.id} className={`nw-tone-${taskTone(task)}`} title={task.title} />)}
      </div>
      <div className="nw-legend">
        {LEGEND.filter(([key]) => counts[key] > 0).map(([key, label, tone]) => (
          <span key={key}><i className={`nw-tone-${tone}`} />{label} {counts[key]}</span>
        ))}
        {bad > 0 ? <span className="nw-legend-bad"><i className="nw-tone-error" />失败/阻塞 {bad}</span> : null}
      </div>
      {run.plan.job || openOverview ? <JobLine job={run.plan.job} openOverview={openOverview} /> : null}
    </section>
  )
}

function Attention({ run }) {
  const items = run.tasks.filter(task => (task.outcome === 'failed' || task.outcome === 'blocked') && task.status !== 'accepted')
  if (items.length === 0) return null
  return (
    <section className="nw-attention" aria-label="需要关注">
      {items.map(task => (
        <div key={task.id}><strong>{task.title}</strong>：{plainLine(task.results.at(-1).summary)}</div>
      ))}
    </section>
  )
}

/** The run's final report, folded by default to its first line; the heading or that line unfolds it. */
function FinalReport({ text }) {
  const [folded, setFolded] = React.useState(true)
  return (
    <section className="nw-card nw-final">
      <button type="button" className="nw-card-head nw-fold" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
        <h3><span aria-hidden="true">{folded ? '▸' : '▾'}</span> 最终报告</h3>
      </button>
      {folded
        ? <button type="button" className="nw-fold nw-final-preview" title="展开最终报告" onClick={() => setFolded(false)}>{previewLine(text)}</button>
        : <Markdown text={text} />}
    </section>
  )
}

export function RunView({ run, services, parentSessionId, baseline = null, openOverview = null }) {
  return (
    <>
      <RunSummary run={run} openOverview={openOverview} />
      {run.finalReport ? <FinalReport text={run.finalReport} /> : null}
      {run.status === 'stopped' ? <p className="nw-hint">本轮已被停止，未完成的任务已取消。可以重新开始一轮。</p> : null}
      <Attention run={run} />
      <div className="nw-section-label">任务（{run.tasks.length}）</div>
      <TaskList tasks={run.tasks} job={run.plan.job} services={services} parentSessionId={parentSessionId} baseline={baseline} />
    </>
  )
}

export function CurrentTab({ view, services }) {
  const openOverview = services?.openOverview ?? null
  const { stage, plan, run } = view
  if (stage === 'discuss') {
    return <Empty title="还没有计划">在左侧对话里向 Router 描述需求。Router 保存计划后会显示在这里，等你确认。</Empty>
  }
  if (run && stage !== 'review') return <RunView run={run} services={services} parentSessionId={view.sessionId} baseline={view.baseline} openOverview={openOverview} />
  return (
    <>
      <PlanCard plan={plan} openOverview={openOverview} />
      <div className="nw-section-label">任务（{plan.tasks.length}）</div>
      <TaskList tasks={plan.tasks} job={plan.job} services={services} baseline={view.baseline} />
    </>
  )
}

export function HistoryTab({ view, services, load }) {
  const [selected, setSelected] = React.useState(null)
  const [detail, setDetail] = React.useState(null)
  const [error, setError] = React.useState(null)

  React.useEffect(() => {
    setSelected(null)
    setDetail(null)
  }, [view.sessionId])

  React.useEffect(() => {
    if (!selected) return undefined
    let cancelled = false
    setDetail(null)
    setError(null)
    load(selected).then(data => { if (!cancelled) setDetail(data) }, cause => { if (!cancelled) setError(cause.message) })
    return () => { cancelled = true }
  }, [selected, load])

  if (selected) {
    return (
      <>
        <button type="button" className="nw-link nw-back" onClick={() => setSelected(null)}>‹ 返回历史列表</button>
        {error ? <p className="nw-error-text">{error}</p> : null}
        {!detail && !error ? <p className="nw-hint">正在读取…</p> : null}
        {detail ? (
          <>
            <Field label={`计划 v${detail.plan.version}`}><Markdown text={detail.plan.summary} /></Field>
            <RunView run={detail} services={services} parentSessionId={view.sessionId} />
          </>
        ) : null}
      </>
    )
  }
  const overview = services?.openOverview ? (
    <p className="nw-hint">这里只列这个会话跑过的轮次。所有会话的执行和同一作业的历次对比，在左侧栏的「夜班」页面：<button type="button" className="nw-link" onClick={services.openOverview}>打开 ↗</button></p>
  ) : null
  if (view.history.length === 0) return <>{overview}<Empty title="暂无历史">这个会话的每一轮执行结束（完成或停止）后会记录在这里。</Empty></>
  return (
    <>
    {overview}
    <ul className="nw-history">
      {view.history.map(item => (
        <li key={item.runId}>
          <button type="button" onClick={() => setSelected(item.runId)}>
            <div className="nw-history-head">
              <strong>{item.ordinal ? `作业第 ${item.ordinal} 次` : `第 ${item.number} 轮`}</strong>
              <Badge tone={item.status === 'finished' ? 'success' : 'muted'}>{RUN_LABEL[item.status]}</Badge>
              <span className="nw-dim"><Time value={item.endedAt} /></span>
            </div>
            <div className="nw-history-summary">{plainLine(item.summary)}</div>
            <div className="nw-dim">
              计划 v{item.planVersion} · {item.counts.total} 项任务 · 已验收 {item.counts.accepted}
              {item.counts.failed + item.counts.blocked > 0 ? <span className="nw-bad"> · 失败/阻塞 {item.counts.failed + item.counts.blocked}</span> : null}
            </div>
          </button>
        </li>
      ))}
    </ul>
    </>
  )
}
