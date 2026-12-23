import React from 'react'
import { diffLines } from 'diff'
import { request } from './api.js'
import { Button, Disclosure, Markdown } from './ui.jsx'
import CSS from './environment.css'

const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
const stamp = value => value ? date.format(new Date(value)) : ''
const label = { base: '常规分配', schedule: '分时分配', transfer: '临时转交', share: '临时共享', pause: '暂停使用', tag: '用途推荐', note: '使用说明' }
const post = (connectionId, action, args = {}) => request('/servers', { method: 'POST', body: { connectionId, action, ...args } })
const join = values => values?.join('、') || ''
const directory = env => ({ teams: env.teams })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
function read(key) { try { return window.localStorage.getItem(key) } catch { return null } }
function remember(key, value) { try { window.localStorage.setItem(key, value) } catch { /* private mode */ } }

function Rule({ rule }) {
  const { machines, teams, tags, note, source, kind, start, end, days, from, to } = rule
  const scope = join(machines) || '全部机器'
  return <div className="nw-rule-item">
    <div><strong>{label[kind]}</strong> · {scope}{teams.length > 0 && ` → ${join(teams)}`}{tags.length > 0 && ` · ${join(tags)}`}</div>
    {(start || end) && <div>{stamp(start) || '不限'} 至 {stamp(end) || '不限'}</div>}
    {(days?.length > 0 || from) && <div>{days?.length ? `周${join(days.map(day => ' 一二三四五六日'[day]))}` : '每天'} {from && `${from} – ${to <= from ? '次日 ' : ''}${to}`}</div>}
    {note && note !== source && <div>{note}</div>}
    <div className="nw-dim nw-pre">原文：{source}</div>
  </div>
}

function Configuration({ env }) {
  return <Disclosure summary={`查看全部解析结果 · ${env.rules.length} 条`}>
    <div className="nw-rule-scroll">{env.rules.map(rule => <Rule key={rule.id} rule={rule} />)}</div>
  </Disclosure>
}

function DirectorySummary({ env }) {
  return <div className="nw-rule-scroll">
    {env.teams.map(team => <div className="nw-rule-item" key={team.name}><strong>{team.name}</strong> · 成员：{join(team.members) || '无'} · 直接分配：{join(team.machines) || '无'}</div>)}
    {!env.teams.length && '暂无团队'}
  </div>
}

function TextDiff({ before, after }) {
  const lines = React.useMemo(() => diffLines(before, after, { timeout: 80 }), [before, after])
  if (before === after) return <span className="nw-dim">原文未变</span>
  return <Disclosure summary="查看原文差异">
    <div className="nw-rule-scroll nw-pre">{lines ? lines.map(({ value, added, removed }, i) =>
      <div key={i} className={added ? 'nw-rule-added' : removed ? 'nw-rule-removed' : ''}>{added ? '＋ ' : removed ? '− ' : '　 '}{value.replace(/\n$/, '')}</div>)
      : <><strong>原文</strong><div>{before}</div><strong>修改后</strong><div>{after}</div></>}</div>
  </Disclosure>
}

