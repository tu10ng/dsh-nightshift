import React from 'react'
import { branchName, sameCommit } from '../lib/cell-history.js'
import { request } from './api.js'
import { Time } from './ui.jsx'
import { short, timelineData, selectedGroups } from './timeline-data.js'
import { defaults, pulls, repoOf, repositories, validPair } from '../lib/pr-repositories.js'
import CSS from './pr-timeline.css'

const colors = ['#7972ec', '#119b94', '#d48337', '#b867b1']
const hash = value => /^[0-9a-f]{7,40}$/i.test(value)
const compareUrl = (repo, from, to) => `https://github.com/${repo}/compare/${from}...${to}`
const date = at => new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
const searchText = entry => `${entry.commit} #${entry.number ?? ''} ${entry.title}`.toLowerCase()
const button = 'nw-btn'

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)) } catch { return null }
}

function Settings({ repos, legacy, custom, save, close }) {
  const [links, setLinks] = React.useState(repos.map(pulls))
  const [busy, setBusy] = React.useState(false)
  const valid = validPair(links.map(repoOf))
  return <section className="nt-card nt-settings">
    <div className="nt-bar"><strong>仓库设置 · 团队共用</strong><button className="nw-link" onClick={close}>取消</button></div>
    {links.map((url, i) => <label key={i}>{repositories[i]}<input value={url} onChange={e => setLinks(links.map((v, j) => i === j ? e.target.value : v))} /></label>)}
    <div className="nt-bar"><span className="nw-dim">{!valid ? '请填写两个不同的 https://github.com/组织/仓库/pulls 地址' : custom ? '夜航已设置自定义命令，清空命令后才会使用这两个仓库。' : '时间线和夜航共用这两个仓库，夜航会通过 GitHub 公开接口查询合入的 PR。'}</span><button className="nw-link" onClick={() => setLinks(defaults.map(pulls))}>恢复默认地址</button></div>
    {validPair(legacy) && legacy.join() !== repos.join() && <button className="nw-link" onClick={() => setLinks(legacy.map(pulls))}>填入旧的本机地址</button>}
    <div><button className="nw-btn nw-btn-primary" disabled={!valid || busy} onClick={async () => { setBusy(true); await save(links.map(repoOf)); setBusy(false) }}>保存到团队</button></div>
  </section>
}

