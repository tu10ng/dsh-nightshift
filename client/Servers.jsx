import React from 'react'
import { request } from './api.js'
import { Button, ConfirmButton, Empty, formatTime } from './ui.jsx'
import CSS from './servers.css'
import { Topology } from './Topology.jsx'
import { EnvironmentRules } from './EnvironmentRules.jsx'
import { annotateServers } from './server-notices.js'

function HintBadge({ server }) {
  return server.hints && <small className="nw-env-warning" title={server.hints.join('\n')}> ⚠ {server.hints.length}</small>
}

function ServerNotices({ notices }) {
  if (notices?.error) return <p className="nw-env-warning" role="alert">{notices.error}</p>
  if (!notices?.body) return null
  return <details className="nw-server-notices">
    <summary>服务器注意事项 · 查看知识原文（不改变空闲统计）</summary>
    <pre>{notices.body}</pre>
  </details>
}

const FOLD_KEY = 'dsh-nightshift.serversOpen'
const post = (connectionId, body) => request('/servers', { method: 'POST', body: { connectionId, ...body } })
const stamp = iso => formatTime(Date.parse(iso)) || '—'
const resourcesText = resources => resources.map(({ machine, cards, role }) => `${role ? `${role} · ` : ''}${machine} · ${cards ? `卡 ${cards.join(', ')}` : '整台'}`).join('  /  ')
const liveState = (server, card) => server.stale || server.error ? 'stale' : card.free ? 'free' : 'busy'
const freeCount = server => server.cards.filter(card => liveState(server, card) === 'free').length
const resourceOn = (item, server) => item.resources.find(r => r.machine === server.name)
const cardClaims = (server, card) => server.claims.filter(item => resourceOn(item, server)?.cards?.includes(card.label))
const claimText = item => [item.user, item.purpose, item.startedAt && stamp(item.startedAt)].filter(Boolean).join(' · ')
const Viewer = React.createContext(null)

function MachineClaims({ server }) {
  const viewer = React.useContext(Viewer)
  const whole = server.claims.filter(item => !resourceOn(item, server)?.cards)
  if (!whole.length) return null
  return <small className={`nw-machine-claim${whole.some(item => item.user === viewer) ? ' is-mine' : ''}`} title={whole.map(claimText).join('\n')}>
    {names(whole).map(user => user === viewer ? '我' : user).join('、')} · 整机登记
  </small>
}
const unknown = server => server.cards.filter(card => card.unknown && !server.stale)
const names = claims => [...new Set(claims.map(item => item.user))]
const source = { manual: '手动登记', service: '自动声明', router: '旧夜班登记', task: '旧任务登记' }

