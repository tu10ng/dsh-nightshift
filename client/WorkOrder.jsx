import React from 'react'

import { request } from './api.js'
import { MachinePicker } from './Nightly.jsx'
import { ScopeGrid } from './Scope.jsx'
import { useServers } from './Servers.jsx'

const conditions = job => job.conditions?.map(item => item.value).join(' · ')
const label = job => job.name || conditions(job) || job.id
const besideName = job => conditions(job) !== label(job) ? conditions(job) : ''
const fieldKey = field => JSON.stringify([field.name, field.condition, field.input])

// Browser-local keys only. randomUUID is unavailable on plain HTTP outside localhost.
export const localKey = () => crypto.getRandomValues(new Uint32Array(4)).join('-')

export function jobRow(job) {
  const previous = job.runs?.find(run => Object.keys(run.inputs ?? {}).length)?.inputs ?? {}
  const inputs = Object.fromEntries((job.inputs ?? []).map(field => [field.name, previous[field.name] ?? '']))
  return { key: localKey(), id: job.id, name: job.name, inputs, scope: null }
}

/** Both destinations open a local planning session. Only a reviewed plan can join the team night. */
export function WorkOrder({ catalog, connectionId, draft, change, onSent, machineFeature: feature = '机器' }) {
  const { night, machines, machineCards, text } = draft
  const items = draft.entries.map(row => {
    const job = catalog.find(item => item.id === row.id) ?? { id: row.id, name: row.name, missing: true }
    return { ...row, job }
  })
  const setItems = next => {
    const updated = typeof next === 'function' ? next(items) : next
    change({ entries: updated.map(({ key, job, inputs, scope }) => ({ key, id: job.id, name: job.name, inputs, scope })) })
  }
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const snapshot = useServers()
  const servers = snapshot.error ? [] : (snapshot.data?.servers ?? []).filter(server => !server.hidden)
  const placed = night || machines.length > 0
  const asked = job => (job.inputs ?? []).filter(field => !placed || field.name !== feature)
  const patch = (key, change) => setItems(list => list.map(item => item.key === key ? { ...item, ...change } : item))
  const move = (from, to) => setItems(list => list.map((item, index) => index === from ? list[to] : index === to ? list[from] : item))
  const fields = new Map()
  for (const item of items) for (const field of asked(item.job)) {
    const key = fieldKey(field)
    if (!fields.has(key)) fields.set(key, { field, rows: [] })
    fields.get(key).rows.push(item)
  }
  const common = [...fields.values()].filter(({ rows }) => rows.length > 1)
  const available = catalog.filter(job => !items.some(item => item.job.id === job.id))
  const full = items.length >= 64
  const unavailable = night && !machines.length ? '请在本单选择夜航可用的机器和卡。' : ''
  const invalid = (!items.length && !text.trim()) || items.length > 64 || unavailable || items.some(item => item.job.missing)
  async function submit() {
    if (busy || invalid) return
    setBusy(true)
    setError('')
    const entries = items.map(({ job, inputs, scope }) => ({
      id: job.id, inputs: Object.fromEntries(asked(job).map(field => [field.name, inputs[field.name]])), scope,
    }))
    try {
      const reply = await request('/rerun', { method: 'POST', body: {
        entries, title: draft.title.trim(), requirement: text, connectionId, machines, machineCards, ...(night ? { night: true } : {}),
      } })
      onSent(reply)
    } catch (cause) {
      setError(cause.message)
      setBusy(false)
    }
  }
  return (
    <section className="nw-card nw-night nw-order-editor" aria-label="作业单">
      <div className="nw-order-mode" role="group" aria-label="执行方式">
        {['本机执行', '加入夜航'].map((title, index) => (
          <button key={title} type="button" disabled={busy} aria-pressed={night === !!index} onClick={() => {
            if (night !== !!index) { setError(''); change({ night: !!index }) }
          }}>{title}</button>
        ))}
      </div>
      <MachinePicker value={machines} machineCards={machineCards} servers={servers} onChange={change} label="机器和卡" saving={busy} />
      {unavailable ? <p className="nw-warn-text">{unavailable}</p> : null}
      <div className="nw-night-section nw-night-picks">
        <span className="nw-night-section-title">作业单 <span className="nw-dim">{items.length}</span></span>
        <select className="nw-input nw-night-addjob" aria-label="加一个作业" value="" disabled={busy || full || !available.length} onChange={event => {
          const job = available.find(item => item.id === event.target.value)
          if (job) setItems([...items, { ...jobRow(job), job }])
        }}>
          <option value="">{available.length ? '+ 加作业…' : items.length ? '所有作业都加上了' : '暂无作业'}</option>
          {available.map(job => <option key={job.id} value={job.id}>{label(job)}{besideName(job) && `（${besideName(job)}）`}</option>)}
        </select>
      </div>
      {common.length ? <div className="nw-draft-inputs">{common.map(({ field, rows }) => {
        const values = new Set(rows.map(row => row.inputs[field.name] ?? ''))
        return <label className="nw-draft-input" key={fieldKey(field)} title={field.input}>
          <span className="nw-dim">统一填写 {field.name} · {field.condition}（{rows.length} 项）</span>
          <input className="nw-input" disabled={busy} maxLength={300} placeholder={values.size > 1 ? '各项不同，输入后统一替换' : field.input} value={values.size === 1 ? [...values][0] : ''} onChange={event => {
            const value = event.target.value
            setItems(list => list.map(item => rows.includes(item) ? { ...item, inputs: { ...item.inputs, [field.name]: value } } : item))
          }} />
        </label>
      })}</div> : null}
      {items.length ? <ul className="nw-night-list">
        {items.map(({ job, inputs, scope, key }, index) => (
          <li key={key} className="nw-night-row">
            <i className="nw-night-mark nw-night-mark-add" aria-hidden="true" />
            <div className="nw-night-main">
              <div className="nw-night-line">
                <strong>{index + 1}. {label(job)}</strong>
                {job.missing && <span className="nw-warn-text">作业已归档或不存在，请移除或重新选择。</span>}
                {besideName(job) ? <span className="nw-dim">{besideName(job)}</span> : null}
                <button type="button" className="nw-link" disabled={busy || full} onClick={() => setItems([...items.slice(0, index + 1), { key: localKey(), job, inputs, scope }, ...items.slice(index + 1)])}>复制一份</button>
              </div>
              {asked(job).length ? <div className="nw-draft-inputs">{asked(job).map(field => (
                <label key={field.name} className="nw-draft-input" title={`条件 ${field.name} = ${field.condition}\n填法：${field.input}`}>
                  <span className="nw-dim">{field.name}</span>
                  <input className="nw-input" disabled={busy} maxLength={300} value={inputs[field.name] ?? ''} placeholder={field.input || '留空后在会话里补充'} onChange={event => patch(key, { inputs: { ...inputs, [field.name]: event.target.value } })} />
                </label>
              ))}</div> : null}
              {job.goals?.length ? <div className="nw-night-scope">
                <ScopeGrid goals={job.goals} value={scope} disabled={busy} onChange={next => patch(key, { scope: next })} />
              </div> : <div className="nw-night-scope nw-dim">没有适用的团队目标</div>}
            </div>
            <span className="nw-night-move">
              <button type="button" className="nw-btn nw-btn-sm" disabled={busy || !index} aria-label="往前挪" title="往前挪" onClick={() => move(index, index - 1)}>↑</button>
              <button type="button" className="nw-btn nw-btn-sm" disabled={busy || index === items.length - 1} aria-label="往后挪" title="往后挪" onClick={() => move(index, index + 1)}>↓</button>
            </span>
            <button type="button" className="nw-btn nw-btn-sm" disabled={busy} onClick={() => setItems(items.filter(item => item.key !== key))}>去掉</button>
          </li>
        ))}
      </ul> : null}
      {items.length > 64 ? <p className="nw-warn-text">作业单最多 64 项，请移除部分作业。</p> : null}
      <label className="nw-rerun-field">这次想验证什么？{items.length ? '（可选）' : ''}
        <textarea className="nw-input" rows={2} disabled={busy} maxLength={10000} value={text} onChange={event => change({ text: event.target.value })} placeholder="不选作业也可以直接描述临时任务，例如：排查最近偶发的启动超时。" />
      </label>
      {error ? <p className="nw-warn-text" role="alert">{error}</p> : null}
      <div className="nw-row nw-night-actions">
        <button type="button" className="nw-btn nw-btn-primary" disabled={busy || !!invalid} onClick={submit}>{busy ? '正在开会话…' : '让 Router 出任务'}</button>
        <span className="nw-dim">{night ? '在本机检视任务，确认后才加入团队夜航。' : '在本机检视任务，确认后在本机执行。'}</span>
      </div>
    </section>
  )
}
