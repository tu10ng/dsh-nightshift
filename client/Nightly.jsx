import React from 'react'

import { machinePoolText, machineTokens, sameMachineCards, taskCardCounts, withMachineCards } from '../lib/machine-resources.js'
import { sameScope, scopeText } from '../lib/scope.js'
import { scheduleOf } from '../lib/schedule.js'
import { request } from './api.js'
import { WorkOrder } from './WorkOrder.jsx'
import { useServers } from './Servers.jsx'
import { GOAL_LABEL, goalTone, taskBadge } from './labels.js'
import { ScopeGrid } from './Scope.jsx'
import { Badge, ConfirmButton, Empty, Markdown, Time } from './ui.jsx'

/**
 * The 作业 page's 夜航 section: the night, the nights before, and the team's settings.
 *
 * A night reads as four steps (生成 → 确认 → 开跑 → 看结果). The Router writes
 * the plan task by task, each shown as it is saved, and says when it is
 * written; the user adjusts it on the page (jobs out, jobs in, which goals
 * and rows a job tests, the machines and cards, picked from the server strip
 * or typed), each change only noted and undoable, then hands them all
 * to the Router at once and confirms what it writes.
 * There is one night at a time. Before it is made (`NextNight`) the user adds
 * jobs to its 作业单 (创建夜航 on the job table, or here), in the preferred
 * order, each with what it tests, and sets its machines and when it runs;
 * 现在生成 (or the runner's clock) makes it. The plan keeps the 作业单's order
 * (a move up or down is noted as any change). While it runs jobs can still be
 * added and the order changed, handed to the Router the same way. Before the
 * start it may be given up (放弃). The timeline is the Router's schedule
 * (`scheduleOf`): the jobs on their machines by how long each usually takes,
 * so it shows whether the night fits. Once the night runs, each job's row
 * shows how it went and how its goals moved.
 */

const BUSY_POLL_MS = 2_500
const IDLE_POLL_MS = 20_000
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']
const STEPS = ['生成计划', '你来确认', '到点开跑', '看结果']

const two = value => String(value).padStart(2, '0')
const hhmm = at => { const date = new Date(at); return `${two(date.getHours())}:${two(date.getMinutes())}` }
const dayLabel = date => { const [year, month, day] = date.split('-').map(Number); return `${month}月${day}日 周${WEEKDAYS[new Date(year, month - 1, day).getDay()]}` }
const minutesText = value => (value >= 60 ? `${Math.floor(value / 60)} 小时${value % 60 ? ` ${Math.round(value % 60)} 分` : ''}` : `${Math.max(1, Math.round(value))} 分钟`)
const until = (at, now) => minutesText(Math.max(0, (at - now) / 60_000))
/** A list with two places exchanged. */
const swap = (list, a, b) => list.map((item, index) => (index === a ? list[b] : index === b ? list[a] : item))
const conditionsLine = conditions => (conditions ?? []).map(item => item.value).join(' · ')
/** A job's conditions beside its name, only when the name isn't them already (a record from before jobs were their conditions). */
const besideName = job => (job.conditions?.length && job.name !== conditionsLine(job.conditions) ? conditionsLine(job.conditions) : '')
/** A job in words: its name, and its conditions when they say more. */
const jobText = job => (besideName(job) ? `${job.name}（${besideName(job)}）` : job.name)

/** The page's data, polled: briskly while the Router works or the night runs, slowly otherwise. */
function useNightly() {
  const [data, setData] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [busy, setBusy] = React.useState(null)
  const [actionError, setActionError] = React.useState(null)
  // A slow query can outlive cancellation. Ignore old responses, including polls
  // started before an edit, so they cannot put a stale list back on screen.
  const revision = React.useRef(0)
  const load = React.useCallback(async () => {
    const version = revision.current
    try {
      const next = await request('/nightly')
      if (version === revision.current) { setData(next); setError(null) }
    } catch (cause) {
      if (version === revision.current) setError(cause.message)
    }
  }, [])
  const active = night => !night.dropped && (night.updating || (night.stage === 'ready' && night.startedAt) || ['discuss', 'writing', 'running', 'accepting'].includes(night.stage))
  const lively = Boolean(busy === 'analyze' || data?.analyzing || data?.preparing || (data?.night && active(data.night)) || data?.sharedNights?.some(active))
  React.useEffect(() => {
    void load()
  }, [load])
  React.useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, lively ? BUSY_POLL_MS : IDLE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [load, lively])
  /** POST to /nightly; the reply is the new view (a 试运行 returns its own result instead). */
  const act = React.useCallback(async (key, body, { keep = false } = {}) => {
    const version = ++revision.current
    setBusy(key)
    setActionError(null)
    try {
      const reply = await request('/nightly', { method: 'POST', body })
      if (version !== revision.current) return null
      if (!keep) setData(reply)
      return reply
    } catch (cause) {
      if (version === revision.current) setActionError(cause.message)
      return null
    } finally {
      if (version === revision.current) {
        revision.current++
        setBusy(null)
      }
    }
  }, [])
  return { data, error, busy, act, actionError, clearError: () => setActionError(null), reload: load }
}

/** The clock for countdowns, ticking each half minute. */
function useNow() {
  const [now, setNow] = React.useState(Date.now)
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

/** Where a night stands, as one label and tone. */
function nightStatus(night, now) {
  const counts = night.run?.counts
  const early = Boolean(night.plan?.earlyFinishRequestedAt)
  if (night.dropped) return { label: '已放弃', tone: 'muted', step: 0 }
  if (night.stage === 'review' || night.stage === 'ready') {
    if (night.pending) return { label: '有调整还没交给 Router', tone: 'warn', step: 1 }
  }
  switch (night.stage) {
    case 'gone': return { label: '会话已不在', tone: 'muted', step: 0 }
    case 'discuss': return { label: 'Router 正在分析', tone: 'brand', step: 0, spin: true }
    case 'writing':
      return night.updating
        ? { label: 'Router 正在按调整更新', tone: 'brand', step: 1, spin: true }
        : { label: `Router 正在写计划 · 已写 ${night.plan.tasks.length} 项`, tone: 'brand', step: 0, spin: true }
    case 'review':
      return night.late ? { label: '到点了还没确认', tone: 'warn', step: 1 } : { label: '计划待确认', tone: 'warn', step: 1 }
    case 'ready':
      if (night.startedAt) return { label: '正在开始', tone: 'brand', step: 2, spin: true }
      if (night.missed) return { label: '错过了开跑时间', tone: 'warn', step: 2 }
      return { label: night.startAt ? `已确认 · ${dated(night.startAt)} 开跑${night.startAt > now ? `（还有 ${until(night.startAt, now)}）` : ''}` : '已确认 · 等待开跑', tone: 'success', step: 2 }
    case 'running':
    case 'accepting': return { label: early ? `提前结束收尾中 ${counts.accepted + counts.skipped}/${counts.total}` : `执行中 ${counts.accepted + counts.skipped}/${counts.total}`, tone: 'brand', step: 2, spin: true }
    case 'stopped': return { label: '已停止', tone: 'muted', step: 3 }
    case 'done': {
      const bad = counts.failed + counts.blocked
      const label = early ? '已提前结束' : '已完成'
      return { label: bad ? `${label} · ${bad} 个失败` : label, tone: bad ? 'error' : early ? 'muted' : 'success', step: 3 }
    }
    default: return { label: night.stage, tone: 'muted', step: 0 }
  }
}

function StepStrip({ step, done }) {
  return (
    <ol className="nw-night-steps" aria-label="夜航的进度">
      {STEPS.map((label, index) => (
        <li key={label} className={done ? (index === STEPS.length - 1 ? 'nw-now' : 'nw-past') : index < step ? 'nw-past' : index === step ? 'nw-now' : ''}>{index + 1}. {label}</li>
      ))}
    </ol>
  )
}

// ------------------------------------------------------------ machines

/**
 * Tonight's authorized resources as chips. The machine row selects a whole
 * machine; its card buttons select a subset, free or busy. The popup stays open
 * through saves until 完成. Chips changed from `base` are marked as new.
 */
export function MachinePicker({ value, machineCards = {}, onChange, servers, disabled = false, saving = false, label = '今晚的机器', base = null, baseMachineCards = {} }) {
  const [typed, setTyped] = React.useState('')
  const [open, setOpen] = React.useState(false)
  const emit = (machines, cards) => onChange({ machines, machineCards: cards })
  const toggle = name => {
    const whole = value.includes(name) && !Array.isArray(machineCards[name])
    const cards = withMachineCards(machineCards, name, null)
    if (whole) emit(value.filter(item => item !== name), cards)
    // From no selection or a partial one, the machine row selects 整台.
    else emit(value.includes(name) ? [...value] : [...value, name], cards)
  }
  const toggleCard = (server, label) => {
    const name = server.name
    const selected = value.includes(name)
    const current = selected && Array.isArray(machineCards[name]) ? machineCards[name] : null
    // From 整台, unchecking one card leaves an explicit list of the others.
    const next = !selected
      ? [label]
      : current === null
        ? server.cards.map(card => card.label).filter(card => card !== label)
        : current.includes(label)
          ? current.filter(card => card !== label)
          : [...current, label]
    let machines = selected ? [...value] : [...value, name]
    if (next.length === 0) machines = machines.filter(item => item !== name)
    const cards = withMachineCards(machineCards, name, next.length ? next : null)
    emit(machines, cards)
  }
  const add = () => {
    const names = machineTokens(typed).filter(name => !value.includes(name))
    if (names.length) emit([...value, ...names], { ...machineCards })
    setTyped('')
  }
  return (
    <div className="nw-mpick" data-nw-draft={typed ? true : undefined}>
      <span className="nw-mpick-label">{label}</span>
      {value.length === 0 ? <span className="nw-dim">还没选</span> : null}
      {value.map(name => {
        const cards = Array.isArray(machineCards[name]) ? machineCards[name] : null
        const before = base?.includes(name) ? (Array.isArray(baseMachineCards[name]) ? { [name]: baseMachineCards[name] } : {}) : null
        const changed = before === null || !sameMachineCards(cards ? { [name]: cards } : {}, before)
        return (
          <span key={name} className={`nw-mchip${base && changed ? ' nw-mchip-new' : ''}`} title={`${name}：${cards ? `仅授权卡 ${cards.join('、')}` : '已选整台'}`}>
            <strong>{name}</strong>
            <span className="nw-dim">{cards ? `卡 ${cards.join(',')}` : '整台'}</span>
            {disabled ? null : <button type="button" className="nw-mchip-x" aria-label={`去掉 ${name}`} disabled={saving} onClick={() => emit(value.filter(item => item !== name), withMachineCards(machineCards, name, null))}>×</button>}
          </span>
        )
      })}
      {disabled ? null : (
        <details className="nw-mpick-add" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
          <summary className="nw-link">+ 机器 / 卡</summary>
          <div className="nw-mpick-menu">
            {servers.length ? (
              <>
                <p className="nw-hint">点机器选整台，点卡选部分；打勾表示授权，绿色表示现场空闲，空心表示有负载或现场未知。都可以选。</p>
                <div className="nw-mpick-servers">
                  {servers.map(server => {
                    const selected = value.includes(server.name)
                    const cards = selected && Array.isArray(machineCards[server.name]) ? machineCards[server.name] : null
                    return (
                      <div key={server.name} className={`nw-mpick-server${selected ? ' nw-on' : ''}`}>
                        <label className="nw-mpick-machine">
                          <input
                            type="checkbox"
                            checked={selected && cards === null}
                            ref={input => { if (input) input.indeterminate = selected && cards !== null }}
                            disabled={saving}
                            aria-label={`${server.name} 整台`}
                            onChange={() => toggle(server.name)}
                          />
                          <strong>{server.name}</strong>
                        </label>
                        {server.cards?.length ? (
                          <span className="nw-srv-pill" title={selected ? (cards ? `只选了卡 ${cards.join('、')}` : '已选整台') : '点机器选整台，点卡只选部分卡'}>
                            {server.cards.map(card => {
                              const free = !server.stale && !server.error && card.free
                              const description = server.stale || server.error ? '现场未知' : free ? '空闲' : '有负载'
                              const picked = selected && (cards === null || cards.includes(card.label))
                              return (
                                <button
                                  key={card.label}
                                  type="button"
                                  className={`nw-slot nw-mpick-card${free ? ' nw-slot-free' : ''}${picked ? ' nw-mpick-card-on' : ''}`}
                                  aria-label={`${server.name} 卡 ${card.label}，${description}，${picked ? '已选' : '未选'}`}
                                  aria-pressed={picked}
                                  disabled={saving}
                                  title={`卡 ${card.label}：${description}，${picked ? '已选，点击取消' : '未选，点击选择'}${card.note ? `\n${card.note}` : ''}`}
                                  onClick={() => toggleCard(server, card.label)}
                                >{picked ? '✓' : ''}</button>
                              )
                            })}
                          </span>
                        ) : <span className="nw-dim">查不到卡，只能选整台</span>}
                      </div>
                    )
                  })}
                </div>
              </>
            ) : <p className="nw-hint">暂无可显示的服务器，直接写机器名称（整台）：</p>}
            <div className="nw-row">
              <input className="nw-input" value={typed} disabled={saving} placeholder="机器名称，多台用空格或 + 隔开" onChange={event => setTyped(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add() } }} />
              <button type="button" className="nw-btn nw-btn-sm" disabled={saving || !typed.trim()} onClick={add}>添加</button>
              <button type="button" className="nw-link" onClick={() => setOpen(false)}>完成</button>
            </div>
          </div>
        </details>
      )}
    </div>
  )
}

