import React from 'react'

import { request } from './api.js'
import { Button, ConfirmButton, Disclosure, Empty, Markdown, formatTime } from './ui.jsx'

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

const LOCAL_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
})()

export function SettingsTab({ view, pending, act }) {
  const saved = view.schedule
  const [time, setTime] = React.useState(saved?.time ?? '01:00')
  React.useEffect(() => setTime(saved?.time ?? '01:00'), [saved?.time])
  const valid = /^([01]\d|2[0-3]):[0-5]\d$/.test(time)
  return (
    <>
      <section className="nw-card">
        <div className="nw-card-head"><h3>每日定时</h3></div>
        <p className="nw-hint">
          {saved ? `每天 ${saved.time}（${saved.timeZone}）提醒 Router 执行当前计划。` : '到点会给 Router 发一条消息，由 Router 决定是否开始新一轮。'}
          {' '}需要 DSH 保持运行。
        </p>
        <div className="nw-row">
          <input className="nw-input nw-time" type="time" value={time} step={60} onChange={event => setTime(event.target.value)} aria-label="每日时间" />
          <Button tone="primary" small busy={pending === 'schedule'} disabled={!view.can.schedule || !valid || Boolean(pending)} onClick={() => act('schedule', { time, timeZone: saved?.timeZone ?? LOCAL_ZONE })}>
            {saved ? '更新' : '设置'}
          </Button>
          {saved ? <Button small busy={pending === 'unschedule'} disabled={Boolean(pending)} onClick={() => act('unschedule')}>取消定时</Button> : null}
        </div>
        {!view.can.schedule && !saved ? <p className="nw-hint">确认计划后才能设置。</p> : null}
      </section>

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
