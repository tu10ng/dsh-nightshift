import React from 'react'
import { branchName, sameCommit } from '../lib/cell-history.js'
import { request } from './api.js'
import { Time } from './ui.jsx'
import { defaults, pulls, repoOf, repositories, short, timelineData } from './timeline-data.js'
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

function Settings({ columns, selected, repos, save, close }) {
  const [links, setLinks] = React.useState(repos.map(pulls))
  const [fields, setFields] = React.useState(selected.map(c => ({ id: c.id, name: c.name })))
  const [filter, setFilter] = React.useState('')
  const ids = fields.map(field => field.id)
  const results = columns.filter(c => !ids.includes(c.id) && c.title.toLowerCase().includes(filter.toLowerCase()))
  const valid = links.every(repoOf)
  return <section className="nt-card nt-settings">
    <div className="nt-bar"><strong>仓库与指标 · 保存在本机</strong><button className="nw-link" onClick={close}>取消</button></div>
    {links.map((url, i) => <label key={i}>{repositories[i]}<input value={url} onChange={e => setLinks(links.map((v, j) => i === j ? e.target.value : v))} /></label>)}
    <div className="nt-bar"><span className="nw-dim">{valid ? '展开提交或查询 PR 时，仅向 GitHub 公开接口发送仓库名和提交哈希。' : '请填写 https://github.com/组织/仓库/pulls'}</span><button className="nw-link" onClick={() => setLinks(defaults.map(pulls))}>恢复默认地址</button></div>
    {fields.map(({ id, name }, i) => <div className="nt-bar" key={id}>
      <span className="nt-grow">{columns.find(c => c.id === id)?.title}</span>
      <input aria-label="显示名称" maxLength={20} value={name} onChange={e => setFields(fields.map((f, j) => j === i ? { id, name: e.target.value } : f))} />
      <button className="nw-link" onClick={() => setFields(fields.filter(f => f.id !== id))}>移除</button>
    </div>)}
    {fields.length < colors.length && columns.length > fields.length ? <>
      <input type="search" placeholder="搜索作业、目标、表格行或指标" value={filter} onChange={e => setFilter(e.target.value)} />
      <div className="nt-options">{results.slice(0, 100).map(c => <button key={c.id} className="nw-link" onClick={() => setFields([...fields, { id: c.id, name: c.label }])}>＋ {c.title}</button>)}{results.length > 100 ? '请搜索以缩小范围' : null}</div>
    </> : null}
    <div className="nt-bar"><span className="nw-dim">最多展示 4 列，可修改显示名称。</span><button className="nw-btn nw-btn-primary" disabled={!valid || (!fields.length && !!columns.length)} onClick={() => save({ repos: links.map(repoOf), fields })}>应用</button></div>
  </section>
}