// ------------------------------------------------------------ timeline

/** A timeline row's height; tasks side by side on a machine stack in rows of it. */
const ROW = 20

/** The bars of one machine in rows, each on the first row free when it starts. */
function stackRows(bars) {
  const rows = []
  for (const bar of [...bars].sort((a, b) => a.start - b.start)) {
    const row = rows.find(items => items.at(-1).end <= bar.start)
    if (row) row.push(bar)
    else rows.push([bar])
  }
  return rows
}

/** What a bar says: its job's conditions but the machine (the row says it), the service first. */
function barName(task, night) {
  if (!task.job) return task.title
  const rest = (task.job.conditions ?? []).filter(item => item.name !== night.machineFeature).map(item => item.value)
  return rest.length ? rest.join(' · ') : task.job.name
}

/** A machine chip's hover: the cards a task was given, or how many it takes. */
function machineTitle(name, counts, given, night) {
  if (Array.isArray(given?.[name])) return `${name} 分到卡 ${given[name].join('、')}`
  if (name in counts) return `${name} 用 ${counts[name]} 张卡，哪几张由 Router 下发时按现场定${Array.isArray(night.machineCards?.[name]) ? `（从今晚授权的 ${night.machineCards[name].join('、')} 里）` : ''}`
  return `${name} 已选整台`
}

function barTone(state) {
  if (!state) return 'plan'
  if (state.outcome === 'failed' || state.outcome === 'blocked') return 'error'
  return { pending: 'plan', running: 'brand', review: 'warn', accepted: 'success', skipped: 'muted', cancelled: 'muted' }[state.status] ?? 'plan'
}

export function Timeline({ tasks, run, night, origin, now, preview }) {
  if (!preview && tasks.length === 0) return null
  // A night over is drawn as it ran, up to its end.
  const ran = Boolean(run) && run.status !== 'running'
  const schedule = preview ?? scheduleOf(tasks, { night, states: run?.tasks ?? null, origin, now: ran ? run.endedAt ?? now : now })
  const { bars, from, lanes, unplaced } = schedule
  // A plan gets at least half an hour of axis; a night that ran gets its own length.
  const to = Math.max(from + (ran ? 2 : 30) * 60_000, schedule.to)
  const span = to - from
  const step = [1, 5, 15, 30, 60, 120, 240].map(value => value * 60_000).find(value => span / value <= 8) ?? 480 * 60_000
  const ticks = []
  for (let at = Math.ceil(from / step) * step; at <= to; at += step) ticks.push(at)
  // The start gets its own label when the first round tick is well into the axis.
  if (!ticks.length || ticks[0] - from > span * 0.08) ticks.unshift(from)
  const x = at => `${((at - from) / span) * 100}%`
  const guessed = bars.some(bar => !bar.measured && !bar.state?.startedAt)
  return (
    <div className="nw-tl">
      <div className="nw-tl-axis">
        <span />
        <div className="nw-tl-track">{ticks.map(at => <span key={at} className="nw-tl-tick" style={{ left: x(at) }} title={dated(at)}>{hhmm(at)}</span>)}</div>
      </div>
      {lanes.map(lane => {
        const inside = lane.machine === null || night.machines.includes(lane.machine)
        const rows = stackRows(bars.filter(bar => bar.lanes.includes(lane.name)))
        return (
          <div key={lane.name} className="nw-tl-lane">
            <span className={`nw-tl-name${inside ? '' : ' nw-tl-outside'}`} title={!inside ? `${lane.name}：不在今晚授权的资源里` : lane.machine ? `${lane.name}：${lane.cards ? `今晚授权卡 ${lane.cards.join('、')}` : '整台'}` : lane.name}>
              {lane.name}
              {lane.cards ? <small>{lane.cards.length} 张卡</small> : null}
            </span>
            <div className="nw-tl-track" style={{ height: Math.max(rows.length, 1) * ROW + 4 }}>
              {ticks.map(at => <i key={at} className="nw-tl-grid" style={{ left: x(at) }} />)}
              {run?.status === 'running' && now > from && now < to ? <i className="nw-tl-now" style={{ left: x(now) }} /> : null}
              {rows.flatMap((row, index) => row.map(bar => (
                <span
                  key={bar.task.id}
                  className={`nw-tl-bar nw-tl-${preview && bar.task.id.startsWith('团队') ? 'muted' : barTone(bar.state)}`}
                  style={{ left: x(bar.start), width: `max(${((bar.end - bar.start) / span) * 100}%, 4px)`, top: 2 + index * ROW }}
                  title={`${bar.task.job?.name ?? bar.task.title}\n${dated(bar.start)}–${dated(bar.end)}${bar.state?.startedAt ? '' : bar.measured ? '（按以往的耗时估计）' : '（没测过，按计划的时限估计）'}\n${Object.keys(bar.use).map(name => `${name}：${Array.isArray(bar.state?.cards?.[name]) ? `卡 ${bar.state.cards[name].join('、')}` : bar.use[name] === null ? '整台' : `${bar.use[name]} 张卡（下发时定哪几张）`}`).join('\n') || '不占机器'}`}
                >
                  {barName(bar.task, night)}
                </span>
              )))}
            </div>
          </div>
        )
      })}
      <p className="nw-hint">
        {run?.status === 'finished' || run?.status === 'stopped'
          ? `${dated(run.startedAt)} 开始，${run.endedAt ? `${dated(run.endedAt)} 结束` : ''}`
          : `${schedule.bars.length ? `预计 ${dated(schedule.to)} 全部跑完。` : ''}${unplaced.length ? `还没排班：${unplaced.map(task => task.job?.name ?? task.title).join('、')}。` : ''}排班按作业单顺序估算，后面的任务可填补前面的空档。时长按以往实测${guessed ? '，没测过的按计划时限' : ''}。时间和顺序仅供参考，Router 根据现场决定实际下发顺序。`}
      </p>
    </div>
  )
}

// ------------------------------------------------------------ the plan

