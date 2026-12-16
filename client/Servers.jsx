import React from 'react'
import { request } from './api.js'
import { Button, ConfirmButton, Empty, formatTime } from './ui.jsx'
import CSS from './servers.css'

const FOLD_KEY = 'dsh-nightshift.serversOpen'
const post = (connectionId, body) => request('/servers', { method: 'POST', body: { connectionId, ...body } })
const stamp = iso => formatTime(Date.parse(iso)) || '—'
const resourcesText = resources => resources.map(({ machine, cards }) => `${machine} · ${cards ? `卡 ${cards.join(', ')}` : '整台'}`).join('  /  ')
const available = server => server.cards.filter(card => card.available).length
const unknown = server => server.cards.filter(card => card.unknown && !server.stale)
const names = claims => [...new Set(claims.map(item => item.user))]
const source = { manual: '手动', router: '夜班', task: '任务' }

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
      if (sequence.current === id) setState({ data, busy: false })
    } catch (error) {
      // Do not continue advertising availability from a disconnected host.
      if (sequence.current === id) setState({ error: error.message, busy: false })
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
  if (!data.configured) return <p className="nw-hint">尚未配置采集，请在 Nightwatch Server 本机设置 <code>collector.json</code>。{data.error}</p>
  return data.error || data.stale ? <p className="nw-env-warning" role="status">{data.error || '现场数据已过期'} · 过期数据不计入可用资源</p> : null
}

// A node is identified by its machine name, a card by its local label. Neither
// identifier depends on collection order, selection order or layout coordinates.
function personColor(user) {
  let code = 0
  for (const char of user) code = (Math.imul(code, 31) + char.codePointAt(0)) >>> 0
  return `hsl(${(code * 137.508) % 275 + 175} 68% 56%)`
}

function Person({ user }) {
  return <span className="nw-env-person"><i style={{ background: personColor(user) }} />{user}</span>
}

export function cardDescription(server, card) {
  const status = server.stale || server.error ? '现场未知' : card.available ? '可用' : card.free ? '现场空闲，已登记' : card.unknown ? '未知占用' : '有负载'
  return [status, ...card.claims.map(item => `${item.user}${item.purpose ? ` · ${item.purpose}` : ''}`)].join('；')
}

export function ServerCard({ server, card, compact, selected, onPick, disabled }) {
  const users = names(card.claims)
  const description = `${server.name} 卡 ${card.label}：${cardDescription(server, card)}`
  const title = card.note ? `${description}\n${card.note}` : description
  const tone = server.stale || server.error ? 'stale' : card.available ? 'available' : users.length ? 'claimed' : 'unknown'
  const style = users.length ? { '--owner': personColor(users[0]) } : undefined
  if (compact) return <i className={`nw-env-dot is-${tone}`} style={style} title={title} aria-label={description} />
  return <button type="button" className={`nw-env-slot is-${tone}${!server.stale && card.free && users.length ? ' is-idle' : ''}`} style={style}
    title={title} aria-label={description} aria-pressed={selected} onClick={onPick} disabled={disabled}>
    {card.label}{users.length > 1 && <sup>+{users.length - 1}</sup>}
  </button>
}

export function ServerNode({ server, compact, selection, expanded, onPick, onOpen, disabled, children }) {
  const { name, cards, claims } = server
  const count = server.stale || server.error || !cards.length ? '—' : `${available(server)}/${cards.length}`
  const slots = cards.map(card => <ServerCard key={card.label} server={server} card={card} compact={compact} disabled={disabled}
    selected={Boolean(selection && (!selection.cards || selection.cards.includes(card.label)))} onPick={() => onPick(card.label)} />)
  if (compact) return <button type="button" className="nw-env-mini" onClick={onOpen} title={`${name} · 可用 ${count} · ${names(claims).join('、') || server.error || '无登记'}`}>
    <strong>{name}</strong><span className="nw-srv-pill">{slots.length ? slots : '未知'}</span><span>{count}</span>
  </button>
  return <section className={`nw-env-node${selection ? ' is-picked' : ''}`}>
    <div className="nw-env-row">
      <label className="nw-env-name" title="选择整台机器">
        <input type="checkbox" checked={Boolean(selection && !selection.cards)} aria-label={`${name} 整台`}
          ref={input => { if (input) input.indeterminate = Boolean(selection?.cards) }} disabled={disabled} onChange={() => onPick()} />
        <strong>{name}</strong>
      </label>
      <div className="nw-env-slots">{slots.length ? slots : <span className="nw-dim">暂无卡信息</span>}</div>
      <span className="nw-env-count">可用 <strong>{count}</strong></span>
      <div className="nw-env-users">{names(claims).map(user => <Person key={user} user={user} />)}
        {unknown(server).length > 0 && <span className="nw-env-warning">未知占用 × {unknown(server).length}</span>}
      </div>
      <button type="button" className="nw-link" aria-expanded={expanded} onClick={onOpen}>{expanded ? '收起 ▴' : '详情 ▾'}</button>
    </div>
    {(server.error || server.stale) && <p className="nw-env-warning">{server.error || '现场数据过期'}{server.updatedAt ? ` · 上次成功 ${stamp(server.updatedAt)}` : ''}</p>}
    {children}
  </section>
}

