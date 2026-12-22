import React from 'react'

import { scopeText } from '../lib/scope.js'
import { request } from './api.js'
import { ScopeGrid, pickable } from './Scope.jsx'
import { Badge, ConfirmButton } from './ui.jsx'
import CSS from './work-order.css'

// randomUUID isn't available on an HTTP LAN page. getRandomValues works there too.
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (byte, index) => ([4, 6, 8, 10].includes(index) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('')
}

const label = job => job.conditions?.map(item => item.value).join(' · ') || job.name || job.id
const fieldKey = field => JSON.stringify([field.name, field.condition, field.input])
function entry(job, saved) {
  const previous = job.runs?.find(run => Object.keys(run.inputs ?? {}).length)?.inputs ?? {}
  return {
    key: newId(), job, scope: saved?.scope ?? null,
    inputs: saved?.inputs ?? Object.fromEntries((job.inputs ?? []).map(field => [field.name, previous[field.name] ?? ''])),
  }
}

/** The row key belongs to this execution, not to the reusable catalog job. */
export function WorkOrder({ catalog, connectionId, jobs = [], order, onCancel, onSent, nightOnly = false, machineFeature }) {
  const [id] = React.useState(newId)
  const [text, setText] = React.useState(order?.text ?? '')
  const [items, setItems] = React.useState(() => order
    ? order.jobs.map(saved => entry(catalog.find(job => job.id === saved.id) ?? { id: saved.id, name: saved.name, missing: true }, saved))
    : jobs.map(job => entry(job)))
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const panel = React.useRef(null)
  React.useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }) }, [])
  const patch = (key, change) => setItems(list => list.map(item => item.key === key ? { ...item, ...change } : item))
  const fields = new Map()
  for (const item of items) for (const field of item.job.inputs ?? []) {
    const key = fieldKey(field)
    if (!fields.has(key)) fields.set(key, { field, rows: [] })
    fields.get(key).rows.push(item)
  }
  const common = [...fields.values()].filter(({ rows }) => rows.length > 1)
  const available = catalog.filter(job => !items.some(item => item.job.id === job.id))
  const full = items.length >= 64
  const invalid = (!items.length && !text.trim()) || items.length > 64 || items.some(item => item.job.missing)
  async function submit(destination) {
    if (busy || invalid) return
    setBusy(destination)
    setError('')
    const entries = items.map(({ job, inputs, scope }) => ({ id: job.id, inputs, scope }))
    try {
      const reply = destination === 'run'
        ? await request('/rerun', { method: 'POST', body: { entries, requirement: text, connectionId } })
        : await request('/nightly', { method: 'POST', body: {
          ...(order ? { action: 'edit-order', id: order.id, revision: order.revision } : { action: 'submit-order', id }),
          jobs: entries, text, connectionId,
        } })
      onSent(destination, reply)
    } catch (cause) {
      setError(cause.message)
      setBusy('')
    }
  }
  return (
    <section ref={panel} className="nw-card nw-order-editor" aria-label="作业单">
      <style>{CSS}</style>
      <div className="nw-card-head"><h3>{order ? '编辑作业单' : '本次作业单'}{items.length ? ` · ${items.length} 项` : ''}</h3>
        <button type="button" className="nw-link nw-push" disabled={!!busy} onClick={onCancel}>取消</button>
      </div>
      <label className="nw-rerun-field">这次想验证什么？{items.length ? '（可选）' : ''}
        <textarea className="nw-input" rows={2} disabled={!!busy} maxLength={10000} value={text} onChange={event => setText(event.target.value)} placeholder="例如：用 fix 分支复现超时问题，对比修复前后的延迟。也可以直接在下方选作业。" />
      </label>
      {common.length ? <div className="nw-order-fields">{common.map(({ field, rows }) => {
        const values = new Set(rows.map(row => row.inputs[field.name] ?? ''))
        return <label className="nw-rerun-field" key={fieldKey(field)}>
          <span>统一填写 {field.name} · {field.condition}（{rows.length} 项）</span>
          <input className="nw-input" disabled={!!busy} maxLength={300} placeholder={values.size > 1 ? '各项不同，输入后统一替换' : field.input} value={values.size === 1 ? [...values][0] : ''} onChange={event => {
            const value = event.target.value
            setItems(list => list.map(item => rows.includes(item) ? { ...item, inputs: { ...item.inputs, [field.name]: value } } : item))
          }} />
        </label>
      })}</div> : null}
      {items.map(({ job, inputs, scope, key }, index) => (
        <div key={key} className="nw-rerun-job">
          <div className="nw-order-head"><strong>{index + 1}. {label(job)}</strong>
            <span className="nw-push" />
            {!job.missing ? <button type="button" className="nw-link" disabled={!!busy || full} onClick={() => setItems(list => [...list.slice(0, index + 1), entry(job, { inputs, scope }), ...list.slice(index + 1)])}>复制一份</button> : <span className="nw-warn-text">作业不可用，请移除后再提交</span>}
            <button type="button" className="nw-link" disabled={!!busy} onClick={() => setItems(list => list.filter(item => item.key !== key))}>移除</button>
          </div>
          {job.inputs?.length ? <div className="nw-order-fields">{job.inputs.map(field => <label className="nw-rerun-field" key={field.name}>
            <span>{field.name} · {field.condition}</span>
            <input className="nw-input" disabled={!!busy} maxLength={300} value={inputs[field.name] ?? ''} placeholder={field.input} onChange={event => patch(key, { inputs: { ...inputs, [field.name]: event.target.value } })} />
          </label>)}</div> : null}
          {pickable(job) ? <details><summary>测试范围 · {scopeText(scope)}</summary>
            <ScopeGrid wrap goals={job.goals} disabled={!!busy} value={scope} onChange={value => patch(key, { scope: value })} />
          </details> : null}
        </div>
      ))}
      {items.length > 64 ? <p className="nw-warn-text">作业单最多 64 项，请移除部分作业。</p> : null}
      {available.length ? <select className="nw-input" aria-label="添加作业" value="" disabled={!!busy || full} onChange={event => {
        const job = available.find(item => item.id === event.target.value)
        if (job) setItems([...items, entry(job)])
      }}><option value="">＋ 从作业表添加…</option>{available.map(job => <option key={job.id} value={job.id}>{label(job)}</option>)}</select> : null}
      <p className="nw-hint">{nightOnly ? '' : '独立执行会新开会话，确认计划后才开跑。'}挂到夜航后团队可见，{machineFeature || '机器'}由夜航统一安排。</p>
      {error ? <p className="nw-warn-text" role="alert">{error}</p> : null}
      <div className="nw-order-head">
        {!nightOnly ? <button type="button" className="nw-btn nw-btn-primary" disabled={!!busy || invalid} onClick={() => submit('run')}>{busy === 'run' ? '正在开会话…' : '独立执行'}</button> : null}
        <button type="button" className={`nw-btn${nightOnly ? ' nw-btn-primary' : ''}`} disabled={!!busy || invalid} onClick={() => submit('night')}>{busy === 'night' ? '正在提交…' : order ? '保存作业单' : '挂到夜航'}</button>
      </div>
    </section>
  )
}