function Trend({ records, columns, picked, locate }) {
  const [hidden, setHidden] = React.useState([])
  const [fold, setFold] = React.useState(false)
  const [hover, setHover] = React.useState(null)
  const box = React.useRef(null)
  const [width, setWidth] = React.useState(600)
  React.useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [])
  const list = [...records].reverse()
  const x = index => list.length === 1 ? width / 2 : 62 + index * (width - 120) / (list.length - 1)
  const selected = list.flatMap((r, i) => picked.includes(r.key) ? [x(i)] : [])
  const units = [...new Set(columns.filter(c => c.numeric).map(c => c.unit))]
  const visible = columns.filter(c => c.numeric && !hidden.includes(c.id))
  return <section className="nt-card" ref={box}>
    <div className="nt-bar"><strong>指标趋势</strong>
      {columns.map((c, i) => c.numeric && <button key={c.id} title={c.title} className="nw-link" style={{ color: colors[i], opacity: hidden.includes(c.id) ? 0.5 : 1 }} aria-pressed={!hidden.includes(c.id)} onClick={() => {
        if (hidden.includes(c.id)) setHidden(hidden.filter(id => id !== c.id))
        else if (visible.length > 1) setHidden([...hidden, c.id])
      }}>{i % 2 ? '◆' : '●'} {c.name}</button>)}
      <span className="nw-dim nt-grow">按执行时间 · 旧 → 新</span><button className="nw-link" onClick={() => setFold(!fold)}>{fold ? '展开' : '收起'}</button>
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
          {series.map(({ c, points }) => <g key={c.id} style={{ color: colors[columns.indexOf(c)] }}>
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
          {repositories.map((name, i) => <div key={name}>{name}　{short(hover.r.versions[i]?.commit) || '—'}</div>)}
          {columns.map(c => <div key={c.id}>{c.name}　{hover.r.cells.get(c.id)?.value ?? '—'}</div>)}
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

function Revision({ version, lane, repo, lookup }) {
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
  </div>
}

function Interval({ older, newer, lane, repo, lookup, comparing, filter }) {
  const from = older.versions[lane]?.commit, to = newer.versions[lane]?.commit
  const { data, query } = lookup(repo, from, to)
  const [open, setOpen] = React.useState(false)
  const valid = hash(from) && hash(to) && !sameCommit(from, to)
  const resolved = data?.commits?.map(c => lookup(repo, undefined, c.commit).data?.commits?.[0] ?? c)
  const matches = filter && resolved?.some(c => searchText(c).includes(filter))
  const show = open || matches
  let content = '—'
  if (from && to && (sameCommit(from, to) || from === to)) content = '代码未变'
  else if (valid) {
    const commits = resolved
    const count = commits ? `已关联 ${new Set(commits.map(c => c.number).filter(Boolean)).size} 个 PR · ${commits.length} 次提交${data.truncated ? '（部分）' : ''}` : '查看中间提交'
    content = <>
      <button className="nw-link" aria-expanded={!!show} onClick={() => { if (!show && !commits) query(); setOpen(!show) }}>{show ? '▾' : '▸'} {count}</button>
      {show && <div className="nt-commits">
        {data?.pending ? '正在查询…' : data?.error ? <span>{data.error} <button className="nw-link" onClick={query}>重试</button></span> : null}
        {commits?.filter(c => !matches || searchText(c).includes(filter)).map(c => <Entry key={c.commit} entry={c} repo={repo} lookup={lookup} />)}
        <a href={compareUrl(repo, from, to)} target="_blank" rel="noopener noreferrer">GitHub 查看完整差异 ↗</a>
      </div>}
    </>
  }
  return <div className="nt-repo">
    <span className={comparing ? '' : 'nt-mobile'}>{repositories[lane]}　</span>
    {comparing && <div className="nt-line"><Commit value={from} /> → <Commit value={to} /></div>}
    {content}
  </div>
}

function Comparison({ pair, columns, lanes, repos, lookup, close }) {
  const [newer, older] = pair
  return <section className="nt-card nt-comparison">
    <div className="nt-bar"><strong>版本对比 · 旧 → 新</strong><button className="nw-link" onClick={close}>结束对比 ×</button></div>
    <div className="nt-changes"><span>指标</span><Time value={older.at} /><Time value={newer.at} /><span>变化</span>
      {columns.map(c => {
        const a = older.cells.get(c.id), b = newer.cells.get(c.id)
        const change = Number.isFinite(a?.number) && a.number !== 0 && Number.isFinite(b?.number) ? (b.number - a.number) / Math.abs(a.number) * 100 : null
        return <React.Fragment key={c.id}><span title={c.title}>{c.name}</span><b>{a?.value ?? '—'}</b><b>{b?.value ?? '—'}</b><span className="nw-dim">{change == null ? '—' : `${change > 0 ? '+' : ''}${change.toFixed(2)}%`}</span></React.Fragment>
      })}
    </div>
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
  const panel = React.useRef(null)
  const comparison = React.useRef(null)
  const nodes = React.useRef(new Map())
  const { columns, records } = React.useMemo(() => timelineData(jobs), [jobs])
  const repos = settings?.repos ?? defaults
  const lanes = view === -1 ? [0, 1] : [view]
  const fields = settings?.fields?.flatMap(f => {
    const column = columns.find(c => c.id === f.id)
    return column ? [{ ...column, name: f.name.trim() || column.label }] : []
  })
  const selected = fields?.length ? fields : columns.slice(0, 2).map((c, i, list) => ({
    ...c, name: list.some(other => other !== c && other.label === c.label) ? c.title : c.label,
  }))
  const ids = selected.map(c => c.id)
  const available = records.filter(r => ids.some(id => r.cells.has(id)))
  const names = repositories.map((_, i) => [...new Set(available.map(r => branchName(r.versions[i]?.branch)).filter(Boolean))])
  const active = available.filter(r => lanes.every(i => !branches[i] || !names[i].includes(branches[i]) || branches[i] === branchName(r.versions[i]?.branch)))
  const pair = active.filter(r => picked.includes(r.key))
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
  const choose = keys => {
    setPicked(keys)
    if (keys.length === 2) requestAnimationFrame(() => comparison.current?.scrollIntoView({ block: 'nearest' }))
  }
  const save = value => {
    setSettings(value)
    try { localStorage.setItem(storage, JSON.stringify(value)) } catch { /* private mode */ }
    setEditing(false)
    setPicked([])
    setSearch('')
    setBranches(['', ''])
  }
  const locate = r => {
    setMarked(r.key)
    requestAnimationFrame(() => nodes.current.get(r.key)?.scrollIntoView({ block: 'center' }))
  }
  return <div className="nt-page" ref={panel} style={{ '--lanes': lanes.length, '--metrics': selected.length }}>
    <style>{CSS}</style>
    <div className="nt-bar"><strong className="nt-grow">PR 时间线</strong>
      <div className="nt-switch">{['双仓库', ...repositories].map((name, i) => <button key={name} aria-pressed={view === i - 1} onClick={() => { setView(i - 1); setPicked([]) }}>{name}</button>)}</div>
      <button className={button} onClick={() => setEditing(!editing)}>仓库与指标</button>
    </div>
    {editing && <Settings columns={columns} selected={selected} repos={repos} save={save} close={() => setEditing(false)} />}
    <div className="nt-bar">{lanes.map(i => <div className="nt-line" key={i}>
      <a href={pulls(repos[i])} target="_blank" rel="noopener noreferrer">{repositories[i]} ↗</a>
      {!!names[i].length && <select aria-label={`${repositories[i]} 分支`} value={branches[i]} onChange={e => { setBranches(branches.map((v, k) => k === i ? e.target.value : v)); setPicked([]) }}>
        <option value="">全部分支</option>{names[i].map(name => <option key={name}>{name}</option>)}
      </select>}
    </div>)}</div>
    {page.length > 0 && selected.some(c => c.numeric) && <Trend key={JSON.stringify(ids)} records={page} columns={selected} picked={picked} locate={locate} />}
    {pair.length === 2 && <div ref={comparison}><Comparison key={JSON.stringify(picked)} pair={pair} columns={selected} lanes={lanes} repos={repos} lookup={lookup} close={() => choose([])} /></div>}
    <section className="nt-card">
      <div className="nt-bar"><strong>测试与提交</strong><span className="nw-dim">{shown.length} 条测试记录</span>
        {pair.length ? <button className="nw-link" onClick={() => choose([])}>{pair.length === 1 ? '再选一次测试 · ' : ''}清空选择 ×</button> : page.length >= 2 && <button className="nw-btn nw-btn-primary" onClick={() => choose(page.slice(0, 2).map(r => r.key))}>对比最近两次</button>}
        <input type="search" placeholder="搜索提交、已查 PR 或标题" value={search} onChange={e => { setSearch(e.target.value); setLimit(50) }} />
      </div>
      {page.length ? <>
        <div className="nt-grid nt-head"><span />{lanes.map(i => <b key={i}>{repositories[i]}</b>)}{selected.map((c, i) => <b className="nt-value" title={c.title} key={c.id}><span style={{ color: colors[i] }}>● </span>{c.name}{c.unit && ` (${c.unit})`}</b>)}</div>
        {page.map((r, index) => {
          const older = filter ? active[active.indexOf(r) + 1] : shown[index + 1]
          const checked = picked.includes(r.key)
          return <React.Fragment key={r.key}>
            <div className={`nt-grid nt-row ${checked || r.key === marked ? 'nt-mark' : ''}`} ref={el => { if (el) nodes.current.set(r.key, el); else nodes.current.delete(r.key) }}>
              <div className="nt-line nt-date"><input type="checkbox" aria-label={`选择 ${date(r.at)}`} checked={checked} onChange={() => choose(checked ? picked.filter(k => k !== r.key) : [...pair.map(p => p.key), r.key].slice(-2))} />
                <button className="nw-link" title="查看这次执行" onClick={() => onOpenRun(r.runId)}>{date(r.at)}</button>
              </div>
              {lanes.map(i => <Revision key={i} lane={i} version={r.versions[i]} repo={repos[i]} lookup={lookup} />)}
              {selected.map(c => <div className="nt-value" key={c.id} title={[c.title, r.cells.get(c.id)?.note].filter(Boolean).join('\n')}><span className="nt-mobile">{c.name}　</span>{r.cells.get(c.id)?.value ?? '—'}</div>)}
            </div>
            {older && <div className="nt-grid nt-gap"><small>{filter ? `与 ${date(older.at)} 比` : '两次测试之间'}</small>
              {lanes.map(i => <Interval key={JSON.stringify([i, older.key, repos[i]])} older={older} newer={r} lane={i} repo={repos[i]} lookup={lookup} filter={filter} />)}
            </div>}
          </React.Fragment>
        })}
        {shown.length > limit && <button className="nw-link" onClick={() => setLimit(limit + 50)}>显示更多记录</button>}
      </> : <p className="nw-dim">{!columns.length ? '暂无作业结果。有测试记录后会显示在这里。' : '没有匹配的记录，请调整筛选或指标。'}</p>}
      <div className="nt-bar nw-dim">按执行时间排列 · 点击时间查看原始记录 · 查询只发送仓库名和提交号到 GitHub，缺失的版本留空。</div>
    </section>
  </div>
}
