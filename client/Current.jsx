import React from 'react'

import { RUN_LABEL, taskTone } from './labels.js'
import { EditableReport } from './LedgerEditor.jsx'
import { TaskList } from './TaskCard.jsx'
import { Badge, Clamp, Disclosure, Empty, Markdown, Time, plainLine, previewLine } from './ui.jsx'

const PLAN_BADGE = {
  writing: ['编写中', 'brand'],
  written: ['待确认', 'warn'],
  confirmed: ['已确认', 'brand'],
}

function PlanCard({ plan }) {
  const [label, tone] = PLAN_BADGE[plan.status]
  return (
    <section className="nw-card">
      <div className="nw-card-head">
        <h3>计划</h3>
        <Badge tone={tone}>{label}</Badge>
        <span className="nw-dim"><Time value={plan.confirmedAt ?? plan.updatedAt ?? plan.createdAt} /></span>
      </div>
      <Markdown text={plan.summary} />
      <Disclosure summary="完整需求">
        <Clamp text={plan.requirement} lines={12} />
      </Disclosure>
      {plan.knowledge?.length ? (
        <div className="nw-dim">参考知识库：{plan.knowledge.map(item => item.title).join('、')}</div>
      ) : null}
    </section>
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
  const early = Boolean(run.earlyFinishRequestedAt)
  const paused = run.status === 'running' && Boolean(run.pause)
  const label = run.status === 'finished' && early ? '已提前结束' : paused ? '已暂停' : RUN_LABEL[run.status]
  return (
    <section className="nw-card">
      <div className="nw-card-head">
        <h3>执行</h3>
        <Badge tone={paused ? 'warn' : run.status === 'running' ? 'brand' : early ? 'muted' : run.status === 'finished' ? 'success' : 'muted'}>{label}</Badge>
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
        : <EditableReport field="runReport" label="最终报告" value={text}><Markdown text={text} /></EditableReport>}
    </section>
  )
}

export function RunView({ run, services, parentSessionId, baselines = null, earlier = null, targetTaskId }) {
  return (
    <>
      <RunSummary run={run} />
      {run.finalReport ? <FinalReport text={run.finalReport} /> : <EditableReport field="runReport" label="最终报告" />}
      {run.status === 'stopped' ? <p className="nw-hint">已被停止，未完成的任务已取消。要再跑，在对话里告诉 Router。</p> : null}
      <Attention run={run} />
      <div className="nw-section-label">任务（{run.tasks.length}）</div>
      {targetTaskId && !run.tasks.some(task => task.id === targetTaskId) && <p className="nw-error-text">本次执行中没有任务「{targetTaskId}」</p>}
      <TaskList tasks={run.tasks} services={services} parentSessionId={parentSessionId} baselines={baselines} earlier={earlier}
        runId={run.shared ? run.id : null} targetTaskId={targetTaskId} />
    </>
  )
}

export function CurrentTab({ view, services }) {
  const { stage, plan } = view
  if (stage === 'discuss') {
    return <Empty title="还没有计划">在左侧对话里向 Router 描述需求。Router 写计划时任务会一项一项出现在这里，写完后等你确认。</Empty>
  }
  if (plan.counts) return <RunView run={{ ...plan, shared: !view.pendingRuns && plan.endedAt && plan.tasks.some(task => task.job?.id) }} services={services} parentSessionId={view.sessionId} baselines={view.baselines} earlier={view.earlier} />
  return (
    <>
      <PlanCard plan={plan} />
      <div className="nw-section-label">任务（{plan.tasks.length}）</div>
      {plan.tasks.length
        ? <TaskList tasks={plan.tasks} services={services} baselines={view.baselines} earlier={view.earlier} />
        : <p className="nw-hint"><span className="nw-spin" aria-hidden="true" /> Router 正在写第一项任务…</p>}
      {plan.status === 'writing' && plan.tasks.length ? <p className="nw-hint"><span className="nw-spin" aria-hidden="true" /> Router 还在写，写完后才能确认</p> : null}
    </>
  )
}
