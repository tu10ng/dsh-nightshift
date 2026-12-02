import React from 'react'

import { RUN_LABEL, taskTone } from './labels.js'
import { TaskList } from './TaskCard.jsx'
import { Badge, Clamp, Disclosure, Empty, Field, Markdown, Time, plainLine, previewLine } from './ui.jsx'

function PlanCard({ plan }) {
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
      {plan.kb?.length ? (
        <div className="nw-dim">参考知识库：{plan.kb.map(item => item.title).join('、')}</div>
      ) : null}
      {plan.status === 'draft' && plan.changes ? <PlanChanges changes={plan.changes} /> : null}
    </section>
  )
}

/** What this draft changed from the version before it, and why. */
function PlanChanges({ changes }) {
  const { added, changed, removed } = changes
  if (added.length + changed.length + removed.length === 0 && !changes.reason) return null
  return (
    <div className="nw-plan-changes">
      <span className="nw-dim">相对 v{changes.from}：</span>
      {[added.length ? `新增 ${added.length} 项` : '', changed.length ? `修改 ${changed.length} 项` : '', removed.length ? `删除「${removed.map(item => item.title).join('」「')}」` : ''].filter(Boolean).join('，') || '任务没变'}
      {changes.reason ? <span className="nw-dim"> · {changes.reason}</span> : null}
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

function RunSummary({ run }) {
  const { counts } = run
  const bad = counts.failed + counts.blocked
  return (
    <section className="nw-card">
      <div className="nw-card-head">
        <h3>第 {run.number} 轮</h3>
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

export function RunView({ run, services, parentSessionId, baselines = null, earlier = null }) {
  return (
    <>
      <RunSummary run={run} />
      {run.finalReport ? <FinalReport text={run.finalReport} /> : null}
      {run.status === 'stopped' ? <p className="nw-hint">本轮已被停止，未完成的任务已取消。可以重新开始一轮。</p> : null}
      <Attention run={run} />
      <div className="nw-section-label">任务（{run.tasks.length}）</div>
      <TaskList tasks={run.tasks} services={services} parentSessionId={parentSessionId} baselines={baselines} earlier={earlier} />
    </>
  )
}

export function CurrentTab({ view, services }) {
  const { stage, plan, run } = view
  if (stage === 'discuss') {
    return <Empty title="还没有计划">在左侧对话里向 Router 描述需求。Router 保存计划后会显示在这里，等你确认。</Empty>
  }
  if (run && stage !== 'review') return <RunView run={run} services={services} parentSessionId={view.sessionId} baselines={view.baselines} earlier={view.earlier} />
  return (
    <>
      <PlanCard plan={plan} />
      <div className="nw-section-label">任务（{plan.tasks.length}）</div>
      <TaskList tasks={plan.tasks} services={services} baselines={view.baselines} earlier={view.earlier} changes={plan.status === 'draft' ? plan.changes : null} />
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
              <strong>第 {item.number} 轮</strong>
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