function GoalChips({ goals }) {
  if (!goals?.length) return null
  return (
    <span className="nw-night-goals">
      {goals.map(goal => {
        const changed = goal.before && goal.before.status !== goal.status
        const delta = goal.before && typeof goal.number === 'number' && typeof goal.before.number === 'number' && goal.before.number !== 0 && goal.number !== goal.before.number
          ? ((goal.number - goal.before.number) / Math.abs(goal.before.number)) * 100
          : null
        return (
          <span key={goal.name} className={`nw-night-goal${changed ? ' nw-night-goal-changed' : ''}`} title={`${goal.name}：${GOAL_LABEL[goal.status] ?? goal.status} · ${goal.value}${goal.before ? `\n上一次：${GOAL_LABEL[goal.before.status] ?? goal.before.status} · ${goal.before.value}` : '\n以前没有结果'}`}>
            <i className={`nw-gdot nw-tone-${goalTone(goal.status)}`} />
            {goal.name} <strong>{goal.value}</strong>
            {changed ? <span className="nw-delta">{GOAL_LABEL[goal.before.status]}→{GOAL_LABEL[goal.status]}</span> : null}
            {delta !== null && Math.abs(delta) >= 0.05 ? <span className="nw-delta">{delta > 0 ? '↑' : '↓'}{Math.abs(delta).toFixed(1)}%</span> : null}
          </span>
        )
      })}
    </span>
  )
}

/**
 * The changes on their way: those noted on the page, and, while the Router
 * works on what it was handed, the ones it hasn't made yet (`sent`).
 */
function onTheWay(night) {
  const planned = new Set(night.plan.tasks.filter(task => !task.orderItem).map(task => task.job?.id))
  const sent = list => (night.updating ? list.map(job => ({ ...job, sent: true })) : [])
  const scopeNow = id => night.plan.tasks.find(task => !task.orderItem && task.job?.id === id)?.scope ?? null
  return {
    drop: [...night.adjust.drop, ...sent(night.user.out.filter(job => planned.has(job.id)))],
    add: [...night.adjust.add, ...sent(night.user.in.filter(job => !planned.has(job.id)))],
    // Which goals and rows a job is to test, by job id.
    scope: new Map([...sent(night.user.scope.filter(item => !sameScope(item.scope, scopeNow(item.id)))), ...night.adjust.scope].map(item => [item.id, item])),
  }
}

/**
 * What a job tests tonight, a checkbox under each goal as on the job table;
 * before the start each click notes the change at once, as 不跑 does (撤回
 * takes it back); a job with one goal shows it, staying on. Once it can't
 * change, shown only when it tests part of the job.
 */
function ScopeRow({ goals, scope, before, change, editable, adjust, jobId }) {
  const open = editable && !change?.sent
  if (!open && !scope && !change) return null
  if (!goals?.length) return <div className="nw-night-scope nw-dim">没有适用的团队目标</div>
  return (
    <div className="nw-night-scope">
      {change ? (
        <div className="nw-night-scopenote">
          <Badge tone="brand">{change.sent ? '改了测哪些 · 已交给 Router' : '改了测哪些'}</Badge>
          <span className="nw-dim nw-night-was" title={scopeText(before)}>原来：{scopeText(before)}</span>
          {open ? <button type="button" className="nw-link" disabled={adjust.busy} onClick={() => adjust.scope(jobId, before)}>撤回</button> : null}
        </div>
      ) : null}
      <ScopeGrid goals={goals} value={scope} onChange={open ? next => adjust.scope(jobId, next) : null} disabled={adjust.busy} />
    </div>
  )
}

/**
 * The jobs that run: machines, why, what they test, about how long; once
 * running, how each went. Before the start each can be noted to come out;
 * jobs noted to be added (`addable`, also while it runs) can be taken back.
 */
