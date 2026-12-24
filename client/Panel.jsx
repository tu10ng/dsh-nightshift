import React from 'react'

import CSS from './style.css'
import { useNightshift, useSessionActivity } from './api.js'
import { CurrentTab } from './Current.jsx'
import { Timeline } from './Nightly.jsx'
import { DiagnosticsTab } from './Diagnostics.jsx'
import { STAGES, STAGE_INDEX } from './labels.js'
import { KnowledgeBase } from './Knowledge.jsx'
import { Button, ConfirmButton, Empty, Time } from './ui.jsx'

function StageBar({ stage }) {
  const current = STAGE_INDEX[stage] ?? 0
  return (
    <ol className="nw-stages" aria-label="进度">
      {STAGES.map((item, index) => (
        <li key={item.id} className={index < current ? 'nw-past' : index === current ? 'nw-now' : ''} aria-current={index === current ? 'step' : undefined}>
          <span>{item.label}</span>
        </li>
      ))}
    </ol>
  )
}

/** The one thing to do next, in the same place for every stage. */
function NextAction({ view, pending, act }) {
  const { stage, plan, can } = view
  const [notified, setNotified] = React.useState(null)

  const confirmLabel = view.orderMode === 'submission' ? '确认加入夜航' : '确认计划'
  if (stage === 'submitted') return <div className="nw-next">已加入团队夜航，由指定执行机执行。进度与结果见夜航页面。</div>
  if (stage === 'discuss') return <div className="nw-next"><span>在左侧对话中和 Router 讨论需求</span></div>
  if (stage === 'writing') {
    return (
      <div className="nw-next">
        <span><span className="nw-spin" aria-hidden="true" /> Router 正在写计划（已写 {plan.tasks.length} 项），写完后请你确认</span>
        <Button tone="primary" disabled title="Router 说写完了才能确认">{confirmLabel}</Button>
      </div>
    )
  }
  if (stage === 'review') {
    return (
      <div className="nw-next">
        <span>计划已写好 · {plan.tasks.length} 项任务，请检查后确认</span>
        <Button tone="primary" busy={pending === 'confirm'} disabled={!can.confirm || Boolean(pending)} onClick={() => act('confirm', { planId: plan.id })}>{confirmLabel}</Button>
      </div>
    )
  }
  if (stage === 'ready') {
    const sent = notified === plan.id
    const start = async () => {
      if (await act('start', { planId: plan.id })) setNotified(plan.id)
    }
    return (
      <div className="nw-next">
        <span>{sent ? '已通知 Router，它会开始执行' : '计划已确认'}</span>
        <Button tone="primary" busy={pending === 'start'} disabled={!can.start || sent || Boolean(pending)} onClick={start}>{sent ? '已通知' : '开始执行'}</Button>
      </div>
    )
  }
  if (stage === 'done' || stage === 'stopped') {
    return <div className="nw-next"><span>{stage === 'done' ? '已完成' : '已停止'}。要再跑或换个需求，在左侧对话里告诉 Router</span></div>
  }
  const { counts } = plan
  const earlyRequested = Boolean(plan.earlyFinishRequestedAt)
  return (
    <div className="nw-next">
      <span>{earlyRequested
        ? `提前结束已请求 · 已验收 ${counts.accepted}/${counts.total}，等待原 Worker 收尾与 Router 汇总`
        : plan.pause ? `已暂停 · 已验收 ${counts.accepted}/${counts.total}：${plan.pause.note}。要继续，在左侧对话里告诉 Router`
          : stage === 'running' ? `执行中 · 已验收 ${counts.accepted}/${counts.total}` : '等待 Router 验收与汇总'}</span>
      <ConfirmButton
        question="提前结束本轮？后续工作停止，原 Worker 只做必要收尾，剩余任务记为跳过？"
        confirmLabel="提前结束"
        busy={pending === 'early-finish'}
        disabled={!can.earlyFinish || Boolean(pending)}
        onConfirm={() => act('early-finish')}
      >
        {earlyRequested ? '提前结束已请求' : '提前结束'}
      </ConfirmButton>
      <ConfirmButton
        tone="danger"
        question={counts.running + counts.review > 0 ? `取消 ${counts.running + counts.review} 项进行中的任务？` : '停止执行？'}
        confirmLabel="停止"
        busy={pending === 'stop'}
        disabled={!can.stop || (Boolean(pending) && pending !== 'stop')}
        onConfirm={() => act('stop')}
      >
        停止
      </ConfirmButton>
    </div>
  )
}

