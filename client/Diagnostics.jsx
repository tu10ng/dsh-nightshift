import React from 'react'
import { request } from './api.js'
import { Button, Empty, Time } from './ui.jsx'
import { count, diagnosticsMarkdown, downloadDiagnostics, knowledgeOverlap, overlapColumns, overlapTitle, repeatNote, sessionTables, units } from './diagnostics.js'
import CSS from './diagnostics.css'

function Section({ title, columns, rows, expanded = false, note }) {
  const [open, setOpen] = React.useState(expanded)
  return (
    <details className="nw-card" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{title} <span className="nw-dim">{rows.length}</span></summary>
      {open ? <>
        {note ? <p className="nw-hint">{note}</p> : null}
        {rows.length ? <div className="nw-diagnostics-grid" tabIndex={0}>
          <table>
            <thead><tr>{columns.map(name => <th key={name}>{name}</th>)}</tr></thead>
            <tbody>{rows.map((cells, index) => <tr key={index}>{cells.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
          </table>
        </div> : <p className="nw-hint">暂无记录。</p>}
      </> : null}
    </details>
  )
}

function Inputs({ points, compressions }) {
  const samples = points.filter(point => Number.isFinite(point.input))
  const peak = samples.reduce((max, item) => Math.max(max, item.input), 0)
  const x = index => 4 + 312 * index / Math.max(1, samples.length - 1)
  const y = input => 76 - 70 * input / Math.max(1, peak)
  return (
    <section className="nw-card">
      <div className="nw-card-head"><h3>请求输入 · token</h3><span className="nw-dim">{samples.length} 次采样</span></div>
      {samples.length ? <>
        <div className="nw-diagnostics-range"><span>最近 {count(samples.at(-1).input)}</span><span>峰值 {count(peak)}</span></div>
        <svg viewBox="0 0 320 80" role="img" aria-label="按请求先后展示输入 token，橙色竖线标记请求之间的压缩">
          <path d="M4 76H316 M4 41H316 M4 6H316" stroke="var(--nw-line-2)" />
          {compressions.map(item => {
            const next = samples.findIndex(point => point.seq > item.seq)
            if (next < 1) return null
            return <line key={item.seq} x1={x(next - 0.5)} x2={x(next - 0.5)} y1="2" y2="78" stroke="var(--nw-warn)" strokeDasharray="3 2" />
          })}
          <polyline points={samples.map((point, i) => `${x(i)},${y(point.input)}`).join(' ')} fill="none" stroke="var(--nw-brand)" strokeWidth="1.6" />
          {samples.map((point, i) => <circle key={point.seq} cx={x(i)} cy={y(point.input)} r={samples.length < 60 ? 2.5 : 1.5} fill="var(--nw-brand)"><title>#{point.seq} {point.phase} · {count(point.input)}</title></circle>)}
        </svg>
        <p className="nw-hint">按请求顺序排列，虚线标记两次采样间的压缩。{units}</p>
      </> : <p className="nw-hint">未记录请求输入。{units}</p>}
    </section>
  )
}

// Evidence never enters the statistics report or survives a session change.
function Evidence({ sessionId, session, generatedAt }) {
  const [seq, setSeq] = React.useState(session.evidence[0]?.seq)
  const [preview, setPreview] = React.useState(null)
  const [selected, setSelected] = React.useState([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const lookup = new Map(session.calls.map(call => [call.seq, call]))
  const fetchPreview = async () => {
    setError('')
    setPreview(null)
    setLoading(true)
    try {
      const entry = await request('/diagnostics/evidence', { method: 'POST', body: { sessionId, index: session.index, seq } })
      if (entry.seq !== seq) throw new Error('证据序号不符，请刷新统计。')
      setPreview(entry)
    } catch (cause) { setError(cause.message) } finally { setLoading(false) }
  }
  const exportSelection = () => downloadDiagnostics(`详细证据-${generatedAt}`, JSON.stringify({ generatedAt, session: session.label, evidence: selected }, null, 2))
  const remove = id => setSelected(selected.filter(item => item.seq !== id))
  return (
    <details className="nw-card">
      <summary>详细证据 · 单独导出 <span className="nw-dim">{session.evidence.length} 条可预览</span></summary>
      <p className="nw-hint">仅导出当前会话中预览后勾选的内容。可能包含内部信息，请核对后再分享。切换会话或刷新会清空选择。</p>
      {session.evidence.length ? <>
        <div className="nw-row">
          <select aria-label="选择要预览的证据" className="nw-input" disabled={loading} value={seq} onChange={event => {
            const next = Number(event.target.value)
            setSeq(next)
            setPreview(selected.find(item => item.seq === next) ?? null)
            setError('')
          }}>
            {session.evidence.map(item => {
              const call = lookup.get(item.seq)
              return <option key={item.seq} value={item.seq}>#{item.seq} · {[item.kind, call?.name, call?.target].filter(Boolean).join(' · ')}</option>
            })}
          </select>
          <Button small busy={loading} disabled={Boolean(preview)} onClick={fetchPreview}>预览</Button>
        </div>
        {error ? <p className="nw-error-text" role="alert">{error}</p> : null}
        {preview ? <>
          {preview.truncated ? <p className="nw-bad">内容已截断，导出也只包含预览部分。</p> : null}
          <pre className="nw-pre" tabIndex={0}>{preview.text}</pre>
          <label><input type="checkbox" checked={selected.some(item => item.seq === seq)} onChange={event => event.target.checked ? setSelected([...selected, preview]) : remove(seq)} /> 将 #{seq} 加入导出</label>
        </> : null}
        <div className="nw-row">
          {selected.map(item => <Button key={item.seq} small title="移除" onClick={() => remove(item.seq)}>#{item.seq} ×</Button>)}
          <Button small disabled={!selected.length} onClick={exportSelection}>导出所选证据 JSON（{selected.length}）</Button>
        </div>
      </> : null}
    </details>
  )
}

function Snapshot({ sessionId, report }) {
  const [index, setIndex] = React.useState(0)
  const session = report.sessions[index]
  const overlap = React.useMemo(() => knowledgeOverlap(report.sessions), [report])
  const tables = React.useMemo(() => session && !session.error ? sessionTables(session) : [], [session])
  const filename = `诊断统计-${report.generatedAt}`
  return <>
    <section className="nw-card">
      <div className="nw-card-head"><h3>全部会话 · {report.sessions.length}</h3><span className="nw-dim"><Time value={report.generatedAt} /></span></div>
      <p className="nw-hint">夜班 {report.pluginVersion ?? '—'} · DSH {report.hostVersion ?? '—'} · 作业 {count(report.jobCount)} 项</p>
      <div className="nw-row">
        <Button small onClick={() => downloadDiagnostics(filename, diagnosticsMarkdown(report), true)}>导出 Markdown</Button>
        <Button small onClick={() => downloadDiagnostics(filename, JSON.stringify(report, null, 2))}>导出 JSON</Button>
      </div>
      <p className="nw-hint">统计报告不含详细证据正文。</p>
    </section>
    <Section title={overlapTitle} columns={overlapColumns} rows={overlap} note={repeatNote} />
    {session ? <>
      <select className="nw-input" aria-label="查看会话统计" value={index} onChange={event => setIndex(Number(event.target.value))}>
        {report.sessions.map((item, i) => <option key={item.index} value={i}>{item.label} · {item.error ? '读取失败' : `${item.compressions.length} 次压缩 · ${item.calls.length} 次调用`}</option>)}
      </select>
      {session.error ? <p className="nw-error-text" role="alert">{session.error}</p> : <React.Fragment key={session.index}>
        <p className="nw-hint">模型：{session.models.join('、') || '—'}</p>
        {session.missing.length ? <p className="nw-hint">数据限制：{session.missing.join('；')}</p> : null}
        <Inputs points={session.points} compressions={session.compressions} />
        {tables.map(([title, columns, rows], i) => <Section key={title} title={title} columns={columns} rows={rows} expanded={i < 2} />)}
        <Evidence sessionId={sessionId} session={session} generatedAt={report.generatedAt} />
      </React.Fragment>}
    </> : <Empty title="暂无可读取的会话" />}
  </>
}

export function DiagnosticsTab({ sessionId }) {
  const [refresh, setRefresh] = React.useState(0)
  const [state, setState] = React.useState({ loading: true })
  React.useEffect(() => {
    let disposed = false
    setState({ loading: true })
    request('/diagnostics', { method: 'POST', body: { sessionId } })
      .then(report => { if (!disposed) setState({ report }) })
      .catch(error => { if (!disposed) setState({ error: error.message }) })
    return () => { disposed = true }
  }, [sessionId, refresh])
  return (
    <div className="nw-diagnostics">
      <style>{CSS}</style>
      <div className="nw-card-head"><h3>上下文诊断</h3><span className="nw-dim">不自动刷新</span><Button small busy={state.loading} onClick={() => setRefresh(value => value + 1)}>刷新</Button></div>
      {state.error ? <p className="nw-error-text" role="alert">{state.error}</p> : null}
      {state.report ? <Snapshot sessionId={sessionId} report={state.report} /> : null}
    </div>
  )
}
