import React from 'react'

import { request } from './api.js'
import { Button, Disclosure, Empty, Markdown, formatTime } from './ui.jsx'

/**
 * The knowledge base: the local Markdown entries Routers and Workers use
 * (scripts/ among them, each with its runnable file on this machine), and
 * how they line up with the shared wiki. Entries are read here; editing,
 * history and going back happen on the wiki (each entry links to its page).
 * `full` is the 夜班 page's section, with the wiki settings, conflicts and
 * this machine's personal settings; the right panel shows the list only.
 */

const wikiPage = (sync, id, suffix = '') => (sync?.url ? `${sync.url}/${suffix}${encodeURIComponent(sync.locale || 'zh')}/${id.split('/').map(encodeURIComponent).join('/')}` : null)

function useKnowledge() {
  const [data, setData] = React.useState(null)
  const [error, setError] = React.useState(null)
  const load = React.useCallback(() => request('/knowledge').then(value => { setData(value); setError(null) }, cause => setError(cause.message)), [])
  // A sync or a resolve answers without the personal settings: keep the ones shown, and look again after a sync (it may bring new marks).
  const set = React.useCallback(value => setData(before => ({ ...value, personal: value.personal ?? before?.personal })), [])
  React.useEffect(() => { void load() }, [load])
  // While a sync goes, look again shortly.
  React.useEffect(() => {
    if (!data?.sync?.syncing) return undefined
    const timer = window.setTimeout(() => void load(), 1_500)
    return () => window.clearTimeout(timer)
  }, [data, load])
  return { data, setData: set, error, load }
}

