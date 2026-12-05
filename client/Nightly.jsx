import React from 'react'

import { sameScope, scopeText } from '../lib/scope.js'
import { request } from './api.js'
import { GOAL_LABEL, goalTone, taskBadge } from './labels.js'
import { ScopeLine, ScopePicker, pickable } from './Scope.jsx'
import { Badge, ConfirmButton, Empty, Markdown, Time } from './ui.jsx'

/**
 * The 作业 page's 夜航 section: tonight's plan on the runner machine, the
 * nights before, and the team's settings.
 *
 * Tonight reads as four steps (生成 → 确认 → 开跑 → 看结果). The Router writes
 * the plan; the user adjusts it on the page (jobs out, jobs in, which goals
 * and rows a job tests, the machines free tonight, picked from the server
 * strip's free cards or typed), each
 * change only noted and undoable, then hands them all to the Router at once
 * and confirms the version it makes.
 * Nights made by hand start as a draft (创建夜航 on the job table, or 新建夜航
 * here; `DraftCard`), edited in place (jobs, what each tests, machines, when)
 * until 让 Router 出计划; then it is a card of its own, on whichever machine
 * made it, adjusted, confirmed and started the same way. One night is under
 * way at a time (the draft, a night made by hand, or tonight's): 新建夜航 is
 * there only when none is, and a night not started may be given up (放弃).
 * A timeline lays the jobs out on their machines by how long each usually
 * takes, so it shows whether the night fits. Once the night runs, each job's
 * row shows how it went and how its goals moved.
 */

const BUSY_POLL_MS = 2_500
const IDLE_POLL_MS = 20_000
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']
const STEPS = ['生成计划', '你来确认', '到点开跑', '看结果']

const two = value => String(value).padStart(2, '0')
const hhmm = at => { const date = new Date(at); return `${two(date.getHours())}:${two(date.getMinutes())}` }
const dayLabel = date => { const [year, month, day] = date.split('-').map(Number); return `${month}月${day}日 周${WEEKDAYS[new Date(year, month - 1, day).getDay()]}` }
const machineTokens = value => String(value ?? '').split(/[\s+,，、;；/]+/).map(item => item.trim()).filter(Boolean)
const minutesText = value => (value >= 60 ? `${Math.floor(value / 60)} 小时${value % 60 ? ` ${Math.round(value % 60)} 分` : ''}` : `${Math.max(1, Math.round(value))} 分钟`)
const until = (at, now) => minutesText(Math.max(0, (at - now) / 60_000))
const conditionsLine = conditions => (conditions ?? []).map(item => item.value).join(' · ')