function Preview({ result: { before, after }, claims }) {
  const old = new Map(before.rules.map(rule => [rule.id, rule]))
  const next = new Map(after.rules.map(rule => [rule.id, rule]))
  const added = after.rules.filter(rule => !old.has(rule.id))
  const changed = after.rules.filter(rule => old.has(rule.id) && !same(rule, old.get(rule.id)))
  const removed = before.rules.filter(rule => !next.has(rule.id))
  const teams = new Set([...before.teams, ...after.teams].map(team => team.name))
  const machines = (env, name) => env.views.filter(view => view.state === 'assigned' && view.teams.includes(name)).map(view => view.machine)
  const affected = new Set()
  const impact = []
  for (const name of teams) {
    const a = machines(before, name), b = machines(after, name)
    const plus = b.filter(m => !a.includes(m)), minus = a.filter(m => !b.includes(m))
    if (!plus.length && !minus.length) continue
    for (const machine of [...plus, ...minus]) affected.add(machine)
    impact.push(<div key={name}><strong>{name}</strong> · {a.length} → {b.length} 台 {plus.length > 0 && ` · 新增 ${join(plus)}`}{minus.length > 0 && ` · 移出 ${join(minus)}`}</div>)
  }
  const prior = new Map(before.views.map(view => [view.machine, view.windows]))
  const changes = after.views.filter(view => !same(prior.get(view.machine), view.windows))
  for (const view of changes) affected.add(view.machine)
  const status = { paused: '暂停', conflict: '分配冲突', unassigned: '未分配' }
  const conflicts = after.views.filter(view => view.windows.some(window => window.state === 'conflict')).map(view => view.machine)
  const users = new Set(claims.filter(item => item.resources.some(r => affected.has(r.machine))).map(item => item.user))
  return <>
    <strong>规则变更预览 · 新增 {added.length} / 修改 {changed.length} / 移除 {removed.length}</strong>
    {after.summary && <p>{after.summary}</p>}
    {after.warnings.map((warning, i) => <p className="nw-env-warning" key={i}>{warning}</p>)}
    <div className="nw-rule-impact">
      <div className="nw-dim">{stamp(after.at)} 分配变化 · 北京时间，不代表现场空闲</div>
      {impact.length ? impact : '当前团队分配无变化'}
      {!!changes.length && <div className="nw-rule-scroll">
        <strong>应用后未来 24 小时 · {changes.length} 台有变化</strong>
        {changes.map(view => <div key={view.machine} className="nw-rule-item"><strong>{view.machine}</strong> · {view.windows.map(slot =>
          `${stamp(slot.start)} – ${stamp(slot.end)} ${status[slot.state] || join(slot.teams)}`).join('；')}</div>)}
      </div>}
      {!!conflicts.length && <p className="nw-env-warning">未来 24 小时存在分配冲突：{join(conflicts)}。不影响登记和使用。</p>}
      {!!users.size && <p className="nw-env-warning">涉及 {join([...users])} 的使用登记，应用后不会自动释放。</p>}
    </div>
    <div className="nw-rule-scroll">
      {added.map(rule => <div key={rule.id} className="nw-rule-added">＋ 新增<Rule rule={rule} /></div>)}
      {changed.map(rule => <div key={rule.id} className="nw-rule-change">修改前<Rule rule={old.get(rule.id)} /><strong>修改后</strong><Rule rule={rule} /></div>)}
      {removed.map(rule => <div key={rule.id} className="nw-rule-removed">− 移除<Rule rule={rule} /></div>)}
    </div>
    {!same(directory(before), directory(after)) && <div className="nw-env-warning">同时恢复团队成员和直接分配的机器，请核对变更。
      <Disclosure summary="当前团队"><DirectorySummary env={before} /></Disclosure>
      <Disclosure summary="恢复后团队"><DirectorySummary env={after} /></Disclosure>
    </div>}
    <TextDiff before={before.text} after={after.text} />
    <Configuration env={after} />
  </>
}

function Choices({ machines = false, options, selected, user, change }) {
  const [search, setSearch] = React.useState('')
  const label = machines ? '机器' : '成员'
  const names = [...new Set([...options, ...selected])]
  const query = search.trim().toLowerCase()
  const visible = names.filter(name => name.toLowerCase().includes(query))
  return <div className="nw-rule-choices" role="group" aria-label={label}>
    <div className="nw-env-line"><span>{label} · 已选 {selected.length}</span>
      {(names.length > 10 || search) && <input type="search" className="nw-input" placeholder={`搜索${label}`} aria-label={`搜索${label}`} value={search} onChange={event => setSearch(event.target.value)} />}
    </div>
    <div className="nw-rule-options">
      {visible.map(name => <label key={name}><input type="checkbox" checked={selected.includes(name)} onChange={event => change(event.target.checked ? [...selected, name] : selected.filter(item => item !== name))} />
        {name}{name === user && '（我）'}{!options.includes(name) && (machines ? '（未采集）' : '（未登记）')}
      </label>)}
      {!visible.length && <span>{query ? '没有匹配项' : machines ? '暂无已采集机器' : '暂无已登记成员'}</span>}
    </div>
  </div>
}

