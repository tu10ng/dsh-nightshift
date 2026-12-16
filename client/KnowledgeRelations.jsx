import React from 'react'
import { request } from './api.js'

// Fetch on demand: the reverse index belongs to the current team, not to the
// search results (which can be a small, unrelated subset of the library).
export function KnowledgeRelations({ page, onOpen, onReference }) {
  const [result, setResult] = React.useState(null)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    setResult(null)
    request(`/knowledge/links?${new URLSearchParams({ id: page.id })}`).then(
      links => { if (active) setResult(links) },
      error => { if (active) setResult({ error: error.message }) },
    )
    return () => { active = false }
  }, [page, retry])
  if (!result) return <p role="status">正在查找关联…</p>
  if (result.error) return <p role="alert">{result.error} <button className="nw-link" onClick={refresh}>重试</button></p>
  const { outgoing, incoming, jobs, sources } = result
  const group = (title, items, job = false) => <section>
    <strong>{title} <span className="nw-dim">{items.length}</span></strong>
    {!items.length && <p className="nw-dim">暂无</p>}
    {items.map(({ id, title, section, missing, script }) => <button className="nw-related" key={JSON.stringify([id, section])} title={id}
      disabled={missing || (job && !onReference)} onClick={() => job ? onReference('job', id) : onOpen(id, section)}>
      {script && <span className="nw-chip">脚本</span>} {title || id}{section && ` › ${section}`}{missing && '（未找到）'}
    </button>)}
  </section>
  return <div className="nw-relations">
    <div>{group('文中引用', outgoing)}{group('引用本文', incoming)}{group('关联作业', jobs, true)}</div>
    <section><strong>修改来源 · 执行任务</strong>
      {!sources.length && <p className="nw-dim">没有记录任务来源。仅展示保存时明确关联的执行，不推测旧版本的来源。</p>}
      {sources.map(item => <div className="nw-origin" key={item.version}>
        <span className="nw-dim">{new Date(item.version).toLocaleString('zh-CN')} · {item.author}</span>
        <button className="nw-related" disabled={!onReference} title={`${item.runId} / ${item.taskId}`} onClick={() => onReference('run', item.runId, item.taskId)}>{item.taskTitle || item.taskId} ↗</button>
        <p>{item.note}</p>{item.lesson && <blockquote>{item.lesson}</blockquote>}
      </div>)}
    </section>
  </div>
}
