import React from 'react'
import CSS from './knowledge.css'
import { request } from './api.js'
import { Button, ConfirmButton, Empty } from './ui.jsx'
import { TeamSettings, Personal } from './KnowledgeSettings.jsx'
import { Article, articleName } from './Article.jsx'
import { Editor, History } from './KnowledgeEditor.jsx'
import { KnowledgeActions } from './KnowledgeActions.jsx'
import { KnowledgeInsights } from './KnowledgeInsights.jsx'
import { KnowledgeRelations } from './KnowledgeRelations.jsx'

const date = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false, dateStyle: 'short', timeStyle: 'short' }) : ''

function Highlight({ text = '', query, compact }) {
  let i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (compact && i > 12) {
    text = '…' + text.slice(i - 12)
    i = 13
  }
  return i < 0 ? text : <>{text.slice(0, i)}<mark>{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</>
}

function Tree({ entries, current, open, query, create, prefix = '' }) {
  const depth = prefix ? prefix.split('/').length - 1 : 0
  const folders = new Map()
  const files = []
  for (const item of entries) {
    const parts = item.id.split('/')
    if (query || parts.length <= depth + 1) files.push(item)
    else {
      const folder = parts[depth]
      if (!folders.has(folder)) folders.set(folder, [])
      folders.get(folder).push(item)
    }
  }
  return <div className="nw-tree">
    {prefix && create && <button className="nw-create-in-folder" type="button" title={`在 ${prefix} 下新建`} onClick={() => create(prefix)}>＋ 新建{prefix.startsWith('scripts/') ? '脚本' : '条目'}</button>}
    {[...folders].map(([name, children]) => <details key={`folder:${name}`}>
      <summary>{!prefix && name === 'scripts' ? '脚本' : name} <span className="nw-dim">{children.length}</span></summary>
      <Tree entries={children} current={current} open={open} create={create} prefix={`${prefix}${name}/`} />
    </details>)}
    {files.map(item => <button type="button" key={item.id} aria-current={current === item.id ? 'page' : undefined} onClick={() => open(item.id)} title={item.id}>
      <strong><Highlight text={articleName(item)} query={query} /></strong>
      {query && <small>{item.id}</small>}
      {query && item.snippet && <span className="nw-dim"><Highlight compact text={item.snippet} query={query} /></span>}
    </button>)}
  </div>
}

function Start({ entries, open, query }) {
  if (!entries.length) return <Empty title={query ? '没有匹配的条目' : '还没有知识条目'}>{query ? '试试更短的关键词。' : '新建一篇说明，或收录一份团队脚本。'}</Empty>
  const recent = query ? entries : [...entries].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 8)
  return <section className="nw-reading-start">
    <h2>{query ? `搜索结果 · ${entries.length}` : '最近更新'}</h2>
    {recent.map(item => <button key={item.id} onClick={() => open(item.id)}>
      <span className="nw-dim">{item.id} · {date(item.updatedAt)}</span>
      <strong><Highlight text={articleName(item)} query={query} /></strong>
      {query && item.snippet && <span><Highlight text={item.snippet} query={query} /></span>}
    </button>)}
  </section>
}