/** The page's data, polled: briskly while the Router works or the night runs, slowly otherwise. */
function useNightly() {
  const [data, setData] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [busy, setBusy] = React.useState(null)
  const [actionError, setActionError] = React.useState(null)
  const load = React.useCallback(() => request('/nightly').then(next => { setData(next); setError(null) }, cause => setError(cause.message)), [])
  const live = [data?.tonight, ...(data?.manual ?? [])].filter(Boolean)
  const lively = Boolean(data?.preparing || live.some(night => night.updating || (night.stage === 'ready' && night.startedAt) || ['discuss', 'running', 'accepting'].includes(night.stage)))
  React.useEffect(() => {
    void load()
  }, [load])
  React.useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, lively ? BUSY_POLL_MS : IDLE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [load, lively])
  /** POST to /nightly; the reply is the new view (a 试运行 returns its own result instead). */
  const act = React.useCallback(async (key, body, { keep = false } = {}) => {
    setBusy(key)
    setActionError(null)
    try {
      const reply = await request('/nightly', { method: 'POST', body })
      if (!keep) setData(reply)
      return reply
    } catch (cause) {
      setActionError(cause.message)
      return null
    } finally {
      setBusy(null)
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

/** The server strip's last query, for picking machines by their free cards; nothing when it isn't set up here. */
function useServerCards() {
  const [servers, setServers] = React.useState([])
  React.useEffect(() => {
    let cancelled = false
    request('/servers').then(data => { if (!cancelled && data.configured && !data.approval) setServers(data.servers.filter(server => !server.hidden)) }, () => {})
    return () => { cancelled = true }
  }, [])
  return servers
}

/** Where a night stands, as one label and tone. */
function nightStatus(night, now) {
  const counts = night.run?.counts
  if (night.dropped) return { label: '已放弃', tone: 'muted', step: 0 }
  if (night.stage === 'review' || night.stage === 'ready') {
    if (night.updating) return { label: 'Router 正在按调整更新', tone: 'brand', step: 1, spin: true }
    if (night.pending) return { label: '有调整还没交给 Router', tone: 'warn', step: 1 }
  }
  switch (night.stage) {
    case 'gone': return { label: '会话已不在', tone: 'muted', step: 0 }
    case 'discuss': return { label: 'Router 正在分析', tone: 'brand', step: 0, spin: true }
    case 'review':
      return night.late ? { label: '到点了还没确认', tone: 'warn', step: 1 } : { label: '等你确认', tone: 'warn', step: 1 }
    case 'ready':
      if (night.startedAt) return { label: '正在开始', tone: 'brand', step: 2, spin: true }
      if (night.missed) return { label: '错过了开跑时间', tone: 'warn', step: 2 }
      return { label: night.startAt ? `已确认 · ${hhmm(night.startAt)} 开跑${night.startAt > now ? `（还有 ${until(night.startAt, now)}）` : ''}` : '已确认 · 等你点开始', tone: 'success', step: 2 }
    case 'running':
    case 'accepting': return { label: `执行中 ${counts.accepted + counts.skipped}/${counts.total}`, tone: 'brand', step: 2, spin: true }
    case 'done': {
      const bad = counts.failed + counts.blocked
      return night.run?.status === 'stopped' ? { label: '已停止', tone: 'muted', step: 3 } : { label: bad ? `已完成 · ${bad} 个失败` : '已完成', tone: bad ? 'error' : 'success', step: 3 }
    }
    default: return { label: night.stage, tone: 'muted', step: 0 }
  }
}

function StepStrip({ step, done }) {
  return (
    <ol className="nw-night-steps" aria-label="今晚的进度">
      {STEPS.map((label, index) => (
        <li key={label} className={done ? (index === STEPS.length - 1 ? 'nw-now' : 'nw-past') : index < step ? 'nw-past' : index === step ? 'nw-now' : ''}>{index + 1}. {label}</li>
      ))}
    </ol>
  )
}

// ------------------------------------------------------------ machines

/**
 * The machines free tonight as chips; 「+ 机器」 picks more from the server
 * strip (each with its free cards) or takes a name typed in. Chips not in
 * `base` (the machines before the user's changes) are marked as new.
 */
function MachinePicker({ value, onChange, servers, disabled = false, label = '今晚的机器', base = null }) {
  const [typed, setTyped] = React.useState('')
  const menu = React.useRef(null)
  const byName = new Map(servers.map(server => [server.name, server]))
  const free = server => (server?.cards ? `${server.cards.filter(card => card.free).length}/${server.cards.length}` : null)
  const toggle = name => onChange(value.includes(name) ? value.filter(item => item !== name) : [...value, name])
  const add = () => {
    const names = machineTokens(typed).filter(name => !value.includes(name))
    if (names.length) onChange([...value, ...names])
    setTyped('')
  }
  return (
    <div className="nw-mpick">
      <span className="nw-mpick-label">{label}</span>
      {value.length === 0 ? <span className="nw-dim">还没选</span> : null}
      {value.map(name => (
        <span key={name} className={`nw-mchip${base && !base.includes(name) ? ' nw-mchip-new' : ''}`} title={byName.get(name)?.cards ? `${name}：现在空闲 ${free(byName.get(name))} 张卡` : name}>
          <strong>{name}</strong>
          {free(byName.get(name)) && !disabled ? <span className="nw-dim">空闲 {free(byName.get(name))}</span> : null}
          {disabled ? null : <button type="button" className="nw-mchip-x" aria-label={`去掉 ${name}`} onClick={() => toggle(name)}>×</button>}
        </span>
      ))}
      {disabled ? null : (
        <details className="nw-mpick-add" ref={menu}>
          <summary className="nw-link">+ 机器</summary>
          <div className="nw-mpick-menu">
            {servers.length ? (
              <>
                <p className="nw-hint">服务器卡片上的机器，实心是空闲的卡：</p>
                <div className="nw-mpick-servers">
                  {servers.map(server => (
                    <label key={server.name} className={`nw-mpick-server${value.includes(server.name) ? ' nw-on' : ''}`}>
                      <input type="checkbox" checked={value.includes(server.name)} onChange={() => toggle(server.name)} />
                      <strong>{server.name}</strong>
                      {server.cards ? (
                        <span className="nw-srv-pill">{server.cards.map((card, index) => <i key={index} className={`nw-slot${card.free ? ' nw-slot-free' : ''}`} />)}</span>
                      ) : <span className="nw-dim">查不到</span>}
                    </label>
                  ))}
                </div>
              </>
            ) : <p className="nw-hint">服务器卡片没有设查询命令，直接写机器名称：</p>}
            <div className="nw-row">
              <input className="nw-input" value={typed} placeholder="机器名称，多台用空格或 + 隔开" onChange={event => setTyped(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add() } }} />
              <button type="button" className="nw-btn nw-btn-sm" disabled={!typed.trim()} onClick={add}>添加</button>
              <button type="button" className="nw-link" onClick={() => { if (menu.current) menu.current.open = false }}>完成</button>
            </div>
          </div>
        </details>
      )}
    </div>
  )
}

// ------------------------------------------------------------ timeline

/**
 * When each job would run: tasks in plan order, each on its machines after
 * what is already there and after its dependencies, for its usual time (else
 * its limit). Started tasks sit where they really ran.
 */
function layout(tasks, run, feature, origin, now) {
  const laneEnd = new Map()
  const taskEnd = new Map()
  const bars = []
  for (const task of tasks) {
    const machines = machineTokens(task.inputs?.[feature])
    const lanes = machines.length ? machines : ['（未指定）']
    const state = run?.tasks?.[task.id]
    const minutes = task.typicalMinutes ?? task.limitMinutes ?? 10
    const length = Math.max(minutes, 1) * 60_000
    let start
    let end
    if (state?.startedAt) {
      start = state.startedAt
      end = state.endedAt ?? Math.max(now, start + length)
    } else {
      start = Math.max(run ? now : origin, ...lanes.map(lane => laneEnd.get(lane) ?? 0), ...task.dependsOn.map(id => taskEnd.get(id) ?? 0))
      end = start + length
    }
    for (const lane of lanes) laneEnd.set(lane, Math.max(laneEnd.get(lane) ?? 0, end))
    taskEnd.set(task.id, end)
    bars.push({ task, lanes, start, end, state, measured: task.typicalMinutes !== null })
  }
  const from = Math.min(origin, ...bars.map(bar => bar.start))
  // A plan gets at least half an hour of axis; a night that ran gets its own length.
  const ran = bars.every(bar => bar.state?.endedAt)
  const to = Math.max(from + (ran ? 2 : 30) * 60_000, ...bars.map(bar => bar.end))
  return { bars, from, to, lanes: [...laneEnd.keys()] }
}

function barTone(state) {
  if (!state) return 'plan'
  if (state.outcome === 'failed' || state.outcome === 'blocked') return 'error'
  return { pending: 'plan', running: 'brand', review: 'warn', accepted: 'success', skipped: 'muted', cancelled: 'muted' }[state.status] ?? 'plan'
}

function Timeline({ tasks, run, machines, feature, origin, now }) {
  if (tasks.length === 0) return null
  const { bars, from, to, lanes } = layout(tasks, run, feature, origin, now)
  const order = [...machines.filter(name => lanes.includes(name)), ...lanes.filter(name => !machines.includes(name))]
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
        <div className="nw-tl-track">{ticks.map(at => <span key={at} className="nw-tl-tick" style={{ left: x(at) }}>{hhmm(at)}</span>)}</div>
      </div>
      {order.map(lane => (
        <div key={lane} className="nw-tl-lane">
          <span className={`nw-tl-name${machines.includes(lane) || lane === '（未指定）' ? '' : ' nw-tl-outside'}`} title={machines.includes(lane) ? lane : `${lane}：不在今晚的机器里`}>{lane}</span>
          <div className="nw-tl-track">
            {ticks.map(at => <i key={at} className="nw-tl-grid" style={{ left: x(at) }} />)}
            {run?.status === 'running' && now > from && now < to ? <i className="nw-tl-now" style={{ left: x(now) }} /> : null}
            {bars.filter(bar => bar.lanes.includes(lane)).map(bar => (
              <span
                key={bar.task.id}
                className={`nw-tl-bar nw-tl-${barTone(bar.state)}`}
                style={{ left: x(bar.start), width: `max(${((bar.end - bar.start) / span) * 100}%, 4px)` }}
                title={`${bar.task.job?.name ?? bar.task.title}\n${hhmm(bar.start)}–${hhmm(bar.end)}${bar.state?.startedAt ? '' : bar.measured ? '（按以往的耗时估计）' : '（没测过，按计划的时限估计）'}${bar.lanes.length > 1 ? `\n机器 ${bar.lanes.join('+')}` : ''}`}
              >
                {bar.task.job?.name ?? bar.task.title}
              </span>
            ))}
          </div>
        </div>
      ))}
      <p className="nw-hint">
        {run?.status === 'finished' || run?.status === 'stopped'
          ? `${hhmm(run.startedAt)} 开始，${run.endedAt ? `${hhmm(run.endedAt)} 结束` : ''}`
          : `预计 ${hhmm(to)} 全部跑完。同一台机器上的作业排在一起，按各作业以往的耗时估计${guessed ? '，没测过的按计划的时限' : ''}；实际顺序由 Router 安排。`}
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
  const planned = new Set(night.plan.tasks.map(task => task.job?.id))
  const sent = list => (night.updating ? list.map(job => ({ ...job, sent: true })) : [])
  const scopeNow = id => night.plan.tasks.find(task => task.job?.id === id)?.scope ?? null
  return {
    drop: [...night.adjust.drop, ...sent(night.user.out.filter(job => planned.has(job.id)))],
    add: [...night.adjust.add, ...sent(night.user.in.filter(job => !planned.has(job.id)))],
    // Which goals and rows a job is to test, by job id.
    scope: new Map([...sent(night.user.scope.filter(item => !sameScope(item.scope, scopeNow(item.id)))), ...night.adjust.scope].map(item => [item.id, item])),
  }
}

/**
 * What a job tests tonight, and, before the start, 选测哪些 to change it:
 * the picker opens below the row, and 记下 only notes the change, as 不跑 does.
 */
function ScopeRow({ goals, scope, before, change, editable, adjust, jobId }) {
  const [draft, setDraft] = React.useState(undefined)
  if (!goals?.length) return null
  const open = draft !== undefined
  return (
    <>
      <div className="nw-night-scope">
        <ScopeLine goals={goals} scope={scope} />
        {change ? <Badge tone="brand">{change.sent ? '改了测哪些 · 已交给 Router' : '改了测哪些'}</Badge> : null}
        {change ? <span className="nw-dim nw-night-was" title={scopeText(before)}>原来：{scopeText(before)}</span> : null}
        {editable && !change?.sent && !open ? (
          <button type="button" className="nw-link" disabled={adjust.busy} onClick={() => setDraft(scope)}>选测哪些</button>
        ) : null}
        {editable && change && !change.sent && !open ? (
          <button type="button" className="nw-link" disabled={adjust.busy} onClick={() => adjust.scope(jobId, before)}>撤回</button>
        ) : null}
      </div>
      {open ? (
        <div className="nw-night-scopepick">
          <ScopePicker goals={goals} value={draft} onChange={setDraft} disabled={adjust.busy} />
          <div className="nw-row">
            <button type="button" className="nw-btn nw-btn-sm nw-btn-primary" disabled={adjust.busy || sameScope(draft, scope)} title="记下：今晚这样测（交给 Router 前都可以撤回）" onClick={async () => { await adjust.scope(jobId, draft); setDraft(undefined) }}>记下</button>
            <button type="button" className="nw-btn nw-btn-sm" onClick={() => setDraft(undefined)}>取消</button>
          </div>
        </div>
      ) : null}
    </>
  )
}

/** The jobs that run tonight: machines, why, what they test, about how long; once running, how each went. Before the start each can be noted to come out. */
function RunList({ night, editable, adjust, jobs = [] }) {
  const { plan, run, machineFeature } = night
  const coming = onTheWay(night)
  const dropping = new Map(coming.drop.map(job => [job.id, job]))
  const goalsOf = id => jobs.find(job => job.id === id)?.goals ?? []
  return (
    <ul className="nw-night-list">
      {plan.tasks.map(task => {
        const state = run?.tasks?.[task.id]
        const badge = state ? taskBadge(state) : null
        const machines = machineTokens(task.inputs?.[machineFeature])
        const minutes = task.typicalMinutes ?? task.limitMinutes
        const took = state?.startedAt && state.endedAt ? (state.endedAt - state.startedAt) / 60_000 : null
        const out = task.job ? dropping.get(task.job.id) : null
        return (
          <li key={task.id} className={`nw-night-row${out ? ' nw-night-dropping' : ''}`}>
            <i className={`nw-night-mark nw-tl-${barTone(state)}`} aria-hidden="true" />
            <div className="nw-night-main">
              <div className="nw-night-line">
                <strong>{task.job?.name ?? task.title}</strong>
                {task.job ? <span className="nw-dim">{conditionsLine(task.job.conditions)}</span> : null}
                {machines.length ? <span className="nw-night-machines">{machines.map(name => <span key={name} className="nw-mchip nw-mchip-sm">{name}</span>)}</span> : null}
                {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
                {out ? <Badge tone="warn">{out.sent ? '将去掉 · 已交给 Router' : '将去掉'}</Badge> : null}
              </div>
              {task.why ? <div className="nw-night-why">{task.why}</div> : null}
              {task.job && !out ? (
                <ScopeRow
                  goals={task.job.goals}
                  scope={coming.scope.get(task.job.id)?.scope ?? task.scope}
                  before={task.scope}
                  change={coming.scope.get(task.job.id) ?? null}
                  editable={editable}
                  adjust={adjust}
                  jobId={task.job.id}
                />
              ) : null}
              {state?.summary ? <div className="nw-night-summary">{state.summary}</div> : null}
              <GoalChips goals={state?.goals} />
            </div>
            <span className="nw-night-time" title={took !== null ? '这次的用时' : task.typicalMinutes !== null ? '以往的耗时' : '计划的时限（没测过）'}>{took !== null ? `用时 ${minutesText(took)}` : minutes ? `约 ${minutesText(minutes)}` : ''}</span>
            {editable && task.job && !out?.sent ? (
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
            <div className="nw-night-why">{job.sent ? 'Router 正在把它排进计划' : '交给 Router 后排进计划，机器由它分'}</div>
            <ScopeRow goals={goalsOf(job.id)} scope={coming.scope.get(job.id)?.scope ?? null} before={null} change={null} editable={editable && !job.sent} adjust={adjust} jobId={job.id} />
          </div>
          {editable && !job.sent ? <button type="button" className="nw-btn nw-btn-sm" disabled={adjust.busy} onClick={() => adjust.job(job.id, 'undo')}>撤回</button> : null}
        </li>
      ))}
    </ul>
  )
}

/** The listed jobs that don't run tonight, each with why (the Router's, or that the user took it out), and 加上. */
function notRunEntries(night) {
  const planned = new Set(night.plan.tasks.map(task => task.job?.id))
  const adding = new Set(onTheWay(night).add.map(job => job.id))
  const out = new Set(night.user.out.map(job => job.id))
  const theirs = night.plan.notRun.filter(entry => !adding.has(entry.job.id) && !out.has(entry.job.id))
  const mine = night.user.out.filter(job => !planned.has(job.id) && !adding.has(job.id)).map(job => ({ job, reason: '', mine: true }))
  return [...mine, ...theirs]
}

function NotRunList({ night, editable, adjust }) {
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
          {editable ? (
            <button type="button" className="nw-btn nw-btn-sm" disabled={adjust.busy} title="记下：今晚加上它（交给 Router 前都可以撤回）" onClick={() => adjust.job(entry.job.id, 'add')}>加上</button>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

/**
 * Add any job that isn't running tonight: the listed ones left out, and any other job for tonight only
 * (a night made by hand: the ones taken out, and any other). Always there, so adding never depends on what the list happens to hold.
 */
function AddJob({ jobs, night, adjust }) {
  const manual = night.kind === 'manual'
  const running = new Set([...night.plan.tasks.map(task => task.job?.id), ...onTheWay(night).add.map(job => job.id)])
  const left = new Set(notRunEntries(night).map(entry => entry.job.id))
  const label = job => `${job.name}${job.conditions.length ? `（${conditionsLine(job.conditions)}）` : ''}`
  const skipped = jobs.filter(job => left.has(job.id) && !running.has(job.id))
  const others = jobs.filter(job => !left.has(job.id) && !running.has(job.id))
  const none = skipped.length + others.length === 0
  return (
    <select className="nw-input nw-night-addjob" value="" disabled={adjust.busy || none} title={none ? '所有作业今晚都已经在跑' : '记下：今晚加上它'} aria-label="今晚加一个作业" onChange={event => { if (event.target.value) adjust.job(event.target.value, 'add') }}>
      <option value="">{none ? '所有作业今晚都在跑' : '+ 加作业…'}</option>
      {skipped.length ? <optgroup label={manual ? '去掉了的' : '今晚不跑的'}>{skipped.map(job => <option key={job.id} value={job.id}>{label(job)}</option>)}</optgroup> : null}
      {others.length ? <optgroup label={manual ? '其他作业' : '不在夜航名单上的（只加今晚）'}>{others.map(job => <option key={job.id} value={job.id}>{label(job)}</option>)}</optgroup> : null}
    </select>
  )
}

/** The changes noted on the page, in one line: 去掉 A；加上 B；机器去掉 194. Jobs carry their conditions, since names repeat. */
function adjustText(night, jobs = []) {
  const { drop, add, scope, machines } = night.adjust
  const named = job => {
    const conditions = jobs.find(item => item.id === job.id)?.conditions ?? []
    return conditions.length ? `${job.name}（${conditionsLine(conditions)}）` : job.name
  }
  const parts = []
  if (drop.length) parts.push(`去掉 ${drop.map(named).join('、')}`)
  if (add.length) parts.push(`加上 ${add.map(named).join('、')}${scope.some(item => add.some(job => job.id === item.id)) ? `（${scope.filter(item => add.some(job => job.id === item.id)).map(item => `${item.name}只测 ${scopeText(item.scope)}`).join('；')}）` : ''}`)
  for (const item of scope.filter(entry => !add.some(job => job.id === entry.id))) parts.push(`${named(item)}${item.scope ? `只测 ${scopeText(item.scope)}` : '改回测全部目标'}`)
  if (machines) {
    const gone = night.machines.filter(name => !machines.includes(name))
    const added = machines.filter(name => !night.machines.includes(name))
    parts.push(`机器${gone.length ? `去掉 ${gone.join('、')}` : ''}${gone.length && added.length ? '、' : ''}${added.length ? `加上 ${added.join('、')}` : ''}`)
  }
  return { count: drop.length + add.length + scope.filter(item => !add.some(job => job.id === item.id)).length + (machines ? 1 : 0), text: parts.join('；') }
}

function PrList({ prs }) {
  if (!prs) return null
  if (prs.error) return <p className="nw-night-prs-error">PR 查询没有结果：{prs.error}。名单上的作业都当作受影响，全部跑。</p>
  return (
    <details className="nw-night-prs">
      <summary>参考了 {prs.list.length} 个 PR <span className="nw-dim">（{new Date(prs.since).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} 以来合入的）</span></summary>
      {prs.list.length ? (
        <table className="nw-table nw-night-prtable">
          <thead><tr><th>PR</th><th>标题</th><th>作者</th><th>分支</th><th>合入</th><th>改了</th></tr></thead>
          <tbody>
            {prs.list.map(pr => (
              <tr key={`${pr.repo}#${pr.number}`}>
                <td className="nw-mono">{pr.url ? <a className="nw-link" href={pr.url} target="_blank" rel="noreferrer">{pr.repo ? `${pr.repo}` : ''}#{pr.number}</a> : `#${pr.number}`}</td>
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
  )
}

/**
 * One night, from its Session: the plan the Router wrote and the user's
 * changes to it, or, once it ran, how it went. Changes are only noted (jobs
 * out, jobs in, the machines) until 「让 Router 按调整更新计划」 hands them to
 * the Router at once; the Router's new version is then confirmed. `current`
 * for a night still to come or going (tonight's, or one made by hand), which
 * is `editable` before it starts. Actions on a night made by hand name its Session.
 */
function NightCard({ night, data, act: send, busy: busyKey, now, openSession, sessionLabel, servers, current }) {
  const manual = night.kind === 'manual'
  // A night made by hand: its actions say which night, and its busy keys are its own.
  const key = name => (manual ? `${night.sessionId}:${name}` : name)
  const act = (name, body) => send(key(name), manual ? { ...body, session: night.sessionId } : body)
  const busy = busyKey && (!manual || busyKey.startsWith(`${night.sessionId}:`)) ? busyKey.slice(manual ? night.sessionId.length + 1 : 0) : busyKey ? 'other' : null
  const status = nightStatus(night, now)
  const plan = night.plan
  const editable = current && Boolean(plan) && ['review', 'ready'].includes(night.stage) && !night.startedAt
  const abandonable = current && ['discuss', 'review', 'ready'].includes(night.stage) && !night.startedAt
  const origin = night.run?.startedAt ?? night.startAt ?? now
  const done = night.stage === 'done'
  const changes = adjustText(night, data?.jobs)
  const blocked = night.pending ? '先把调整交给 Router，或者撤销调整' : night.updating ? 'Router 还在按你的调整改计划' : night.problems.length ? '先解决上面的问题' : ''
  // A night made by hand without a time starts once confirmed; any night past its time is offered the same.
  const startsNow = night.late || (manual && !night.startAt)
  const adjust = {
    busy: Boolean(busy),
    job: (job, change) => act(`adjust:${job}`, { action: 'adjust', job, change }),
    scope: (job, scope) => act(`adjust:${job}`, { action: 'adjust', job, change: 'scope', scope }),
  }
  return (
    <section className={`nw-card nw-night${current ? ' nw-night-current' : ''}${manual ? ' nw-night-manual' : ''}`}>
      <div className="nw-night-head">
        <div className="nw-night-title">
          <h3>{manual ? `手动夜航 · ${dayLabel(night.date)} ${hhmm(night.at)}` : `${current ? '今晚 · ' : ''}${dayLabel(night.date)}`}</h3>
          <span className="nw-dim">
            {manual ? `${hhmm(night.at)} 从作业表创建` : night.by === 'auto' ? `${hhmm(night.at)} 自动生成` : `${hhmm(night.at)} 手动生成`}
            {night.startAt ? ` · ${hhmm(night.startAt)} 开跑` : manual ? ' · 确认后马上跑' : ''}
            {plan ? ` · 计划 v${plan.version}` : ''}
          </span>
        </div>
        <span className={`nw-night-status nw-tone-${status.tone}`}>{status.spin ? <span className="nw-spin" aria-hidden="true" /> : null}{status.label}</span>
      </div>
      {current ? <StepStrip step={status.step} done={done} /> : null}
      <MachinePicker
        value={night.adjust.machines ?? night.machines}
        base={night.machines}
        label={manual ? '机器' : '今晚的机器'}
        servers={servers}
        disabled={!editable}
        onChange={machines => act('adjust:machines', { action: 'adjust', machines })}
      />
      {night.problems.length && !night.updating ? (
        <div className="nw-alert nw-alert-warn" role="alert"><span>还不能确认：{night.problems.join('；')}。</span></div>
      ) : null}
      {night.stage === 'discuss' ? (
        <p className="nw-night-wait"><span className="nw-spin" aria-hidden="true" /> {manual ? `Router 正在读你选的 ${night.list.length} 个作业、往机器上排…` : `Router 正在读名单上的作业、对照 ${night.prs?.list?.length ?? 0} 个 PR 判断今晚跑哪些…`}</p>
      ) : null}
      {plan ? (
        <>
          <Timeline tasks={plan.tasks} run={night.run} machines={night.machines} feature={night.machineFeature} origin={origin} now={now} />
          <div className="nw-night-section">
            <span className="nw-night-section-title">要跑 <span className="nw-dim">{plan.tasks.length}</span></span>
            {editable && data ? <AddJob jobs={data.jobs} night={night} adjust={adjust} /> : null}
          </div>
          <RunList night={night} editable={editable} adjust={adjust} jobs={data?.jobs ?? []} />
          {notRunEntries(night).length ? <div className="nw-night-section"><span className="nw-night-section-title">不跑 <span className="nw-dim">{notRunEntries(night).length}</span></span></div> : null}
          <NotRunList night={night} editable={editable} adjust={adjust} />
        </>
      ) : null}
      <PrList prs={night.prs} />
      {night.run?.finalReport ? (
        <details className="nw-night-report" open={current}>
          <summary>最终报告</summary>
          <Markdown text={night.run.finalReport} />
        </details>
      ) : null}
      {current && night.pending ? (
        <div className="nw-adjust">
          <span><strong>已调整 {changes.count} 处</strong>：{changes.text}</span>
          <button type="button" className="nw-btn nw-btn-primary" disabled={Boolean(busy)} title="一次交给 Router，它改好计划后你再确认" onClick={() => act('submit', { action: 'submit' })}>
            {busy === 'submit' ? <span className="nw-spin" aria-hidden="true" /> : null}让 Router 按调整更新计划
          </button>
          <button type="button" className="nw-btn" disabled={Boolean(busy)} onClick={() => act('discard', { action: 'discard' })}>撤销调整</button>
        </div>
      ) : null}
      {current && night.updating && !night.pending ? (
        <div className="nw-adjust nw-adjust-busy"><span className="nw-spin" aria-hidden="true" /><span>已交给 Router，正在按你的调整更新计划…</span></div>
      ) : null}
      <div className="nw-row nw-night-actions">
        {night.stage === 'review' && current ? (
          <button type="button" className="nw-btn nw-btn-primary" disabled={Boolean(blocked) || Boolean(busy)} title={blocked || (startsNow ? '确认后马上开始' : '确认后到点自动开跑')} onClick={async () => {
            const view = await act('confirm', { action: 'confirm', planId: plan.id, version: plan.version })
            if (view && startsNow) await act('start', { action: 'start' })
          }}>
            {busy === 'confirm' || busy === 'start' ? <span className="nw-spin" aria-hidden="true" /> : null}
            {startsNow ? '确认并现在开始' : manual ? '确认计划' : '确认今晚的计划'}
          </button>
        ) : null}
        {night.stage === 'ready' && current && !night.startedAt ? (
          <ConfirmButton small={false} question={manual ? '现在就开始这次夜航？' : '现在就开始今晚的夜航？'} confirmLabel="开始" busy={busy === 'start'} disabled={Boolean(blocked)} onConfirm={() => act('start', { action: 'start' })}>
            现在开始
          </ConfirmButton>
        ) : null}
        {openSession && night.stage !== 'gone' ? (
          <button type="button" className="nw-link" onClick={() => openSession(night.sessionId)} title="和这一晚的 Router 对话：改计划、问它为什么这样排">打开夜航会话：{sessionLabel(night.sessionId)} ↗</button>
        ) : null}
        {abandonable ? (
          <span className="nw-push nw-row">
            {editable && data?.isRunner && !manual ? (
              <ConfirmButton small question="重新查 PR、新开一个会话从头生成？" confirmLabel="重新生成" busy={busy === 'prepare'} onConfirm={() => act('prepare', { action: 'prepare', machines: night.adjust.machines ?? night.machines })}>
                重新生成
              </ConfirmButton>
            ) : null}
            <ConfirmButton small question={manual ? '放弃这次夜航？不会再跑，之后可以新建一次' : '放弃今晚的夜航？今晚不再跑'} confirmLabel="放弃" busy={busy === 'abandon'} onConfirm={() => act('abandon', { action: 'abandon' })}>
              放弃
            </ConfirmButton>
          </span>
        ) : null}
      </div>
    </section>
  )
}

/** Before tonight is prepared: the machines to give the Router, and 现在生成. */
function NotYet({ data, act, busy, now, servers }) {
  const [machines, setMachines] = React.useState(data.shared.machines)
  React.useEffect(() => setMachines(data.shared.machines), [data.shared.machines])
  const listed = data.shared.jobs.length
  const always = data.shared.jobs.filter(item => item.mode === 'always').length
  // A night made by hand (or its draft) under way holds tonight's back.
  const held = data.underWay === 'draft' ? '上面有一份手动夜航的草稿' : data.underWay === 'manual' ? '上面的手动夜航还没结束' : ''
  return (
    <section className="nw-card nw-night nw-night-current">
      <div className="nw-night-head">
        <div className="nw-night-title">
          <h3>今晚 · {dayLabel(new Date(now).toLocaleDateString('sv-SE'))}</h3>
          <span className="nw-dim">
            {data.next.prepareAt ? `${hhmm(data.next.prepareAt)} 自动生成（还有 ${until(data.next.prepareAt, now)}）` : '今天不再自动生成'}
            {data.next.startAt ? ` · ${hhmm(data.next.startAt)} 开跑` : ''}
          </span>
        </div>
        <span className="nw-night-status nw-tone-muted">{data.preparing ? <span className="nw-spin" aria-hidden="true" /> : null}{data.preparing ? '正在生成' : '还没生成'}</span>
      </div>
      <StepStrip step={0} done={false} />
      <MachinePicker value={machines} servers={servers} onChange={setMachines} />
      <p className="nw-hint">名单上 {listed} 个作业（{always} 个每晚必跑）。生成时先查这些作业上次测过以后合入的 PR，再由 Router 判断今晚跑哪些、用哪几台机器，出好计划请你确认。</p>
      {held ? <p className="nw-hint">{held}，同时只能有一次夜航：它结束或放弃以后才生成今晚的计划（到时间也不自动生成）。</p> : null}
      <div className="nw-row">
        <button type="button" className="nw-btn nw-btn-primary" disabled={Boolean(busy) || data.preparing || machines.length === 0 || listed === 0 || Boolean(held)} onClick={() => act('prepare', { action: 'prepare', machines })}>
          {busy === 'prepare' || data.preparing ? <span className="nw-spin" aria-hidden="true" /> : null}
          现在生成今晚的计划
        </button>
        {machines.length === 0 ? <span className="nw-dim">先选今晚可用的机器</span> : null}
      </div>
    </section>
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
                <strong>{dayLabel(night.date)}{night.kind === 'manual' ? ` ${hhmm(night.at)}` : ''}</strong>
                {night.kind === 'manual' ? <Badge>手动</Badge> : null}
                <Badge tone={status.tone}>{status.label}</Badge>
                <span className="nw-dim">{night.plan ? `跑 ${night.plan.tasks.length} 个${night.kind === 'manual' ? '' : ` · 不跑 ${night.plan.notRun.length} 个`}` : '没有计划'}{night.prs?.list ? ` · 参考 ${night.prs.list.length} 个 PR` : ''}</span>
                <span className="nw-push nw-dim">查看 ›</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ------------------------------------------------------------ 手动夜航的草稿

/**
 * A night being made by hand, edited in place before any Router sees it: the
 * machines, when it runs, and the jobs, each with its other inputs and what it
 * tests (选测哪些 opens the picker under it). Every change is saved to the
 * draft at once; 让 Router 出计划 makes it a night, 放弃 drops it.
 */
function DraftCard({ draft, data, act, busy, servers }) {
  const save = patch => act(`draft:${draft.id}`, { action: 'draft-save', draft: draft.id, ...patch })
  const jobs = draft.jobs.map(item => ({ ...item, job: data.jobs.find(job => job.id === item.id) })).filter(item => item.job)
  const setJobs = next => save({ jobs: next.map(({ id, inputs, scope }) => ({ id, inputs, scope })) })
  const setJob = (id, patch) => setJobs(jobs.map(item => (item.id === id ? { ...item, ...patch } : item)))
  // The job whose scope is being picked, and the pick so far; saved on 完成.
  const [picking, setPicking] = React.useState(null)
  const [time, setTime] = React.useState(draft.startAt || data.shared.startAt || '22:00')
  const timed = Boolean(draft.startAt)
  const feature = data.shared.machineFeature
  const working = Boolean(busy)
  const others = data.jobs.filter(job => !draft.jobs.some(item => item.id === job.id))
  const submitKey = `draft:${draft.id}:submit`
  const dropKey = `draft:${draft.id}:drop`
  return (
    <section className="nw-card nw-night nw-night-current nw-night-manual nw-night-draft">
      <div className="nw-night-head">
        <div className="nw-night-title">
          <h3>手动夜航 · 草稿</h3>
          <span className="nw-dim">{hhmm(draft.at)} 创建 · 在这台电脑上跑 · 改好后交给 Router 出计划</span>
        </div>
        <span className="nw-night-status nw-tone-muted">还没交给 Router</span>
      </div>
      <StepStrip step={0} done={false} />
      <MachinePicker value={draft.machines} servers={servers} onChange={machines => save({ machines })} label="机器" />
      <div className="nw-create-when">
        <span className="nw-mpick-label">什么时候跑</span>
        <span className="nw-seg" role="radiogroup" aria-label="什么时候跑">
          <button type="button" role="radio" aria-checked={!timed} className={timed ? '' : 'nw-on'} disabled={working} onClick={() => save({ startAt: '' })}>确认后马上跑</button>
          <button type="button" role="radio" aria-checked={timed} className={timed ? 'nw-on' : ''} disabled={working} onClick={() => save({ startAt: time })}>定时</button>
        </span>
        {timed ? (
          <>
            <input type="time" className="nw-input nw-create-time" value={time} aria-label="开跑时间" onChange={event => setTime(event.target.value)} onBlur={() => { if (time && time !== draft.startAt) save({ startAt: time }) }} />
            <span className="nw-dim">确认后到 {draft.startAt} 自动开始{draft.startAt <= hhmm(Date.now()) ? '（明天）' : ''}</span>
          </>
        ) : null}
      </div>
      <div className="nw-night-section">
        <span className="nw-night-section-title">要跑 <span className="nw-dim">{jobs.length}</span></span>
        <select className="nw-input nw-night-addjob" value="" disabled={working || others.length === 0} aria-label="加一个作业" onChange={event => { if (event.target.value) setJobs([...jobs, { id: event.target.value, inputs: null, scope: null }]) }}>
          <option value="">{others.length ? '+ 加作业…' : '所有作业都加上了'}</option>
          {others.map(job => <option key={job.id} value={job.id}>{job.name}{job.conditions.length ? `（${conditionsLine(job.conditions)}）` : ''}</option>)}
        </select>
      </div>
      {jobs.length === 0 ? <p className="nw-hint">还没有作业：用右边的「+ 加作业」加，或者在作业表勾选后点「创建夜航」。</p> : (
        <ul className="nw-night-list">
          {jobs.map(({ id, job, inputs, scope }) => {
            const asked = (job.inputs ?? []).filter(item => item.name !== feature)
            return (
              <li key={id} className="nw-night-row">
                <i className="nw-night-mark nw-night-mark-add" aria-hidden="true" />
                <div className="nw-night-main">
                  <div className="nw-night-line">
                    <strong>{job.name}</strong>
                    <span className="nw-dim">{conditionsLine(job.conditions)}</span>
                    {job.inputs?.some(item => item.name === feature) ? <span className="nw-dim">· {feature}由 Router 从上面的机器里分</span> : null}
                  </div>
                  {asked.length ? (
                    <div className="nw-draft-inputs">
                      {asked.map(item => (
                        <label key={item.name} className="nw-draft-input" title={`条件 ${item.name} = ${item.condition}\n填法：${item.input}`}>
                          <span className="nw-dim">{item.name}</span>
                          <input className="nw-input" defaultValue={inputs?.[item.name] ?? ''} placeholder="留空由 Router 按上一次的填" onBlur={event => {
                            const value = event.target.value.trim()
                            if (value !== (inputs?.[item.name] ?? '')) setJob(id, { inputs: { ...inputs, [item.name]: value } })
                          }} />
                        </label>
                      ))}
                    </div>
                  ) : null}
                  {job.goals?.length ? (
                    <div className="nw-night-scope">
                      <ScopeLine goals={job.goals} scope={scope} />
                      {pickable(job) && picking?.id !== id ? <button type="button" className="nw-link" disabled={working} onClick={() => setPicking({ id, scope })}>选测哪些</button> : null}
                    </div>
                  ) : null}
                  {picking?.id === id ? (
                    <div className="nw-night-scopepick">
                      <ScopePicker goals={job.goals} value={picking.scope} disabled={working} onChange={next => setPicking({ id, scope: next })} />
                      <div className="nw-row">
                        <button type="button" className="nw-btn nw-btn-sm nw-btn-primary" disabled={working} onClick={async () => { await setJob(id, { scope: picking.scope }); setPicking(null) }}>完成</button>
                        <button type="button" className="nw-btn nw-btn-sm" onClick={() => setPicking(null)}>取消</button>
                      </div>
                    </div>
                  ) : null}
                </div>
                <button type="button" className="nw-btn nw-btn-sm" disabled={working} title="从这次夜航里去掉" onClick={() => setJobs(jobs.filter(item => item.id !== id))}>去掉</button>
              </li>
            )
          })}
        </ul>
      )}
      <div className="nw-row nw-night-actions">
        <button type="button" className="nw-btn nw-btn-primary" disabled={working || jobs.length === 0 || draft.machines.length === 0} title={jobs.length === 0 ? '先加作业' : draft.machines.length === 0 ? '先选机器' : 'Router 把这些作业排到机器上，出好计划后在这里确认'} onClick={() => act(submitKey, { action: 'draft-submit', draft: draft.id })}>
          {busy === submitKey ? <span className="nw-spin" aria-hidden="true" /> : null}
          让 Router 出计划
        </button>
        {draft.machines.length === 0 ? <span className="nw-dim">先选机器</span> : null}
        <span className="nw-push">
          <ConfirmButton small question="放弃这份草稿？" confirmLabel="放弃" busy={busy === dropKey} onConfirm={() => act(dropKey, { action: 'draft-drop', draft: draft.id })}>放弃</ConfirmButton>
        </span>
      </div>
    </section>
  )
}

// ------------------------------------------------------------ settings

/** The team's PR command waiting for the runner's go-ahead. */
function Approval({ approval, act, busy }) {
  return (
    <div className="nw-srv-approve">
      <p><strong>{approval.first ? 'wiki 上有夜航的 PR 查询命令' : '夜航的 PR 查询命令改了'}</strong>。它会在这台电脑上运行，确认后夜航才用它查 PR：</p>
      <pre className="nw-srv-command">{approval.command}</pre>
      <div className="nw-row">
        <button type="button" className="nw-btn nw-btn-sm nw-btn-primary" disabled={Boolean(busy)} onClick={() => act('approve', { approve: approval.command })}>运行</button>
      </div>
    </div>
  )
}

const MODE_OPTIONS = [['', '不参加'], ['changed', '有改动才跑'], ['always', '每晚必跑']]

function Settings({ data, act, busy, servers, onClose }) {
  const [form, setForm] = React.useState(() => structuredClone(data.shared))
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
  const shown = data.jobs.filter(job => !needle || [job.name, job.service, ...job.conditions.map(item => item.value)].some(value => String(value).toLowerCase().includes(needle)))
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
      <div className="nw-card-head"><h3>夜航设置</h3><span className="nw-dim">团队共用，保存后同步到 wiki 的「{data.page}」</span></div>

      <div className="nw-set-row">
        <span className="nw-set-label">执行机</span>
        <div className="nw-set-value">
          <strong>{form.runner || '还没指定'}</strong>
          {form.runner !== data.me ? <button type="button" className="nw-btn nw-btn-sm" onClick={() => set({ runner: data.me })}>设为这台电脑（{data.me}）</button> : <span className="nw-dim">就是这台电脑</span>}
          <p className="nw-hint">团队只有这一台电脑生成和开跑夜航，夜里要开着 DSH。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">时间</span>
        <div className="nw-set-value">
          <label className="nw-set-inline">每天 <input className="nw-input" type="time" value={form.prepareAt} onChange={event => set({ prepareAt: event.target.value })} /> 生成今晚的计划</label>
          <label className="nw-set-inline">确认后 <input className="nw-input" type="time" value={form.startAt} onChange={event => set({ startAt: event.target.value })} /> 开跑</label>
          <p className="nw-hint">执行机的本地时间；清空就不自动做，在这里手动点。开跑早于生成时间就是第二天。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">机器</span>
        <div className="nw-set-value">
          <MachinePicker label="默认" value={form.machines} servers={servers} onChange={machines => set({ machines })} />
          <label className="nw-set-inline">作业条件里表示机器的特性
            <select className="nw-input" value={form.machineFeature} onChange={event => set({ machineFeature: event.target.value })}>
              {[...new Set([form.machineFeature, ...inputFeatures.map(feature => feature.name)])].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <p className="nw-hint">每晚生成前可以改。Router 只能从当晚的机器里挑，超出的计划会被拒绝。</p>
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
                    <span className="nw-dim">{conditionsLine(job.conditions)}</span>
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
          <p className="nw-hint">「有改动才跑」的作业，只在它上次测过以后有相关的 PR 合入时才跑，由 Router 对照 PR 改的文件和作业文档判断；拿不准的也跑。</p>
        </div>
      </div>

      <div className="nw-set-row">
        <span className="nw-set-label">PR 查询</span>
        <div className="nw-set-value">
          <textarea className="nw-input nw-mono nw-set-command" rows={2} value={form.prCommand} placeholder={'gh pr list -R 组织/仓库 --state merged --search "merged:>={since}" --limit 200 --json number,title,author,mergedAt,baseRefName,url,mergeCommit,files'} onChange={event => set({ prCommand: event.target.value })} />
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
        <button type="submit" className="nw-btn nw-btn-primary" disabled={busy === 'save'}>{busy === 'save' ? <span className="nw-spin" aria-hidden="true" /> : null}保存</button>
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
      <span>{shared.prepareAt || '—'} 生成 · {shared.startAt || '—'} 开跑</span>
      <span>名单 {shared.jobs.length} 个作业</span>
      <span>默认机器 {shared.machines.join('、') || '无'}</span>
      <span>{shared.prCommand ? 'PR 查询已设' : <span className="nw-warn-text">没设 PR 查询</span>}</span>
      <button type="button" className="nw-link nw-push" onClick={onEdit}>修改</button>
    </section>
  )
}

export function NightlyPage({ openSession, sessionLabel }) {
  const { data, error, busy, act, actionError, clearError } = useNightly()
  const now = useNow()
  const servers = useServerCards()
  const [editing, setEditing] = React.useState(false)
  const [opened, setOpened] = React.useState(null)

  if (!data) return error ? <p className="nw-error-text">{error}</p> : <p className="nw-hint">正在读取…</p>
  const ready = data.configured && data.shared.runner
  const night = opened ? data.nights.find(item => item.sessionId === opened) : null
  const cardProps = { data, act, busy, now, openSession, sessionLabel, servers }
  const handMade = data.manual.map(item => <NightCard key={item.sessionId} night={item} {...cardProps} current />)

  return (
    <>
      {actionError ? (
        <div className="nw-alert nw-alert-error" role="alert"><span>{actionError}</span><button type="button" className="nw-x" onClick={clearError} aria-label="关闭">×</button></div>
      ) : null}
      {data.approval ? <Approval approval={data.approval} act={act} busy={busy} /> : null}
      {night ? (
        <>
          <button type="button" className="nw-link nw-back" onClick={() => setOpened(null)}>‹ 回到夜航</button>
          <NightCard night={night} {...cardProps} current={false} />
        </>
      ) : (
        <>
          <div className="nw-row nw-night-top">
            {data.underWay ? (
              <span className="nw-dim">同时只能有一次夜航：{data.underWay === 'draft' ? '在下面的草稿上改' : data.underWay === 'manual' ? '下面这次手动夜航结束或放弃以后才能新建' : '今晚的夜航结束或放弃以后才能新建'}；作业表的「创建夜航」会把作业加到它上面。</span>
            ) : (
              <>
                <span className="nw-dim">每晚按名单和 PR 自动生成；也可以自己挑作业建一次夜航。</span>
                <button type="button" className="nw-btn nw-push" disabled={Boolean(busy)} title="开一份草稿：在卡片上加作业、选测哪些、选机器和时间，再交给 Router 出计划" onClick={() => act('draft-new', { action: 'draft-new', jobs: [] })}>+ 新建夜航</button>
              </>
            )}
          </div>
          {data.draft ? <DraftCard key={data.draft.id} draft={data.draft} data={data} act={act} busy={busy} servers={servers} /> : null}
          {handMade}
          {!ready && !editing ? (
            <Empty title="夜航：每晚挑受影响的作业自动跑">
              选好要夜航的作业和一台执行机。每天傍晚，执行机查出这些作业上次测过以后合入的 PR，Router 判断哪些作业受影响、排到今晚的机器上；你看一眼、改一改、确认，到点自动开跑，第二天早上看结果。
              <span className="nw-row nw-center"><button type="button" className="nw-btn nw-btn-primary" onClick={() => setEditing(true)}>设置夜航</button></span>
            </Empty>
          ) : null}
          {ready && !data.isRunner ? (
            <section className="nw-card nw-night-elsewhere">
              <strong>夜航由 {data.runner} 执行。</strong>
              <span className="nw-dim">今晚的计划在那台电脑的夜班页面上确认；跑完的结果会同步到作业表。要换成这台电脑，在下面的设置里改执行机。</span>
            </section>
          ) : null}
          {ready && data.isRunner ? (data.tonight ? <NightCard night={data.tonight} {...cardProps} current /> : <NotYet {...cardProps} />) : null}
          <PastNights nights={data.nights} onOpen={setOpened} now={now} />
          {editing ? <Settings data={data} act={act} busy={busy} servers={servers} onClose={() => setEditing(false)} /> : ready ? <SettingsLine data={data} onEdit={() => setEditing(true)} /> : null}
        </>
      )}
    </>
  )
}
