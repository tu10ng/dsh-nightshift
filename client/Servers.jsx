import React from 'react'

import { request } from './api.js'

/**
 * The 作业 page's server strip: one compact line per server, its cards as
 * circles (solid green free, hollow grey busy). The servers and their cards
 * come from the command in servers.json; the page only hides servers
 * (「隐藏」 toggles a mode where each server can be hidden or shown). It
 * queries when the page opens and on 刷新, and on its own only at the
 * interval picked in the menu (off by default).
 */

const FOLD_KEY = 'dsh-nightshift.serversOpen'
const INTERVALS = [[0, '不自动刷新'], [30, '每 30 秒'], [60, '每 1 分钟'], [300, '每 5 分钟'], [900, '每 15 分钟']]

function useServers(paused) {
  const [data, setData] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const load = React.useCallback(async (force = false) => {
    setBusy(true)
    try {
      setData(await request(`/servers${force ? '?force=1' : ''}`))
      setError(null)
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }, [])
  // While the Host's query is still out, look again shortly.
  React.useEffect(() => {
    if (paused || !data?.pending) return undefined
    const timer = window.setTimeout(() => void load(), 1_000)
    return () => window.clearTimeout(timer)
  }, [data, load, paused])
  React.useEffect(() => {
    if (!paused) void load(true)
  }, [load, paused])
  const interval = data?.intervalSeconds ?? 0
  React.useEffect(() => {
    if (paused || !interval) return undefined
    const timer = window.setInterval(() => { if (!document.hidden) void load(true) }, interval * 1000)
    return () => window.clearInterval(timer)
  }, [load, interval, paused])
  return { data, setData, error, busy, load }
}

/** 「N 秒前更新」, ticking on its own: every second for the first minute, then every 10 seconds. */
function Ago({ at }) {
  const [now, setNow] = React.useState(Date.now)
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  React.useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), seconds < 60 ? 1_000 : 10_000)
    return () => window.clearTimeout(timer)
  }, [now, seconds])
  React.useEffect(() => setNow(Date.now()), [at])
  return seconds < 60 ? `${seconds} 秒前更新` : `${Math.floor(seconds / 60)} 分钟前更新`
}

function ServerLine({ server, editing, onToggle }) {
  const cards = server.cards
  const free = cards ? cards.filter(card => card.free).length : 0
  const title = cards ? `${server.name}：空闲 ${free}/${cards.length}` : `${server.name}：${server.error}`
  return (
    <div className={`nw-srv${cards ? '' : ' nw-srv-bad'}${server.hidden ? ' nw-srv-hidden' : ''}`} title={title}>
      {editing ? <input type="checkbox" checked={!server.hidden} aria-label={`显示 ${server.name}`} onChange={() => onToggle(server)} /> : null}
      <span className="nw-srv-name">{server.name}</span>
      <span className="nw-srv-pill">
        {cards
          ? cards.map((card, index) => <i key={index} className={`nw-slot${card.free ? ' nw-slot-free' : ''}`} title={`卡 ${card.label}：${card.free ? '空闲' : '占用'}${card.note ? `\n${card.note}` : ''}`} />)
          : <span className="nw-srv-err">查询失败</span>}
      </span>
      {cards ? <span className="nw-srv-count">{free}</span> : null}
    </div>
  )
}

export function ServerStrip() {
  const [open, setOpen] = React.useState(() => {
    try {
      return window.localStorage.getItem(FOLD_KEY) !== '0'
    } catch {
      return true
    }
  })
  const [editing, setEditing] = React.useState(false)
  const [saveError, setSaveError] = React.useState(null)
  const { data, setData, error, busy, load } = useServers(!open)
  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      window.localStorage.setItem(FOLD_KEY, next ? '1' : '0')
    } catch {
      /* private mode */
    }
  }
  const save = async body => {
    setSaveError(null)
    try {
      setData(await request('/servers', { method: 'POST', body }))
    } catch (cause) {
      setSaveError(cause.message)
    }
  }
  const setHidden = server => save({ name: server.name, hidden: !server.hidden })
  const interval = data?.intervalSeconds ?? 0
  // An interval set by hand in servers.json that the menu doesn't offer still shows.
  const intervals = INTERVALS.some(([value]) => value === interval) ? INTERVALS : [...INTERVALS, [interval, `每 ${interval} 秒`]]
  // Without a command in servers.json there is nothing to show.
  if (data && !data.configured) return null

  const servers = data?.servers ?? []
  const visible = servers.filter(server => !server.hidden)
  const shown = editing ? servers : visible
  const hidden = servers.length - visible.length
  const freeTotal = visible.reduce((sum, server) => sum + (server.cards?.filter(card => card.free).length ?? 0), 0)

  return (
    <section className="nw-card nw-srvs">
      <div className="nw-srvs-head">
        <button type="button" className="nw-link nw-srvs-toggle" aria-expanded={open} onClick={toggle}>
          {open ? '▾' : '▸'} 服务器
        </button>
        {data && !open ? <span className="nw-dim">空闲 {freeTotal} 张卡</span> : null}
        <span className="nw-dim nw-push">
          {open && data?.at ? <Ago at={data.at} /> : null}
          {open && hidden > 0 && !editing ? ` · 已隐藏 ${hidden} 台` : ''}
        </span>
        {open ? <button type="button" className="nw-link" disabled={busy || data?.pending} onClick={() => load(true)} title="立即重新查询">{busy || data?.pending ? '查询中…' : '刷新'}</button> : null}
        {open && data ? (
          <select className="nw-input nw-srv-interval" value={interval} onChange={event => save({ intervalSeconds: Number(event.target.value) })} aria-label="自动刷新间隔">
            {intervals.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        ) : null}
        {open && servers.length ? <button type="button" className="nw-link" onClick={() => setEditing(!editing)}>{editing ? '完成' : '隐藏'}</button> : null}
      </div>
      {open && editing ? <p className="nw-hint">取消勾选的服务器不在这里显示。</p> : null}
      {error || saveError ? <p className="nw-error-text">{saveError ?? error}</p> : null}
      {open && data?.error ? <p className="nw-error-text" title={data.error}>查询命令失败：{data.error}</p> : null}
      {open && data ? (
        shown.length
          ? <div className="nw-srv-grid">{shown.map(server => <ServerLine key={server.name} server={server} editing={editing} onToggle={setHidden} />)}</div>
          : <p className="nw-hint">{servers.length ? '服务器都隐藏了，点「隐藏」重新勾选。' : data.pending ? '正在查询…' : '查询命令没有返回服务器。'}</p>
      ) : null}
    </section>
  )
}