export function ServerStrip({ onOpen }) {
  const [open, setOpen] = React.useState(() => {
    try { return window.localStorage.getItem(FOLD_KEY) !== '0' } catch { return true }
  })
  const snapshot = useServers(!open)
  const visible = (snapshot.data?.servers ?? []).filter(item => !item.hidden)
  const toggle = () => {
    setOpen(!open)
    try { window.localStorage.setItem(FOLD_KEY, open ? '0' : '1') } catch { /* private mode */ }
  }
  return <section className="nw-card nw-srvs">
    <style>{CSS}</style>
    <div className="nw-srvs-head">
      <button type="button" className="nw-link nw-srvs-toggle" aria-expanded={open} onClick={toggle}>{open ? '▾' : '▸'} 服务器</button>
      {open && visible.length > 0 && <span className="nw-dim">可用 {visible.reduce((sum, item) => sum + available(item), 0)} 张卡</span>}
      {open && <Status snapshot={snapshot} />}
      <button type="button" className="nw-link" onClick={onOpen}>查看看板 →</button>
    </div>
    {open && <><Notice snapshot={snapshot} />
      <div className="nw-srv-grid">{visible.map(server => <ServerNode key={server.name} server={server} compact onOpen={onOpen} />)}</div>
      {!!snapshot.data?.servers.length && !visible.length && <p className="nw-hint">所有机器已隐藏，可在看板中恢复。</p>}
    </>}
  </section>
}