function Library({ full, entries, reload, onReference, openSession, query, connectionId, personal, showSettings }) {
  const [page, setPage] = React.useState(null)
  const [panel, setPanel] = React.useState('')
  const [editor, setEditor] = React.useState(null)
  const [deleted, setDeleted] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [loading, setLoading] = React.useState('')
  const [hidden, setHidden] = React.useState(false)
  const [personalMode, setPersonalMode] = React.useState(false)
  const [anchor, setAnchor] = React.useState('')
  const [match, setMatch] = React.useState(0)
  const [count, setCount] = React.useState(0)
  const [filter, setFilter] = React.useState('all')
  const [trail, setTrail] = React.useState([])
  const articleRef = React.useRef(null)
  const library = React.useRef(null)
  const sequence = React.useRef(0)
  const top = () => library.current?.closest('.nw-scroll')?.scrollTo({ top: 0 })
  React.useEffect(() => { setMatch(0); setAnchor(''); if (query) { setHidden(false); setFilter('all') } }, [query])
  const open = async (id, section = '', back = false) => {
    if (busy) return
    const ticket = ++sequence.current
    setLoading(id)
    setError('')
    try {
      const next = await request(`/knowledge/entry?${new URLSearchParams({ id })}`)
      if (ticket !== sequence.current) return
      if (back) setTrail(items => items.slice(0, -1))
      else if (page && page.id !== id) setTrail(items => [...items.slice(-24), page.id])
      setPersonalMode(false)
      setPanel('')
      setAnchor(section)
      setMatch(0)
      setCount(0)
      top()
      setPage(next)
    } catch (cause) {
      if (ticket === sequence.current) setError(cause.message)
    } finally {
      if (ticket === sequence.current) setLoading('')
    }
  }
  const change = async body => {
    setBusy(true)
    setError('')
    try {
      const next = await request('/knowledge', { method: 'POST', body: { ...body, connectionId } })
      if (body.action === 'delete') {
        setDeleted(page)
        setHidden(false)
        setTrail([])
      }
      else if (next.id === deleted?.id) setDeleted(null)
      setPage(next)
      setPersonalMode(false)
      setAnchor('')
      setMatch(0)
      setEditor(null)
      setPanel('')
      reload()
      top()
      return true
    } catch (cause) {
      setError(cause.message)
      top()
      return false
    } finally { setBusy(false) }
  }
  const save = ({ entry, path, body, code, expected, source }) => change({ action: 'save', entry, path: path.trim(), body, code, expected, source })
  const restore = (item, version, expected) => change({ action: 'restore', entry: item.id, expected, version })
  const begin = initial => { setError(''); setEditor(initial); top() }
  const create = path => begin(path.startsWith('scripts/') ? { path, script: true, code: '' } : { path, script: false })
  const edit = () => {
    const { id, title, description, body, code, script, updatedAt } = page
    begin({ entry: id, path: id, title, description, body, code, script, expected: updatedAt })
  }
  const toggle = name => { setPanel(panel === name ? '' : name); top() }
  const shown = entries.filter(item => filter === 'all' || item[filter])
  const last = page?.changes?.at(-1)
  const locked = busy || Boolean(loading)
  const find = query && !anchor && !panel && page && count > 0
  return <div ref={library}>
    {error && <p className="nw-error-text" role="alert">{error}</p>}
    {editor ? <Editor key={JSON.stringify([connectionId, editor.entry, editor.script])} initial={editor} connectionId={connectionId} personal={personal} busy={busy} onSave={save} onCancel={() => { setEditor(null); setError('') }} /> : <>
      {deleted && <div className="nw-row">已删除 {deleted.id}<Button small disabled={locked} onClick={() => restore(deleted, deleted.updatedAt, '')}>撤销删除</Button></div>}
      <div className={`nw-library${hidden ? ' nw-focus-reader' : ''}`}>
        {!hidden && <fieldset className="nw-directory" disabled={locked}>
          <div className="nw-row"><strong>{query ? '搜索结果' : '目录'} · {shown.length}</strong>
            <select className="nw-input nw-push" aria-label="条目类型" value={filter} onChange={event => setFilter(event.target.value)}>
              <option value="all">全部</option><option value="pinned">常驻</option><option value="script">脚本</option>
            </select>
          </div>
          {full && <div className="nw-row"><Button small onClick={() => create('')}>新建条目</Button><Button small onClick={() => create('scripts/')}>新建脚本</Button></div>}
          {shown.length ? <Tree entries={shown} current={loading || page?.id} open={open} query={query} create={full && create} /> : <p className="nw-hint">暂无条目</p>}
        </fieldset>}
        <main>
          {loading ? <p role="status">正在读取…</p> : page ? <>
            <div className="nw-reader-head">
              <div className="nw-row">
                <button className="nw-link" onClick={() => setHidden(!hidden)}>{hidden ? '显示目录' : '收起目录'}</button>
                {!!trail.length && <button className="nw-link" disabled={busy} title={trail.at(-1)} onClick={() => open(trail.at(-1), '', true)}>← 返回</button>}
                <span className="nw-dim">{page.id} · {last?.author && `${last.author} · `}{date(page.updatedAt)}</span>
                <button className="nw-link nw-push" disabled={busy} onClick={() => open(page.id)}>重新读取</button>
              </div>
              <div className="nw-row nw-reader-tabs">
                <button aria-pressed={!panel} onClick={() => setPanel('')}>正文</button>
                <button aria-pressed={panel === 'ai'} onClick={() => toggle('ai')}>AI 阅读</button>
                <button aria-pressed={panel === 'links'} onClick={() => toggle('links')}>关联与来源</button>
                {full && <button disabled={busy || !page.changes?.length} aria-pressed={panel === 'history'} onClick={() => toggle('history')}>历史 ({page.changes?.length ?? 0})</button>}
                {!panel && /\{\s*个人\s*:/.test([page.body, page.description, page.code].join('\n')) && <Button small aria-pressed={personalMode} onClick={() => setPersonalMode(!personalMode)}>{personalMode ? '返回团队原文' : '我的配置'}</Button>}
                {full && <Button small className="nw-push" tone="primary" disabled={busy} onClick={edit}>编辑</Button>}
                {full && <ConfirmButton key={page.id} small tone="danger" busy={busy} question={`从团队删除「${articleName(page)}」？`} confirmLabel="删除" onConfirm={() => change({ action: 'delete', entry: page.id, expected: page.updatedAt })}>删除</ConfirmButton>}
              </div>
            </div>
            {find && <div className="nw-row nw-reader-find"><span>正文匹配 {match + 1} / {count}</span><Button small onClick={() => setMatch((match + count - 1) % count)}>上一处</Button><Button small onClick={() => setMatch((match + 1) % count)}>下一处</Button></div>}
            {panel && <h2 className="nw-panel-title">{articleName(page)}</h2>}
            {panel === 'history' ? <History page={page} busy={busy} onOpen={open} onReference={onReference} onRestore={version => restore(page, version, page.updatedAt)} />
              : panel === 'links' ? <KnowledgeRelations page={page} onOpen={open} onReference={onReference} />
              : panel === 'ai' ? <><KnowledgeInsights page={page} personal={personal} />{full && <Button small onClick={showSettings}>管理个人配置</Button>}</>
              : <>
                {personalMode && <p className="nw-hint">本机预览 · 配置值默认遮盖。查看单项请打开「AI 阅读」，复制时可选择使用本机值。</p>}
                {full && <KnowledgeActions page={page} personalMode={personalMode} openSession={openSession} connectionId={connectionId} articleRef={articleRef} />}
                <div ref={articleRef}><Article page={page} onReference={onReference} onOpen={open} anchor={anchor} query={anchor ? '' : query} personal={personal} personalMode={personalMode} matchIndex={match} onMatchCount={setCount} /></div>
              </>}
          </> : full && <Start entries={shown} query={query} open={open} />}
        </main>
      </div>
    </>}
  </div>
}

export function KnowledgeBase({ full = false, onReference, openSession }) {
  const [data, setData] = React.useState(null)
  const [query, setQuery] = React.useState('')
  const [revision, setRevision] = React.useState(0)
  const [settings, setSettings] = React.useState(false)
  const [error, setError] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const reload = () => setRevision(value => value + 1)
  React.useEffect(() => {
    let active = true
    setLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const result = await request(`/knowledge?q=${encodeURIComponent(query.trim())}`)
        if (active) { setData({ ...result, query: query.trim() }); setError('') }
      } catch (cause) {
        if (active) setError(cause.message)
      } finally { if (active) setLoading(false) }
    }, query ? 200 : 0)
    return () => { active = false; window.clearTimeout(timer) }
  }, [query, revision])
  const configured = next => {
    if (next) setData({ team: next, entries: [] })
    setSettings(false)
    setQuery('')
    reload()
  }
  const team = data?.team ?? { configured: false }
  const personal = data?.personal
  const missing = personal?.items.filter(item => item.entries.length && !item.value).length ?? 0
  const identity = team.connectionId ?? `${team.url}:${team.user}`
  return <div className="nw-knowledge">
    <style>{CSS}</style>
    <div className="nw-row nw-library-header">
      {team.configured && <input className="nw-input" type="search" aria-label="搜索知识库" placeholder="搜索路径、正文、脚本…" value={query} onChange={event => setQuery(event.target.value)} />}
      <Button small busy={loading} onClick={reload}>刷新目录</Button>
      {team.configured && <span className="nw-dim" title={team.url}>{team.user}</span>}
      {full && team.configured && <Button small className="nw-push" onClick={() => setSettings(!settings)}>{settings ? '收起设置' : `团队与个人设置${missing ? `（${missing} 项没填）` : ''}`}</Button>}
    </div>
    {(error || data?.error) && <p className="nw-error-text" role="alert">{error || data.error}</p>}
    {full && (data || !loading) && (settings || !team.configured) && <>
      <TeamSettings key={identity} team={team} onSaved={configured} />
      {personal && <Personal key={identity + JSON.stringify(personal.items.map(item => item.name))} personal={personal} onSaved={value => setData(previous => ({ ...previous, personal: value }))} />}
    </>}
    {!full && !loading && !team.configured && <p className="nw-hint">请在夜班 → 知识库中配置团队服务。</p>}
    {team.configured && <Library key={identity} connectionId={team.connectionId} full={full} entries={data.entries ?? []} reload={reload} onReference={onReference} openSession={openSession} query={data.query ?? ''} personal={personal} showSettings={() => setSettings(true)} />}
  </div>
}
