import React from 'react'
import { WorkOrder, jobRow, localKey } from './WorkOrder.jsx'
import { Badge, Button, ConfirmButton, Empty, Time } from './ui.jsx'
import { machinePoolText } from '../lib/machine-resources.js'
import { scopeText } from '../lib/scope.js'
import CSS from './work-order.css'

const stages = { discuss: '规划中', writing: '编写中', review: '待确认', ready: '待执行', running: '执行中', accepting: '验收中', done: '已完成', stopped: '已停止', submitted: '已加入夜航' }
const status = (order, stagesBySession) => order.sessionId ? stages[stagesBySession?.[order.sessionId]] ?? '已开会话' : '编辑中'
const nameOf = order => order.title.trim() || '未命名作业单'
const empty = () => ({ rows: [], selected: null })

function readOrders(storageKey) {
  if (!storageKey) return empty()
  try {
    const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null')
    if (!saved) return empty()
    if (!Array.isArray(saved.rows) || saved.rows.some(row => !row?.id || typeof row.title !== 'string' || !Array.isArray(row.entries) || !Array.isArray(row.machines))) throw new Error()
    return saved
  } catch {
    return { ...empty(), unreadable: true, error: '无法读取本机作业单，请检查浏览器存储后刷新。' }
  }
}

// Keep only the user's choices, never snapshots of the whole team catalog or run logs.
// connectionId identifies both the team and its current member.
export function usePersonalOrders(connectionId, navigate) {
  const storageKey = connectionId && `dsh-nightshift.orders.v1.${connectionId}`
  const book = React.useMemo(() => ({ current: readOrders(storageKey) }), [storageKey])
  const [, refresh] = React.useReducer(n => n + 1, 0)
  const [choosing, setChoosing] = React.useState(null)
  React.useEffect(() => {
    const changed = event => {
      if (event.key === storageKey) { book.current = readOrders(storageKey); refresh() }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [book, storageKey])
  const save = (rows, selected) => {
    const next = { rows, selected }
    try {
      if (!storageKey || book.current.unreadable) throw new Error()
      window.localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      next.unreadable = book.current.unreadable
      next.error = '作业单暂未保存到浏览器。请勿刷新或关闭页面，请检查本机存储空间。'
    }
    book.current = next
    refresh()
  }
  const select = id => {
    save(book.current.rows, id)
    setChoosing(null)
    navigate('orders')
  }
  const create = ({ jobs = [], night = false, source } = {}) => {
    const entries = source ? (source.entries ?? source.jobs ?? []).map(({ id, name, inputs, scope }) => ({ key: localKey(), id, name, inputs: inputs ?? {}, scope: scope ?? null })) : jobs.map(jobRow)
    const title = source ? `${source.title || '作业单'} · 副本` : jobs.length ? `${jobs[0].name}${jobs.length > 1 ? ` 等 ${jobs.length} 项` : ''}` : '新作业单'
    const row = { id: localKey(), title: title.slice(0, 120), night, entries, text: (source?.text ?? '').slice(0, 10000), machines: source?.machines ?? [], machineCards: source?.machineCards ?? {}, updatedAt: Date.now() }
    save([row, ...book.current.rows], row.id)
    setChoosing(null)
    navigate('orders')
  }
  const update = (id, patch) => {
    const { rows, selected } = book.current
    save(rows.map(row => row.id === id ? { ...row, ...patch, updatedAt: Date.now() } : row), selected)
  }
  const ask = (jobs, draftId) => {
    if (!draftId) return create({ jobs })
    const draft = book.current.rows.find(row => row.id === draftId && !row.sessionId)
    if (!draft) return
    update(draftId, { entries: [...draft.entries, ...jobs.map(jobRow)] })
    select(draftId)
  }
  const remove = id => {
    const rows = book.current.rows.filter(item => item.id !== id)
    save(rows, rows[0]?.id ?? null)
  }
  const addNight = action => {
    if (action === 'existing') {
      setChoosing(storageKey)
      navigate('orders')
    } else create({ night: true, source: action === 'new' ? null : action })
  }
  return { ...book.current, ask, addNight, select, create, update, remove, choosing: Boolean(storageKey && choosing === storageKey), cancelChoice: () => setChoosing(null) }
}

export function PersonalOrders({ orders, data, openSession, navigate }) {
  const { rows, selected, create, select, update, remove, choosing, cancelChoice } = orders
  const current = rows.find(row => row.id === selected) ?? rows[0]
  const pick = row => {
    if (choosing) {
      if (row.sessionId) return create({ night: true, source: row })
      update(row.id, { night: true })
    }
    select(row.id)
  }
  return (
    <div className="nw-orders">
      <style>{CSS}</style>
      {orders.error ? <div className="nw-alert nw-alert-error" role="alert" data-nw-draft>{orders.error}</div> : null}
      <div className="nw-orders-heading">
        <strong>{choosing ? '选择要加入夜航的作业单' : '我的作业单'}</strong>
        <span className="nw-dim">{choosing ? '已开会话的单将复制为新单，原单不变。' : '仅保存在当前浏览器，按团队和成员区分'}</span>
        {choosing ? <Button small onClick={() => { cancelChoice(); navigate('nightly') }}>返回夜航</Button> : null}
        <Button tone="primary" className="nw-push" onClick={() => create({ night: choosing })}>＋ 新建作业单</Button>
      </div>
      {!rows.length ? <Empty title="还没有作业单">新建作业单后可直接填写临时需求，也可以从作业表选择作业。<br /><Button small onClick={() => { cancelChoice(); navigate('jobs') }}>去作业表</Button></Empty> : (
        <div className={`nw-orders-layout${choosing ? ' nw-orders-choose' : ''}`}>
          <nav aria-label="我的作业单" className="nw-orders-nav">
            {rows.map(row => <button key={row.id} type="button" onClick={() => pick(row)} aria-current={!choosing && current === row ? 'true' : undefined}>
              <strong>{nameOf(row)}</strong>
              <span>{row.night ? '夜航' : '本机'} · {row.entries.length ? `${row.entries.length} 项作业` : row.text ? '临时需求' : '空白单'}</span>
              <span><Badge tone={row.sessionId ? 'brand' : 'muted'}>{status(row, data.orderStages)}</Badge> <Time value={row.updatedAt} /></span>
              {choosing ? <span className="nw-choose-action">{row.sessionId ? '复制并编辑' : '选用此单'} →</span> : null}
            </button>)}
          </nav>
          {!choosing && <section key={current.id} className="nw-orders-content">
            <div className="nw-orders-heading">
              {current.sessionId ? <strong>{nameOf(current)}</strong> : <input aria-label="作业单名称" placeholder="作业单名称" maxLength={120} value={current.title} onChange={event => update(current.id, { title: event.target.value })} />}
              <Button small onClick={() => create({ source: current, night: current.night })}>复制整单</Button>
              <ConfirmButton small question={current.sessionId ? '仅删除本机记录，不会停止或撤回任务。' : '删除本机草稿？'} confirmLabel="删除" onConfirm={() => remove(current.id)}>删除</ConfirmButton>
            </div>
            {current.sessionId ? <div className="nw-night nw-card nw-order-summary">
              <div className="nw-row"><Badge tone="brand">{status(current, data.orderStages)}</Badge>
                {openSession && <Button tone="primary" onClick={() => openSession(current.sessionId)}>打开规划会话 ↗</Button>}
                {current.night && <Button onClick={() => navigate('nightly')}>查看团队夜航</Button>}
              </div>
              <p className="nw-hint">以下是发起规划时的内容。请在会话中检视和调整任务，或复制整单重新规划。</p>
              <div>机器和卡：{machinePoolText(current.machines, current.machineCards) || '未指定'}</div>
              {current.entries.map((item, index) => <div className="nw-order-summary-item" key={item.key}>
                <strong>{index + 1}. {item.name || item.id}</strong>
                <div>{Object.entries(item.inputs).filter(([name, value]) => value && (name !== data.machineFeature || !current.machines.length)).map(([name, value]) => `${name}：${value}`).join(' · ')}</div>
                <div className="nw-dim">{item.scope ? scopeText(item.scope) : '全部范围'}</div>
              </div>)}
              {current.text && <p className="nw-pre">{current.text}</p>}
            </div> : <WorkOrder catalog={data.jobs} connectionId={data.connectionId} machineFeature={data.machineFeature} draft={current} change={patch => update(current.id, patch)} onSent={reply => {
              update(current.id, { sessionId: reply.sessionId })
              openSession?.(reply.sessionId)
            }} />}
          </section>}
        </div>
      )}
    </div>
  )
}
