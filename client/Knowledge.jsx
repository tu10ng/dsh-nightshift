import React from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { diffLines } from 'diff'
import highlight from 'highlight.js/lib/core'
import python from 'highlight.js/lib/languages/python'
import bash from 'highlight.js/lib/languages/bash'
import javascript from 'highlight.js/lib/languages/javascript'
import powershell from 'highlight.js/lib/languages/powershell'

import CSS from './knowledge.css'
import { request } from './api.js'
import { Button, ConfirmButton, Empty } from './ui.jsx'

const post = (path, body) => request(path, { method: 'POST', body })
const readPage = (id, version) => request(`/knowledge/entry?${new URLSearchParams({ id, ...(version ? { version } : {}) })}`)
const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false })

function Members({ team, onSaved }) {
  const [members, setMembers] = React.useState([])
  const [editing, setEditing] = React.useState(null)
  const [user, setUser] = React.useState('')
  const [role, setRole] = React.useState('member')
  const [token, setToken] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const reset = item => {
    setEditing(item)
    setUser(item?.user ?? '')
    setRole(item?.role ?? 'member')
    setToken('')
    setError('')
  }
  React.useEffect(() => {
    let active = true
    post('/team', { action: 'list' }).then(list => { if (active) setMembers(list) }, cause => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [])
  const change = async body => {
    setBusy(true)
    setError('')
    try {
      setMembers(await post('/team', body))
      reset(null)
      if (body.user === team.user) onSaved()
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  const valid = /^[!-~]{24,256}$/.test(token) || (editing && !token && role !== editing.role)
  return <section className="nw-card">
    <div className="nw-card-head"><h3>团队成员</h3></div>
    {members.map(item => <div key={item.user} className="nw-row">
      <strong>{item.user}</strong><span className="nw-dim">{item.role === 'admin' ? '管理员' : '成员'}</span>
      <Button small disabled={busy} onClick={() => reset(item)}>修改</Button>
      {item.user !== team.user && <ConfirmButton small tone="danger" disabled={busy} question={`移除 ${item.user}？`} confirmLabel="移除" onConfirm={() => change({ action: 'remove', user: item.user })}>移除</ConfirmButton>}
    </div>)}
    <fieldset disabled={busy} className="nw-row">
      <input className="nw-input" aria-label="成员名" placeholder="成员名" value={user} disabled={Boolean(editing)} onChange={event => setUser(event.target.value)} />
      <select className="nw-input" aria-label="角色" value={role} disabled={editing?.user === team.user} onChange={event => setRole(event.target.value)}><option value="member">成员</option><option value="admin">管理员</option></select>
      <input className="nw-input" type="password" autoComplete="new-password" aria-label="新令牌" placeholder={editing ? '令牌留空不改' : '访问令牌'} value={token} onChange={event => setToken(event.target.value)} />
      <Button small disabled={!valid || !user.trim()} onClick={() => change({ action: editing ? 'update' : 'add', user: user.trim(), role, ...(token ? { token } : {}) })}>{editing ? '保存修改' : '添加成员'}</Button>
      {editing && <Button small onClick={() => reset(null)}>取消</Button>}
    </fieldset>
    <p className="nw-hint">令牌使用 24–256 个非空白 ASCII 字符，保存后不再显示。请用密码管理器生成并单独交给成员。</p>
    {error && <p className="nw-error-text">{error}</p>}
  </section>
}

function TeamSettings({ team, onSaved }) {
  const [url, setUrl] = React.useState(team.url ?? '')
  const [token, setToken] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const configure = async clear => {
    setBusy(true)
    setError('')
    try {
      const next = await post('/team', clear ? { action: 'configure', url: '', token: '' } : { action: 'configure', url: url.trim(), ...(token ? { token } : {}) })
      setToken('')
      setUrl(next.url ?? '')
      onSaved(next)
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  return <>
    <section className="nw-card">
      <div className="nw-card-head"><h3>团队服务</h3></div>
      <fieldset className="nw-row" disabled={busy}>
        <label>地址 <input className="nw-input" placeholder="https://nightwatch.example.com" value={url} onChange={event => setUrl(event.target.value)} /></label>
        <label>访问令牌 <input className="nw-input" type="password" autoComplete="off" placeholder={team.configured ? '原地址留空不改' : '向管理员获取'} value={token} onChange={event => setToken(event.target.value)} /></label>
        <Button small tone="primary" busy={busy} disabled={!url.trim() || (!token && (!team.configured || url.trim() !== team.url))} onClick={() => configure(false)}>验证并保存</Button>
        {team.configured && <ConfirmButton small question="清除本机连接？" confirmLabel="断开" onConfirm={() => configure(true)}>断开连接</ConfirmButton>}
      </fieldset>
      {error && <p className="nw-error-text">{error}</p>}
    </section>
    {team.configured && team.role === 'admin' && <Members team={team} onSaved={onSaved} />}
  </>
}

// Personal values never enter a shared page or its preview.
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
  return <section className="nw-card nw-personal">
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

const languages = { python, bash, javascript, powershell }
for (const [name, language] of Object.entries(languages)) highlight.registerLanguage(name, language)
const byExtension = new Map(Object.entries({ py: 'python', sh: 'bash', bash: 'bash', ps1: 'powershell', js: 'javascript', mjs: 'javascript', cjs: 'javascript' }))

function Source({ title = '', code }) {
  const language = byExtension.get(title.split('.').pop().toLowerCase())
  const html = React.useMemo(() => language ? highlight.highlight(code, { language }).value : null, [code, language])
  return <pre className="nw-source">{html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}</pre>
}

// Use a strict allowlist: a shared document must not load external media or
// inject DSH styles. Internal references never reach browser protocol handlers.
function Article({ page, onReference }) {
  const html = React.useMemo(() => {
    const content = DOMPurify.sanitize(marked.parse(page.body || '', { async: false }), {
      ALLOWED_TAGS: 'p br hr h1 h2 h3 h4 h5 h6 ul ol li strong em del blockquote pre code table thead tbody tr th td a'.split(' '),
      ALLOWED_ATTR: ['href', 'title'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      ALLOWED_URI_REGEXP: /^(?:https?:\/\/|(?:run|job):[\w.-]+$)/i,
      RETURN_DOM: true,
    })
    for (const link of content.querySelectorAll('a[href]')) {
      const value = link.getAttribute('href')
      link.removeAttribute('href')
      if (/^(job|run):[\w.-]+$/.test(value)) {
        link.dataset.reference = value
        if (onReference) link.href = '#'
        else link.append(` (${value})`)
      } else if (/^https?:\/\//i.test(value)) {
        link.href = value
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      }
    }
    return content.innerHTML
  }, [page.body, onReference])
  const follow = event => {
    const reference = event.target.closest('a')?.dataset.reference
    if (reference && onReference) {
      event.preventDefault()
      onReference(...reference.split(':'))
    }
  }
  return <div className="nw-article">
    <h2>{page.title}</h2>
    <p className="nw-dim">{page.description}</p>
    <div onClick={follow} dangerouslySetInnerHTML={{ __html: html }} />
    {page.code != null && <Source title={page.title} code={page.code} />}
  </div>
}

function difference(before, after) {
  return ['id', 'title', 'description', 'body', 'code'].map(key => {
    const a = before[key] ?? ''
    const b = after[key] ?? ''
    if (a === b) return null
    const chunks = diffLines(a, b, { timeout: 100 }) ?? [{ removed: true, value: a }, { added: true, value: b }]
    return <div key={key}><strong>{({ id: '路径', title: '标题', description: '说明', body: '正文', code: '脚本' })[key]}</strong>
      <pre className="nw-diff">{chunks.map(({ added, removed, value }, index) => <span key={index} className={added ? 'nw-ins' : removed ? 'nw-del' : ''}>{added ? '+ ' : removed ? '− ' : '  '}{value}</span>)}</pre>
    </div>
  }).filter(Boolean)
}

function History({ page, onRestore, busy, onReference }) {
  const changes = [...page.changes].reverse()
  const [from, setFrom] = React.useState(changes[1]?.at ?? page.updatedAt)
  const [to, setTo] = React.useState(page.updatedAt)
  const [result, setResult] = React.useState(null)
  React.useEffect(() => {
    let active = true
    const get = at => at === page.updatedAt ? page : readPage(page.id, at)
    Promise.all([get(from), get(to)]).then(([before, after]) => {
      if (active) setResult({ from, to, before, diff: difference(before, after) })
    }, cause => { if (active) setResult({ from, to, error: cause.message }) })
    return () => { active = false }
  }, [from, to, page])
  const options = changes.map(change => <option key={change.at} value={change.at}>{date(change.at)} · {change.author} {change.note}</option>)
  return <section className="nw-history">
    <div className="nw-row">
      <label>查看版本 <select className="nw-input" value={from} onChange={event => setFrom(event.target.value)}>{options}</select></label>
      <label>对比至 <select className="nw-input" value={to} onChange={event => setTo(event.target.value)}>{options}</select></label>
    </div>
    {result?.from !== from || result.to !== to ? <p>正在读取…</p> : result.error ? <p className="nw-error-text">{result.error}</p> : <>
      <div className="nw-row">
        {from !== page.updatedAt && <ConfirmButton small busy={busy} question="以所查看的版本生成新版本？" confirmLabel="确认恢复" onConfirm={() => onRestore(from)}>恢复所查看版本</ConfirmButton>}
        <span className="nw-dim">− 移除 / + 新增</span>
      </div>
      {result.diff.length ? result.diff : <p className="nw-hint">内容相同。</p>}
      <details><summary>查看所选版本全文</summary><Article page={result.before} onReference={onReference} /></details>
    </>}
    <ol className="nw-changes">{changes.map(item => <li key={item.at}><button className="nw-link" type="button" onClick={() => setFrom(item.at)}>{date(item.at)}</button> {item.author} · {item.note}</li>)}</ol>
  </section>
}

function Editor({ initial, busy, onSave, onCancel }) {
  const [draft, setDraft] = React.useState(initial)
  const [preview, setPreview] = React.useState(true)
  const [checking, setChecking] = React.useState(false)
  const [latest, setLatest] = React.useState(null)
  const [error, setError] = React.useState('')
  const compare = async () => {
    setChecking(true)
    setError('')
    try {
      setLatest(await readPage(initial.entry))
    } catch (cause) {
      setError(cause.message)
    } finally {
      setChecking(false)
    }
  }
  const field = (key, label, rows, placeholder) => {
    const Input = rows ? 'textarea' : 'input'
    return <label>{label}<Input className="nw-input" rows={rows} placeholder={placeholder} spellCheck={false} value={draft[key] ?? ''} onChange={event => setDraft({ ...draft, [key]: event.target.value })} /></label>
  }
  const valid = ['path', 'title', 'description', 'body', 'note', ...(draft.script ? ['code'] : [])].every(key => draft[key]?.trim()) && draft.path.trim().startsWith('scripts/') === Boolean(draft.script)
  return <>
    <div className="nw-row">
      <strong>{initial.entry ? '编辑' : '新建'}{draft.script ? '脚本' : '条目'}</strong>
      <Button small onClick={() => setPreview(!preview)}>{preview ? '收起预览' : '实时预览'}</Button>
      {initial.entry && <Button small disabled={busy} busy={checking} onClick={compare}>对比团队最新版本</Button>}
      <Button small disabled={!valid || checking || (latest && draft.expected !== latest.updatedAt)} busy={busy} tone="primary" onClick={() => onSave(draft)}>保存到团队</Button>
      {draft === initial ? <Button small disabled={busy} onClick={onCancel}>取消</Button> : <ConfirmButton small disabled={busy} question="丢弃未保存的修改？" confirmLabel="丢弃" onConfirm={onCancel}>取消</ConfirmButton>}
    </div>
    <p className="nw-hint">{draft.script ? '路径为 scripts/名称（不带后缀），标题为带后缀的文件名。' : '路径用 / 分目录，改路径可移动条目。常驻/ 下的规定会进入每轮上下文。'}个人值请写成 <code>{'{个人:名称}'}</code>。</p>
    {error && <p className="nw-error-text">{error}</p>}
    {latest && <section className="nw-card">
      <strong>团队版本 {date(latest.updatedAt)} → 当前草稿</strong>
      {difference(latest, { ...draft, id: draft.path })}
      {draft.expected !== latest.updatedAt && <>
        <p className="nw-hint">团队条目已更新。请在下方草稿中合并要保留的改动，再确认所用版本。确认后仍需单独保存。</p>
        <Button small disabled={checking || busy} onClick={() => setDraft({ ...draft, expected: latest.updatedAt })}>已核对，以此版本为基础</Button>
      </>}
      <Button small disabled={checking || busy} onClick={() => setLatest(null)}>关闭对比</Button>
    </section>}
    <div className={preview ? 'nw-editor-grid' : ''}>
      <fieldset disabled={busy} className="nw-editor">
        {field('path', '路径', undefined, draft.script ? 'scripts/check' : '目录/条目名')}
        {field('title', draft.script ? '脚本文件名' : '标题')}
        {field('description', '说明', 2, '什么时候使用这个条目')}
        {field('body', draft.script ? '使用方法 · Markdown' : '正文 · Markdown', 15)}
        <span className="nw-hint">关联：[作业名](job:ID) · [执行记录](run:ID)</span>
        {draft.script && field('code', '源码', 16)}
        {field('note', '更新记录', 2, '本次改了什么、为什么')}
      </fieldset>
      {preview && <Article page={draft} />}
    </div>
  </>
}

function Tree({ entries, current, open }) {
  const folders = new Map()
  const files = []
  for (const { parts: [name, ...rest], item } of entries) {
    if (!rest.length) files.push(item)
    else {
      if (!folders.has(name)) folders.set(name, [])
      folders.get(name).push({ parts: rest, item })
    }
  }
  return <div className="nw-tree">
    {[...folders].map(([name, children]) => <details key={name} open>
      <summary>{name === 'scripts' ? '脚本' : name} <span className="nw-dim">{children.length}</span></summary>
      <Tree entries={children} current={current} open={open} />
    </details>)}
    {files.map(item => <button type="button" key={item.id} aria-current={current === item.id ? 'page' : undefined} onClick={() => open(item.id)} title={`${item.id} · ${item.description}`}>
      <strong>{item.title}</strong><span className="nw-dim">{item.description}</span>
    </button>)}
  </div>
}

function Library({ full, entries, reload, onReference, searching, connectionId }) {
  const [page, setPage] = React.useState(null)
  const [history, setHistory] = React.useState(false)
  const [editor, setEditor] = React.useState(null)
  const [deleted, setDeleted] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [loading, setLoading] = React.useState('')
  const sequence = React.useRef(0)
  const open = async id => {
    const ticket = ++sequence.current
    setLoading(id)
    setError('')
    setPage(null)
    setHistory(false)
    try {
      const next = await readPage(id)
      if (ticket === sequence.current) setPage(next)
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
      const next = await post('/knowledge', { ...body, connectionId })
      if (body.action === 'delete') setDeleted(page)
      else if (next.id === deleted?.id) setDeleted(null)
      setPage(next)
      setEditor(null)
      setHistory(false)
      reload()
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }
  const save = ({ script, ...fields }) => change({ ...fields, action: 'save', path: fields.path.trim(), title: fields.title.trim() })
  const restore = (item, version, expected) => change({ action: 'restore', entry: item.id, expected, version, note: `恢复至 ${version}` })
  const create = script => {
    setError('')
    setEditor({ path: script ? 'scripts/' : '', script, ...(script ? { code: '' } : {}) })
  }
  const edit = () => {
    const { id, title, description, body, code, script, updatedAt } = page
    setError('')
    setEditor({ entry: id, path: id, title, description, body, code, script, expected: updatedAt })
  }
  const cancel = () => { setEditor(null); setError('') }
  return <>
    {error && <p className="nw-error-text" role="alert">{error}</p>}
    {editor ? <Editor initial={editor} busy={busy} onSave={save} onCancel={cancel} /> : <>
      {deleted && <div className="nw-row">已删除 {deleted.id}<Button small disabled={busy || Boolean(loading)} onClick={() => restore(deleted, deleted.updatedAt, '')}>撤销删除</Button></div>}
      <div className="nw-library">
        <fieldset className="nw-directory" disabled={busy}>
          {full && <div className="nw-row"><Button small disabled={Boolean(loading)} onClick={() => create(false)}>新建条目</Button><Button small disabled={Boolean(loading)} onClick={() => create(true)}>新建脚本</Button></div>}
          {entries.length ? <Tree entries={entries.map(item => ({ parts: item.id.split('/'), item }))} current={loading || page?.id} open={open} /> : <p className="nw-hint">{searching ? '没有匹配的条目。' : '知识库还是空的。'}</p>}
        </fieldset>
        <main>
          {loading ? <p className="nw-hint">正在读取…</p> : page ? <>
            <div className="nw-row"><span className="nw-dim">{page.id} · {date(page.updatedAt)}</span>
              <Button small disabled={busy} onClick={() => open(page.id)}>重新读取</Button>
              {full && <>
                <Button small disabled={busy} onClick={edit}>编辑</Button>
                <Button small disabled={busy || !page.changes?.length} onClick={() => setHistory(!history)}>{history ? '返回正文' : `历史 (${page.changes?.length ?? 0})`}</Button>
                <ConfirmButton key={page.id} small tone="danger" busy={busy} question={`从团队删除「${page.title}」？`} confirmLabel="删除" onConfirm={() => change({ action: 'delete', entry: page.id, expected: page.updatedAt, note: `删除 ${page.id}` })}>删除</ConfirmButton>
              </>}
            </div>
            {history ? <History page={page} busy={busy} onReference={onReference} onRestore={version => restore(page, version, page.updatedAt)} /> : <Article page={page} onReference={onReference} />}
          </> : full && <Empty title="选择条目阅读">按目录浏览，或搜索正文、说明和脚本源码。</Empty>}
        </main>
      </div>
    </>}
  </>
}

export function KnowledgeBase({ full = false, onReference }) {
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
        if (active) { setData(result); setError('') }
      } catch (cause) {
        if (active) setError(cause.message)
      } finally {
        if (active) setLoading(false)
      }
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
  return <div className="nw-knowledge">
    <style>{CSS}</style>
    <div className="nw-row">
      {team.configured && <input className="nw-input" type="search" aria-label="搜索知识库" placeholder="搜索正文、脚本和标题" value={query} onChange={event => setQuery(event.target.value)} />}
      <Button small busy={loading} onClick={reload}>刷新目录</Button>
      {team.configured && <span className="nw-dim" title={team.url}>{team.user} · {data.entries?.length ?? 0} 条</span>}
      {full && team.configured && <Button small className="nw-push" onClick={() => setSettings(!settings)}>{settings ? '收起设置' : `团队与个人设置${missing ? `（${missing} 项没填）` : ''}`}</Button>}
    </div>
    {(error || data?.error) && <p className="nw-error-text" role="alert">{error || data.error}</p>}
    {full && (data || !loading) && (settings || !team.configured) && <>
      <TeamSettings key={`${team.url}:${team.user}`} team={team} onSaved={configured} />
      {personal && <Personal key={JSON.stringify(personal.items.map(item => item.name))} personal={personal} onSaved={value => setData(previous => ({ ...previous, personal: value }))} />}
    </>}
    {!full && !loading && !team.configured && <p className="nw-hint">请在夜班 → 知识库中配置团队服务。</p>}
    {team.configured && <Library key={team.connectionId ?? `${team.url}:${team.user}`} connectionId={team.connectionId} full={full} entries={data.entries ?? []} reload={reload} onReference={onReference} searching={Boolean(query.trim())} />}
  </div>
}
