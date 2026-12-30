import React from 'react'
import { CODE_LIMIT, pieces } from '../lib/knowledge-sections.js'
import CSS from './insights.css'

// Match names exactly as the personal store does. Never interpolate a local
// value into Markdown, attributes, or the default clipboard operation.
const mark = /\{\s*个人\s*:\s*([^{}\n]{1,50}?)\s*\}/g
const localValues = personal => new Map((personal?.items ?? []).map(item => [item.name, item.value]))

export function personalText(source, personal, mode = 'masked') {
  const raw = String(source ?? '')
  const values = localValues(personal)
  const names = [...new Set([...raw.matchAll(mark)].map(match => match[1].trim()).filter(Boolean))]
  const missing = names.filter(name => !values.get(name))
  const text = mode === 'raw' || (mode === 'copy' && missing.length) ? raw : raw.replace(mark, (whole, key) => {
    const value = values.get(key.trim())
    if (!value) return whole
    return mode === 'copy' ? value : '••••••'
  })
  return { text, names, missing }
}

function ValuePeek({ name, value }) {
  const [held, setHeld] = React.useState(false)
  const hide = () => setHeld(false)
  React.useEffect(() => {
    if (!held) return
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [held])
  return <button type="button" aria-label={`按住查看本机值：${name}`}
    onPointerDown={event => { if (event.button === 0) setHeld(true) }}
    onPointerLeave={hide} onPointerUp={hide} onPointerCancel={hide} onLostPointerCapture={hide}
    onBlur={hide} onKeyUp={hide} onKeyDown={event => {
      if (event.key === 'Escape') hide()
      if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); setHeld(true) }
    }}>
    {held ? <code>{value}</code> : '按住查看本机值'}
  </button>
}

export function knowledgeInsights(page, personal) {
  const body = String(page.body ?? '')
  const description = String(page.description ?? '').trim()
  const pinned = String(page.path ?? page.id ?? '').trim().startsWith('常驻/')
  const script = Boolean(page.script || page.code != null)
  const sections = pinned ? [] : pieces(body)
  const { names, missing } = personalText([description, body, page.code].join('\n'), personal, 'raw')
  return { pinned, script, length: body.length, sections, names, missing }
}

export function KnowledgeInsights({ page, personal, editing = false }) {
  const info = React.useMemo(() => knowledgeInsights(page, personal), [page, personal])
  const { pinned, script, length, sections, names, missing } = info
  const values = localValues(personal)
  const mode = pinned ? '常驻全文' : '按需分节'
  return <details className="nw-insights" open={!editing}>
    <summary>
      <strong>AI 阅读</strong> · {mode} · {length} 字
      {script && <span> · 源码按需</span>}
      {pinned && length > 8000 && <span className="nw-insight-warning"> · 超过常驻规定合计 8000 字的上限</span>}
      {missing.length > 0 && <span className="nw-insight-warning"> · 个人配置缺 {missing.length} 项</span>}
      {names.length > 0 && !missing.length && <span> · 个人配置 {names.length} 项</span>}
    </summary>
    <style>{CSS}</style>
    <div className="nw-insight-body">
      {pinned ? <p>每轮都带入完整正文，压缩后也会补回。所有常驻规定合计最多 8000 字。</p> : <>
        <p>默认只读 Markdown 大纲。知道章节名或编号时，可以直接读取对应内容。</p>
        {sections.length > 0 && <ol>{sections.map(section => <li key={section.number} style={{ paddingLeft: section.depth * 14 }}>
          <span>{section.number} {section.title}</span><small>{section.size} 字</small>
        </li>)}</ol>}
      </>}
      {script && <p>脚本 · {String(page.code ?? '').replace(/\n$/, '').split('\n').length} 行。首读附本机路径，不含源码；另按行读取源码，每次约 {CODE_LIMIT} 字以内。</p>}
      {!!names.length && <div className="nw-insight-personal">
        <p>个人配置 · 已填的值在本机替换，未填的保留原文。</p>
        {names.map(name => <div key={name}><span>{name}</span>{values.get(name)
          ? <ValuePeek name={name} value={values.get(name)} />
          : <span className="nw-insight-warning">本机未填写</span>}</div>)}
      </div>}
    </div>
  </details>
}