function elapsed(start, end) {
  const seconds = Math.max(0, Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

// Poll the cached snapshot, not the collector. A manual refresh is the only force request.
export function useServers(paused = false) {
  const [state, setState] = React.useState({ busy: true })
  const sequence = React.useRef(0)
  const load = React.useCallback(async (force = false) => {
    const id = ++sequence.current
    setState(old => ({ ...old, busy: true }))
    try {
      const data = await request(`/servers${force ? '?force=1' : ''}`)
      if (sequence.current === id) setState({ data: annotateServers(data), busy: false })
    } catch (error) {
      // Keep the editor mounted during a transient outage; hide all live resources.
      if (sequence.current === id) setState(old => ({ ...old, error: error.message, busy: false }))
    }
  }, [])
  React.useEffect(() => {
    if (paused) return
    const visible = () => { if (!document.hidden) void load() }
    visible()
    document.addEventListener('visibilitychange', visible)
    return () => { sequence.current++; document.removeEventListener('visibilitychange', visible) }
  }, [load, paused])
  React.useEffect(() => {
    if (paused || state.busy || document.hidden) return
    const timer = window.setTimeout(() => { if (!document.hidden) void load() }, state.data?.pending ? 1000 : 10000)
    return () => window.clearTimeout(timer)
  }, [state, load, paused])
  return { ...state, load }
}

function Status({ snapshot: { data, load, busy, error } }) {
  return <>
    <span className="nw-dim nw-push" title={data?.attemptedAt ? `最近尝试：${stamp(data.attemptedAt)} · 采集间隔 ${data.intervalSeconds} 秒 · 超时 ${data.timeoutSeconds} 秒` : ''}>
      {error ? '读取失败' : data?.updatedAt ? `${elapsed(data.updatedAt)}前采集` : data?.configured ? '等待首次采集' : ''}
    </span>
    <Button small disabled={busy || data?.pending} onClick={() => load(true)}>{data?.pending ? '采集中…' : '刷新'}</Button>
  </>
}

function Notice({ snapshot: { data, error } }) {
  if (error) return <p role="alert" className="nw-error-text">{error}</p>
  if (!data) return <p className="nw-hint">正在读取服务器…</p>
  if (!data.connectionId) return <p className="nw-hint">请先在知识库连接团队服务。</p>
  if (!data.configured && !data.error) return <p className="nw-hint">尚未配置采集，请让普通夜班 Router 初始化采集脚本。</p>
  return data.error || data.stale ? <p className="nw-env-warning" role="status">{data.error || '现场数据已过期'} · 过期数据不计入可用资源</p> : null
}

// A node is identified by its machine name, a card by its local label. Neither
// identifier depends on collection order, selection order or layout coordinates.
function Person({ user, claims }) {
  const focus = React.useContext(CardFocus)?.focus
  const match = focus && claims?.some(item => item.user === user && focus.ids.has(item.id))
  return <span className={`nw-env-person${focus && claims ? match ? ' service-user' : ' service-dim' : ''}`}>{user}</span>
}

const observedOwner = (server, card) => liveState(server, card) === 'busy' && card.owner
const observedNames = server => [...new Set(server.cards.map(card => observedOwner(server, card)).filter(Boolean))]
function liveLabel(server, card) {
  if (server.stale || server.error) return '现场未知'
  if (card.free) return '现场空闲'
  if (card.owner) return `有负载（采集识别：${card.owner}）`
  return card.unknown ? '有负载（无采集署名或服务声明）' : '有负载'
}

export function cardDescription(server, card, registrations = card.claims) {
  return [liveLabel(server, card), ...registrations.map(item => `${source[item.source] ?? item.source}：${claimText(item)}`)].join('；')
}

const CardFocus = React.createContext(null)

function ServiceTip({ focus, shown }) {
  const { rect, rows } = focus
  const below = rect.bottom < window.innerHeight / 2
  const side = focus.node && (focus.node.right + 350 < focus.board.right ? focus.node.right + 12 : focus.node.left - 350 > focus.board.left ? focus.node.left - 348 : null)
  const left = side ?? Math.max(focus.board.left, Math.min(rect.left, focus.board.right - 350))
  const style = { left: left - focus.board.left, top: (below ? rect.bottom + 8 : rect.top - 8) - focus.board.top, transform: below ? undefined : 'translateY(-100%)' }
  const count = item => item.resources.reduce((sum, r) => {
    const server = shown.find(s => s.name === r.machine)
    return sum + (r.cards?.length ?? (server && !server.stale && server.cards.length ? server.cards.length : NaN))
  }, 0)
  return <aside className="nw-service-tip" role="tooltip" style={style}>
    <strong>{focus.machine} · 卡 {focus.label} · {focus.status}</strong>
    {focus.note && <div>{focus.note}</div>}
    {focus.hints?.map((line, i) => <div className="nw-env-warning" key={i}>{line}</div>)}
    {rows.map(item => <section key={item.id}>
      <strong><Person user={item.user} /> · {source[item.source] ?? item.source}{item.purpose && ` · ${item.purpose}`}</strong>
      {item.resources.map(resource => <div key={resource.machine}>{resourcesText([resource])}{!shown.some(s => s.name === resource.machine) && '（视图外）'}</div>)}
      <span className="nw-dim">{item.resources.length} 台 · {count(item) > 0 && `${count(item)} 张卡 · `}{stamp(item.startedAt)} 起 · {elapsed(item.startedAt)}</span>
    </section>)}
  </aside>
}

export function ServerCard({ server, card, compact, selected, onPick, disabled }) {
  const context = React.useContext(CardFocus)
  const viewer = React.useContext(Viewer)
  const registrations = cardClaims(server, card)
  const users = names(registrations)
  const marker = !users.length ? '' : users.includes(viewer) ? ' has-claim is-mine' : ' has-claim'
  const highlighted = context?.focus && registrations.some(item => context.focus.ids.has(item.id))
  const inspect = event => {
    if (context && !disabled) context.setTarget(registrations.length ? { machine: server.name, label: card.label, rect: event.currentTarget.getBoundingClientRect(), board: event.currentTarget.closest('.nw-env').getBoundingClientRect(), node: event.currentTarget.closest('.nw-map-node')?.getBoundingClientRect() } : null)
  }
  const clear = () => context?.setTarget(null)
  const description = [`${server.name} 卡 ${card.label}：${cardDescription(server, card, registrations)}`, ...(card.hints ?? [])].join('\n')
  const title = card.note ? `${description}\n${card.note}` : description
  const tone = liveState(server, card)
  if (compact) return <i className={`nw-env-dot is-${tone}${marker}`} title={title} aria-label={description} />
  return <button type="button" className={`nw-env-slot is-${tone}${marker}${context?.focus ? highlighted ? ' service-card' : ' service-dim' : ''}`}
    onPointerEnter={inspect} onPointerLeave={clear} onFocus={inspect} onBlur={clear} onClickCapture={clear}
    title={context && users.length ? undefined : title} aria-label={description} aria-pressed={selected} onClick={onPick} disabled={disabled}>
    {card.label}{card.hints && <span>⚠︎</span>}{users.length > 1 && <sup>+{users.length - 1}</sup>}
  </button>
}

export function ServerNode({ server, compact, selection, expanded, onPick, onOpen, disabled, children }) {
  const { name, cards, claims } = server
  const count = server.stale || server.error || !cards.length ? '—' : `${freeCount(server)}/${cards.length}`
  const observed = observedNames(server)
  const slots = cards.map(card => <ServerCard key={card.label} server={server} card={card} compact={compact} disabled={disabled}
    selected={Boolean(selection && (!selection.cards || selection.cards.includes(card.label)))} onPick={() => onPick(card.label)} />)
  if (compact) return <button type="button" className="nw-env-mini" onClick={onOpen} title={`${name} · 现场空闲 ${count} · ${claims.map(item => `${source[item.source]}：${item.user}`).join('；') || server.error || '无标记'}${server.allocation ? `\n${server.allocation.title}` : ''}`}>
    <strong>{name}<HintBadge server={server} /></strong><MachineClaims server={server} /><span className="nw-srv-pill">{slots.length ? slots : '未知'}</span><span>{count}</span>
  </button>
  return <section className={`nw-env-node${selection ? ' is-picked' : ''}`}>
    <div className="nw-env-row">
      <label className="nw-env-name" title="选择整台机器">
        <input type="checkbox" checked={Boolean(selection && !selection.cards)} aria-label={`${name} 整台`}
          ref={input => { if (input) input.indeterminate = Boolean(selection?.cards) }} disabled={disabled} onChange={() => onPick()} />
        <strong>{name}<HintBadge server={server} /></strong><MachineClaims server={server} />
      </label>
      <div className="nw-env-slots">{slots.length ? slots : <span className="nw-dim">暂无卡信息</span>}</div>
      <span className="nw-env-count" title="按现场负载统计，登记不扣减空闲卡">空闲 <strong>{count}</strong></span>
      <div className="nw-env-users">
        {!!observed.length && <span>采集识别：{observed.join('、')}</span>}
        {['service', 'manual'].map(kind => {
          const group = claims.filter(item => item.source === kind && resourceOn(item, server)?.cards)
          return group.length ? <span key={kind}>{kind === 'manual' ? '登记' : '声明'}：{names(group).map((user, index) => <React.Fragment key={user}>{index > 0 && '、'}<Person user={user} claims={group} /></React.Fragment>)}</span> : null
        })}
        {unknown(server).length > 0 && <span className="nw-dim">无采集署名或服务声明 × {unknown(server).length}</span>}
      </div>
      <button type="button" className="nw-link" aria-expanded={expanded} onClick={onOpen}>{expanded ? '收起 ▴' : '详情 ▾'}</button>
    </div>
    {server.hints?.map((line, i) => <p className="nw-env-warning" key={i}>⚠ {line}</p>)}
    {(server.error || server.stale) && <p className="nw-env-warning">{server.error || '现场数据过期'}{server.updatedAt ? ` · 上次成功 ${stamp(server.updatedAt)}` : ''}</p>}
    {children}
  </section>
}

function MapNode({ server, tags, editing, open, onOpen }) {
  const { name, cards, claims } = server
  const stale = server.stale || server.error || !cards.length
  const count = freeCount(server)
  const owners = claims.filter(item => resourceOn(item, server)?.cards).map(item => {
    const resource = resourceOn(item, server)
    return <span key={item.id}>{item.source === 'manual' ? '登记' : '声明'}：<Person user={item.user} claims={[item]} /> · {resource.role && `${resource.role} · `}{resource.cards.join(', ')}</span>
  })
  const observed = observedNames(server)
  const missing = unknown(server).length
  return <div className={`nw-map-body${stale || !count ? ' muted' : ''}`} onClick={editing ? undefined : onOpen}>
    <button type="button" className="nw-map-title" disabled={editing} aria-expanded={open} title={`${name} · 查看详情和登记`}>
      <strong>{name}<HintBadge server={server} /></strong><MachineClaims server={server} /><span>{stale ? '现场未知' : `空闲 ${count}/${cards.length}`}</span>
    </button>
    <div className="nw-map-slots">{cards.map(card => <ServerCard key={card.label} server={server} card={card} disabled={editing} />)}</div>
    <div className="nw-map-owners">
      {!!observed.length && <span>采集识别：{observed.join('、')}</span>}
      {owners}{!!missing && <span className="nw-dim">无采集署名或服务声明 × {missing}</span>}
      {!owners.length && !observed.length && !missing && <span>{stale ? server.error || '暂无现场数据' : count === cards.length ? '全部空闲' : '有负载'}</span>}
      {tags?.map(tag => <span className="nw-allocation-tag" key={tag}>{tag}</span>)}
    </div>
  </div>
}

export function ServerStrip({ onOpen }) {
  const [open, setOpen] = React.useState(() => {
    try { return window.localStorage.getItem(FOLD_KEY) !== '0' } catch { return true }
  })
  const snapshot = useServers(!open)
  const data = snapshot.error ? null : snapshot.data
  const teams = mine(data)
  const scoped = teams.length > 0 && hasAllocations(data.environment)
  const visible = (data?.servers ?? []).filter(item => !item.hidden && (!scoped || assigned(data.environment.views.find(row => row.machine === item.name), teams)))
    .map(item => ({ ...item, allocation: serverAllocation(data, item.name) }))
  const toggle = () => {
    setOpen(!open)
    try { window.localStorage.setItem(FOLD_KEY, open ? '0' : '1') } catch { /* private mode */ }
  }
  return <section className="nw-card nw-srvs">
    <style>{CSS}</style>
    <div className="nw-srvs-head">
      <button type="button" className="nw-link nw-srvs-toggle" aria-expanded={open} onClick={toggle}>{open ? '▾' : '▸'} 服务器</button>
      {open && scoped && <span className="nw-dim" title={teams.join('、')}>我的环境</span>}
      {open && visible.length > 0 && <span className="nw-dim">现场空闲 {visible.reduce((sum, item) => sum + freeCount(item), 0)} 张卡</span>}
      {open && <Status snapshot={snapshot} />}
      <button type="button" className="nw-link" onClick={onOpen}>查看看板 →</button>
    </div>
    {open && <><Notice snapshot={snapshot} />
      <Viewer.Provider value={data?.user}><div className="nw-srv-grid">{visible.map(server => <ServerNode key={server.name} server={server} compact onOpen={onOpen} />)}</div></Viewer.Provider>
      {!!data?.servers.length && !visible.length && <p className="nw-hint">{scoped ? '我的环境暂无显示的机器，可在看板查看全部。' : '所有机器已隐藏，可在看板中恢复。'}</p>}
    </>}
  </section>
}

function ClaimRow({ item, user, onRelease, onReference, openSession, busy }) {
  const mine = item.user === user
  const manual = item.source === 'manual'
  const idle = manual && !item.endedAt && item.idleSince && Date.now() - Date.parse(item.idleSince) >= 30 * 60000
  return <div className="nw-env-claim">
    <div className="nw-env-line">
      <Person user={item.user} /><span className="nw-chip">{source[item.source] ?? item.source}</span>
      <strong>{resourcesText(item.resources)}</strong>
      <span className="nw-dim">{stamp(item.startedAt)} → {item.endedAt ? stamp(item.endedAt) : '现在'} · {elapsed(item.startedAt, item.endedAt)}</span>
      {idle && <span className="nw-env-warning">已空闲 {elapsed(item.idleSince)}，可能已闲置</span>}
      {item.jobId && onReference && <button type="button" className="nw-link" onClick={() => onReference('job', item.jobId)}>作业 ↗</button>}
      {mine && item.sessionId && openSession && <button type="button" className="nw-link" onClick={() => openSession(item.sessionId)}>会话 ↗</button>}
      {mine && !item.endedAt && onRelease && <ConfirmButton small tone="danger" disabled={busy} question={manual ? '结束这条手动登记？不会停止进程。' : '撤回这条自动声明？不会停止进程。'} confirmLabel={manual ? '确认结束' : '确认撤回'} onConfirm={() => onRelease(item.id)}>{manual ? '结束登记' : '撤回声明'}</ConfirmButton>}
    </div>
    {(item.purpose || item.taskId) && <p>{item.taskId && <code>{item.taskId}</code>} {item.purpose}</p>}
  </div>
}

function History({ connectionId, machine = '', onReference, user, openSession }) {
  const [filter, setFilter] = React.useState({ machine, user: '', offset: 0 })
  const [result, setResult] = React.useState(null)
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    let active = true
    setResult(null)
    setError('')
    post(connectionId, { action: 'history', machine: filter.machine || undefined, user: filter.user || undefined, offset: filter.offset })
      .then(data => { if (active) setResult(data) }, cause => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [connectionId, filter])
  return <section className="nw-card">
    <form className="nw-env-line" onSubmit={event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      setFilter({ machine: values.get('machine').trim(), user: values.get('user').trim(), offset: 0 })
    }}>
      <input name="machine" className="nw-input" defaultValue={machine} placeholder="机器名（精确）" aria-label="按机器查历史" />
      <input name="user" className="nw-input" placeholder="使用者（精确）" aria-label="按使用者查历史" />
      <Button small type="submit">查询</Button>
      {result && <><span className="nw-push nw-dim">共 {result.total} 条 · 第 {filter.offset / 50 + 1} 页</span>
        <Button small disabled={!filter.offset} onClick={() => setFilter({ ...filter, offset: filter.offset - 50 })}>上一页</Button>
        <Button small disabled={filter.offset + 50 >= result.total} onClick={() => setFilter({ ...filter, offset: filter.offset + 50 })}>下一页</Button></>}
    </form>
    {error ? <p role="alert" className="nw-error-text">{error}</p> : !result ? <p className="nw-hint">正在读取…</p> : result.items.length ? result.items.map(item => <ClaimRow key={item.id} item={item} onReference={onReference} openSession={openSession} user={user} />) : <Empty title="没有匹配的使用记录" />}
  </section>
}

// An explicit card set stays explicit, even when it currently covers all cards.
function pick(resources, server, label) {
  const machine = server.name
  const old = resources.find(item => item.machine === machine)
  const rest = resources.filter(item => item !== old)
  if (label === undefined) return old && !old.cards ? rest : [...rest, { machine }]
  const current = old ? old.cards ?? server.cards.map(card => card.label) : []
  const cards = current.includes(label) ? current.filter(value => value !== label) : [...current, label]
  return cards.length ? [...rest, { machine, cards }] : rest
}

// The server computes all allocations. The browser only projects them into a
// team's view. HTML datetime-local controls use Shanghai wall time, not the PC's.
const hour = 3600000
const wallTime = ms => new Date(ms + 8 * hour).toISOString().slice(0, 16)
const when = iso => wallTime(Date.parse(iso)).slice(5).replace('T', ' ')
const instant = local => Date.parse(`${local}+08:00`)
const mine = data => (data?.environment?.teams ?? []).filter(team => team.members.includes(data.user)).map(team => team.name)
const assigned = (view, teams) => view?.state === 'assigned' && view.teams.some(name => teams.includes(name))
const assignment = view => ({ paused: '暂停使用', conflict: '分配冲突', unassigned: '未分配' })[view.state] ?? view.teams.join('、')
const slotText = slot => `${when(slot.start)} – ${when(slot.end)} · ${assignment(slot)}`
const hasDirect = env => env.teams.some(team => team.machines?.length)
const hasAllocations = env => env && (hasDirect(env) || env.rules.some(rule => !['note', 'tag'].includes(rule.kind)))
const ruleTypes = { base: '常规分配', schedule: '分时', transfer: '临时转交', share: '临时共享', pause: '暂停', tag: '推荐', note: '说明' }

export function serverAllocation(data, name) {
  const env = data?.environment
  const view = env?.views.find(item => item.machine === name)
  if (!view || (!env.rules.length && !hasDirect(env))) return null
  const windows = view.windows.map(slotText).join('\n')
  const text = [assignment(view), ...view.tags, view.windows.length > 1 ? `至 ${when(view.windows[0].end)}` : ''].filter(Boolean).join(' · ')
  const notes = env.rules.filter(rule => view.rules.includes(rule.id)).map(rule => rule.note || rule.source)
  return { text, title: [text, windows, ...notes].join('\n') }
}

function periodRange(period, today, from, to) {
  if (period === '现在') return {}
  const midnight = instant(`${today}T00:00`)
  const start = period === '今晚' ? midnight + 18 * hour : period === '明天' ? midnight + 24 * hour : instant(from)
  const end = period === '今晚' ? midnight + 33 * hour : period === '指定时间段' ? instant(to) : start + 24 * hour
  if (!(end > start && end - start <= 168 * hour)) return { error: '请选择有效的起止时间，最长 7 天。' }
  return { query: new URLSearchParams({ at: new Date(start).toISOString(), until: new Date(end).toISOString() }).toString() }
}

function useAllocationRange(data, range) {
  const [result, setResult] = React.useState(null)
  const { query, error } = range
  const { connectionId, environment, servers } = data
  const machines = JSON.stringify(servers.map(server => server.name))
  const version = environment?.version
  const key = JSON.stringify([connectionId, version, machines, query])
  const loaded = result?.key === key && !!result.env
  React.useEffect(() => {
    if (!query || loaded) return
    let active = true
    request(`/servers?${query}`).then(response => {
      if (!active) return
      if (response.connectionId !== connectionId || response.environment?.version !== version) {
        setResult({ key, error: '团队数据已变更，等待刷新。' })
      } else setResult({ key, env: response.environment })
    }, cause => { if (active) setResult({ key, error: cause.message }) })
    return () => { active = false }
  }, [key, connectionId, query, version, loaded, data])
  if (!query) return error ? { error } : { env: environment }
  return result?.key === key ? result : { loading: true }
}

function Allocation({ env, allocation, teams, expanded, interval }) {
  if (!allocation || (!env.rules.length && !hasDirect(env))) return null
  const { windows, state, tags, rules } = allocation
  const active = env.rules.filter(rule => rules.includes(rule.id))
  const next = windows.find(slot => assigned(slot, teams))
  const time = windows.length > 1 && `至 ${when(windows[0].end)}`
  const summary = active.find(rule => ['transfer', 'share', 'pause'].includes(rule.kind)) ?? active.find(rule => rule.kind === 'schedule')
  return <div className="nw-allocation">
    <div className="nw-env-line">
      <strong className={state === 'paused' || state === 'conflict' ? 'nw-env-warning' : ''}>{interval && '起始：'}{assignment(allocation)}</strong>
      {summary && <span className="nw-chip">{ruleTypes[summary.kind]}</span>}
      {time && <span>{time}</span>}
      {next && !assigned(allocation, teams) && <span>所选团队 {when(next.start)} 起</span>}
      {tags.map(tag => <span className="nw-allocation-tag" key={tag}>推荐 · {tag}</span>)}
      {!!active.length && <span title={active.map(rule => rule.source).join('\n')}>关联规则 {active.length}</span>}
    </div>
    {(interval || expanded) && <>
      <div className="nw-allocation-bar" aria-label="团队分配时间轴">
        {windows.map(slot => <i key={slot.start} title={slotText(slot)} data-state={slot.state} className={assigned(slot, teams) ? 'is-team' : ''}
          style={{ flexGrow: Date.parse(slot.end) - Date.parse(slot.start) }} />)}
      </div>
      <div className="nw-env-line">{windows.map(slot => <span key={slot.start} className={assigned(slot, teams) ? 'nw-allocation-mine' : ''}>{slotText(slot)}</span>)}</div>
    </>}
    {expanded && active.map(rule => <div className="nw-env-line" key={rule.id}>
      <span className="nw-chip">{ruleTypes[rule.kind]}</span><span>{rule.note || rule.source}</span>
      <button type="button" className="nw-link" title={rule.source} onClick={() => window.dispatchEvent(new CustomEvent('nw-rule-source', { detail: rule.source }))}>查看原文 ↗</button>
    </div>)}
  </div>
}

function Board({ snapshot, onReference, openSession }) {
  const { data, load } = snapshot
  const { servers, claims, user, connectionId } = data
  const [view, setView] = React.useState('nodes')
  const mapKey = `dsh-nightshift.serverMap.${connectionId}.${user}`
  const [map, setMap] = React.useState(() => {
    try { return window.localStorage.getItem(mapKey) === '1' } catch { return false }
  })
  function showMap(enabled) {
    setMap(enabled)
    try { window.localStorage.setItem(mapKey, enabled ? '1' : '0') } catch { /* private mode */ }
  }
  const [detail, setDetail] = React.useState(null)
  const topology = map && data.topology
  const detailPanel = React.useRef(null)
  React.useEffect(() => {
    if (map && detail) detailPanel.current?.scrollIntoView({ block: 'nearest' })
  }, [map, detail])
  const [historyMachine, setHistoryMachine] = React.useState('')
  const storedFilter = `dsh-nightshift.serversFilter.${connectionId}.${user}`
  const [filter, setFilter] = React.useState(() => {
    try {
      const saved = window.localStorage.getItem(storedFilter)
      return ['有空闲卡', '整机空闲'].find(key => key === saved?.replace('可用', '空闲')) ?? '全部'
    } catch { return '全部' }
  })
  const [scope, setScope] = React.useState(null)
  const [period, setPeriod] = React.useState('现在')
  const [from, setFrom] = React.useState(() => wallTime(Date.now()))
  const [to, setTo] = React.useState(() => wallTime(Date.now() + 24 * hour))
  const [tag, setTag] = React.useState('')
  const today = wallTime(Date.parse(data.environment?.at) || Date.now()).slice(0, 10)
  const range = useAllocationRange(data, periodRange(period, today, from, to))
  const { env } = range
  const views = new Map(env?.views.map(row => [row.machine, row]))
  const interval = ['今晚', '明天', '指定时间段'].includes(period)
  const myTeams = mine(data)
  const directory = data.environment?.teams ?? []
  const defaultScope = myTeams.length && hasAllocations(data.environment) ? 'mine' : 'all'
  const removed = (scope === 'mine' && !myTeams.length) || (scope?.startsWith('team:') && !directory.some(team => team.name === scope.slice(5)))
  const perspective = removed ? defaultScope : scope ?? defaultScope
  const teams = perspective.startsWith('team:') ? [perspective.slice(5)] : myTeams
  const tags = [...new Set(env?.views.flatMap(row => row.tags))]
  const inScope = item => {
    const row = views.get(item.name)
    if (perspective === 'all') return true
    if (perspective === 'other') return !row || (interval ? row.windows.some(slot => slot.state !== 'assigned') : row.state !== 'assigned')
    return interval ? row?.windows.some(slot => assigned(slot, teams)) : assigned(row, teams)
  }
  const [query, setQuery] = React.useState('')
  const [expanded, setExpanded] = React.useState([])
  const [selection, setSelection] = React.useState([])
  const [purpose, setPurpose] = React.useState('')
  const [conflicts, setConflicts] = React.useState([])
  const [busy, setBusy] = React.useState(false)
  const [feedback, setFeedback] = React.useState(null)
  const choose = next => {
    setSelection(next)
    setConflicts([])
    setFeedback(null)
    if (!next.length) setPurpose('')
  }
  const act = async body => {
    if (busy) return
    setBusy(true)
    setFeedback(null)
    try {
      const result = await post(connectionId, body)
      if (result.conflicts?.length) setConflicts(result.conflicts)
      else {
        if (body.action === 'claim') choose([])
        setFeedback({ text: body.action === 'claim' ? '已手动登记' : body.action === 'release' ? '已结束记录，现场进程不受影响' : body.hidden ? '已在本机隐藏' : '已恢复显示' })
      }
    } catch (cause) {
      setFeedback({ error: cause.message })
    } finally {
      await load()
      setBusy(false)
    }
  }
  const actionProps = { user, busy, onRelease: id => act({ action: 'release', id }), onReference, openSession }
  const visible = servers.filter(item => !item.hidden)
  const tests = {
    全部: () => true,
    有空闲卡: item => freeCount(item) > 0,
    整机空闲: item => item.cards.length && freeCount(item) === item.cards.length,
    我的标记: item => item.claims.some(claim => claim.user === user),
    无采集署名或服务声明: item => unknown(item).length > 0,
    已隐藏: item => item.hidden,
  }
  const match = text => text.toLowerCase().includes(query.trim().toLowerCase())
  const filtered = item => (!tags.includes(tag) || views.get(item.name)?.tags.includes(tag)) &&
    (match(item.name) || observedNames(item).some(match) || item.claims.some(claim => match(claim.user) || match(claim.purpose ?? '')))
  const scoped = visible.filter(inScope)
  const shown = (filter === '已隐藏' ? servers : scoped).filter(item => tests[filter](item) && filtered(item))
  const [target, setTarget] = React.useState(null)
  React.useEffect(() => {
    if (!target) return
    const clear = () => setTarget(null)
    window.addEventListener('scroll', clear, true)
    window.addEventListener('resize', clear)
    return () => { window.removeEventListener('scroll', clear, true); window.removeEventListener('resize', clear) }
  }, [target])
  const hoveredServer = target && shown.find(item => item.name === target.machine)
  const hovered = hoveredServer?.cards.find(card => card.label === target.label)
  const rows = hovered ? cardClaims(hoveredServer, hovered) : []
  const ids = new Set(rows.map(item => item.id))
  const focus = rows.length ? { ...target, ids, rows, status: liveLabel(hoveredServer, hovered), note: hovered.note, hints: hovered.hints, machines: new Set(rows.flatMap(row => row.resources.map(r => r.machine))) } : null
  const upcoming = !interval && perspective !== 'all' && perspective !== 'other' && filter !== '已隐藏' ? visible.flatMap(item => {
    if (inScope(item) || !filtered(item) || !tests[filter](item)) return []
    const slot = views.get(item.name)?.windows.find(window => assigned(window, teams))
    return slot ? [{ name: item.name, start: slot.start }] : []
  }).sort((a, b) => Date.parse(a.start) - Date.parse(b.start)) : []
  const total = scoped.flatMap(item => item.cards)
  const changed = selection.some(resource => {
    const server = servers.find(item => item.name === resource.machine)
    return !server || resource.cards?.some(label => !server.cards.some(item => item.label === label))
  })
  const switchView = (next, machine = '') => {
    setHistoryMachine(machine)
    if (next === 'history') setConflicts([])
    setView(next)
    setFeedback(null)
  }
  return <div className="nw-env" data-nw-draft={selection.length || purpose ? true : undefined}>
    {data.environment && <EnvironmentRules data={data} reload={load} openSession={openSession} />}
    <div className="nw-env-line">
      {['nodes', 'claims', 'history'].map((key, index) => <button className="nw-env-tab" key={key} type="button" aria-pressed={view === key} onClick={() => switchView(key)}>{['资源看板', `登记与声明 ${claims.length}`, '使用历史'][index]}</button>)}
      <Status snapshot={snapshot} />
    </div>
    <Notice snapshot={snapshot} />
    {feedback && !(selection.length && view === 'nodes') && <p className={feedback.error ? 'nw-error-text' : 'nw-hint'} role="status">{feedback.error || feedback.text}</p>}
    {snapshot.error ? null : view === 'history' ? <History connectionId={connectionId} machine={historyMachine} onReference={onReference} openSession={openSession} user={user} /> : view === 'claims' ? (
      <section className="nw-card">
        <p className="nw-hint">手动登记由本人结束。自动声明只显示有负载的卡；现场未知时暂不显示，确认空闲后该卡的声明失效。</p>
        {claims.length ? claims.map(item => <ClaimRow key={item.id} item={item} {...actionProps} />) : <Empty title="暂无手动登记或可显示的自动声明" />}
      </section>
    ) : <>
      <ServerNotices notices={data.notices} />
      {data.environment && <>
        <div className="nw-env-line nw-perspective">
          <button type="button" className="nw-env-tab" aria-pressed={perspective === 'mine'} disabled={!myTeams.length} title={myTeams.join('、') || '未加入团队'} onClick={() => setScope('mine')}>我的环境</button>
          <button type="button" className="nw-env-tab" aria-pressed={perspective === 'all'} onClick={() => setScope('all')}>全部环境 {visible.length}</button>
          <select className="nw-input" aria-label="团队视角" value={perspective} onChange={event => setScope(event.target.value)}>
            {!!myTeams.length && <option value="mine">我的团队 · {myTeams.join('、')}</option>}
            <option value="all">不按团队过滤</option><option value="other">未分配 / 暂停 / 冲突</option>
            {directory.map(team => <option key={team.name} value={`team:${team.name}`}>{team.name}</option>)}
          </select>
          <select className="nw-input nw-push" aria-label="查看时间" value={period} onChange={event => setPeriod(event.target.value)}>
            {['现在', '今晚', '明天', '指定时间', '指定时间段'].map(item => <option key={item}>{item}</option>)}
          </select>
          {period.startsWith('指定') && <input className="nw-input" aria-label="起始时间（北京时间）" type="datetime-local" value={from} onChange={event => setFrom(event.target.value)} />}
          {period === '指定时间段' && <>至<input className="nw-input" aria-label="结束时间（北京时间）" type="datetime-local" value={to} onChange={event => setTo(event.target.value)} /></>}
        </div>
        {period !== '现在' && env && <div className="nw-env-line nw-dim">北京时间 {when(env.at)}{interval && ` – ${when(env.until)} · 含时段内曾分配的机器，推荐与关联规则按起始时刻显示`}。仅预览分配；卡状态和登记始终为当前现场。</div>}
      </>}
      {range.loading ? <p className="nw-hint">正在读取分配窗口…</p> : range.error ? <p role="alert" className="nw-error-text">{range.error}</p> : <>
      <div className="nw-env-metrics">
        {[[scoped.length, '视图内服务器'], [`${scoped.reduce((sum, server) => sum + freeCount(server), 0)} / ${total.length}`, '现场空闲 / 总卡'], [names(scoped.flatMap(item => item.claims)).length, '视图内标记人数'], [scoped.flatMap(unknown).length, '有负载但无采集署名或服务声明']].map(([value, label]) => <div key={label}><strong>{value}</strong>{label}</div>)}
      </div>
      <div className="nw-env-line">
        {Object.keys(tests).map(key => <button type="button" key={key} className="nw-env-filter" aria-pressed={filter === key} onClick={() => {
          setFilter(key)
          try { window.localStorage.setItem(storedFilter, key) } catch { /* private mode */ }
        }}>{key}{key === '已隐藏' ? ` ${servers.length - visible.length}` : ''}</button>)}
        {tags.map(value => <button key={value} type="button" className="nw-env-filter" aria-pressed={tag === value} onClick={() => setTag(tag === value ? '' : value)}>推荐 · {value}</button>)}
        <input className="nw-input nw-push" type="search" placeholder="搜索机器、使用者、用途" aria-label="搜索服务器" value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <div className="nw-env-line nw-dim">
        <span><i className="nw-env-dot is-free" /> 现场空闲</span><span><i className="nw-env-dot is-busy" /> 有负载</span>
        <span><i className="nw-env-dot is-stale" /> 现场未知</span>
        <span><i className="nw-claim-key is-mine" /> 我的标记</span><span><i className="nw-claim-key" /> 他人标记</span>
        {data.topology && <div className="nw-env-line nw-push">{['列表', '拓扑'].map((label, index) => <button key={label} className="nw-env-tab" type="button" aria-pressed={map === Boolean(index)} onClick={() => showMap(Boolean(index))}>{label}</button>)}</div>}
        <span>{topology ? '点击机器查看详情和登记' : '勾机器选整台，点卡可跨机登记。'}</span>
      </div>
      <Viewer.Provider value={user}><CardFocus.Provider value={{ focus, setTarget }}>
      {focus && <ServiceTip focus={focus} shown={shown} />}
      {topology && <Topology service={focus} machines={servers.map(item => item.name)} shown={shown} topology={topology}
        save={async body => { try { await post(connectionId, body) } finally { await load() } }}
        renderNode={(server, editing) => <MapNode server={server} tags={views.get(server.name)?.tags} editing={editing} open={detail === server.name}
          onOpen={() => setDetail(detail === server.name ? null : server.name)} />} />}
      <div className="nw-env-list" ref={detailPanel}>
        {shown.filter(server => !topology || detail === server.name).map(server => {
          const { name } = server
          const open = Boolean(topology) || expanded.includes(name)
          const missing = unknown(server).map(card => card.label)
          return <ServerNode key={name} server={server} expanded={open} selection={selection.find(item => item.machine === name)} disabled={busy}
            onPick={label => choose(pick(selection, server, label))} onOpen={() => topology ? setDetail(null) : setExpanded(open ? expanded.filter(item => item !== name) : [...expanded, name])}>
            <Allocation env={env} allocation={views.get(name)} teams={teams} expanded={open} interval={interval} />
            {open && <div className="nw-env-detail">
              {server.claims.map(item => <ClaimRow key={item.id} item={item} {...actionProps} />)}
              {server.cards.filter(card => observedOwner(server, card) || card.note).map(card => <p className="nw-dim" key={card.label}>
                卡 {card.label}{observedOwner(server, card) && ` · 采集识别：${card.owner}`}{card.note && ` · ${card.note}`}
              </p>)}
              <div className="nw-env-line">
                {!!missing.length && <Button small disabled={busy} onClick={() => {
                  const old = selection.find(item => item.machine === name)
                  if (!old || old.cards) choose([...selection.filter(item => item !== old), { machine: name, cards: [...new Set([...(old?.cards ?? []), ...missing])] }])
                }}>选中无采集署名或服务声明的卡 · 卡 {missing.join(', ')}</Button>}
                <Button small onClick={() => switchView('history', name)}>使用历史</Button>
                <button type="button" className="nw-link nw-push" disabled={busy} onClick={() => act({ action: 'hide', name, hidden: !server.hidden })}>{server.hidden ? '恢复显示' : '在本机隐藏'}</button>
              </div>
            </div>}
          </ServerNode>
        })}
        {!shown.length && <Empty title={servers.length ? '没有匹配的服务器' : '暂无服务器数据'} />}
      </div>
      </CardFocus.Provider></Viewer.Provider>
      {!!upcoming.length && <details className="nw-card"><summary>未来 24 小时内轮到所选团队 · {upcoming.length} 台</summary>
        {upcoming.map(item => <p key={item.name}>{item.name} · {when(item.start)} 起</p>)}
      </details>}
      </>}
      {!!selection.length && <section className="nw-env-draft nw-card">
        {period !== '现在' && <p className="nw-env-warning">登记立即生效，不是预约所选时间。</p>}
        <div className="nw-env-line"><strong>{user} · 已选 {selection.length} 台</strong><span>{resourcesText(selection)}</span></div>
        {feedback && <p className={feedback.error ? 'nw-error-text' : 'nw-hint'} role="status">{feedback.error || feedback.text}</p>}
        {changed && <p role="alert" className="nw-env-warning">已选资源发生变化，请清空后重选。</p>}
        {!!conflicts.length && <div className="nw-env-warning" role="alert">以下手动登记存在重叠，请先协调；继续登记不会覆盖已有记录。
          {conflicts.map(item => <ClaimRow key={item.id} item={item} />)}
        </div>}
        <div className="nw-env-line">
          <input className="nw-input" value={purpose} disabled={busy} onChange={event => setPurpose(event.target.value)} maxLength={500} placeholder="用途（选填）" aria-label="登记用途" />
          <Button small disabled={busy} onClick={() => choose([])}>清空</Button>
          <Button small tone="primary" disabled={busy || changed} onClick={() => act({ action: 'claim', resources: selection, purpose: purpose.trim(), ...(conflicts.length ? { confirmIds: conflicts.map(item => item.id) } : {}) })}>{conflicts.length ? '确认重叠登记' : '手动登记'}</Button>
        </div>
      </section>}
    </>}
  </div>
}

export function ServerPage({ onConnect, ...props }) {
  const snapshot = useServers()
  return <><style>{CSS}</style>{snapshot.data?.connectionId ? <Board key={snapshot.data.connectionId} snapshot={snapshot} {...props} /> : <>
    <Notice snapshot={snapshot} />
    {!snapshot.busy && <div className="nw-env-line"><Button small onClick={onConnect}>配置团队连接</Button><Button small onClick={() => snapshot.load()}>重试</Button></div>}
  </>}</>
}
