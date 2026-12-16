import React from 'react'

import { request } from './api.js'

/**
 * The 作业 page's server strip: one compact line per server, its cards as
 * circles (solid green free, hollow grey busy). The servers and their cards
 * come from one query command, the team's (「设置」, shared through the team service)
 * unless servers.json on this machine has its own; the page only hides
 * servers (「隐藏」 toggles a mode where each server can be hidden or shown).
 * It queries when the page opens and on 刷新, and on its own only at the
 * interval picked in the menu (off by default). A team command that came
 * from the team service waits for 运行 here before it runs on this machine.
 */

const FOLD_KEY = 'dsh-nightshift.serversOpen'
const DISMISS_KEY = 'dsh-nightshift.serversDismissed'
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

/** The team's command waiting for this machine's go-ahead; 先不用 folds it to a line until the command changes. */
function Approval({ approval, onApprove }) {
  const [dismissed, setDismissed] = React.useState(() => {
    try {
      return window.localStorage.getItem(DISMISS_KEY)
    } catch {
      return null
    }
  })
  const [busy, setBusy] = React.useState(false)
  const dismiss = value => {
    setDismissed(value)
    try {
      if (value) window.localStorage.setItem(DISMISS_KEY, value)
      else window.localStorage.removeItem(DISMISS_KEY)
    } catch {
      /* private mode */
    }
  }
  if (dismissed === approval.command) {
    return <p className="nw-hint">团队的查询命令还没确认，这台电脑没有运行它 · <button type="button" className="nw-link" onClick={() => dismiss(null)}>查看</button></p>
  }
  return (
    <div className="nw-srv-approve">
      <p><strong>{approval.first ? '团队已设置服务器查询命令' : '团队的服务器查询命令改了'}</strong>。它会在这台电脑上运行，确认后才开始用：</p>
      <pre className="nw-srv-command">{approval.command}</pre>
      <div className="nw-row">
        <button type="button" className="nw-btn nw-btn-sm nw-btn-primary" disabled={busy} onClick={async () => { setBusy(true); await onApprove(approval.command); setBusy(false) }}>运行</button>
        <button type="button" className="nw-btn nw-btn-sm" onClick={() => dismiss(approval.command)}>先不用</button>
      </div>
    </div>
  )
}

/** The team's query settings: approval stays on this machine. */
function Settings({ data, onSave, onClose }) {
  const [expectedVersion] = React.useState(data.sharedVersion)
  const [command, setCommand] = React.useState(data.shared?.command ?? '')
  const [timeoutSeconds, setTimeoutSeconds] = React.useState(String(data.shared?.timeoutSeconds ?? 20))
  const [saving, setSaving] = React.useState(false)
  const submit = async event => {
    event.preventDefault()
    setSaving(true)
    const saved = await onSave({ expectedVersion, command, timeoutSeconds: Number(timeoutSeconds) })
    setSaving(false)
    if (saved) onClose()
  }
  return (
    <form className="nw-srv-settings" onSubmit={submit} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <p className="nw-hint">团队共用，仅管理员可修改。命令在各人自己的电脑上运行，改了以后别人要在这里确认一次才会运行。</p>
      {data.source === 'local' ? <p className="nw-srv-local">这台电脑的 servers.json 里写了自己的命令，这里用的是它：<code>{data.command}</code>。要用团队的，删掉 servers.json 里的 command。</p> : null}
      <label className="nw-srv-field">
        <span>查询命令</span>
        <textarea className="nw-input nw-mono" rows={2} autoFocus value={command} placeholder="python {knowledge}/scripts/ns_server_status.py" onChange={event => setCommand(event.target.value)} />
      </label>
      <label className="nw-srv-field">
        <span>超时（秒）</span>
        <input className="nw-input nw-srv-timeout" type="number" min={1} max={300} value={timeoutSeconds} onChange={event => setTimeoutSeconds(event.target.value)} />
      </label>
      <details>
        <summary className="nw-dim">命令要输出什么（可以直接交给 AI 写查询脚本）</summary>
        <pre className="nw-srv-command">{data.contract}</pre>
      </details>
      <div className="nw-row">
        <button type="submit" className="nw-btn nw-btn-sm nw-btn-primary" disabled={saving || !data.canEditShared}>保存</button>
        <button type="button" className="nw-btn nw-btn-sm" onClick={onClose}>取消</button>
      </div>
    </form>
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
  const [setting, setSetting] = React.useState(false)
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
      return true
    } catch (cause) {
      setSaveError(cause.message)
      return false
    }
  }
  const setHidden = server => save({ name: server.name, hidden: !server.hidden })
  const interval = data?.intervalSeconds ?? 0
  // An interval set by hand in servers.json that the menu doesn't offer still shows.
  const intervals = INTERVALS.some(([value]) => value === interval) ? INTERVALS : [...INTERVALS, [interval, `每 ${interval} 秒`]]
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
        {data?.configured && !data.approval && !open ? <span className="nw-dim">空闲 {freeTotal} 张卡</span> : null}
        {open && data?.source === 'local' ? <span className="nw-srv-tag" title={`servers.json 里写的命令，只在这台电脑上用：${data.command}`}>本机命令</span> : null}
        <span className="nw-dim nw-push">
          {open && data?.at ? <Ago at={data.at} /> : null}
          {open && hidden > 0 && !editing ? ` · 已隐藏 ${hidden} 台` : ''}
        </span>
        {open && data?.configured && !data.approval ? <button type="button" className="nw-link" disabled={busy || data?.pending} onClick={() => load(true)} title="立即重新查询">{busy || data?.pending ? '查询中…' : '刷新'}</button> : null}
        {open && data?.configured && !data.approval ? (
          <select className="nw-input nw-srv-interval" value={interval} onChange={event => save({ intervalSeconds: Number(event.target.value) })} aria-label="自动刷新间隔">
            {intervals.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        ) : null}
        {open && servers.length ? <button type="button" className="nw-link" onClick={() => setEditing(!editing)}>{editing ? '完成' : '隐藏'}</button> : null}
        {open && data ? <button type="button" className="nw-link" onClick={() => setSetting(!setting)} title="团队共用的查询命令">设置</button> : null}
      </div>
      {open && setting && data ? <Settings data={data} onSave={shared => save({ shared })} onClose={() => setSetting(false)} /> : null}
      {open && editing ? <p className="nw-hint">取消勾选的服务器不在这里显示。</p> : null}
      {error || saveError ? <p className="nw-error-text">{saveError ?? error}</p> : null}
      {open && data?.error ? <p className="nw-error-text" title={data.error}>查询命令失败：{data.error}</p> : null}
      {open && data && !data.configured && !setting ? <p className="nw-hint">还没设查询命令 · <button type="button" className="nw-link" onClick={() => setSetting(true)}>设置</button></p> : null}
      {open && data?.approval ? <Approval approval={data.approval} onApprove={command => save({ approve: command })} /> : null}
      {open && data?.configured && !data.approval ? (
        shown.length
          ? <div className="nw-srv-grid">{shown.map(server => <ServerLine key={server.name} server={server} editing={editing} onToggle={setHidden} />)}</div>
          : <p className="nw-hint">{servers.length ? '服务器都隐藏了，点「隐藏」重新勾选。' : data.pending ? '正在查询…' : '查询命令没有返回服务器。'}</p>
      ) : null}
    </section>
  )
}