function RunList({ night, editable, addable, adjust = {}, jobs = [], submitted }) {
  const { run, machineFeature } = night
  const coming = submitted ? { add: [], drop: [], scope: new Map() } : onTheWay(night)
  const dropping = new Map(coming.drop.map(job => [job.id, job]))
  const goalsOf = id => jobs.find(job => job.id === id)?.goals ?? []
  const tasks = submitted ?? orderedTasks(night)
  // A job's task moves while the night may change: any before the start, one not dispatched while it runs.
  const canReorder = !tasks.some(task => task.orderItem)
  const movable = task => canReorder && Boolean(task.job) && (editable || (addable && run?.status === 'running' && run.tasks?.[task.id]?.status === 'pending'))
  const order = tasks.filter(task => task.job).map(task => task.job.id)
  /** The order with a task moved before the movable one above it (`step` -1) or after the one below (1). */
  const moved = (task, step) => {
    const at = order.indexOf(task.job.id)
    const others = tasks.filter(item => movable(item) && item !== task).map(item => order.indexOf(item.job.id))
    const target = step < 0 ? Math.max(-1, ...others.filter(index => index < at)) : Math.min(Infinity, ...others.filter(index => index > at))
    if (target < 0 || target === Infinity) return null
    const next = order.filter(id => id !== task.job.id)
    next.splice(target, 0, task.job.id)
    return next
  }
  return (
    <ul className="nw-night-list">
      {tasks.map(task => {
        const state = run?.tasks?.[task.id]
        const badge = state ? taskBadge(state) : null
        const machines = machineTokens(task.inputs?.[machineFeature])
        const counts = taskCardCounts(task, night)
        const minutes = task.typicalMinutes ?? task.limitMinutes
        const took = state?.startedAt && state.endedAt ? (state.endedAt - state.startedAt) / 60_000 : null
        const out = task.job && !task.orderItem ? dropping.get(task.job.id) : null
        const decision = !task.orderItem && night.analysis?.decisions.find(item => item.id === task.job?.id)
        const up = movable(task) && !adjust.busy ? moved(task, -1) : null
        const down = movable(task) && !adjust.busy ? moved(task, 1) : null
        return (
          <li key={task.id} className={`nw-night-row${out ? ' nw-night-dropping' : ''}`}>
            <i className={`nw-night-mark nw-tl-${barTone(state)}`} aria-hidden="true" />
            <div className="nw-night-main">
              <div className="nw-night-line">
                <strong>{task.orderItem ? task.title : task.job?.name ?? task.title}</strong>
                {!submitted && task.orderItem ? <Badge>{task.submitter ?? '团队任务'}</Badge> : null}
                {task.job && besideName(task.job) ? <span className="nw-dim">{besideName(task.job)}</span> : null}
                {machines.length ? <span className="nw-night-machines">{machines.map(name => <span key={name} className="nw-mchip nw-mchip-sm" title={machineTitle(name, counts, state?.cards, night)}>{name}{Array.isArray(state?.cards?.[name]) ? ` · 卡 ${state.cards[name].join(',')}` : name in counts ? ` · ${counts[name]} 张卡` : ''}</span>)}</span> : task.needsMachine && !state?.startedAt ? <Badge>还没排班</Badge> : null}
                {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
                {out ? <Badge tone="warn">{out.sent ? '将去掉 · 已交给 Router' : '将去掉'}</Badge> : null}
              </div>
              {task.orderItem ? <div className="nw-dim">{[task.job?.name ?? '临时任务', ...Object.entries(task.inputs ?? {}).filter(([name]) => name !== machineFeature).map(([name, value]) => `${name} = ${value}`)].join(' · ')}</div> : null}
              {task.originalPrompt && task.originalPrompt !== task.why ? <div className="nw-night-why">{task.originalPrompt}</div> : null}
              {task.why ? <div className="nw-night-why">{task.why}</div> : null}
              {task.steps?.length ? (
                <details className="nw-night-why">
                  <summary>{task.steps.map(step => step.title).join(' → ')}</summary>
                  <ol>{task.steps.map(step => <li key={step.id}><strong>{step.title}</strong>{step.detail ? `：${step.detail}` : ''}</li>)}</ol>
                </details>
              ) : null}
              <Decision decision={decision} prs={night.analysis?.prs} showWhy={decision?.why !== task.why} />
              {task.job && !out ? (
                <ScopeRow
                  goals={task.job.goals}
                  scope={task.orderItem ? task.scope : coming.scope.get(task.job.id)?.scope ?? task.scope}
                  before={task.scope}
                  change={task.orderItem ? null : coming.scope.get(task.job.id) ?? null}
                  editable={editable && !task.orderItem}
                  adjust={adjust}
                  jobId={task.job.id}
                />
              ) : null}
              {state?.summary ? <div className="nw-night-summary">{state.summary}</div> : null}
              <GoalChips goals={state?.goals} />
            </div>
            <span className="nw-night-time" title={took !== null ? '这次的用时' : task.typicalMinutes !== null ? '以往的耗时' : '计划的时限（没测过）'}>{took !== null ? `用时 ${minutesText(took)}` : minutes ? `约 ${minutesText(minutes)}` : ''}</span>
            {movable(task) ? (
              <span className="nw-night-move">
                <button type="button" className="nw-btn nw-btn-sm" disabled={!up} title="往前挪（记下，和别的调整一起交给 Router）" aria-label="往前挪" onClick={() => adjust.order(up)}>↑</button>
                <button type="button" className="nw-btn nw-btn-sm" disabled={!down} title="往后挪（记下，和别的调整一起交给 Router）" aria-label="往后挪" onClick={() => adjust.order(down)}>↓</button>
              </span>
            ) : null}
            {editable && task.job && !task.orderItem && !out?.sent ? (
              <button type="button" className="nw-btn nw-btn-sm" disabled={adjust.busy} title={out ? '不去掉了' : '记下：今晚不跑它（交给 Router 前都可以撤回）'} onClick={() => adjust.job(task.job.id, out ? 'undo' : 'drop')}>
                {out ? '撤回' : '不跑'}
              </button>
            ) : null}
          </li>
        )
      })}
      {coming.add.map(job => (
        <li key={job.id} className="nw-night-row nw-night-adding">
          <i className="nw-night-mark nw-night-mark-add" aria-hidden="true" />
          <div className="nw-night-main">
            <div className="nw-night-line"><strong>{job.name}</strong><Badge tone="brand">{job.sent ? '将加上 · 已交给 Router' : '将加上'}</Badge></div>
            <div className="nw-night-why">{job.sent ? `Router 正在把它${night.run?.status === 'running' ? '加进这次执行' : '排进计划'}` : `交给 Router 后${night.run?.status === 'running' ? '加进这次执行' : '排进计划'}，机器和卡由它分`}</div>
            <ScopeRow goals={goalsOf(job.id)} scope={coming.scope.get(job.id)?.scope ?? null} before={null} change={null} editable={addable && !job.sent} adjust={adjust} jobId={job.id} />
          </div>
          {addable && !job.sent ? <button type="button" className="nw-btn nw-btn-sm" disabled={adjust.busy} onClick={() => adjust.job(job.id, 'undo')}>撤回</button> : null}
        </li>
      ))}
    </ul>
  )
}

/** The plan's tasks in the order the user noted (`adjust.order`), else the plan's: the night's 作业单. */
function orderedTasks(night) {
  const order = night.adjust.order
  if (!order) return night.plan.tasks
  const rank = task => { const index = task.job ? order.indexOf(task.job.id) : -1; return index < 0 ? Infinity : index }
  return night.plan.tasks.map((task, index) => ({ task, index })).sort((a, b) => rank(a.task) - rank(b.task) || a.index - b.index).map(item => item.task)
}

/** The listed jobs that don't run tonight, each with why (the Router's, or that the user took it out), and 加上. */
function notRunEntries(night) {
  const planned = new Set(night.plan.tasks.filter(task => !task.orderItem).map(task => task.job?.id))
  const adding = new Set(onTheWay(night).add.map(job => job.id))
  const out = new Set(night.user.out.map(job => job.id))
  const theirs = night.plan.notRun.filter(entry => !adding.has(entry.job.id) && !out.has(entry.job.id))
  const mine = night.user.out.filter(job => !planned.has(job.id) && !adding.has(job.id)).map(job => ({ job, reason: '', mine: true }))
  return [...mine, ...theirs]
}

function NotRunList({ night, addable, adjust }) {
  const entries = notRunEntries(night)
  if (entries.length === 0) return null
  return (
    <ul className="nw-night-list nw-night-off">
      {entries.map(entry => (
        <li key={entry.job.id} className="nw-night-row">
          <i className="nw-night-mark nw-night-mark-off" aria-hidden="true" />
          <div className="nw-night-main">
            <div className="nw-night-line"><strong>{entry.job.name}</strong>{entry.mine ? <Badge>你去掉的</Badge> : null}</div>
            {entry.mine ? null : <div className="nw-night-why">{entry.reason}</div>}
          </div>
          {addable ? (
            <button type="button" className="nw-btn nw-btn-sm" disabled={adjust.busy} title="记下：加上它（交给 Router 前都可以撤回）" onClick={() => adjust.job(entry.job.id, 'add')}>加上</button>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

/**
 * Add any job not in the night: the ones left out (the Router's or the
 * user's), and any other for this night only. Always there, before the start
 * and while it runs, so adding never depends on what the list happens to hold.
 */
function AddJob({ jobs, night, adjust }) {
  const running = new Set([...night.plan.tasks.filter(task => !task.orderItem).map(task => task.job?.id), ...onTheWay(night).add.map(job => job.id)])
  const left = new Set(notRunEntries(night).map(entry => entry.job.id))
  const label = jobText
  const skipped = jobs.filter(job => left.has(job.id) && !running.has(job.id))
  const others = jobs.filter(job => !left.has(job.id) && !running.has(job.id))
  const none = skipped.length + others.length === 0
  return (
    <select className="nw-input nw-night-addjob" value="" disabled={adjust.busy || none} title={none ? '所有作业都已经在这次夜航里' : '记下：加上它'} aria-label="加一个作业" onChange={event => { if (event.target.value) adjust.job(event.target.value, 'add') }}>
      <option value="">{none ? '所有作业都在这次夜航里' : '+ 加作业…'}</option>
      {skipped.length ? <optgroup label="这次不跑的">{skipped.map(job => <option key={job.id} value={job.id}>{label(job)}</option>)}</optgroup> : null}
      {others.length ? <optgroup label="其他作业（只加这一次）">{others.map(job => <option key={job.id} value={job.id}>{label(job)}</option>)}</optgroup> : null}
    </select>
  )
}

/** The changes noted on the page, in one line: 去掉 A；加上 B；机器去掉 194. Jobs carry their conditions, since names repeat. */
function adjustText(night, jobs = []) {
  const { drop, add, scope, machines, machineCards, order } = night.adjust
  const named = job => jobText({ ...job, conditions: jobs.find(item => item.id === job.id)?.conditions ?? [] })
  const parts = []
  if (drop.length) parts.push(`去掉 ${drop.map(named).join('、')}`)
  if (add.length) parts.push(`加上 ${add.map(named).join('、')}${scope.some(item => add.some(job => job.id === item.id)) ? `（${scope.filter(item => add.some(job => job.id === item.id)).map(item => `${item.name}只测 ${scopeText(item.scope)}`).join('；')}）` : ''}`)
  for (const item of scope.filter(entry => !add.some(job => job.id === entry.id))) parts.push(`${named(item)}${item.scope ? `只测 ${scopeText(item.scope)}` : '改回测全部目标'}`)
  if (machines || machineCards) parts.push(`授权资源改成 ${machinePoolText(machines ?? night.machines, machineCards ?? night.machineCards)}`)
  if (order) parts.push('调了顺序')
  return { count: drop.length + add.length + scope.filter(item => !add.some(job => job.id === item.id)).length + (machines || machineCards ? 1 : 0) + (order ? 1 : 0), text: parts.join('；') }
}

function PrList({ prs }) {
  if (!prs) return null
  if (prs.error) return <p className="nw-night-prs-error">PR 查询失败：{prs.error}。分析时将名单上的作业都视为可能受影响，实际以作业单为准。</p>
  return (
    <>
    {prs.warning ? <p className="nw-night-prs-error">{prs.warning}</p> : null}
    <details className="nw-night-prs">
      <summary>参考了 {prs.list.length} 个 PR <span className="nw-dim">（{new Date(prs.since).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} 以来合入的）</span></summary>
      {prs.list.length ? (
        <table className="nw-table nw-night-prtable">
          <thead><tr><th>PR</th><th>标题</th><th>作者</th><th>分支</th><th>合入</th><th>改了</th></tr></thead>
          <tbody>
            {prs.list.map(pr => (
              <tr key={`${pr.repo}#${pr.number}`}>
                <td className="nw-mono"><PrLink pr={pr} /></td>
                <td>{pr.title}</td>
                <td>{pr.author}</td>
                <td>{pr.base}</td>
                <td><Time value={pr.mergedAt} /></td>
                <td title={pr.files.join('\n')}>{pr.fileCount ? `${pr.files.slice(0, 2).join('、')}${pr.fileCount > 2 ? ` 等 ${pr.fileCount} 个文件` : ''}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <p className="nw-hint">这段时间没有合入的 PR。</p>}
    </details>
    </>
  )
}

/** Keep the analysis snapshot distinct from later manual changes to the list. */
function Decision({ decision, prs, showWhy = true }) {
  if (!decision) return null
  const numbers = decision.prNumbers ?? []
  return (
    <div className="nw-night-why">
      {showWhy ? <div>{decision.run ? '建议测试' : '建议不测'}：{decision.why}</div> : null}
      {numbers.length ? <div className="nw-night-line">相关 PR：{numbers.map(number => {
        const matches = prs?.list?.filter(pr => Number(pr.number) === number) ?? []
        return matches.length ? matches.map(pr => <PrLink key={`${pr.repo}#${number}`} pr={pr} />) : <span key={number}>#{number}</span>
      })}</div> : null}
      {decision.baseline ? <div>测试基线：{decision.baseline}</div> : null}
    </div>
  )
}

export function PrLink({ pr }) {
  const label = `${pr.repo || ''}#${pr.number}`
  return /^https?:\/\//i.test(pr.url) ? <a className="nw-link" href={pr.url} title={pr.title} target="_blank" rel="noreferrer">{label}</a> : <span>{label}</span>
}

function Unselected({ analysis, selected, add, disabled }) {
  if (!analysis) return null
  const remaining = analysis.decisions.filter(item => !selected.has(item.id))
  if (!remaining.length) return null
  return (
    <details className="nw-night-prs">
      <summary>{add ? '' : '生成计划时'}未选中 {remaining.length} 个作业 · 查看原因</summary>
      <ul className="nw-night-list nw-night-off">
        {remaining.map(item => (
          <li key={item.id} className="nw-night-row">
            <div className="nw-night-main">
              <div className="nw-night-line"><strong>{item.name}</strong>{analysis.excluded.includes(item.id) ? <Badge>你去掉的</Badge> : null}</div>
              <Decision decision={item} prs={analysis.prs} />
            </div>
            {add ? <button className="nw-btn nw-btn-sm" type="button" disabled={disabled} onClick={() => add(item.id)}>加上</button> : null}
          </li>
        ))}
      </ul>
    </details>
  )
}

/**
 * One night, from its Session: the plan the Router wrote and the user's
 * changes to it, or, once it ran, how it went. Changes are only noted (jobs
 * out, jobs in, what each tests, the machines) until 「让 Router 按调整更新计划」
 * hands them to the Router at once; the plan is being written until the
 * Router has made them, then confirmed. `current` for the night of now (going, or just done), which is
 * `editable` before it starts and `addable` (jobs only) while it runs too.
 */
function dated(at) {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm(at)}`
}

function NightCard({ night, data, act, busy, now, openSession, sessionLabel, servers, current, incoming = [] }) {
  const status = nightStatus(night, now)
  const plan = night.plan
  const running = night.run?.status === 'running'
  const earlyRequested = Boolean(plan?.earlyFinishRequestedAt)
  const expired = Boolean(night.deadlineAt && now >= night.deadlineAt)
  const editable = current && !expired && !night.dropped && Boolean(plan) && ['review', 'ready'].includes(night.stage) && !night.startedAt
  const addable = editable || (current && !night.dropped && running && !expired && !earlyRequested)
  const abandonable = current && !night.dropped && ['discuss', 'writing', 'review', 'ready'].includes(night.stage) && (!night.startedAt || expired)
  const selected = new Set((night.list ?? []).map(item => item.id))
  const origin = night.run?.startedAt ?? Math.max(now, night.startAt ?? 0)
  const done = night.stage === 'done' || night.stage === 'stopped'
  const changes = adjustText(night, data?.jobs)
  const blocked = expired ? '已过截止时间' : night.pending ? '先把调整交给 Router，或者撤销调整' : night.updating ? 'Router 还在按你的调整改计划' : night.problems.length ? '先解决上面的问题' : ''
  // A night without a time starts once confirmed; one past its time is offered the same.
  const startsNow = night.late || !night.startAt
  const adjust = {
    busy: Boolean(busy),
    job: (job, change) => act(`adjust:${job}`, { action: 'adjust', job, change }),
    scope: (job, scope) => act(`adjust:${job}`, { action: 'adjust', job, change: 'scope', scope }),
    order: order => act('adjust:order', { action: 'adjust', order }),
  }
  return (
    <section className={`nw-card nw-night${current ? ' nw-night-current' : ''}`}>
      <div className="nw-night-head">
        <div className="nw-night-title">
          <h3>夜航 · {dayLabel(night.date)} {hhmm(night.at)}</h3>
          <span className="nw-dim">
            {night.by === 'auto' ? `${hhmm(night.at)} 自动生成` : `${hhmm(night.at)} 手动生成`}
            {night.startAt ? ` · ${dated(night.startAt)} 开跑` : ' · 确认后马上跑'}
            {night.deadlineAt ? ` · ${dated(night.deadlineAt)} 截止` : ''}
          </span>
        </div>
        <span className={`nw-night-status nw-tone-${status.tone}`}>{status.spin ? <span className="nw-spin" aria-hidden="true" /> : null}{status.label}</span>
      </div>
      {current ? <StepStrip step={status.step} done={done} /> : null}
      <MachinePicker
        value={night.adjust.machines ?? night.machines}
        machineCards={night.adjust.machineCards ?? night.machineCards}
        base={night.machines}
        baseMachineCards={night.machineCards}
        label="机器和卡"
        servers={servers}
        disabled={!editable}
        saving={Boolean(busy)}
        onChange={({ machines, machineCards }) => act('adjust:machines', { action: 'adjust', machines, machineCards })}
      />
      {expired && abandonable ? <p className="nw-warn-text">已过截止时间，不能开跑。放弃后可重新设置时间。</p> : null}
      {night.problems.length && !night.updating ? (
        <div className="nw-alert nw-alert-warn" role="alert"><span>{running ? '计划还没照你的调整改好' : '还不能确认'}：{night.problems.join('；')}。</span></div>
      ) : null}
      {night.stage === 'discuss' || (night.stage === 'writing' && plan.tasks.length === 0 && !night.updating) ? (
        <p className="nw-night-wait"><span className="nw-spin" aria-hidden="true" /> Router 正在按作业单排班、生成计划…</p>
      ) : null}
      {plan ? (
        <>
          <Timeline tasks={[...plan.tasks, ...incoming]} run={night.run} night={night} origin={origin} now={now} />
          <div className="nw-night-section">
            <span className="nw-night-section-title">要跑 <span className="nw-dim">{plan.tasks.length}</span></span>
            {addable && data ? <AddJob jobs={data.jobs} night={night} adjust={adjust} /> : null}
          </div>
          <RunList night={night} editable={editable} addable={addable} adjust={adjust} jobs={data?.jobs ?? []} />
          {notRunEntries(night).length ? <div className="nw-night-section"><span className="nw-night-section-title">不跑 <span className="nw-dim">{notRunEntries(night).length}</span></span></div> : null}
          <NotRunList night={night} addable={addable} adjust={adjust} />
        </>
      ) : null}
      <Unselected analysis={night.analysis} selected={selected} />
      <PrList prs={night.analysis?.prs ?? night.prs} />
      {night.run?.finalReport ? (
        <details className="nw-night-report" open={current}>
          <summary>最终报告</summary>
          <Markdown text={night.run.finalReport} />
        </details>
      ) : null}
      {current && night.pending ? (
        <div className="nw-adjust">
          <span><strong>已调整 {changes.count} 处</strong>：{changes.text}</span>
          <button type="button" className="nw-btn nw-btn-primary" disabled={Boolean(busy)} title={running ? '一次交给 Router，它加进这次执行、按新顺序排班，不用再确认' : '一次交给 Router，它改好计划后你再确认'} onClick={() => act('submit', { action: 'submit' })}>
            {busy === 'submit' ? <span className="nw-spin" aria-hidden="true" /> : null}{running ? '交给 Router' : '让 Router 按调整更新计划'}
          </button>
          <button type="button" className="nw-btn" disabled={Boolean(busy)} onClick={() => act('discard', { action: 'discard' })}>撤销调整</button>
        </div>
      ) : null}
      {current && night.updating && !night.pending ? (
        <div className="nw-adjust nw-adjust-busy"><span className="nw-spin" aria-hidden="true" /><span>{running ? '已交给 Router，正在按你的调整更新这次执行…' : '已交给 Router，正在按你的调整更新计划，改完再请你确认…'}</span></div>
      ) : night.stage === 'writing' && current && plan.tasks.length ? (
        <p className="nw-night-wait"><span className="nw-spin" aria-hidden="true" /> Router 还在写，写完后才能确认</p>
      ) : null}
      <div className="nw-row nw-night-actions">
        {current && running ? (
          <ConfirmButton
            small={false}
            question="提前结束本次夜航？原 Worker 只做必要收尾，未开始任务记为跳过，已有结果保留？"
            confirmLabel="提前结束"
            busy={busy === 'early-finish'}
            disabled={earlyRequested || Boolean(busy)}
            onConfirm={() => act('early-finish', { action: 'early-finish' })}
          >
            {earlyRequested ? '提前结束已请求' : '提前结束'}
          </ConfirmButton>
        ) : null}
        {night.stage === 'review' && current ? (
          <button type="button" className="nw-btn nw-btn-primary" disabled={Boolean(blocked) || Boolean(busy)} title={blocked || (startsNow ? '确认后马上开始' : '确认后到点自动开跑')} onClick={async () => {
            const view = await act('confirm', { action: 'confirm', planId: plan.id })
            if (view && startsNow) await act('start', { action: 'start' })
          }}>
            {busy === 'confirm' || busy === 'start' ? <span className="nw-spin" aria-hidden="true" /> : null}
            {startsNow ? '确认并现在开始' : '确认计划'}
          </button>
        ) : null}
        {night.stage === 'ready' && current && !night.startedAt && !night.dropped ? (
          <ConfirmButton small={false} question="现在就开始这次夜航？" confirmLabel="开始" busy={busy === 'start'} disabled={Boolean(blocked)} onConfirm={() => act('start', { action: 'start' })}>
            现在开始
          </ConfirmButton>
        ) : null}
        {openSession && night.stage !== 'gone' ? (
          <button type="button" className="nw-link" onClick={() => openSession(night.sessionId)} title="和这一晚的 Router 对话：改计划、问它为什么这样排">打开夜航会话：{sessionLabel(night.sessionId)} ↗</button>
        ) : null}
        {abandonable ? (
          <span className="nw-push">
            <ConfirmButton small question="放弃这次夜航？不会再跑；你加的作业回到下一次夜航上" confirmLabel="放弃" busy={busy === 'abandon'} onConfirm={() => act('abandon', { action: 'abandon' })}>
              放弃
            </ConfirmButton>
          </span>
        ) : null}
      </div>
    </section>
  )
}

/**
 * The next night, not made yet, edited in place: the machines, when it runs,
 * and one editable list of jobs, recommended by the Router or added by hand.
 * Only 现在生成 needs machines; analysis can start before they are picked.
 */
function NextNight({ data, act, busy, now, servers, openSession }) {
  const pending = data.pending
  const save = patch => act('pending', { action: 'pending', ...patch })
  const jobs = pending.jobs.map(item => ({ ...item, job: data.jobs.find(job => job.id === item.id) })).filter(item => item.job)
  const setJobs = next => save({ jobs: next.map(({ id, inputs, scope }) => ({ id, inputs, scope })) })
  const setJob = (id, patch) => setJobs(jobs.map(item => (item.id === id ? { ...item, ...patch } : item)))
  const start = pending.startAt ?? now
  const invalidTime = pending.startAt && start <= now ? '开跑时间已过' : pending.deadlineAt && pending.deadlineAt <= start ? '截止时间必须晚于开跑时间和当前时间' : ''
  const picker = (key, label, off, fallback) => {
    const value = pending[key]
    return (
      <div className="nw-create-when">
        <span className="nw-mpick-label">{label}</span>
        <span className="nw-seg" role="radiogroup" aria-label={label}>
          <button type="button" role="radio" aria-checked={!value} className={value ? '' : 'nw-on'} disabled={working} onClick={() => save({ [key]: '' })}>{off}</button>
          <button type="button" role="radio" aria-checked={Boolean(value)} className={value ? 'nw-on' : ''} disabled={working} onClick={() => save({ [key]: value || fallback })}>定时</button>
        </span>
        {value ? <input key={value} type="datetime-local" className="nw-input" style={{ width: 'auto' }} defaultValue={dated(value).replace(' ', 'T')} aria-label={label} disabled={data.preparing || analyzing} onBlur={event => {
          const at = Date.parse(event.target.value)
          if (!Number.isFinite(at)) event.target.value = dated(value).replace(' ', 'T')
          else if (at !== value) save({ [key]: at })
        }} /> : null}
      </div>
    )
  }
  const feature = data.shared.machineFeature
  const analysis = pending.analysis
  const analyzing = Boolean(data.analyzing) || busy === 'analyze'
  const working = Boolean(busy) || data.preparing || analyzing
  const selected = new Set(jobs.map(item => item.id))
  const others = data.jobs.filter(job => !selected.has(job.id))
  const add = id => setJobs([...jobs, { id, inputs: null, scope: null }])
  const listed = data.shared.jobs.filter(item => data.jobs.some(job => job.id === item.id)).length
  const decisions = new Map(analysis?.decisions.map(item => [item.id, item]))
  const recommended = jobs.filter(item => item.automatic).length
  const always = jobs.filter(item => item.automatic && decisions.get(item.id)?.mode === 'always').length
  const orders = []
  const waiting = data.isRunner ? (data.orders ?? []).filter(row => row.status === 'pending' && row.tasks?.length && !row.problem) : []
  let capacity = 64 - jobs.length
  for (const row of waiting) {
    capacity -= row.tasks.length
    if (capacity < 0) break
    orders.push({ id: row.id, revision: row.revision })
  }
  const empty = jobs.length === 0 && !orders.length
  return (
    <section className="nw-card nw-night nw-night-current">
      <div className="nw-night-head">
        <div className="nw-night-title">
          <h3>下一次夜航</h3>
          <span className="nw-dim">
            {data.next.prepareAt ? `${dated(data.next.prepareAt)} 自动生成（还有 ${until(data.next.prepareAt, now)}）` : data.isRunner ? '今天不再自动生成' : '在这台电脑上跑，点「现在生成」'}
          </span>
        </div>
        <span className="nw-night-status nw-tone-muted" role="status">{analyzing || data.preparing ? <span className="nw-spin" aria-hidden="true" /> : null}{analyzing ? '正在分析 PR' : data.preparing ? '正在生成计划' : '还没生成计划'}</span>
      </div>
      <StepStrip step={0} done={false} />
      <MachinePicker value={pending.machines} machineCards={pending.machineCards} servers={servers} onChange={({ machines, machineCards }) => save({ machines, machineCards })} label="机器和卡" disabled={data.preparing || analyzing} saving={Boolean(busy)} />
      {picker('startAt', '开跑时间', '确认后马上跑', data.next.startAt ?? (Math.floor(now / 60000) + 30) * 60000)}
      {picker('deadlineAt', '截止时间', '不限', (Math.floor(start / 60000) + 480) * 60000)}
      {waiting.length > orders.length ? <p className="nw-warn-text">一轮最多 64 项，按提交顺序整批纳入，剩余 {waiting.length - orders.length} 批任务继续等待。</p> : null}
      {invalidTime ? <p role="alert" className="nw-warn-text">{invalidTime}</p> : pending.deadlineAt ? <p className="nw-hint">可执行约 {until(pending.deadlineAt, start)} · 到点自动提前结束，停止下发并通知执行中的任务收尾。</p> : null}
      <div className="nw-night-section nw-night-picks">
        <span className="nw-night-section-title">回归清单 <span className="nw-dim">{jobs.length}</span></span>
        <button type="button" className="nw-btn nw-btn-sm" disabled={working || !listed || Boolean(data.approval)} title="从夜航名单中选出受影响和必跑的作业，保留手动调整，不生成执行计划" onClick={() => act('analyze', { action: 'analyze' })}>
          {analyzing ? '正在分析 PR…' : analysis ? '重新分析 PR' : '按 PR 选择回归作业'}
        </button>
        <select className="nw-input nw-night-addjob" value="" disabled={working || others.length === 0} aria-label="加一个作业" onChange={event => { if (event.target.value) add(event.target.value) }}>
          <option value="">{others.length ? '+ 加作业…' : '所有作业都加上了'}</option>
          {others.map(job => <option key={job.id} value={job.id}>{jobText(job)}</option>)}
        </select>
      </div>
      {analyzing ? (
        <div className="nw-adjust nw-adjust-busy">
          <span>{data.analyzing?.auto ? '定时夜航' : '本次夜航'}正在分析名单上的 {listed} 个作业{analysis ? '，下方仍是上次的结果' : ''}…</span>
          {data.analyzing?.sessionId && openSession ? <button type="button" className="nw-link" onClick={() => openSession(data.analyzing.sessionId)}>打开分析会话 ↗</button> : null}
          {data.analyzing ? <button type="button" className="nw-btn nw-btn-sm" disabled={Boolean(busy) && busy !== 'analyze'} onClick={() => act('cancel-analysis', { action: 'cancel-analysis', sessionId: data.analyzing.sessionId })}>取消分析</button> : null}
        </div>
      ) : !listed ? <p className="nw-hint">在夜航设置里添加参加分析的作业，也可以直接手动加作业。</p>
        : data.approval ? <p className="nw-warn-text">请先在上方授权本机运行 PR 查询命令。</p>
        : !data.shared.prCommand ? <p className="nw-warn-text">未设置 PR 查询命令。按 PR 生成时，名单上的 {listed} 个作业都会视为可能受影响。</p>
        : !analysis ? <p className="nw-hint">按 PR 从名单的 {listed} 个作业中选出受影响和必跑的作业。可以先分析，再选机器。</p> : null}
      {data.analysisError ? <p role="alert" className="nw-error-text">{data.analysisError}</p> : null}
      {analysis ? (
        <>
          <div className="nw-hint">{dated(analysis.at)} 分析 · 推荐 {recommended - always} 个 · 必跑 {always} 个 · 手动添加 {jobs.length - recommended} 个</div>
          <PrList prs={analysis.prs} />
        </>
      ) : null}
      {jobs.length === 0 ? (!orders.length && !analyzing && analysis ? <p className="nw-hint" role="status">{analysis.decisions.some(item => item.run) ? '已去掉所有推荐作业。' : '本次没有需要测试的作业。'}无需生成计划，也可以手动加作业。</p> : null) : (
        <ul className="nw-night-list">
          {jobs.map(({ id, job, inputs, scope, automatic }, index) => {
            const asked = (job.inputs ?? []).filter(item => item.name !== feature)
            return (
              <li key={id} className="nw-night-row">
                <i className="nw-night-mark nw-night-mark-add" aria-hidden="true" />
                <div className="nw-night-main">
                  <div className="nw-night-line">
                    <strong>{job.name}</strong>
                    {besideName(job) ? <span className="nw-dim">{besideName(job)}</span> : null}
                    {analysis ? <Badge tone={automatic ? 'brand' : 'muted'}>{automatic ? decisions.get(id)?.mode === 'always' ? '必跑' : 'PR 推荐' : '手动添加'}</Badge> : null}
                    {job.inputs?.some(item => item.name === feature) ? <span className="nw-dim">· {feature}和卡由 Router 从上面的授权范围里分</span> : null}
                  </div>
                  <Decision decision={decisions.get(id)} prs={analysis?.prs} />
                  {asked.length ? (
                    <div className="nw-draft-inputs">
                      {asked.map(item => (
                        <label key={item.name} className="nw-draft-input" title={`条件 ${item.name} = ${item.condition}\n填法：${item.input}`}>
                          <span className="nw-dim">{item.name}</span>
                          <input key={inputs?.[item.name] ?? ''} className="nw-input" disabled={working} defaultValue={inputs?.[item.name] ?? ''} placeholder="留空由 Router 按上一次的填" onBlur={event => {
                            const value = event.target.value.trim()
                            if (value !== (inputs?.[item.name] ?? '')) setJob(id, { inputs: { ...inputs, [item.name]: value } })
                          }} />
                        </label>
                      ))}
                    </div>
                  ) : null}
                  {job.goals?.length ? (
                    <div className="nw-night-scope">
                      <ScopeGrid goals={job.goals} value={scope} disabled={working} onChange={next => setJob(id, { scope: next })} />
                    </div>
                  ) : <div className="nw-night-scope nw-dim">没有适用的团队目标</div>}
                </div>
                <span className="nw-night-move">
                  <button type="button" className="nw-btn nw-btn-sm" disabled={working || index === 0} title="往前挪：Router 按作业单从上往下排班" aria-label="往前挪" onClick={() => setJobs(swap(jobs, index, index - 1))}>↑</button>
                  <button type="button" className="nw-btn nw-btn-sm" disabled={working || index === jobs.length - 1} title="往后挪" aria-label="往后挪" onClick={() => setJobs(swap(jobs, index, index + 1))}>↓</button>
                </span>
                <button type="button" className="nw-btn nw-btn-sm" disabled={working} title="不加它了" onClick={() => setJobs(jobs.filter(item => item.id !== id))}>去掉</button>
              </li>
            )
          })}
        </ul>
      )}
      <Unselected analysis={analysis} selected={selected} add={add} disabled={working} />
      <div className="nw-row nw-night-actions">
        <button type="button" className="nw-btn nw-btn-primary" disabled={working || Boolean(invalidTime) || empty || pending.machines.length === 0} title={empty ? '先加作业' : pending.machines.length === 0 ? '先选机器' : 'Router 把这些作业排到今晚授权的机器和卡上，出好计划后在这里确认'} onClick={() => act('prepare', { action: 'prepare', orders, connectionId: data.connectionId })}>
          {busy === 'prepare' || data.preparing ? <span className="nw-spin" aria-hidden="true" /> : null}
          现在生成
        </button>
        {!empty ? <span className="nw-dim">{pending.machines.length === 0 ? '先选机器' : orders.length ? `含 ${orders.length} 批团队已确认任务，不再查 PR。` : '只按当前清单生成计划，不再查 PR。'}</span> : null}
        {pending.edited ? (
          <span className="nw-push">
            <ConfirmButton small disabled={working} question="清空回归清单和分析结果，机器和时间回到夜航设置？" confirmLabel="清空" busy={busy === 'pending-reset'} onConfirm={() => act('pending-reset', { action: 'pending', reset: true })}>清空</ConfirmButton>
          </span>
        ) : null}
      </div>
    </section>
  )
}

// Until the runner imports a submission, task ids and dependencies are local
// to that submission. The timeline uses a single namespace for the whole night.
function incomingOrders(data, live) {
  const included = new Set(live?.plan?.tasks.map(task => task.orderItem))
  return (data.orders ?? []).filter(row => !included.has(row.id) && ['pending', 'planning', 'scheduled', 'running'].includes(row.status)).map(row => ({
    ...row,
    tasks: (row.tasks ?? []).map(task => ({
      ...task,
      id: `${row.id}:${task.id}`,
      dependsOn: (task.dependsOn ?? []).map(id => `${row.id}:${id}`),
      orderItem: row.id,
      submitter: row.submitter,
      limitMinutes: task.limitMinutes ?? task.steps?.reduce((sum, step) => sum + (step.limitMinutes ?? 0), 0),
    })),
  }))
}

function TeamOrders({ data, orders, live, incoming, act, busy, reload, openSession, now }) {
  const [editing, setEditing] = React.useState(false)
  const { shared, connectionId } = data
  const pool = live ? { ...shared, machines: live.machines, machineCards: live.machineCards, machineFeature: live.machineFeature } : shared
  const start = live?.startAt ?? data.next.startAt
  const legacy = (data.orders ?? []).filter(row => (row.status === 'done' && !row.tasks?.length) || row.status === 'not-run')
  return (
    <>
      <section className="nw-card nw-night">
        <div className="nw-night-head">
          <div className="nw-night-title">
            <h3>团队夜航作业单</h3>
            {shared.runner ? <span className="nw-dim">执行机 {shared.runner}{start ? ` · ${dated(start)} 开跑` : ''}{live?.deadlineAt ? ` · ${dated(live.deadlineAt)} 截止` : shared.deadlineAt ? ` · ${shared.deadlineAt} 截止` : ''}</span> : <span className="nw-warn-text">尚未指定团队执行机</span>}
          </div>
          {!editing ? <button type="button" className="nw-btn nw-btn-primary" disabled={Boolean(busy || data.ordersError || !shared.runner)} onClick={() => setEditing(true)}>＋ 添加任务</button> : null}
        </div>
        {data.ordersError ? <p className="nw-warn-text" role="alert">{data.ordersError}</p> : null}
        {!live && !editing ? <MachinePicker value={pool.machines} machineCards={pool.machineCards} label="机器和卡" disabled /> : null}
        {!live?.plan ? <Timeline tasks={incoming} night={pool} origin={Math.max(now, start ?? 0)} now={now} /> : null}
        {!orders.length && !live && !editing && !data.ordersError ? <p className="nw-hint">还没有已确认的任务。选作业或直接描述要验证的问题，让本机夜班出任务，检视确认后加入夜航。</p> : null}
        {orders.map(row => (
          <article key={row.id}>
            <div className="nw-night-section">
              <strong>{row.submitter}</strong>
              <span className="nw-dim">{dated(row.createdAt)} · {row.tasks.length ? `${row.tasks.length} 项任务` : '旧版需求'}</span>
              {row.tasks.length ? <Badge tone="success">{row.status === 'running' ? '执行中' : '已确认'}</Badge> : null}
              {row.submitter === data.teamUser && row.status === 'pending' ? (
                <ConfirmButton key={row.revision} small question="撤回这次提交？" confirmLabel="撤回" busy={Boolean(busy)} onConfirm={async () => {
                  const reply = await act('retract-order', { action: 'retract-order', connectionId, id: row.id, revision: row.revision }, { keep: true })
                  if (reply) void reload()
                }}>撤回</ConfirmButton>
              ) : null}
            </div>
            {row.text ? <p className="nw-night-why">{row.text}</p> : null}
            {row.problem || !row.tasks.length ? <p className="nw-warn-text">{row.problem || '没有已确认的任务，请撤回后重新规划。'}</p> : null}
            <RunList night={pool} submitted={row.tasks} />
            {row.result ? <p className="nw-night-summary">{row.result}</p> : null}
          </article>
        ))}
        {legacy.length ? <details><summary>未执行及旧版提交 · {legacy.length}</summary>{legacy.map(row => <p className="nw-night-summary" key={row.id}>{row.submitter} · {dated(row.createdAt)} · {row.text}<br />{row.result || '没有结果'}</p>)}</details> : null}
      </section>
      {editing ? <WorkOrder nightOnly shared={pool} connectionId={connectionId} catalog={data.jobs} onCancel={() => setEditing(false)} onSent={(_, reply) => {
        setEditing(false)
        openSession(reply.sessionId)
      }} /> : null}
    </>
  )
}

function PastNights({ nights, onOpen, now }) {
  if (nights.length === 0) return null
  return (
    <section className="nw-card">
      <div className="nw-card-head"><h3>以前的夜航</h3></div>
      <ul className="nw-ov-list nw-night-past">
        {nights.map(night => {
          const status = nightStatus(night, now)
          return (
            <li key={night.sessionId}>
              <button type="button" className="nw-night-pastrow" onClick={() => onOpen(night.sessionId)}>
                <strong>{dayLabel(night.date)} {hhmm(night.at)}</strong>
                <Badge tone={status.tone}>{status.label}</Badge>
                <span className="nw-dim">{night.plan ? `跑 ${night.plan.tasks.length} 个${night.plan.notRun.length ? ` · 不跑 ${night.plan.notRun.length} 个` : ''}` : '没有计划'}{(night.analysis?.prs ?? night.prs)?.list ? ` · 参考 ${(night.analysis?.prs ?? night.prs).list.length} 个 PR` : ''}</span>
                <span className="nw-push nw-dim">查看 ›</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ------------------------------------------------------------ settings

/** The team's PR command waiting for the runner's go-ahead. */
function Approval({ approval, act, busy }) {
  return (
    <div className="nw-srv-approve">
      <p><strong>{approval.first ? '团队已设置夜航的 PR 查询命令' : '夜航的 PR 查询命令改了'}</strong>。它会在这台电脑上运行，确认后夜航才用它查 PR：</p>
      <pre className="nw-srv-command">{approval.command}</pre>
      <div className="nw-row">
        <button type="button" className="nw-btn nw-btn-sm nw-btn-primary" disabled={Boolean(busy)} onClick={() => act('approve', { approve: approval.command })}>授权在本机运行</button>
      </div>
    </div>
  )
}

const MODE_OPTIONS = [['', '不参加'], ['changed', '有改动才跑'], ['always', '每晚必跑']]

function Settings({ data, act, busy, servers, onClose }) {
  const [form, setForm] = React.useState(() => ({ ...structuredClone(data.shared), expectedVersion: data.sharedVersion }))
  const [query, setQuery] = React.useState('')
  const [tried, setTried] = React.useState(null)
  const set = patch => setForm(current => ({ ...current, ...patch }))
  const entry = id => form.jobs.find(item => item.id === id)
  const setMode = (job, mode) => set({
    jobs: mode
      ? (entry(job.id) ? form.jobs.map(item => (item.id === job.id ? { ...item, mode } : item)) : [...form.jobs, { id: job.id, name: job.name, mode, inputs: {} }])
      : form.jobs.filter(item => item.id !== job.id),
  })
  const setInput = (job, name, value) => set({ jobs: form.jobs.map(item => (item.id === job.id ? { ...item, inputs: { ...item.inputs, [name]: value } } : item)) })
  const needle = query.trim().toLowerCase()
  const shown = data.jobs.filter(job => !needle || [job.name, ...job.conditions.map(item => item.value)].some(value => String(value).toLowerCase().includes(needle)))
  const inputFeatures = data.features.filter(feature => feature.input)
  const save = async event => {
    event.preventDefault()
    if (await act('save', { shared: form })) onClose()
  }
  const tryCommand = async () => {
    setTried({ pending: true })
    const reply = await act('try', { action: 'try', command: form.prCommand }, { keep: true })
    setTried(reply ?? null)
  }
  return (
    <form className="nw-card nw-night-settings" onSubmit={save} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="nw-card-head"><h3>夜航设置</h3><span className="nw-dim">团队共用</span></div>

      <div className="nw-set-row">
        <span className="nw-set-label">执行机</span>
        <div className="nw-set-value">
          <strong>{form.runner || '还没指定'}</strong>
          {form.runner !== data.me ? <button type="button" className="nw-btn nw-btn-sm" onClick={() => set({ runner: data.me })}>设为这台电脑（{data.me}）</button> : <span className="nw-dim">就是这台电脑</span>}
          <p className="nw-hint">只有执行机按时自动分析 PR 并生成计划，夜里要开着 DSH。手动按 PR 生成作业单不需要指定执行机。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">时间</span>
        <div className="nw-set-value">
          <label className="nw-set-inline">每天 <input className="nw-input" type="time" value={form.prepareAt} onChange={event => set({ prepareAt: event.target.value })} /> 生成今晚的计划</label>
          <label className="nw-set-inline">截止 <input className="nw-input" type="time" value={form.deadlineAt ?? ''} onChange={event => set({ deadlineAt: event.target.value })} />（开跑后首次到点，留空不限）</label>
          <label className="nw-set-inline">确认后 <input className="nw-input" type="time" value={form.startAt} onChange={event => set({ startAt: event.target.value })} /> 开跑</label>
          <p className="nw-hint">执行机的本地时间；清空就不自动做，在这里手动点。开跑早于生成时间就是第二天。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">机器和卡</span>
        <div className="nw-set-value">
          <MachinePicker label="默认" value={form.machines} machineCards={form.machineCards} servers={servers} onChange={({ machines, machineCards }) => set({ machines, machineCards })} />
          <label className="nw-set-inline">作业条件里表示机器的特性
            <select className="nw-input" value={form.machineFeature} onChange={event => set({ machineFeature: event.target.value })}>
              {[...new Set([form.machineFeature, ...inputFeatures.map(feature => feature.name)])].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <p className="nw-hint">每晚生成前可以改。点机器选整台，点卡只授权部分卡；Router 和 Worker 都不能超出，超出的计划会被拒绝。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">名单</span>
        <div className="nw-set-value">
          <div className="nw-row nw-set-listbar">
            <input className="nw-input" type="search" placeholder="搜索作业" value={query} onChange={event => setQuery(event.target.value)} />
            <span className="nw-dim">参加 {form.jobs.length} 个 · 每晚必跑 {form.jobs.filter(item => item.mode === 'always').length} 个</span>
            <button type="button" className="nw-link" onClick={() => set({ jobs: data.jobs.map(job => entry(job.id) ?? { id: job.id, name: job.name, mode: 'changed', inputs: {} }) })}>全部参加</button>
          </div>
          <ul className="nw-set-jobs">
            {shown.map(job => {
              const item = entry(job.id)
              const fixed = job.inputs.filter(input => input.name !== form.machineFeature)
              return (
                <li key={job.id} className={item ? 'nw-on' : ''}>
                  <div className="nw-set-job">
                    <strong>{job.name}</strong>
                    {besideName(job) ? <span className="nw-dim">{besideName(job)}</span> : null}
                    <span className="nw-seg nw-push" role="radiogroup" aria-label={`「${job.name}」夜航`}>
                      {MODE_OPTIONS.map(([mode, label]) => (
                        <button key={mode} type="button" role="radio" aria-checked={(item?.mode ?? '') === mode} className={(item?.mode ?? '') === mode ? 'nw-on' : ''} onClick={() => setMode(job, mode)}>{label}</button>
                      ))}
                    </span>
                  </div>
                  {item && fixed.length ? (
                    <div className="nw-set-fixed">
                      {fixed.map(input => (
                        <label key={input.name} className="nw-set-inline">{input.name}
                          <input className="nw-input" value={item.inputs[input.name] ?? ''} placeholder={`留空由 Router 按${input.input || '作业文档'}填`} onChange={event => setInput(job, input.name, event.target.value)} />
                        </label>
                      ))}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
          <p className="nw-hint">手动分析和定时夜航共用这份名单。「有改动才跑」按目标和表格行上次有效测试的版本判断；有相关改动、还没测过或拿不准的都选上。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">PR 查询</span>
        <div className="nw-set-value">
          <textarea className="nw-input nw-mono nw-set-command" rows={2} value={form.prCommand} placeholder={'gh pr list -R 组织/仓库 --state merged --search "merged:>={since}" --limit 200 --json number,title,author,mergedAt,baseRefName,url,mergeCommit,changedFiles,files'} onChange={event => set({ prCommand: event.target.value })} />
          <div className="nw-row">
            <label className="nw-set-inline">超时 <input className="nw-input nw-srv-timeout" type="number" min={5} max={600} value={form.prTimeoutSeconds} onChange={event => set({ prTimeoutSeconds: Number(event.target.value) })} /> 秒</label>
            <button type="button" className="nw-btn nw-btn-sm" disabled={!form.prCommand.trim() || tried?.pending} onClick={tryCommand}>{tried?.pending ? <span className="nw-spin" aria-hidden="true" /> : null}试运行（最近 7 天）</button>
          </div>
          {tried && !tried.pending ? (
            tried.error
              ? <p className="nw-error-text">{tried.error}</p>
              : <div className="nw-hint">查到 {tried.count} 个 PR{tried.prs.length ? '：' : '。'}{tried.prs.map(pr => <div key={`${pr.repo}#${pr.number}`}>#{pr.number} {pr.title} <span className="nw-dim">· {pr.author} · {pr.base} · {pr.fileCount} 个文件</span></div>)}</div>
          ) : null}
          <details>
            <summary className="nw-dim">命令要输出什么</summary>
            <pre className="nw-srv-command">{data.contract}</pre>
          </details>
        </div>
      </div>

      <div className="nw-row">
        <button type="submit" className="nw-btn nw-btn-primary" disabled={busy === 'save' || !data.canEditShared}>{busy === 'save' ? <span className="nw-spin" aria-hidden="true" /> : null}保存</button>
        <button type="button" className="nw-btn" onClick={onClose}>取消</button>
      </div>
    </form>
  )
}

/** The settings in one line, with 修改. */
function SettingsLine({ data, onEdit }) {
  const shared = data.shared
  return (
    <section className="nw-card nw-night-setline">
      <span className="nw-dim">夜航设置</span>
      <span>执行机 <strong>{shared.runner || '未指定'}</strong></span>
      <span>{shared.prepareAt || '—'} 生成 · {shared.startAt || '—'} 开跑 · {shared.deadlineAt || '不限'} 截止</span>
      <span>名单 {shared.jobs.length} 个作业</span>
      <span>默认资源 {machinePoolText(shared.machines, shared.machineCards) || '无'}</span>
      <span>{shared.prCommand ? 'PR 查询已设' : <span className="nw-warn-text">没设 PR 查询</span>}</span>
      <button type="button" className="nw-link nw-push" onClick={onEdit}>{data.canEditShared ? '修改' : '查看'}</button>
    </section>
  )
}

export function NightlyPage({ openSession, sessionLabel }) {
  const { data, error, busy, act, actionError, clearError, reload } = useNightly()
  const now = useNow()
  const snapshot = useServers()
  const servers = snapshot.error ? [] : (snapshot.data?.servers ?? []).filter(server => !server.hidden)
  const [editing, setEditing] = React.useState(false)
  const [opened, setOpened] = React.useState(null)
  React.useEffect(() => { setOpened(null); setEditing(false) }, [data?.connectionId])

  if (!data) return error ? <p className="nw-error-text">{error}</p> : <p className="nw-hint">正在读取…</p>
  const ready = data.configured
  // Only a local Session can be opened or controlled. Prefer it over its own
  // published copy, except when the Session is gone and the team kept results.
  const local = new Map([data.night, ...data.nights].filter(item => item && item.stage !== 'gone').map(item => [item.sessionId, item]))
  const all = new Map([...data.nights, ...(data.sharedNights ?? []), ...local.values()].map(item => [item.sessionId, item]))
  const sorted = [...all.values()].sort((a, b) => b.at - a.at)
  const newest = sorted[0]
  const ongoing = newest && !newest.dropped && !['gone', 'stopped', 'done'].includes(newest.stage)
  const live = data.live ? data.night : ongoing ? newest : null
  // Mirror the runner's six-hour result card. Older reports stay in history.
  const latest = live ?? (newest && !newest.dropped && newest.stage !== 'gone' && now - (newest.run?.endedAt ?? newest.at) < 6 * 3_600_000 ? newest : null)
  const history = sorted.filter(item => item !== live)
  const night = all.get(opened)
  const orders = incomingOrders(data, live)
  const incoming = orders.flatMap(row => row.problem ? [] : row.tasks)
  const cardProps = { data, act, busy, now, openSession, sessionLabel, servers }
  const showNight = (item, current) => item.stage === 'gone' ? <p className="nw-hint">这次夜航的会话已不在。</p> : (
    <NightCard {...cardProps} night={item} openSession={local.has(item.sessionId) ? openSession : null} current={current && item === data.night && data.live} incoming={current && item === live ? incoming : []} />
  )

  return (
    <>
      {error ? <p role="alert" className="nw-warn-text">{error}</p> : null}
      {actionError ? (
        <div className="nw-alert nw-alert-error" role="alert"><span>{actionError}</span><button type="button" className="nw-x" onClick={clearError} aria-label="关闭">×</button></div>
      ) : null}
      {data.approval ? <Approval approval={data.approval} act={act} busy={busy} /> : null}
      {night ? (
        <>
          <button type="button" className="nw-link nw-back" onClick={() => setOpened(null)}>‹ 回到夜航</button>
          {showNight(night, false)}
        </>
      ) : (
        <>
          <TeamOrders key={data.connectionId ?? data.teamUser} {...cardProps} orders={orders} live={live} incoming={incoming} reload={reload} />
          {latest ? showNight(latest, true) : null}
          {!live && (data.isRunner || !data.shared.runner) ? <NextNight {...cardProps} /> : null}
          {!ready && !editing ? (
            <Empty title="夜航：按 PR 选择要测试的作业">
              在夜航设置里选好名单、填入 PR 查询命令，就能手动分析。需要每天自动生成计划时，再指定执行机和生成时间。
              <span className="nw-row nw-center"><button type="button" className="nw-btn nw-btn-primary" onClick={() => setEditing(true)}>{data.canEditShared ? '设置夜航' : '查看夜航设置'}</button></span>
            </Empty>
          ) : null}
          <PastNights nights={history} onOpen={setOpened} now={now} />
          {editing ? <Settings data={data} act={act} busy={busy} servers={servers} onClose={() => setEditing(false)} /> : ready ? <SettingsLine data={data} onEdit={() => setEditing(true)} /> : null}
        </>
      )}
    </>
  )
}