const states = { pending: '待排班', planning: '规划中', scheduled: '已安排', running: '执行中', done: '已完成', 'not-run': '未执行', retracted: '已撤回' }
const closed = row => ['done', 'not-run', 'retracted'].includes(row.status)

export function NightOrderInbox({ data, act, busy, reload }) {
  const [editor, setEditor] = React.useState(null)
  const [excluded, setExcluded] = React.useState([])
  const [notice, setNotice] = React.useState('')
  const orders = data.orders ?? []
  const mine = row => row.submitter === data.teamUser
  const current = orders.filter(row => !closed(row)).sort((a, b) => Number(mine(b)) - Number(mine(a)))
  const past = orders.filter(closed).sort((a, b) => b.updatedAt - a.updatedAt)
  const pending = orders.filter(row => row.status === 'pending' && !row.problem && !excluded.includes(row.id))
  const review = data.night?.stage === 'review'
  const running = data.live && data.night?.run?.status === 'running' && !data.night?.plan?.earlyFinishRequestedAt
  const append = { action: 'append-orders', approveRunning: Boolean(running), connectionId: data.connectionId, sessionId: data.night?.sessionId, orders: pending.map(({ id, revision }) => ({ id, revision })) }
  const start = row => { setEditor({ order: row }); setNotice('') }
  const render = row => (
    <article key={row.id} className="nw-order-row">
      <div className="nw-order-head">
        {data.isRunner && (running || review) && !row.problem && row.status === 'pending' ? <label className="nw-check"><input type="checkbox" checked={!excluded.includes(row.id)} onChange={event => setExcluded(event.target.checked ? excluded.filter(id => id !== row.id) : [...excluded, row.id])} />本次追加</label> : null}
        <strong>{mine(row) ? '我' : row.submitter}</strong>
        <span className="nw-dim">{new Date(row.createdAt).toLocaleString()} · {row.jobs.length ? `${row.jobs.length} 项作业` : '临时任务'}</span>
        <Badge tone={row.status === 'done' ? 'success' : row.status === 'not-run' ? 'warn' : 'muted'}>{row.problem ? '待补充' : states[row.status] ?? row.status}</Badge>
        {mine(row) && row.status === 'pending' && !editor ? <>
          <button type="button" className="nw-link nw-push" disabled={!!busy} onClick={() => start(row)}>编辑</button>
          <ConfirmButton key={row.revision} small question="撤回这张作业单？" confirmLabel="撤回" busy={!!busy} onConfirm={async () => {
            const reply = await act('retract-order', { action: 'retract-order', connectionId: data.connectionId, id: row.id, revision: row.revision }, { keep: true })
            if (reply) { setNotice('已撤回作业单'); void reload() }
          }}>撤回</ConfirmButton>
        </> : null}
      </div>
      {row.problem ? <p className="nw-warn-text">{row.problem}</p> : null}
      {row.text ? <p>{row.text}</p> : null}
      {row.jobs.map((item, index) => <div className="nw-dim" key={index}>{[item.name || item.id, ...Object.entries(item.inputs ?? {}).map(([name, value]) => `${name} = ${value}`), scopeText(item.scope)].join(' · ')}</div>)}
      {row.result ? <p className="nw-order-result">{row.result}</p> : null}
    </article>
  )
  return (
    <section className="nw-card nw-order-inbox">
      <style>{CSS}</style>
      <div className="nw-order-head">
        <h3>团队作业单 · {current.length}</h3>
        {data.shared.runner ? <span className="nw-dim">{data.shared.runner}{data.shared.prepareAt && ` · ${data.shared.prepareAt} 规划`}{data.shared.startAt && ` · ${data.shared.startAt} 开跑`}</span> : <span className="nw-warn-text">尚未指定团队执行机</span>}
        {!editor ? <button type="button" className="nw-btn nw-btn-primary nw-push" disabled={!!busy || !!data.ordersError} onClick={() => start(null)}>＋ 挂一个任务</button> : null}
      </div>
      {data.ordersError ? <p className="nw-warn-text" role="alert">{data.ordersError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {editor ? <WorkOrder nightOnly order={editor.order} connectionId={data.connectionId} catalog={data.jobs.map(job => ({ ...job, inputs: (job.inputs ?? []).filter(field => field.name !== data.shared.machineFeature) }))} machineFeature={data.shared.machineFeature} onCancel={() => setEditor(null)} onSent={() => {
        setNotice(editor.order ? '已更新作业单' : '团队已收到作业单，等待安排。')
        setEditor(null)
        void reload()
      }} /> : null}
      {!current.length && !editor && !data.ordersError ? <p className="nw-hint">还没有待安排的作业单。写下要验证的问题，或从作业表选择，不用等排班。</p> : null}
      {current.map(render)}
      {data.isRunner && data.live && pending.length ? running || review ? (
        <ConfirmButton key={JSON.stringify([append, running, !!editor, data.night.pending, data.night.updating])} question={running ? '批准追加后将直接执行，不再确认。' : '将这些作业单加入待确认计划？'} confirmLabel={running ? '批准追加' : '更新计划'} busy={!!busy} disabled={!!editor || data.night.pending || data.night.updating} onConfirm={() => act('append-orders', append)}>
          {running ? '追加到本次执行' : '加入待确认计划'}（{pending.length}）
        </ConfirmButton>
      ) : <p className="nw-hint">新作业单不影响当前计划。待确认时可加入计划，开跑后可批准追加。</p> : null}
      {past.length ? <details open={!current.length}><summary>已结束的作业单 · {past.length}</summary>{past.map(render)}</details> : null}
    </section>
  )
}