function Intro({ pending, act }) {
  return (
    <section className="nw-intro">
      <strong>夜班</strong>
      <p>让当前会话成为 Router：你描述需求，Router 拆成任务、派给 Worker 执行并验收，进度和结果都汇总在这里。</p>
      <p>在左侧输入 <code>/nightshift</code> 或 <code>/nightshift 需求</code>，或者直接：</p>
      <Button tone="primary" busy={pending === 'enter'} onClick={() => act('enter')}>进入夜班</Button>
    </section>
  )
}

const TABS = [
  { id: 'current', label: '当前' },
  { id: 'knowledge', label: '知识库' },
  { id: 'diagnostics', label: '调试' },
]

export function NightshiftPanel(props) {
  const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const services = props.services ?? null
  const visible = info?.tab?.visible !== false
  const { view, loadError, pending, act, actionError, clearActionError } = useNightshift(sessionId, visible)
  const routerActivity = useSessionActivity(services, view?.entered ? sessionId : null)
  const [tab, setTab] = React.useState('current')

  React.useEffect(() => setTab('current'), [sessionId])

  let body
  if (!sessionId) body = <Empty title="没有打开的会话" />
  else if (!view) body = loadError ? <p className="nw-error-text">{loadError}</p> : <p className="nw-hint">正在读取…</p>
  else if (view.role === 'worker') {
    body = <Empty title="这是夜班的 Worker 会话">负责任务「{view.workerOf.taskId}」。进度和结果在 Router 会话的面板里查看。</Empty>
  }

  const showMain = view && !body
  const hasData = showMain && (view.entered || view.plan)

  return (
    <div className="nw" data-stage={view?.stage}>
      <style>{CSS}</style>
      <header className="nw-header">
        <strong>夜班</strong>
        {view?.role === 'router' ? <span className="nw-chip">Router</span> : null}
        <span className="nw-header-end">
          {routerActivity === 'running' ? <span className="nw-activity"><span className="nw-spin" aria-hidden="true" />Router 处理中</span> : null}
          {showMain && view.entered ? (
            <Button
              small
              busy={pending === 'exit'}
              disabled={!view.can.exit || Boolean(pending)}
              title={view.can.exit ? '回到普通模式，计划和执行记录都保留（等同 /nightshift off）' : '正在执行，先停止才能退出'}
              onClick={() => act('exit')}
            >
              退出夜班
            </Button>
          ) : null}
        </span>
      </header>

      {showMain && view.entered ? (
        <>
          {view.orderMode === 'submission' || view.stage === 'submitted' ? <strong className="nw-next">团队夜航 · 本机规划，指定执行机执行</strong> : <StageBar stage={view.stage} />}
          <NextAction view={view} pending={pending} act={act} />
        </>
      ) : null}

      {actionError ? (
        <div className="nw-alert nw-alert-error" role="alert">
          <span>{actionError}</span>
          <button type="button" className="nw-x" aria-label="关闭" onClick={clearActionError}>×</button>
        </div>
      ) : null}
      {showMain && view.pendingRuns ? (
        <div className="nw-alert nw-alert-warn" role="alert">{view.pendingRuns}</div>
      ) : null}
      {showMain && view.notice ? (
        <div className="nw-alert nw-alert-warn" role="alert">
          <span>有一条通知没能送达 Router（<Time value={view.notice.at} />）：{view.notice.error}</span>
          <Button small busy={pending === 'notify'} disabled={!view.can.notify} onClick={() => act('notify')}>重试</Button>
        </div>
      ) : null}

      {showMain && hasData ? (
        <nav className="nw-tabs" role="tablist">
          {TABS.map(item => (
            <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'nw-on' : ''} onClick={() => setTab(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>
      ) : null}

      <div className="nw-scroll">
        {body}
        {showMain && tab === 'current' && view.orderSchedule && ['review', 'writing'].includes(view.stage) ? (
          <section className="nw-card">
            <h3>预计排班</h3>
            {view.orderMode === 'submission' ? <p className="nw-hint">灰色为团队已有任务，彩色为本次待提交任务。</p> : null}
            <Timeline preview={view.orderSchedule} night={{ machines: view.orderSchedule.lanes.map(lane => lane.machine), machineFeature: view.orderMachineFeature }} />
          </section>
        ) : null}
        {showMain && !view.entered ? <Intro pending={pending} act={act} /> : null}
        {showMain && hasData ? (
          tab === 'current' ? (view.entered || view.plan ? <CurrentTab view={view} services={services} /> : null)
            : tab === 'diagnostics' ? (view.sessionId === sessionId ? <DiagnosticsTab key={sessionId} sessionId={sessionId} /> : null)
              : <KnowledgeBase onReference={services.openReference} openSession={services.openSession} />
        ) : null}
      </div>
    </div>
  )
}
