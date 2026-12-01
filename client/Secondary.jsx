import React from 'react'

import { request } from './api.js'
import { ConfirmButton, Disclosure, Empty, Markdown, formatTime } from './ui.jsx'

function TemplateItem({ item }) {
  const [open, setOpen] = React.useState(false)
  const [record, setRecord] = React.useState(null)
  const [error, setError] = React.useState(null)
  const toggle = () => {
    setOpen(!open)
    if (!open && record === null) {
      request(`/template?id=${encodeURIComponent(item.id)}`).then(setRecord, cause => setError(cause.message))
    }
  }
  return (
    <li className={`nw-template${open ? ' nw-open' : ''}`}>
      <button type="button" className="nw-template-row" aria-expanded={open} onClick={toggle}>
        <strong>{item.name}</strong>
        {item.pinned ? <span className="nw-chip" title="通用规定：每一轮都放进 Router 和 Worker 的上下文">常驻</span> : null}
        <span className="nw-dim">{formatTime(Date.parse(item.updatedAt))}</span>
      </button>
      {item.description ? <div className="nw-dim">{item.description}</div> : null}
      {open ? (
        <div className="nw-template-body">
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
          <div className="nw-dim nw-mono">{item.id}</div>
        </div>
      ) : null}
    </li>
  )
}

export function TemplatesTab() {
  const [items, setItems] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [query, setQuery] = React.useState('')
  React.useEffect(() => {
    request('/templates').then(setItems, cause => setError(cause.message))
  }, [])
  if (error) return <p className="nw-error-text">{error}</p>
  if (items === null) return <p className="nw-hint">正在读取…</p>
  const needle = query.trim().toLowerCase()
  const shown = needle ? items.filter(item => `${item.name} ${item.description}`.toLowerCase().includes(needle)) : items
  return (
    <>
      <p className="nw-hint">模板是 Router 积累的经验。标着「常驻」的是通用规定，每一轮都放进 Router 和 Worker 的上下文；其余的按需读取。Router 会在每轮结束后提出改动，你在对话里同意后才写入；也可以直接让它新建、修改或改回去。</p>
      {items.length === 0 ? <Empty title="还没有模板" /> : (
        <>
          <input className="nw-input" type="search" placeholder="搜索模板" value={query} onChange={event => setQuery(event.target.value)} />
          <ul className="nw-templates">{shown.map(item => <TemplateItem key={item.id} item={item} />)}</ul>
        </>
      )}
    </>
  )
}

export function SettingsTab({ view, pending, act }) {
  return (
    <>
      <section className="nw-card">
        <div className="nw-card-head"><h3>会话</h3></div>
        <div className="nw-setting">
          <div>
            <strong>新建需求</strong>
            <p className="nw-hint">清空当前计划，回到讨论阶段。历史和对话都保留。</p>
          </div>
          <ConfirmButton small question="清空当前计划？" confirmLabel="清空" busy={pending === 'fresh'} disabled={!view.can.fresh || Boolean(pending)} onConfirm={() => act('fresh')}>新建</ConfirmButton>
        </div>
      </section>
    </>
  )
}