function DirectoryFields({ servers, value, change, user, connectionId, disabled }) {
  const [members, setMembers] = React.useState(null)
  const [attempt, retry] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    post(connectionId, 'directoryMembers').then(result => {
      if (active) setMembers(result)
    }).catch(error => { if (active) setMembers({ error: error.message }) })
    return () => { active = false }
  }, [connectionId, attempt])
  const rows = value.teams
  const update = teams => change({ teams })
  return <fieldset className="nw-rule-fields" disabled={disabled}>
    <div className="nw-env-line nw-dim">勾选机器直接分配，可分给多个团队。分时安排在「编辑规则」中填写，生效时按规则分配。
      {!members ? '正在获取成员…' : <><span role="status">{members.error || ''}</span><Button small onClick={retry}>刷新成员</Button></>}
    </div>
    <div className="nw-env-line"><strong>团队 · {rows.length}</strong>
      <Button small onClick={() => update([...rows, { id: null, name: '', members: [], machines: [] }])}>＋ 新增团队</Button></div>
    {rows.map((row, index) => {
      const patch = fields => update(rows.map((entry, i) => index === i ? { ...entry, ...fields } : entry))
      return <div className="nw-rule-row" key={index}>
        <label>团队名称<input className="nw-input" value={row.name} onChange={event => patch({ name: event.target.value })} /></label>
        <Choices user={user} options={members?.users ?? [user]} selected={row.members} change={members => patch({ members })} />
        <Choices machines options={servers.map(server => server.name)} selected={row.machines ?? []} change={machines => patch({ machines })} />
        <Button small tone="danger" onClick={() => update(rows.filter((_, i) => i !== index))}>移除团队</Button>
      </div>
    })}
  </fieldset>
}

function directoryPayload(value) {
  const trimName = row => ({ ...row, name: row.name.trim() })
  return { teams: value.teams.map(trimName) }
}

// Locate by exact text, not by rendered DOM text: formatting, tables and lists can hide Markdown punctuation.
function Document({ env, focus, clear }) {
  const mark = React.useRef(null)
  React.useEffect(() => { if (focus) mark.current?.scrollIntoView({ block: 'center' }) }, [focus])
  const index = focus ? env.text.indexOf(focus.source) : -1
  if (focus) return <>
    <div className="nw-env-line"><strong>规则来源</strong><Button small onClick={clear}>返回正文</Button></div>
    {index < 0 ? <p className="nw-env-warning" ref={mark}>当前版本未找到该段文字，请刷新后查看。</p> :
      <div className="nw-rule-scroll nw-pre">{env.text.slice(0, index)}<mark ref={mark}>{focus.source}</mark>{env.text.slice(index + focus.source.length)}</div>}
  </>
  return env.text ? <div className="nw-rule-scroll"><Markdown text={env.text} /></div> : <p className="nw-dim">在「团队设置」中勾选机器即可直接分配。需要分时安排时点击「编辑规则」，例如：192 每天 09:00–18:00 分给开发团队，18:00–次日 09:00 分给测试团队。</p>
}

// Keep unpublished text and the pending request across navigation to the Router.
// In-memory only: never put shared documents or preview tokens in localStorage.
const drafts = new Map()
export const hasEnvironmentDraft = () => drafts.size > 0
export function EnvironmentRules({ data, reload, openSession }) {
  if (!data?.connectionId || !data.environment) return null
  const scope = `dsh-nightshift.environment.${data.connectionId}.${data.user}`
  return <RulesPanel key={scope} scope={scope} data={data} reload={reload} openSession={openSession} />
}

