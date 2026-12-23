import React from 'react'
import { request } from './api.js'
import { Button, ConfirmButton } from './ui.jsx'

const post = (path, body) => request(path, { method: 'POST', body })

function Members() {
  const [members, setMembers] = React.useState([])
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    let active = true
    post('/team', { action: 'list' }).then(list => { if (active) setMembers(list) }, cause => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [])
  return <section className="nw-card">
    <div className="nw-card-head"><h3>团队成员</h3></div>
    <div className="nw-row">{members.map(({ user }) => <span key={user} className="nw-chip">{user}</span>)}</div>
    {error && <p className="nw-error-text">{error}</p>}
  </section>
}

function TeamSettings({ team, onSaved }) {
  const [url, setUrl] = React.useState(team.url ?? '')
  const [user, setUser] = React.useState(team.user ?? '')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const configure = async clear => {
    setBusy(true)
    setError('')
    try {
      const next = await post('/team', { action: 'configure', url: clear ? '' : url.trim(), user: clear ? '' : user.trim() })
      setUser(next.user ?? '')
      setUrl(next.url ?? '')
      onSaved(next)
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  return <>
    <section className="nw-card" data-nw-draft={busy || url !== (team.url ?? '') || user !== (team.user ?? '') || undefined}>
      <div className="nw-card-head"><h3>团队服务</h3></div>
      <fieldset className="nw-row" disabled={busy}>
        <label>服务器地址 <input className="nw-input" placeholder="http://127.0.0.1:3191" value={url} onChange={event => setUrl(event.target.value)} /></label>
        <label>我的名字 <input className="nw-input" placeholder="张三" value={user} onChange={event => setUser(event.target.value)} /></label>
        <Button small tone="primary" busy={busy} disabled={!url.trim() || !user.trim()} onClick={() => configure(false)}>连接并保存</Button>
        {team.configured && <ConfirmButton small question="清除本机连接？" confirmLabel="断开" onConfirm={() => configure(true)}>断开连接</ConfirmButton>}
      </fieldset>
      <p className="nw-hint">首次连接自动登记。名字用于记录操作，同名视为同一人。仅连接可信内网服务。</p>
      {error && <p className="nw-error-text">{error}</p>}
    </section>
    {team.user && <Members key={team.connectionId} />}
  </>
}

// Personal values stay on this device.
function Personal({ personal, onSaved }) {
  const [draft, setDraft] = React.useState(() => Object.fromEntries(personal.items.map(item => [item.name, item.value])))
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  const changed = personal.items.some(item => (draft[item.name] ?? '') !== item.value)
  const missing = personal.items.filter(item => item.entries.length && !item.value).length
  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      onSaved(await post('/knowledge/personal', { values: draft }))
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  return <section className="nw-card nw-personal" data-nw-draft={changed || busy || undefined}>
    <div className="nw-card-head"><h3>个人配置</h3>{missing > 0 && <span className="nw-error-text">{missing} 项没填</span>}</div>
    <p className="nw-hint">知识库里写成 <code>{'{个人:名称}'}</code> 的地方，每个人填自己的值。只存在本机 <code>{personal.file}</code>；Router 和 Worker 读条目及使用脚本时替换。</p>
    {!personal.items.length ? <p className="nw-hint">知识库里还没有用到个人配置。</p> : <>
      <table className="nw-personal-table"><tbody>{personal.items.map(item => <tr key={item.name}>
        <th>{item.name}</th>
        <td><input className="nw-input" type="password" autoComplete="off" disabled={busy} aria-label={item.name} value={draft[item.name] ?? ''} placeholder="没填" onChange={event => setDraft({ ...draft, [item.name]: event.target.value })} /></td>
        <td className="nw-dim">{item.entries.length ? `用在 ${item.entries.map(entry => entry.title).join('、')}` : '知识库里已经不用了，清空就删掉'}</td>
      </tr>)}</tbody></table>
      <Button small tone="primary" busy={busy} disabled={!changed} onClick={save}>保存个人配置</Button>
    </>}
    {error && <p className="nw-error-text">{error}</p>}
  </section>
}

export { TeamSettings, Personal }
