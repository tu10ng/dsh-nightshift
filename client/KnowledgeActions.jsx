import React from 'react'
import { request } from './api.js'

const actions = [
  ['explain', '解释'], ['check', '检查是否过时'], ['update', '根据执行经验更新'], ['script', '沉淀成脚本'],
]

// Only ever read a selection wholly contained in the live team article. In
// particular, a drag starting in the text and ending in settings is not valid.
function selected(article) {
  const selection = window.getSelection()
  if (!article || selection?.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const root = article.matches('.nw-article-content') ? article : article.querySelector('.nw-article-content')
  if (!root?.contains(range.commonAncestorContainer)) return null
  const parent = range.commonAncestorContainer
  if ((parent.nodeType === 1 ? parent : parent.parentElement)?.closest('[data-nw-ui], .nw-insights')) return null
  const body = range.cloneContents()
  body.querySelectorAll('[data-nw-ui], .nw-insights, button, style, input, textarea').forEach(node => node.remove())
  body.querySelectorAll('p, li, tr, h1, h2, h3, h4, h5, h6, br, pre').forEach(node => node.after('\n'))
  const text = body.textContent.trim()
  if (!text) return null
  const rect = range.getBoundingClientRect()
  if (!rect.height || rect.bottom < 0 || rect.top > window.innerHeight) return null
  return { text, left: rect.left, top: rect.top, bottom: rect.bottom }
}

export function KnowledgeActions({ page, personalMode, openSession, connectionId, articleRef }) {
  // Unmount on a mode, identity or version change, discarding the old selection.
  if (!page?.id || !page.updatedAt || !connectionId || !openSession || personalMode) return null
  return <SelectionMenu key={JSON.stringify([connectionId, page.id, page.updatedAt])} {...{ page, openSession, connectionId, articleRef }} />
}

function SelectionMenu({ page, openSession, connectionId, articleRef }) {
  const [quote, setQuote] = React.useState(null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState('')
  const menu = React.useRef(null)
  React.useEffect(() => {
    const refresh = () => {
      setQuote(selected(articleRef.current))
      setError('')
    }
    const close = () => setQuote(null)
    const escape = event => { if (event.key === 'Escape') close() }
    document.addEventListener('selectionchange', refresh)
    document.addEventListener('keydown', escape)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('selectionchange', refresh)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [articleRef])
  React.useLayoutEffect(() => {
    if (!quote || !menu.current) return
    const node = menu.current
    const { width, height } = node.getBoundingClientRect()
    node.style.left = `${Math.max(8, Math.min(quote.left, window.innerWidth - width - 8))}px`
    const top = quote.top > height + 16 ? quote.top - height - 8 : quote.bottom + 8
    node.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`
  }, [quote, error, pending])
  if (!quote) return null
  const ask = async action => {
    if (pending || selected(articleRef.current)?.text !== quote.text) return
    setPending(true)
    setError('')
    try {
      const { sessionId } = await request('/knowledge/ask', { method: 'POST', body: {
        connectionId, action, entry: page.id, expected: page.updatedAt, selection: quote.text,
      } })
      openSession(sessionId)
      setQuote(null)
    } catch (cause) {
      setError(cause.message)
    } finally {
      setPending(false)
    }
  }
  return <div className="nw-card nw-row" role="group" aria-label="将选段交给 Router" ref={menu}
    onMouseDown={event => event.preventDefault()}
    style={{ position: 'fixed', zIndex: 50, margin: 0, padding: 6, width: 'max-content', maxWidth: 'min(520px, 100vw - 16px)', background: 'var(--nw-bg)', boxShadow: '0 4px 18px #0002' }}>
    <strong>问 Router</strong>
    {quote.text.length > 6000 ? <span className="nw-hint">请缩短选段至 6000 字以内</span> : actions.map(([id, label]) =>
      <button type="button" key={id} className="nw-btn nw-btn-small" disabled={pending} onClick={() => ask(id)} title={`新开 Router 会话${label}，不会自动保存`}>{label}</button>)}
    <button type="button" className="nw-x" onClick={() => setQuote(null)} aria-label="关闭选区菜单">×</button>
    {error && <span className="nw-error-text" role="alert">{error}</span>}
  </div>
}