function GroupHeaders({ groups, selected, save }) {
  const [menu, setMenu] = React.useState(null)
  const [text, setText] = React.useState('')
  const root = React.useRef(null)
  const drag = React.useRef(null)
  const fields = selected.map(({ id, name, hidden }) => ({ id, name, hidden }))
  const index = menu?.index
  const current = selected[index]
  const options = groups.filter(g => !fields.some(f => f.id === g.id) && g.title.toLowerCase().includes(text.trim().toLowerCase()))
  const open = (index, mode) => {
    setText(mode === 'rename' ? selected[index].name : '')
    const anchor = root.current.children[index].getBoundingClientRect()
    const table = root.current.closest('.nt-table').getBoundingClientRect()
    setMenu({ index, mode, top: anchor.bottom - table.top, right: Math.max(4, Math.min(table.width - 340, table.right - anchor.right)) })
  }
  React.useEffect(() => {
    if (!menu) return
    const outside = e => { if (!root.current?.contains(e.target)) setMenu(null) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [menu])
  const apply = next => { save(next); setMenu(null) }
  const move = (from, to) => {
    const next = fields.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    apply(next)
  }
  const put = field => {
    const next = fields.slice()
    next[index] = field
    apply(next)
  }
  const exhausted = fields.length >= groups.length
  const toggle = id => {
    const hidden = current.hidden.includes(id) ? current.hidden.filter(key => key !== id) : [...current.hidden, id]
    save(fields.map((f, i) => i === index ? { ...f, hidden } : f))
  }
  return <div className="nt-headers" ref={root} onKeyDown={e => { if (e.key === 'Escape') setMenu(null) }}>
    {selected.map((c, i) => <div key={c.id} className="nt-group" style={{ gridColumn: `span ${c.visible.length}` }}>
      <button className="nt-field" title={`${c.title} · 拖动排序`} draggable
      onDragStart={e => { drag.current = i; e.dataTransfer.setData('text/plain', c.name); setMenu(null) }} onDragEnd={() => { drag.current = null }}
      onDragOver={e => { if (drag.current != null) e.preventDefault() }} onDrop={e => { e.preventDefault(); if (drag.current != null) move(drag.current, i) }}
      aria-expanded={index === i} onClick={() => index === i ? setMenu(null) : open(i, 'actions')}>
        <b>{c.name}{!c.table && c.metrics[0].unit && ` (${c.metrics[0].unit})`}</b> ⋮
      </button>
      {c.table && c.visible.map(m => <span key={m.id} title={m.title}>{m.name}{m.unit && ` (${m.unit})`}</span>)}
    </div>)}
    <button className="nt-add" aria-label="添加对比对象" title={exhausted ? '没有更多测试行或单值目标' : '添加对比对象'} disabled={exhausted} aria-expanded={!!menu && !current} onClick={() => menu && !current ? setMenu(null) : open(fields.length, 'pick')}>＋</button>
    {menu && <div className="nt-menu" style={{ right: menu.right, top: menu.top }} role="dialog" aria-label="对比对象设置">
      <div className="nt-bar"><strong>{current?.title || '添加对比对象'}</strong><button className="nw-link" onClick={() => setMenu(null)}>关闭</button></div>
      {menu.mode === 'actions' ? <>
        <button onClick={() => open(index, 'rename')}>修改显示名称</button>
        <button disabled={exhausted} onClick={() => open(index, 'pick')}>更换对比对象</button>
        <button disabled={!index} onClick={() => move(index, index - 1)}>向左移动</button>
        <button disabled={index === fields.length - 1} onClick={() => move(index, index + 1)}>向右移动</button>
        <button disabled={fields.length === 1} onClick={() => apply(fields.filter((_, i) => i !== index))}>{current.table ? '移除此组' : '移除此列'}</button>
        {current.table && <><small>列表显示 · 对比时仍展示整行</small><div className="nt-options">{current.metrics.map(m => {
          const checked = !current.hidden.includes(m.id)
          return <label className="nt-line" key={m.id}><input type="checkbox" checked={checked} disabled={checked && current.visible.length === 1} onChange={() => toggle(m.id)} />{m.name}{m.unit && ` (${m.unit})`}</label>
        })}</div></>}
      </> : menu.mode === 'rename' ? <form className="nt-line" onSubmit={e => { e.preventDefault(); put({ ...fields[index], name: text.trim() || current.label }) }}>
        <input className="nt-grow" autoFocus aria-label="显示名称" maxLength={80} value={text} onChange={e => setText(e.target.value)} /><button className="nw-btn">保存</button>
      </form> : <>
        <input autoFocus type="search" placeholder="搜索作业、目标或表格行" value={text} onChange={e => setText(e.target.value)} />
        <div className="nt-options">{options.slice(0, 100).map(g => <button key={g.id} className="nw-link" title={g.metrics.map(m => m.label).join('、')} onClick={() => put({ id: g.id, name: selected.some(f => f.name === g.label) ? g.title : g.label })}>{g.title}　<small>{g.table ? `${g.metrics.length} 项指标` : '单值'}</small></button>)}{!options.length ? '没有匹配的测试行或目标' : options.length > 100 ? '请搜索以缩小范围' : null}</div>
        <small>选择测试行会带入全部指标 · 保存在本机</small>
      </>}
    </div>}
  </div>
}

function Trend({ records, columns, picked, locate, total, fold, setFold, lanes }) {
  const [lines, setLines] = React.useState([])
  const [hover, setHover] = React.useState(null)
  const box = React.useRef(null)
  const [width, setWidth] = React.useState(600)
  React.useLayoutEffect(() => {
    setWidth(box.current.clientWidth)
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [])
  const list = [...records].reverse()
  const x = index => list.length === 1 ? width / 2 : 62 + index * (width - 120) / (list.length - 1)
  const selected = list.flatMap((r, i) => picked.includes(r.key) ? [x(i)] : [])
  const numeric = columns.filter(c => c.numeric)
  const chosen = numeric.filter(c => lines.includes(c.id))
  const visible = chosen.length ? chosen : numeric.slice(0, 2)
  const units = [...new Set(visible.map(c => c.unit))]
  const color = i => colors[i] ?? `hsl(${i * 137.5 % 360} 55% 45%)`
  return <section className="nt-card" ref={box}>
    <div className="nt-bar"><strong>指标趋势</strong>
      {!fold && columns.map((c, i) => c.numeric && <button key={c.id} title={c.title} className="nw-link" style={{ color: visible.includes(c) ? color(i) : 'var(--nw-dim)' }} aria-pressed={visible.includes(c)} onClick={() => {
        const ids = visible.map(m => m.id)
        if (!visible.includes(c)) setLines([...ids, c.id])
        else if (visible.length > 1) setLines(ids.filter(id => id !== c.id))
      }}>{i % 2 ? '◆' : '●'} {c.name}</button>)}
      <span className="nw-dim nt-grow">{records.length < total ? `最近 ${records.length} / ${total} 条` : `共 ${total} 条`} · 旧 → 新</span><button className="nw-link" onClick={() => setFold(!fold)}>{fold ? '展开' : '收起'}</button>
    </div>
    {!fold && units.map(unit => {
      const series = visible.filter(c => c.unit === unit).map(c => ({ c, points: list.flatMap((r, i) => {
        const n = r.cells.get(c.id)?.number
        return Number.isFinite(n) ? [{ r, i, n }] : []
      }) }))
      const numbers = series.flatMap(s => s.points.map(p => p.n))
      if (!numbers.length) return null
      const min = Math.min(...numbers), max = Math.max(...numbers)
      const y = n => max === min ? 74 : 116 - 83 * (n - min) / (max - min)
      const ticks = min === max ? [min] : [min, (min + max) / 2, max]
      return <div className="nt-chart" key={unit}>
        {unit && <small>{unit}</small>}
        <svg width="100%" height="158" onMouseLeave={() => setHover(null)}>
          {selected.length === 2 && <rect x={selected[0]} width={selected[1] - selected[0]} y="8" height="120" fill="currentColor" opacity=".06" />}
          {ticks.map((n, i) => <g key={i}><text x="0" y={y(n) + 4}>{Number(n.toPrecision(4))}</text><path d={`M50 ${y(n)} H${width - 5}`} stroke="var(--nw-line)" /></g>)}
          {list.map((r, i) => (i === list.length - 1 || (i % Math.max(1, Math.ceil(list.length * 128 / width)) === 0 && x(i) + 110 < x(list.length - 1))) && <text key={r.key} x={x(i)} y="148" textAnchor="middle">{date(r.at)}</text>)}
          {series.map(({ c, points }) => <g key={c.id} style={{ color: color(columns.indexOf(c)) }}>
            <polyline fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="5 5" points={points.map(p => `${x(p.i)},${y(p.n)}`).join(' ')} />
            {points.map(({ r, i, n }) => <g key={r.key} transform={`translate(${x(i)},${y(n)})`} role="button" tabIndex={0} aria-label={`${date(r.at)} ${c.name} ${n}`} onClick={() => locate(r)} onKeyDown={e => { if (e.key === 'Enter') locate(r) }} onMouseEnter={() => setHover({ r, i, unit })} onFocus={() => setHover({ r, i, unit })} onBlur={() => setHover(null)}>
              <circle r="10" opacity=".12" fill="currentColor" />
              {columns.indexOf(c) % 2 ? <rect x="-4" y="-4" height="8" width="8" fill="currentColor" transform="rotate(45)" /> : <circle r="5" fill="currentColor" />}
              {list.length * 94 < width && !series.some(s => s.c !== c && Math.abs(y(r.cells.get(s.c.id)?.number) - y(n)) < 18) && <text y="-13" textAnchor="middle" style={{ fill: 'currentColor' }}>{n}</text>}
            </g>)}
          </g>)}
        </svg>
        {hover?.unit === unit && <div className="nt-tip" style={{ left: Math.max(0, Math.min(width - 235, x(hover.i) - 110)) }}>
          <Time value={hover.r.at} />
          {lanes.map(i => <div key={i}>{repositories[i]}　{short(hover.r.versions[i]?.commit) || '—'}</div>)}
          {visible.map(c => <div key={c.id}>{c.name}　{hover.r.cells.get(c.id)?.value ?? '—'}</div>)}
        </div>}
      </div>
    })}
  </section>
}

function Commit({ value }) {
  const [copied, setCopied] = React.useState(false)
  if (!value) return <span className="nw-dim">—</span>
  return <button className="nw-link nw-mono" title={`复制 ${value}`} onClick={async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch { window.prompt('复制 commit', value) }
  }}>{copied ? '已复制' : short(value)}</button>
}

function Entry({ entry, repo, lookup }) {
  const { data, query } = lookup(repo, undefined, entry.commit)
  const row = data?.commits?.[0] ?? entry
  return <div className="nt-entry">
    <a href={row.url} target="_blank" rel="noopener noreferrer" title={row.title}>{row.number ? `#${row.number} ` : ''}{row.title}</a>
    {!row.number && !data?.commits && <button className="nw-link" disabled={data?.pending} title={data?.error} onClick={query}>{data?.pending ? '…' : data?.error ? '重试' : '查 PR'}</button>}
    <Commit value={entry.commit} />
  </div>
}

function Revision({ version, lane, repo, lookup, children }) {
  const to = version?.commit
  const { data, query } = lookup(repo, undefined, to)
  const entry = data?.commits?.[0]
  return <div className="nt-repo">
    <div className="nt-line"><b className="nt-mobile">{repositories[lane]}</b><Commit value={to} />
      {version?.branch && <span className="nw-dim" title={version.branch}>{version.branch}</span>}
      {!entry && hash(to) && <button className="nw-link" title={data?.error || '向 GitHub 查询此提交'} disabled={data?.pending} onClick={query}>{data?.pending ? '查询中…' : data?.error ? '重试' : '查 PR'}</button>}
    </div>
    {entry && <a className="nt-title" title={entry.title} target="_blank" rel="noopener noreferrer" href={entry.url}>{entry.number ? `#${entry.number} ` : ''}{entry.title}</a>}
    {data?.error && <a className="nt-title" href={`https://github.com/${repo}/commit/${to}`} target="_blank" rel="noopener noreferrer">GitHub 查看提交 ↗</a>}
    {children}
  </div>
}

function Interval({ older, newer, lane, repo, lookup, comparing, filter }) {
  const from = older.versions[lane]?.commit, to = newer.versions[lane]?.commit
  const { data, query } = lookup(repo, from, to)
  const [open, setOpen] = React.useState(null)
  const valid = hash(from) && hash(to) && !sameCommit(from, to)
  const resolved = data?.commits?.map(c => lookup(repo, undefined, c.commit).data?.commits?.[0] ?? c)
  const matches = filter && resolved?.some(c => searchText(c).includes(filter))
  const show = open?.filter === filter && open ? open.visible : !!matches
  let content = '—'
  if (from && to && (sameCommit(from, to) || from === to)) content = '代码未变'
  else if (valid) {
    const commits = resolved
    const count = commits ? `已关联 ${new Set(commits.map(c => c.number).filter(Boolean)).size} 个 PR · ${commits.length} 次提交${data.truncated ? '（部分）' : ''}` : '查看中间提交'
    content = <>
      <button className="nw-link" aria-expanded={!!show} onClick={() => { if (!show && !commits) query(); setOpen({ filter, visible: !show }) }}>{show ? '▾' : '▸'} {count}</button>
      {show && <div className="nt-commits">
        {data?.pending ? '正在查询…' : data?.error ? <span>{data.error} <button className="nw-link" onClick={query}>重试</button></span> : null}
        {commits?.filter(c => !matches || searchText(c).includes(filter)).map(c => <Entry key={c.commit} entry={c} repo={repo} lookup={lookup} />)}
        <a href={compareUrl(repo, from, to)} target="_blank" rel="noopener noreferrer">GitHub 查看完整差异 ↗</a>
      </div>}
    </>
  }
  if (!comparing) return content === '—' ? null : <div className="nt-interval">{filter && <small>与 {date(older.at)} 比 · </small>}{content}</div>
  return <div className="nt-repo">
    <span>{repositories[lane]}　</span>
    {comparing && <div className="nt-line"><Commit value={from} /> → <Commit value={to} /></div>}
    {content}
  </div>
}

function Comparison({ pair, groups, lanes, repos, lookup, close }) {
  const [newer, older] = pair
  return <section className="nt-card nt-comparison">
    <div className="nt-bar"><strong>版本对比 · 旧 → 新</strong><button className="nw-link" onClick={close}>结束对比 ×</button></div>
    {groups.map(g => <div key={g.id} className="nt-changes"><strong title={g.title}>{g.table ? g.name : '单值'}</strong><Time value={older.at} /><Time value={newer.at} /><span>变化</span>
      {g.metrics.map(c => {
        const a = older.cells.get(c.id), b = newer.cells.get(c.id)
        const change = Number.isFinite(a?.number) && a.number !== 0 && Number.isFinite(b?.number) ? (b.number - a.number) / Math.abs(a.number) * 100 : null
        return <React.Fragment key={c.id}><span title={c.title}>{c.name}{c.unit && ` (${c.unit})`}</span><b>{a?.value ?? '—'}</b><b>{b?.value ?? '—'}</b><span className="nw-dim">{change == null ? '—' : `${change > 0 ? '+' : ''}${change.toFixed(2)}%`}</span></React.Fragment>
      })}
    </div>)}
    <div className="nt-pair">{lanes.map(i => <Interval key={i} comparing older={older} newer={newer} lane={i} repo={repos[i]} lookup={lookup} />)}</div>
  </section>
}

export function PrTimeline({ connectionId, jobs, onOpenRun }) {
  const storage = `dsh-nightshift.timeline.${connectionId}`
  const [settings, setSettings] = React.useState(() => load(storage))
  const [editing, setEditing] = React.useState(false)
  const [view, setView] = React.useState(-1)
  const [picked, setPicked] = React.useState([])
  const [search, setSearch] = React.useState('')
  const [branches, setBranches] = React.useState(['', ''])
  const [limit, setLimit] = React.useState(50)
  const [marked, setMarked] = React.useState(null)
  const [answers, setAnswers] = React.useState(new Map())
  const [comparing, setComparing] = React.useState(false)
  const [fold, setFold] = React.useState(() => load(`${storage}.fold`) === true)
  const comparison = React.useRef(null)
  const nodes = React.useRef(new Map())
  const { groups, records } = React.useMemo(() => timelineData(jobs), [jobs])
  const [source, setSource] = React.useState(null)
  const [sourceError, setSourceError] = React.useState('')
  const [retry, setRetry] = React.useState(0)
  React.useEffect(() => {
    let active = true
    request('/nightly', { method: 'POST', body: { action: 'repositories', connectionId } })
      .then(value => { if (active) { setSource(value); setSourceError('') } })
      .catch(error => { if (active) setSourceError(error.message) })
    return () => { active = false }
  }, [connectionId, retry])
  const repos = source?.repos ?? defaults
  const lanes = view === -1 ? [0, 1] : [view]
  const selected = selectedGroups(groups, settings)
  const visible = selected.flatMap(g => g.visible.map((c, i) => ({ ...c, first: !i, group: g.table ? g.name : '' })))
  const trends = selected.flatMap(g => g.metrics.map(c => ({ ...c, name: g.table ? `${g.name} · ${c.name}` : c.name })))
  const ids = trends.map(c => c.id)
  const available = records.filter(r => ids.some(id => r.cells.has(id)))
  const names = repositories.map((_, i) => [...new Set(available.map(r => branchName(r.versions[i]?.branch)).filter(Boolean))])
  const active = available.filter(r => lanes.every(i => !branches[i] || !names[i].includes(branches[i]) || branches[i] === branchName(r.versions[i]?.branch)))
  const previous = new Map(active.map((r, index) => [r.key, active[index + 1]]))
  const filter = search.trim().toLowerCase()
  const lookup = (repo, from, to) => {
    const key = JSON.stringify([repo, from, to])
    const data = answers.get(key)
    const store = value => setAnswers(previous => new Map(previous).set(key, value))
    return { data, query: async () => {
      if (data?.pending || data?.commits) return
      store({ pending: true })
      try { store(await request('/pr-timeline', { method: 'POST', body: { repo, from, to } })) }
      catch (error) { store({ error: error.message }) }
    } }
  }
  const shown = active.filter((r, index) => !filter || lanes.some(i => {
    const version = r.versions[i]
    const to = version?.commit
    const from = active[index + 1]?.versions[i]?.commit
    return [to, version?.branch].some(value => value?.toLowerCase().includes(filter)) || [undefined, from].some(start => lookup(repos[i], start, to).data?.commits?.some(c => searchText(lookup(repos[i], undefined, c.commit).data?.commits?.[0] ?? c).includes(filter)))
  }))
  const page = shown.slice(0, limit)
  const pair = page.filter(r => picked.includes(r.key))
  React.useEffect(() => {
    if (pair.length !== picked.length) {
      setPicked(pair.map(r => r.key))
      setComparing(false)
    }
  }, [pair, picked])
  const choose = (keys, compare = false) => {
    setPicked(keys)
    setComparing(compare)
    if (compare) requestAnimationFrame(() => comparison.current?.scrollIntoView({ block: 'nearest' }))
  }
  const save = patch => {
    const value = { ...settings, ...patch }
    setSettings(value)
    try { localStorage.setItem(storage, JSON.stringify(value)) } catch { /* private mode */ }
  }
  const locate = r => {
    setMarked(r.key)
    requestAnimationFrame(() => nodes.current.get(r.key)?.scrollIntoView({ block: 'center' }))
  }
  if (!source) return <div className="nw-hint">{sourceError ? <>{sourceError} <button className="nw-link" onClick={() => setRetry(n => n + 1)}>重新读取团队设置</button></> : '正在读取团队仓库…'}</div>
  return <div className="nt-page" style={{ '--lanes': lanes.length, '--metrics': visible.length }}>
    <style>{CSS}</style>
    <div className="nt-bar"><strong className="nt-grow">PR 时间线</strong>
      <div className="nt-switch">{['双仓库', ...repositories].map((name, i) => <button key={name} aria-pressed={view === i - 1} onClick={() => setView(i - 1)}>{name}</button>)}</div>
      <button className={button} aria-expanded={editing} onClick={() => setEditing(!editing)}>⚙ 仓库设置</button>
    </div>
    {sourceError && <div className="nw-error-text">{sourceError} <button className="nw-link" onClick={() => { setEditing(false); setRetry(n => n + 1) }}>重新读取团队设置</button></div>}
    {editing && source && <Settings repos={repos} custom={source.custom} legacy={settings?.repos} save={async next => {
      try {
        const value = await request('/nightly', { method: 'POST', body: { action: 'set-repositories', repos: next, expectedVersion: source.version, connectionId } })
        setSource(value); setSourceError(''); save({ repos: undefined }); setEditing(false)
      } catch (error) { setSourceError(error.message) }
    }} close={() => setEditing(false)} />}
    <div className="nt-line nt-search">
      <input type="search" aria-label="搜索时间线" placeholder="搜索提交、分支、已查 PR 或标题" value={search} onChange={e => setSearch(e.target.value)} />
      <span className="nw-dim">仅搜索本地及已查询内容 · 影响趋势和列表</span>
      {(search || lanes.some(i => branches[i])) && <button className="nw-link" onClick={() => { setSearch(''); setBranches(['', '']) }}>清除筛选</button>}
    </div>
    {page.length > 0 && trends.some(c => c.numeric) && <Trend key={JSON.stringify([...ids].sort())} records={page} columns={trends} picked={picked} locate={locate} total={shown.length} lanes={lanes} fold={fold} setFold={value => {
      setFold(value)
      try { localStorage.setItem(`${storage}.fold`, JSON.stringify(value)) } catch { /* private mode */ }
    }} />}
    {comparing && pair.length === 2 && <div ref={comparison}><Comparison key={JSON.stringify(picked)} pair={pair} groups={selected} lanes={lanes} repos={repos} lookup={lookup} close={() => choose([])} /></div>}
    <section className="nt-card nt-table">
      <div className="nt-bar nt-tools"><strong>测试与提交</strong><span className="nw-dim nt-grow">{shown.length} 条测试记录</span>
        {pair.length ? <div className="nt-line">
          <span>已选 {pair.length} / 2 条</span>
          <button className="nw-btn nw-btn-primary" disabled={pair.length !== 2} onClick={() => choose(picked, true)}>{comparing ? '查看对比' : '对比'}</button>
          <button className="nw-link" onClick={() => choose([])}>清空选择</button>
        </div> : page.length >= 2 && <button className="nw-btn" onClick={() => choose(page.slice(0, 2).map(r => r.key), true)}>对比最近两次</button>}
      </div>
      <div className="nt-pan">
      {!!selected.length && <div className="nt-grid nt-head">
        <b>测试时间 ↓</b>
        {lanes.map(i => <div className="nt-line" key={i}>
          <a href={pulls(repos[i])} target="_blank" rel="noopener noreferrer">{repositories[i]} ↗</a>
          {!!names[i].length && <select aria-label={`${repositories[i]} 分支`} value={names[i].includes(branches[i]) ? branches[i] : ''} onChange={e => setBranches(branches.map((v, k) => k === i ? e.target.value : v))}>
            <option value="">全部分支</option>{names[i].map(name => <option key={name}>{name}</option>)}
          </select>}
        </div>)}
        <GroupHeaders key={JSON.stringify(ids)} groups={groups} selected={selected} save={groups => save({ groups })} />
      </div>}
      {page.length ? <>
        {page.map(r => {
          const older = previous.get(r.key)
          const checked = picked.includes(r.key)
          return <div key={r.key} className={`nt-grid nt-row ${checked || r.key === marked ? 'nt-mark' : ''}`} ref={el => { if (el) nodes.current.set(r.key, el); else nodes.current.delete(r.key) }}>
              <div className="nt-line nt-date"><input type="checkbox" aria-label={`选择 ${date(r.at)}`} checked={checked} disabled={!checked && pair.length === 2} onChange={() => choose(checked ? picked.filter(k => k !== r.key) : [...picked, r.key])} />
                <button className="nw-link" title="查看这次执行" onClick={() => onOpenRun(r.runId)}>{date(r.at)}</button>
              </div>
              {lanes.map(i => <Revision key={i} lane={i} version={r.versions[i]} repo={repos[i]} lookup={lookup}>
                {older && <Interval key={JSON.stringify([older.key, repos[i]])} older={older} newer={r} lane={i} repo={repos[i]} lookup={lookup} filter={filter} />}
              </Revision>)}
              {visible.map(c => <div className={`nt-value${c.first ? ' nt-first' : ''}`} key={c.id} title={[c.title, r.cells.get(c.id)?.note].filter(Boolean).join('\n')}><span className="nt-mobile">{c.group && `${c.group} · `}{c.name}{c.unit && ` (${c.unit})`}　</span>{r.cells.get(c.id)?.value ?? '—'}</div>)}
            </div>
        })}
      </> : <p className="nw-dim">{!groups.length ? '暂无作业结果。有测试记录后会显示在这里。' : '没有匹配的记录，请调整筛选或对比对象。'}</p>}
      </div>
      {shown.length > limit && <button className="nw-link" onClick={() => setLimit(limit + 50)}>显示更多记录</button>}
      <div className="nt-bar nw-dim">按执行时间排列 · 点击时间查看原始记录 · 查询只发送仓库名和提交号到 GitHub，缺失的版本留空。</div>
    </section>
  </div>
}
