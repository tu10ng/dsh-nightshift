import React from 'react'
import { CODE_LIMIT, DESCRIPTION_LIMIT, OVERVIEW_LIMIT, SECTION_LIMIT, misfits, pieces } from '../lib/knowledge-sections.js'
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
  const body = String(page.body ?? '').trim()
  const description = String(page.description ?? '').trim()
  const pinned = String(page.path ?? page.id ?? '').trim().startsWith('常驻/')
  const script = Boolean(page.script || page.code != null)
  const problems = []
  if (pinned) {
    if (body.length > 8000) problems.push('仅此条就超过常驻规定合计 8000 字的上限')
  } else {
    if (!description) problems.push('缺少说明，请写一句话说明何时使用')
    if (description.length > DESCRIPTION_LIMIT) problems.push(`说明 ${description.length} 字，超过 ${DESCRIPTION_LIMIT} 字`)
    problems.push(...misfits(body).map(item => item.say))
  }
  const sections = pinned ? [] : pieces(body)
  const progressive = !pinned && body.length > SECTION_LIMIT
  const overview = progressive && sections.find(item => item.overview && !/（第 \d+\/\d+ 部分）$/.test(item.name))
  const { names, missing } = personalText([description, body, page.code].join('\n'), personal, 'raw')
  return { pinned, script, length: body.length, sections, progressive, overview, problems, names, missing }
}

export function KnowledgeInsights({ page, personal, editing = false }) {
  const info = React.useMemo(() => knowledgeInsights(page, personal), [page, personal])
  const { pinned, script, length, sections, progressive, overview, problems, names, missing } = info
  const values = localValues(personal)
  const mode = pinned ? '常驻全文' : progressive ? '按需分节' : script ? '说明全文' : '一次读全文'
  return <details className="nw-insights" open={!editing}>
    <summary>
      <strong>AI 阅读</strong> · {mode} · {length} 字
      {script && <span> · 源码按需</span>}
      {problems.length > 0 && <span className="nw-insight-warning"> · {editing ? problems[0] : `${problems.length} 项结构建议`}</span>}
      {missing.length > 0 && <span className="nw-insight-warning"> · 个人配置缺 {missing.length} 项</span>}
      {names.length > 0 && !missing.length && <span> · 个人配置 {names.length} 项</span>}
    </summary>
    <style>{CSS}</style>
    <div className="nw-insight-body">
      {pinned ? <p>每轮都带入完整正文，压缩后也会补回。所有常驻规定合计最多 8000 字。</p> : <>
        <p>上下文目录 · {page.description || '暂无说明'}</p>
        <p>{progressive ? (overview ? '首次读取概要和目录，正文按节读取。' : '首次只给目录，没有可直接读取的完整概要。') : `首次读取全部${script ? '使用说明' : '正文'}，不超过 ${SECTION_LIMIT} 字无需分节。`}</p>
        {overview && <blockquote>{overview.text}</blockquote>}
        {sections.length > 0 && <ol>{sections.map((section, index) => <li key={index}>
          <span>{section.name}</span><small>{section.size} 字 · {progressive && section !== overview ? '按需' : '首读'}</small>
        </li>)}</ol>}
      </>}
      {script && <p>脚本 · {String(page.code ?? '').replace(/\n$/, '').split('\n').length} 行。首读附本机路径，不含源码；另按行读取源码，每次约 {CODE_LIMIT} 字以内。</p>}
      {problems.length > 0 && <div className="nw-insight-warning">
        {problems.map((item, index) => <p key={index}>{item}</p>)}
        {progressive && <p>在第一个 ## 标题前写概要（最多 {OVERVIEW_LIMIT} 字），每节含标题最多 {SECTION_LIMIT} 字。</p>}
      </div>}
      {!!names.length && <div className="nw-insight-personal">
        <p>个人配置 · 已填的值在本机替换，未填的保留原文。</p>
        {names.map(name => <div key={name}><span>{name}</span>{values.get(name)
          ? <ValuePeek name={name} value={values.get(name)} />
          : <span className="nw-insight-warning">本机未填写</span>}</div>)}
      </div>}
    </div>
  </details>
}
