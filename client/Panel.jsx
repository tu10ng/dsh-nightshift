import React from 'react'

import CSS from './style.css'
import { request, useNightshift, useSessionActivity } from './api.js'
import { CurrentTab, HistoryTab } from './Current.jsx'
import { STAGES, STAGE_INDEX } from './labels.js'
import { KnowledgeBase } from './Kb.jsx'
import { SettingsTab } from './Secondary.jsx'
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
  const { stage, plan, run, can } = view
  const [notified, setNotified] = React.useState(null)
  const startKey = plan ? `${plan.id}:${plan.version}:${view.runCount}:${stage}` : null

  if (stage === 'discuss') return <div className="nw-next"><span>在左侧对话中和 Router 讨论需求</span></div>
  if (stage === 'review') {
    return (
      <div className="nw-next">
        <span>计划 v{plan.version} · {plan.tasks.length} 项任务，请检查后确认</span>
        <Button tone="primary" busy={pending === 'confirm'} disabled={!can.confirm || Boolean(pending)} onClick={() => act('confirm', { planId: plan.id, version: plan.version })}>确认计划</Button>
      </div>
    )
  }
  if (stage === 'ready' || stage === 'done') {
    const sent = notified === startKey
    const label = stage === 'done' || run?.status === 'stopped' ? '再次执行' : '开始执行'
    const start = async () => {
      if (await act('start', { planId: plan.id, version: plan.version })) setNotified(startKey)
    }
    return (
      <div className="nw-next">
        <span>{sent ? '已通知 Router，它会开始新一轮' : stage === 'done' ? `第 ${run.number} 轮已完成` : run?.status === 'stopped' ? `第 ${run.number} 轮已停止` : `计划 v${plan.version} 已确认`}</span>
        <Button tone="primary" busy={pending === 'start'} disabled={!can.start || sent || Boolean(pending)} onClick={start}>{sent ? '已通知' : label}</Button>
      </div>
    )
  }
  const { counts } = run
  return (
    <div className="nw-next">
      <span>{stage === 'running' ? `执行中 · 已验收 ${counts.accepted}/${counts.total}` : '等待 Router 验收与汇总'}</span>
      <ConfirmButton
        tone="danger"
        question={counts.running + counts.review > 0 ? `取消 ${counts.running + counts.review} 项进行中的任务？` : '停止本轮？'}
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
  { id: 'history', label: '历史' },
  { id: 'kb', label: '知识库' },
  { id: 'settings', label: '设置' },
]

const loadRun = runId => request(`/run?runId=${encodeURIComponent(runId)}`)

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
  const hasData = showMain && (view.entered || view.plan || view.history.length > 0)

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
              title={view.can.exit ? '回到普通模式，计划和历史都保留（等同 /nightshift off）' : '本轮执行中，先停止才能退出'}
              onClick={() => act('exit')}
            >
              退出夜班
            </Button>
          ) : null}
        </span>
      </header>

      {showMain && view.entered ? (
        <>
          <StageBar stage={view.stage} />
          <NextAction view={view} pending={pending} act={act} />
        </>
      ) : null}

      {actionError ? (
        <div className="nw-alert nw-alert-error" role="alert">
          <span>{actionError}</span>
          <button type="button" className="nw-x" aria-label="关闭" onClick={clearActionError}>×</button>
        </div>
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
              {item.label}{item.id === 'history' && view.history.length ? ` ${view.history.length}` : ''}
            </button>
          ))}
        </nav>
      ) : null}

      <div className="nw-scroll">
        {body}
        {showMain && !view.entered ? <Intro pending={pending} act={act} /> : null}
        {showMain && hasData ? (
          tab === 'current' ? (view.entered || view.plan ? <CurrentTab view={view} services={services} /> : null)
            : tab === 'history' ? <HistoryTab view={view} services={services} load={loadRun} />
              : tab === 'kb' ? <KnowledgeBase />
                : <SettingsTab view={view} pending={pending} act={act} />
        ) : null}
      </div>
    </div>
  )
}