function EntryItem({ item, sync }) {
  const [open, setOpen] = React.useState(false)
  const [record, setRecord] = React.useState(null)
  const [error, setError] = React.useState(null)
  const toggle = () => {
    setOpen(!open)
    if (!open && record === null) {
      request(`/knowledge/entry?id=${encodeURIComponent(item.id)}`).then(setRecord, cause => setError(cause.message))
    }
  }
  const page = wikiPage(sync, item.id)
  return (
    <li className={`nw-template${open ? ' nw-open' : ''}`}>
      <button type="button" className="nw-template-row" aria-expanded={open} onClick={toggle}>
        <strong>{item.title}</strong>
        {item.description ? <span className="nw-dim">{item.description}</span> : null}
        <span className="nw-dim nw-mono">{item.id}{item.updatedAt ? ` · ${formatTime(Date.parse(item.updatedAt))}` : ''}</span>
      </button>
      {open ? (
        <div className="nw-template-body">
          {page ? (
            <div className="nw-knowledge-links">
              <a className="nw-link" href={page} target="_blank" rel="noreferrer">在 wiki 中打开</a>
              <a className="nw-link" href={wikiPage(sync, item.id, 'e/')} target="_blank" rel="noreferrer">编辑</a>
              <a className="nw-link" href={wikiPage(sync, item.id, 'h/')} target="_blank" rel="noreferrer">历史</a>
            </div>
          ) : null}
          {record?.file ? <p className="nw-hint">本机文件 <code>{record.file}</code>{record.edited ? '（直接改过，下次同步时送到 wiki）' : ''}</p> : null}
          {error ? <p className="nw-error-text">{error}</p> : record === null ? <p className="nw-hint">正在读取…</p> : <Markdown text={record.body} />}
          {record?.changes?.length ? (
            <Disclosure summary={`更新记录（${record.changes.length}）`}>
              <ul className="nw-changes">
                {[...record.changes].reverse().map((change, index) => (
                  <li key={index}><span className="nw-dim">{formatTime(Date.parse(change.at))}</span> {change.note}</li>
                ))}
              </ul>
            </Disclosure>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function SyncLine({ sync, busy, onSync }) {
  if (!sync.configured) return <span className="nw-dim">没有连接 wiki，知识库和作业表只在本机</span>
  let state
  if (sync.syncing) state = '正在同步…'
  else if (sync.pending) state = '有执行在进行，结束后同步'
  else if (sync.error) state = `同步失败：${sync.error}${sync.conflicts.length ? `；还有 ${sync.conflicts.length} 个冲突待解决` : ''}`
  else if (sync.conflicts.length) state = `${sync.at ? `${formatTime(sync.at)}：` : ''}${sync.summary || `还有 ${sync.conflicts.length} 个冲突待解决`}`
  else if (sync.at) state = `${formatTime(sync.at)} 同步${sync.summary ? `（${sync.summary}）` : ''}`
  else state = '还没有同步过'
  return (
    <>
      <span className={(sync.error || sync.conflicts.length) && !sync.syncing ? 'nw-error-text' : 'nw-dim'} title={sync.error ?? ''}>{state}</span>
      <Button small busy={busy || sync.syncing} disabled={sync.busy} title={sync.busy ? '有执行在进行时不同步' : sync.conflicts.length ? '重新检查；在 Wiki 里合并并保存后，点这里拉取解决结果' : '和 wiki 对一次'} onClick={onSync}>同步</Button>
    </>
  )
}

function Settings({ sync, onSaved }) {
  const [url, setUrl] = React.useState(sync.url)
  const [apiKey, setApiKey] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      onSaved(await request('/knowledge', { method: 'POST', body: { action: 'configure', url, ...(apiKey ? { apiKey } : {}) } }))
      setApiKey('')
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="nw-knowledge-settings">
      <label>wiki 地址 <input className="nw-input" value={url} placeholder="http://192.168.1.10:3000" onChange={event => setUrl(event.target.value)} /></label>
      <label>API key <input className="nw-input" type="password" value={apiKey} placeholder={sync.hasKey ? '已设置，留空不改' : 'Wiki.js 管理后台 → API 访问'} onChange={event => setApiKey(event.target.value)} /></label>
      <Button small tone="primary" busy={busy} onClick={save}>保存并测试</Button>
      {error ? <p className="nw-error-text">{error}</p> : null}
      <p className="nw-hint">知识库在本机目录 <code>{sync.dir}</code>，可以直接用编辑器改。连上 wiki 后，知识库和作业表（特性、作业、执行记录）都和它双向同步：DSH 启动时、进入夜班时、每轮开始执行前和结束后、Router 改了条目或作业后，以及点「同步」时各一次；有执行在进行时不同步。设置存在 <code>{sync.configFile}</code>。</p>
    </div>
  )
}

function Conflicts({ sync, onResolved, openSession }) {
  const [shown, setShown] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [delegating, setDelegating] = React.useState('')
  const look = id => request(`/knowledge/conflict?id=${encodeURIComponent(id)}`).then(setShown, cause => setError(cause.message))
  const pick = async (id, side) => {
    setError(null)
    try {
      onResolved(await request('/knowledge', { method: 'POST', body: { action: 'resolve', entry: id, side } }))
      setShown(null)
    } catch (cause) {
      setError(cause.message)
    }
  }
  const delegate = async id => {
    setDelegating(id)
    setError(null)
    try {
      const { sessionId } = await request('/knowledge', { method: 'POST', body: { action: 'delegate', entry: id } })
      openSession?.(sessionId)
    } catch (cause) {
      setError(cause.message)
    } finally {
      setDelegating('')
    }
  }
  return (
    <section className="nw-card nw-knowledge-conflicts">
      <div className="nw-card-head"><h3>冲突 {sync.conflicts.length}</h3></div>
      <p className="nw-hint">这些页面在本机和 Wiki 上都改过。可以让 Router 读取双方原文并自动合并；也可以点「在 Wiki 里解决」，手动合并并保存后再点「同步」，Wiki 上的新保存会作为解决结果拉回本机。明确只要某一边时，也可以直接选边。</p>
      <ul className="nw-ov-list">
        {sync.conflicts.map(item => (
          <li key={item.id}>
            <strong className="nw-ov-grow">{item.title && item.title !== item.id ? <>{item.title} <span className="nw-dim">{item.id}</span></> : item.id}</strong>
            <span className="nw-dim">{item.author ? `${item.author} 在 Wiki 上改过` : ''}</span>
            <button type="button" className="nw-link" onClick={() => look(item.id)}>对比双方版本</button>
            <button type="button" className="nw-link" disabled={Boolean(delegating) || sync.busy || !openSession} title={sync.busy ? '有执行在进行，结束后再解决' : '新开一个 Router 会话，自动读取、合并并同步'} onClick={() => delegate(item.id)}>{delegating === item.id ? '正在打开…' : '让 Router 合并'}</button>
            <a className="nw-link" href={wikiPage(sync, item.id, 'e/') ?? undefined} target="_blank" rel="noreferrer">在 Wiki 里解决</a>
            <button type="button" className="nw-link" disabled={sync.busy || sync.syncing} onClick={() => pick(item.id, 'wiki')}>用 Wiki 的</button>
            <button type="button" className="nw-link" disabled={sync.busy || sync.syncing} onClick={() => pick(item.id, 'local')}>用本机的</button>
          </li>
        ))}
      </ul>
      {error ? <p className="nw-error-text">{error}</p> : null}
      {shown ? (
        <div className="nw-template-body">
          <div className="nw-dim">本机的「{shown.title}」</div>
          {shown.local ? <Markdown text={shown.local.body} /> : <p className="nw-hint">本机没有这个页面。</p>}
          <div className="nw-dim">Wiki 冲突时的「{shown.title}」</div>
          <Markdown text={shown.body} />
        </div>
      ) : null}
    </section>
  )
}

/**
 * The values this person gives the knowledge base's {个人:名称} marks, one
 * field each, with the entries that mark it; kept on this machine only.
 */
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
      onSaved(await request('/knowledge/personal', { method: 'POST', body: { values: draft } }))
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="nw-card nw-personal">
      <div className="nw-card-head">
        <h3>个人配置</h3>
        {missing ? <span className="nw-error-text">{missing} 项没填</span> : null}
      </div>
      <p className="nw-hint">知识库里写成 <code>{'{个人:名称}'}</code> 的地方，每个人填自己的值（如各人的账号、密码）。只存在本机 <code>{personal.file}</code>，不同步给别人；Router 和 Worker 读条目时换成这里的值，脚本文件里也换好。</p>
      {personal.items.length === 0 ? <p className="nw-hint">知识库里还没有用到个人配置。</p> : (
        <table className="nw-personal-table">
          <tbody>
            {personal.items.map(item => (
              <tr key={item.name}>
                <th>{item.name}</th>
                <td><input className="nw-input" value={draft[item.name] ?? ''} placeholder="没填" onChange={event => setDraft({ ...draft, [item.name]: event.target.value })} /></td>
                <td className="nw-dim">{item.entries.length ? `用在 ${item.entries.map(entry => entry.title).join('、')}` : '知识库里已经不用了，清空就删掉'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {personal.items.length ? <div className="nw-row"><Button small tone="primary" busy={busy} disabled={!changed} onClick={save}>保存</Button></div> : null}
      {error ? <p className="nw-error-text">{error}</p> : null}
    </section>
  )
}

/** The sync's state and its 同步 button for the 作业表: the job table goes to the wiki with the knowledge base. */
export function WikiSync({ openSession }) {
  const { data, setData } = useKnowledge()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  if (!data) return null
  const sync = async () => {
    setBusy(true)
    setError(null)
    try {
      setData(await request('/knowledge', { method: 'POST', body: { action: 'sync' } }))
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="nw-row nw-wiki-sync">
        <span className="nw-dim">和 wiki 同步：</span>
        <SyncLine sync={data.sync} busy={busy} onSync={sync} />
        {data.sync.url ? <a className="nw-link" href={data.sync.url} target="_blank" rel="noreferrer">打开 wiki</a> : null}
        {error ? <span className="nw-error-text">{error}</span> : null}
      </div>
      {data.sync.conflicts.length ? <Conflicts sync={data.sync} onResolved={setData} openSession={openSession} /> : null}
    </>
  )
}

export function KnowledgeBase({ full = false, openSession }) {
  const { data, setData, error, load } = useKnowledge()
  const [query, setQuery] = React.useState('')
  const [syncing, setSyncing] = React.useState(false)
  const [settings, setSettings] = React.useState(false)
  const [syncError, setSyncError] = React.useState(null)
  const sync = async () => {
    setSyncing(true)
    setSyncError(null)
    try {
      setData(await request('/knowledge', { method: 'POST', body: { action: 'sync' } }))
    } catch (cause) {
      setSyncError(cause.message)
    } finally {
      setSyncing(false)
    }
  }
  if (error) return <p className="nw-error-text">{error}</p>
  if (!data) return <p className="nw-hint">正在读取…</p>
  const needle = query.trim().toLowerCase()
  const shown = needle ? data.entries.filter(item => `${item.id} ${item.title} ${item.description}`.toLowerCase().includes(needle)) : data.entries
  const pinned = shown.filter(item => item.pinned)
  const scripts = shown.filter(item => item.script)
  const rest = shown.filter(item => !item.pinned && !item.script)
  return (
    <>
      <div className="nw-knowledge-head">
        <SyncLine sync={data.sync} busy={syncing} onSync={sync} />
        {data.sync.url ? <a className="nw-link" href={data.sync.url} target="_blank" rel="noreferrer">打开 wiki</a> : null}
        {full ? <button type="button" className="nw-link nw-push" onClick={() => setSettings(!settings)}>{settings ? '收起设置' : '设置'}</button> : null}
      </div>
      {syncError ? <p className="nw-error-text">{syncError}</p> : null}
      {full && (settings || !data.sync.configured) ? <Settings sync={data.sync} onSaved={value => { setData(value); setSettings(false); window.setTimeout(() => void load(), 1_500) }} /> : null}
      {full && data.sync.conflicts.length ? <Conflicts sync={data.sync} onResolved={setData} openSession={openSession} /> : null}
      {full && data.personal ? <Personal key={JSON.stringify(data.personal.items.map(item => [item.name, item.value]))} personal={data.personal} onSaved={personal => setData({ ...data, personal })} /> : null}
      {!full ? <p className="nw-hint">知识库是 Router 积累的经验，一类工作一个条目；「常驻」下的是通用规定，每一轮都放进 Router 和 Worker 的上下文；「脚本」是可复用的脚本，本机知识库里各有一份能直接运行的文件。Router 每轮结束后提出改动，你同意后才写入。在 wiki 上编辑、看历史、改回旧版本。</p> : null}
      {data.entries.length === 0 ? <Empty title="知识库还是空的">Router 会在每轮结束后提出要记下的经验，你同意后写进来；也可以直接在 wiki 上新建页面。</Empty> : (
        <>
          <input className="nw-input" type="search" placeholder="搜索知识库" value={query} onChange={event => setQuery(event.target.value)} />
          {pinned.length ? <h4 className="nw-knowledge-group">常驻规定</h4> : null}
          {pinned.length ? <ul className="nw-templates">{pinned.map(item => <EntryItem key={item.id} item={item} sync={data.sync} />)}</ul> : null}
          {rest.length ? <h4 className="nw-knowledge-group">条目</h4> : null}
          {rest.length ? <ul className="nw-templates">{rest.map(item => <EntryItem key={item.id} item={item} sync={data.sync} />)}</ul> : null}
          {scripts.length ? <h4 className="nw-knowledge-group">脚本</h4> : null}
          {scripts.length ? <ul className="nw-templates">{scripts.map(item => <EntryItem key={item.id} item={item} sync={data.sync} />)}</ul> : null}
          {shown.length === 0 ? <p className="nw-hint">没有匹配的条目。</p> : null}
        </>
      )}
    </>
  )
}
