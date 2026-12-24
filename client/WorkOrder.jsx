import React from 'react'

import { request } from './api.js'
import { MachinePicker } from './Nightly.jsx'
import { ScopeGrid } from './Scope.jsx'
import { useServers } from './Servers.jsx'
import CSS from './work-order.css'

const conditions = job => job.conditions?.map(item => item.value).join(' · ')
const label = job => job.name || conditions(job) || job.id
const besideName = job => conditions(job) !== label(job) ? conditions(job) : ''
const fieldKey = field => JSON.stringify([field.name, field.condition, field.input])

// A key follows one occurrence across moves, including copies of the same job.
function entry(job, key, saved) {
  const previous = job.runs?.find(run => Object.keys(run.inputs ?? {}).length)?.inputs ?? {}
  return {
    key, job, scope: saved?.scope ?? null,
    inputs: saved?.inputs ?? Object.fromEntries((job.inputs ?? []).map(field => [field.name, previous[field.name] ?? ''])),
  }
}

/** Both destinations open a local planning session. Only a reviewed plan can join the team night. */
export function WorkOrder({ catalog, connectionId, jobs = [], onCancel, onSent, nightOnly = false, shared, machineFeature = '机器' }) {
  const [night, setNight] = React.useState(nightOnly)
  const [settings, setSettings] = React.useState(null)
  const [text, setText] = React.useState('')
  const [items, setItems] = React.useState(() => jobs.map((job, index) => entry(job, index)))
  const nextKey = React.useRef(jobs.length)
  const [personal, setPersonal] = React.useState({ machines: [], machineCards: {} })
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const panel = React.useRef(null)
  React.useEffect(() => { panel.current?.scrollIntoView({ block: 'start' }) }, [])
  const snapshot = useServers(night)
  const servers = snapshot.error ? [] : (snapshot.data?.servers ?? []).filter(server => !server.hidden)
  React.useEffect(() => {
    if (!night || shared) return
    let active = true
    request('/nightly').then(data => {
      if (data.connectionId !== connectionId) throw new Error('团队连接已变更，请重新打开作业单')
      if (active) setSettings(data.shared)
    }).catch(cause => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [night, shared, connectionId])
  const team = shared ?? settings
  const { machines = [], machineCards = {} } = night ? team ?? {} : personal
  const feature = night ? team?.machineFeature ?? machineFeature : machineFeature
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
  const unavailable = night && team && (!team.runner ? '请先在夜航设置里指定执行机。' : !machines.length ? '请先在夜航设置里授权机器和卡。' : '')
  const invalid = (!items.length && !text.trim()) || items.length > 64 || (night && (!team || unavailable))
  async function submit() {
    if (busy || invalid) return
    setBusy(true)
    setError('')
    const entries = items.map(({ job, inputs, scope }) => ({
      id: job.id, inputs: Object.fromEntries(asked(job).map(field => [field.name, inputs[field.name]])), scope,
    }))
    try {
      const reply = await request('/rerun', { method: 'POST', body: {
        entries, requirement: text, connectionId, machines, machineCards, ...(night ? { night: true } : {}),
      } })
      onSent(night ? 'night' : 'run', reply)
    } catch (cause) {
      setError(cause.message)
      setBusy(false)
    }
  }
  return (
    <section ref={panel} className="nw-card nw-night nw-night-current nw-order-editor" aria-label="作业单">
      <style>{CSS}</style>
      <div className="nw-night-head">
        {nightOnly ? <div className="nw-night-title"><h3>准备夜航任务</h3></div> : (
          <div className="nw-row" role="group" aria-label="执行方式">
            {['日常作业单', '加入夜航'].map((title, index) => (
              <button key={title} type="button" className={`nw-btn nw-btn-sm${night === !!index ? ' nw-btn-primary' : ''}`} disabled={busy} aria-pressed={night === !!index} onClick={() => {
                if (night !== !!index) { setError(''); setSettings(null); setNight(!!index) }
              }}>{title}</button>
            ))}
          </div>
        )}
        <button type="button" className="nw-link nw-push" disabled={busy} onClick={onCancel}>取消</button>
      </div>
      {night && !team ? (!error && <span className="nw-dim">正在读取团队授权…</span>) : (
        <MachinePicker value={machines} machineCards={machineCards} servers={servers} onChange={setPersonal} label={night ? '团队授权的机器和卡' : '机器和卡'} disabled={night} saving={busy} />
      )}
      {unavailable ? <p className="nw-warn-text">{unavailable}</p> : null}
      <div className="nw-night-section nw-night-picks">
        <span className="nw-night-section-title">作业单 <span className="nw-dim">{items.length}</span></span>
        <select className="nw-input nw-night-addjob" aria-label="加一个作业" value="" disabled={busy || full || !available.length} onChange={event => {
          const job = available.find(item => item.id === event.target.value)
          if (job) setItems([...items, entry(job, nextKey.current++)])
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
                <strong>{label(job)}</strong>
                {besideName(job) ? <span className="nw-dim">{besideName(job)}</span> : null}
                <button type="button" className="nw-link" disabled={busy || full} onClick={() => setItems([...items.slice(0, index + 1), entry(job, nextKey.current++, { inputs, scope }), ...items.slice(index + 1)])}>复制一份</button>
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
        <textarea className="nw-input" rows={2} disabled={busy} maxLength={10000} value={text} onChange={event => setText(event.target.value)} placeholder="不选作业也可以直接描述临时任务，例如：排查最近偶发的启动超时。" />
      </label>
      {error ? <p className="nw-warn-text" role="alert">{error}</p> : null}
      <div className="nw-row nw-night-actions">
        <button type="button" className="nw-btn nw-btn-primary" disabled={busy || !!invalid} onClick={submit}>{busy ? '正在开会话…' : '让夜班出任务'}</button>
        <span className="nw-dim">{night ? '在本机检视任务，确认后才加入团队夜航。' : '在本机检视任务，确认后在本机执行。'}</span>
      </div>
    </section>
  )
}