function RulesPanel({ data, reload, openSession, scope: key }) {
  const { connectionId, environment: env, routerSessions = [], user } = data
  const [draft] = React.useState(() => drafts.get(key))
  const [open, setOpen] = React.useState(() => read(`${key}.folded`) !== '1')
  const [seen, setSeen] = React.useState(() => read(`${key}.seen`))
  const [focus, setFocus] = React.useState(null)
  const [edit, setEdit] = React.useState(draft?.edit ?? null)
  const [history, setHistory] = React.useState(null)
  const [previous, setPrevious] = React.useState(null)
  const [session, setSession] = React.useState(draft?.session ?? 'new')
  const [waiting, setWaiting] = React.useState(draft?.waiting ?? null)
  const [preview, setPreview] = React.useState(draft?.preview ?? null)
  React.useEffect(() => {
    if (edit && edit.kind !== 'restore') drafts.set(key, { edit, session, waiting, preview })
    else drafts.delete(key)
  }, [key, edit, session, waiting, preview])
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [message, setMessage] = React.useState('')
  const stale = edit && edit.base.version !== env.version
  const selected = routerSessions.find(s => s.id === session) || routerSessions[0]
  const toggle = next => { setOpen(next); remember(`${key}.folded`, next ? '0' : '1') }
  React.useEffect(() => {
    const locate = event => { if (event.detail) { setOpen(true); setFocus({ source: event.detail }) } }
    window.addEventListener('nw-rule-source', locate)
    return () => window.removeEventListener('nw-rule-source', locate)
  }, [])
  React.useEffect(() => {
    if (!open || edit || history) return
    remember(`${key}.seen`, String(env.version)); setSeen(String(env.version))
  }, [open, edit, history, env.version, key])

  // Poll only this request. Neither switching sessions nor a late reply after cancellation can publish a draft.
  React.useEffect(() => {
    if (!waiting) return
    let active = true, timer
    const poll = async () => {
      try {
        const result = await post(connectionId, 'environmentProgress', { requestId: waiting.requestId })
        if (!active) return
        if (result.pending) { timer = window.setTimeout(poll, 1500); return }
        if (result.error || !result.token) throw new Error(result.error || '未返回有效预览')
        setPreview(result); setWaiting(null)
      } catch (cause) {
        if (active) { setError(cause.message); setWaiting(null) }
      }
    }
    timer = window.setTimeout(poll, 800)
    return () => { active = false; window.clearTimeout(timer) }
  }, [connectionId, waiting])

  const reset = () => {
    setEdit(null); setPreview(null); setPrevious(null); setHistory(null); setFocus(null); setError(''); setMessage('')
  }
  const run = async (action, args, complete) => {
    if (busy) return
    setBusy(action); setError(''); setMessage('')
    try {
      const result = await post(connectionId, action, args)
      if (result?.error) throw new Error(result.error)
      complete(result)
    } catch (cause) {
      setError(cause.message); void reload()
    } finally { setBusy('') }
  }
  const queued = result => {
    const current = drafts.get(key)
    if (current?.edit === edit) drafts.set(key, { ...current, waiting: result })
    setWaiting(result)
  }
  const saved = result => {
    if (drafts.get(key)?.edit === edit) drafts.delete(key)
    reset(); toggle(true); setMessage(`已发布到团队 · 版本 ${result.version}`); void reload()
  }
  const start = kind => {
    reset(); toggle(true); setEdit({ kind, base: env, text: env.text, directory: directory(env) })
  }
  const cancelWaiting = () => {
    const { requestId } = waiting
    setWaiting(null); setPreview(null)
    void run('environmentCancel', { requestId }, () => setMessage('已取消预览，草稿保留。'))
  }
  const loadHistory = () => run('environmentHistory', {}, result => { reset(); toggle(true); setHistory(result.versions) })
  const working = !!busy || !!waiting
  const normal = !edit && !history
  return <section className="nw-card nw-rules">
    <style>{CSS}</style>
    <div className="nw-env-line">
      <button type="button" className="nw-link" aria-expanded={open} onClick={() => toggle(!open)}><strong>{open ? '▾' : '▸'} 环境使用规则</strong></button>
      {env.version > 0 && <span className="nw-dim">版本 {env.version} · {env.user} · {stamp(env.updatedAt)}</span>}
      {env.version > 0 && seen !== String(env.version) && <span className="nw-env-warning">有更新</span>}
      {!open && !normal && <span className="nw-env-warning">{waiting ? '正在解析' : preview ? '预览待应用' : edit ? '编辑中' : '查看历史中'}</span>}
      {normal && <><Button small className="nw-push" disabled={working} onClick={() => start('directory')}>团队设置</Button>
        <Button small disabled={working} onClick={loadHistory}>历史版本</Button>
        <Button small disabled={working} onClick={() => start('text')}>编辑规则</Button></>}
    </div>
    {open && <>
      {(normal || focus) && <Document env={env} focus={focus} clear={() => setFocus(null)} />}
      {normal && env.warnings.map((warning, i) => <p key={i} className="nw-env-warning">{warning}</p>)}
      {normal && env.rules.length > 0 && <Configuration env={env} />}
      {history && !preview && <>
        <div className="nw-env-line"><strong>历史版本</strong><Button small className="nw-push" disabled={working} onClick={reset}>返回当前版本</Button></div>
        <div className="nw-rule-scroll">{history.length === 0 && '暂无历史版本'}{history.map(row => <div key={row.version} className="nw-rule-item nw-env-line">
          <strong>版本 {row.version}</strong>{row.user} · {stamp(row.updatedAt)} <span>{row.summary}</span>
          <Button small className="nw-push" disabled={working} onClick={() => run('environmentRead', { version: row.version }, setPrevious)}>查看</Button>
        </div>)}</div>
        {previous && <>
          <div className="nw-env-line"><strong>版本 {previous.version}</strong>
            <Button small disabled={working || previous.version === env.version} onClick={() => run('environmentPreview', { version: env.version, restoreVersion: previous.version }, result => {
              setEdit({ kind: 'restore', base: env }); setPreview(result)
            })}>预览恢复</Button></div>
          <Document env={previous} /><Configuration env={previous} />
          <Disclosure summary="团队设置"><DirectorySummary env={previous} /></Disclosure>
        </>}
      </>}
      {stale && <div className="nw-rule-impact">
        <p className="nw-env-warning">{env.user} 已发布版本 {env.version}。当前草稿基于版本 {edit.base.version}，请核对变更后再继续。</p>
        <TextDiff before={edit.base.text} after={env.text} />
        {!same(directory(edit.base), directory(env)) && <Disclosure summary="最新团队设置"><DirectorySummary env={env} /></Disclosure>}
        {edit.kind === 'text' && !preview && <>
          <Disclosure summary="最新原文（可复制）"><div className="nw-pre nw-rule-scroll">{env.text}</div></Disclosure>
          <Button small disabled={working} onClick={() => { setEdit({ ...edit, base: env }); setError('') }}>已手动合并，改用最新版本为基准</Button>
        </>}
        {edit.kind === 'directory' && <Button small disabled={working} onClick={() => start('directory')}>放弃目录草稿，载入最新版本</Button>}
      </div>}
      {preview ? <>
        <Preview result={preview} claims={data.claims || []} />
        <div className="nw-env-line">
          <Button small disabled={working} onClick={() => { setPreview(null); setError(''); if (history) setEdit(null) }}>{history ? '返回历史' : '返回编辑'}</Button>
          <Button tone="primary" className="nw-push" busy={busy === 'environmentApply'} disabled={working || stale} onClick={() => run('environmentApply', { token: preview.token, version: edit.base.version }, saved)}>应用到团队</Button>
        </div>
      </> : edit?.kind === 'text' ? <>
        <textarea className="nw-input nw-rule-editor" aria-label="环境规则原文" value={edit.text} disabled={working} placeholder="用自然语言描述环境分配、时段或建议，支持 Markdown。" onChange={event => setEdit({ ...edit, text: event.target.value })} />
        <div className="nw-env-line">
          <span className="nw-dim">草稿尚未发布 · 北京时间</span>
          {waiting ? <><span role="status">夜班 Router 正在解析…</span>{openSession && waiting.sessionId && <button className="nw-link" type="button" onClick={() => openSession(waiting.sessionId)}>查看解析会话 ↗</button>}<Button small className="nw-push" onClick={cancelWaiting}>取消预览</Button></> : <>
            <select className="nw-input" aria-label="解析规则的夜班会话" disabled={working} value={selected?.id || ''} onChange={event => setSession(event.target.value)}>
              {!selected && <option value="">请先开启夜班 Router</option>}
              {routerSessions.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
            </select>
            <Button small disabled={working} className="nw-push" onClick={reset}>取消</Button>
            <Button tone="primary" busy={busy === 'environmentPreview'} disabled={working || stale || !selected} onClick={() => run('environmentPreview', { version: edit.base.version, text: edit.text, sessionId: selected.id }, queued)}>{error ? '重试预览' : '预览变更'}</Button>
          </>}
        </div>
      </> : edit?.kind === 'directory' && <>
        <DirectoryFields servers={data.servers} connectionId={connectionId} value={edit.directory} user={user} disabled={working} change={directory => setEdit({ ...edit, directory })} />
        <div className="nw-env-line"><span className="nw-dim">保存后立即同步给所有人。改名保留规则关联，不改写原文。移除团队前请先解除规则引用。</span>
          <Button small className="nw-push" disabled={working} onClick={reset}>取消</Button>
          <Button tone="primary" disabled={working || stale || same(edit.directory, directory(edit.base))} busy={busy === 'directory'} onClick={() => run('directory', { version: edit.base.version, ...directoryPayload(edit.directory) }, saved)}>保存团队设置</Button>
        </div>
      </>}
    </>}
    {error && <p role="alert" className="nw-error-text">{error}</p>}
    {message && <p role="status" className="nw-dim">{message}</p>}
  </section>
}