function ClaimRow({ item, user, onRelease, onReference, openSession, busy }) {
  const mine = item.user === user
  const idle = !item.endedAt && item.idleSince && Date.now() - Date.parse(item.idleSince) >= 30 * 60000
  return <div className="nw-env-claim">
    <div className="nw-env-line">
      <Person user={item.user} /><span className="nw-chip">{source[item.source] ?? item.source}</span>
      <strong>{resourcesText(item.resources)}</strong>
      <span className="nw-dim">{stamp(item.startedAt)} → {item.endedAt ? stamp(item.endedAt) : '现在'} · {elapsed(item.startedAt, item.endedAt)}</span>
      {idle && <span className="nw-env-warning">已空闲 {elapsed(item.idleSince)}，可能已闲置</span>}
      {item.jobId && onReference && <button type="button" className="nw-link" onClick={() => onReference('job', item.jobId)}>作业 ↗</button>}
      {mine && item.sessionId && openSession && <button type="button" className="nw-link" onClick={() => openSession(item.sessionId)}>会话 ↗</button>}
      {mine && !item.endedAt && onRelease && <ConfirmButton small tone="danger" disabled={busy} question="释放这条登记的全部资源？不会停止进程。" confirmLabel="确认释放" onConfirm={() => onRelease(item.id)}>释放</ConfirmButton>}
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

function Board({ snapshot, onReference, openSession }) {
  const { data, load } = snapshot
  const { servers, claims, user, connectionId } = data
  const [view, setView] = React.useState('nodes')
  const [historyMachine, setHistoryMachine] = React.useState('')
  const [filter, setFilter] = React.useState('全部')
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
        setFeedback({ text: body.action === 'claim' ? '已登记使用' : body.action === 'release' ? '已释放登记，现场进程不受影响' : body.hidden ? '已在本机隐藏' : '已恢复显示' })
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
    有可用卡: item => available(item) > 0,
    整机可用: item => item.cards.length && available(item) === item.cards.length && !item.claims.length,
    我在用: item => item.claims.some(claim => claim.user === user),
    未知占用: item => unknown(item).length > 0,
    已隐藏: item => item.hidden,
  }
  const match = text => text.toLowerCase().includes(query.trim().toLowerCase())
  const shown = (filter === '已隐藏' ? servers : visible).filter(item => tests[filter](item) && (match(item.name) || item.claims.some(claim => match(claim.user) || match(claim.purpose ?? ''))))
  const total = visible.flatMap(item => item.cards)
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
  return <div className="nw-env">
    <div className="nw-env-line">
      {['nodes', 'claims', 'history'].map((key, index) => <button className="nw-env-tab" key={key} type="button" aria-pressed={view === key} onClick={() => switchView(key)}>{['资源看板', `当前登记 ${claims.length}`, '使用历史'][index]}</button>)}
      <Status snapshot={snapshot} />
    </div>
    <Notice snapshot={snapshot} />
    {feedback && !(selection.length && view === 'nodes') && <p className={feedback.error ? 'nw-error-text' : 'nw-hint'} role="status">{feedback.error || feedback.text}</p>}
    {view === 'history' ? <History connectionId={connectionId} machine={historyMachine} onReference={onReference} openSession={openSession} user={user} /> : view === 'claims' ? (
      <section className="nw-card">{claims.length ? claims.map(item => <ClaimRow key={item.id} item={item} {...actionProps} />) : <Empty title="暂无使用登记" />}</section>
    ) : <>
      <div className="nw-env-metrics">
        {[[visible.length, '显示的服务器'], [`${total.filter(card => card.available).length} / ${total.length}`, '可用卡 / 总卡'], [names(claims).length, '团队登记人数'], [visible.flatMap(unknown).length, '未知占用卡']].map(([value, label]) => <div key={label}><strong>{value}</strong>{label}</div>)}
      </div>
      <div className="nw-env-line">
        {Object.keys(tests).map(key => <button type="button" key={key} className="nw-env-filter" aria-pressed={filter === key} onClick={() => setFilter(key)}>{key}{key === '已隐藏' ? ` ${servers.length - visible.length}` : ''}</button>)}
        <input className="nw-input nw-push" type="search" placeholder="搜索机器、使用者、用途" aria-label="搜索服务器" value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <div className="nw-env-line nw-dim">
        <span><i className="nw-env-dot is-available" /> 可用</span><span><i className="nw-env-dot is-claimed" /> 已登记</span>
        <span><i className="nw-env-dot is-unknown" /> 未知占用</span><span><i className="nw-env-dot is-stale" /> 现场未知</span>
        <span className="nw-push">勾机器选整台，点卡可跨机登记；虚线表示已登记但无负载。</span>
      </div>
      <div className="nw-env-list">
        {shown.map(server => {
          const { name } = server
          const open = expanded.includes(name)
          const missing = unknown(server).map(card => card.label)
          return <ServerNode key={name} server={server} expanded={open} selection={selection.find(item => item.machine === name)} disabled={busy}
            onPick={label => choose(pick(selection, server, label))} onOpen={() => setExpanded(open ? expanded.filter(item => item !== name) : [...expanded, name])}>
            {open && <div className="nw-env-detail">
              {server.claims.map(item => <ClaimRow key={item.id} item={item} {...actionProps} />)}
              {server.cards.filter(card => card.note).map(card => <p className="nw-dim" key={card.label}>卡 {card.label} · {card.note}</p>)}
              <div className="nw-env-line">
                {!!missing.length && <Button small disabled={busy} onClick={() => {
                  const old = selection.find(item => item.machine === name)
                  if (!old || old.cards) choose([...selection.filter(item => item !== old), { machine: name, cards: [...new Set([...(old?.cards ?? []), ...missing])] }])
                }}>认领未知占用 · 卡 {missing.join(', ')}</Button>}
                <Button small onClick={() => switchView('history', name)}>使用历史</Button>
                <button type="button" className="nw-link nw-push" disabled={busy} onClick={() => act({ action: 'hide', name, hidden: !server.hidden })}>{server.hidden ? '恢复显示' : '在本机隐藏'}</button>
              </div>
            </div>}
          </ServerNode>
        })}
        {!shown.length && <Empty title={servers.length ? '没有匹配的服务器' : '暂无服务器数据'} />}
      </div>
      {!!selection.length && <section className="nw-env-draft nw-card">
        <div className="nw-env-line"><strong>{user} · 已选 {selection.length} 台</strong><span>{resourcesText(selection)}</span></div>
        {feedback && <p className={feedback.error ? 'nw-error-text' : 'nw-hint'} role="status">{feedback.error || feedback.text}</p>}
        {changed && <p role="alert" className="nw-env-warning">已选资源发生变化，请清空后重选。</p>}
        {!!conflicts.length && <div className="nw-env-warning" role="alert">以下登记存在重叠，请先协调；继续登记不会覆盖已有记录。
          {conflicts.map(item => <ClaimRow key={item.id} item={item} />)}
        </div>}
        <div className="nw-env-line">
          <input className="nw-input" value={purpose} disabled={busy} onChange={event => setPurpose(event.target.value)} maxLength={500} placeholder="用途（选填）" aria-label="登记用途" />
          <Button small disabled={busy} onClick={() => choose([])}>清空</Button>
          <Button small tone="primary" disabled={busy || changed} onClick={() => act({ action: 'claim', resources: selection, purpose: purpose.trim(), ...(conflicts.length ? { confirmIds: conflicts.map(item => item.id) } : {}) })}>{conflicts.length ? '确认重叠登记' : '登记使用'}</Button>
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
