import React from 'react'
import { marked } from 'marked'
import highlight from 'highlight.js/lib/core'
import python from 'highlight.js/lib/languages/python'
import bash from 'highlight.js/lib/languages/bash'
import javascript from 'highlight.js/lib/languages/javascript'
import powershell from 'highlight.js/lib/languages/powershell'
import json from 'highlight.js/lib/languages/json'
import yaml from 'highlight.js/lib/languages/yaml'
import ini from 'highlight.js/lib/languages/ini'
import sql from 'highlight.js/lib/languages/sql'
import diff from 'highlight.js/lib/languages/diff'
import { personalText } from './KnowledgeInsights.jsx'
import CSS from './article.css'

const languages = { python, bash, javascript, powershell, json, yaml, ini, sql, diff }
for (const [name, language] of Object.entries(languages)) highlight.registerLanguage(name, language)
const aliases = new Map(Object.entries({ py: 'python', sh: 'bash', shell: 'bash', zsh: 'bash', ps1: 'powershell', pwsh: 'powershell', js: 'javascript', mjs: 'javascript', cjs: 'javascript', yml: 'yaml', toml: 'ini' }))

function external(href) {
  if (!/^https?:\/\//i.test(href)) return null
  try {
    const url = new URL(href)
    if (!url.username && !url.password) return url
  } catch { /* malformed URL */ }
  return null
}

function Picture({ href, text, title }) {
  const [loaded, load] = React.useState(false)
  const [failed, fail] = React.useState(false)
  const local = /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(href)
  const remote = external(href)
  if (failed || (!local && !remote)) return <span className="nw-hint">[{text || '图片'} · {failed ? '加载失败' : '不支持此图片格式或地址'}]</span>
  if (!local && !loaded) return <button type="button" data-nw-ui="" className="nw-image-request" title={remote.href}
    onClick={event => { event.preventDefault(); event.stopPropagation(); load(true) }}>加载外部图片 · {remote.host}{text && ` · ${text}`}</button>
  return <img referrerPolicy="no-referrer" loading="lazy" src={href} alt={text} title={title || text} onError={() => fail(true)} />
}

function CodeBlock({ raw, label, personal, children, active }) {
  const [collapsed, collapse] = React.useState(false)
  const [wrap, setWrap] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const timer = React.useRef()
  React.useEffect(() => () => clearTimeout(timer.current), [])
  React.useLayoutEffect(() => { if (active) collapse(false) }, [active])
  const custom = /\{\s*个人\s*:/.test(raw)
  const copy = async configured => {
    let message
    try {
      const { text, missing } = configured ? personalText(raw, personal, 'copy') : { text: raw, missing: [] }
      if (missing.length) message = `未复制，请先填写：${missing.join('、')}`
      else {
        await navigator.clipboard.writeText(text)
        message = configured ? '已复制个人配置，请勿分享' : '已复制'
      }
    } catch { message = '复制失败，请检查剪贴板权限' }
    setStatus(message)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setStatus(''), 3000)
  }
  return <div className="nw-code-block">
    <div className="nw-source-actions" data-nw-ui="">
      <span>{label || 'text'}</span>
      <button type="button" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>{collapsed ? '展开' : '折叠'}</button>
      <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>换行</button>
      <button type="button" onClick={() => copy(false)}>{custom ? '复制原文' : '复制'}</button>
      {custom && <button type="button" title="将个人值写入剪贴板，可能包含敏感信息" onClick={() => copy(true)}>使用我的配置复制</button>}
      {status && <span role="status">{status}</span>}
    </div>
    <pre hidden={collapsed} data-nw-ui={collapsed ? '' : undefined} className="nw-source" style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre' }}><code>{children}</code></pre>
  </div>
}

function decode(value) {
  try { return decodeURIComponent(value) } catch { return value }
}
const slug = value => value.trim().toLowerCase().replace(/\s+/g, '-')
function jump(root, anchor) {
  const headings = [...root.querySelectorAll('[data-nw-heading]')]
  const heading = headings.find(item => item.textContent.trim() === anchor) || headings.find(item => slug(item.textContent) === slug(anchor))
  heading?.scrollIntoView({ block: 'start' })
}

export function articleName(page) {
  const leaf = (page.path ?? page.id ?? '').trim().split('/').at(-1).trim()
  return (page.script || page.code != null) && page.title ? page.title : leaf || page.title || ''
}

// Only render known Markdown tokens. Neither document HTML nor a link protocol
// supplied by a teammate is ever passed directly to the browser's HTML parser.
function documentView({ page, tokens, personalMode, personal, query, matchIndex, onOpen, onReference, root }) {
  const name = articleName(page)
  const headings = []
  let count = 0
  const search = query?.trim()
  const pattern = search && new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const display = value => personalMode && /\{\s*个人\s*:/.test(value) ? personalText(value, personal, 'masked').text : value
  const hits = text => pattern ? Array.from(text.matchAll(pattern), match => ({ start: match.index, end: match.index + match[0].length, id: count++ })) : []
  function markedText(text, matches = hits(text), offset = 0) {
    if (!matches.length) return text
    const parts = []
    let pos = 0
    for (const { start, end, id } of matches) {
      const left = Math.max(0, start - offset)
      const right = Math.min(text.length, end - offset)
      if (left >= right) continue
      if (left > pos) parts.push(text.slice(pos, left))
      parts.push(<mark key={id} data-nw-hit={id} aria-current={id === matchIndex || undefined}>{text.slice(left, right)}</mark>)
      pos = right
    }
    if (pos < text.length) parts.push(text.slice(pos))
    return parts
  }
  function block(raw, label = '') {
    const text = display(raw)
    const matches = hits(text)
    const language = aliases.get(label.toLowerCase()) || label.toLowerCase()
    let content
    if (Object.hasOwn(languages, language) && text.length <= 300000) {
      // The only generated markup here is highlight.js output. Recreate just its
      // spans so a hit spanning multiple syntax tokens remains a single result.
      const source = document.createElement('template')
      source.innerHTML = highlight.highlight(text, { language }).value
      let offset = 0, index = 0
      const color = node => Array.from(node.childNodes, (child, i) => {
        if (child.nodeType !== 3) return <span key={i} className={child.className}>{color(child)}</span>
        const start = offset
        offset += child.length
        while (index < matches.length && matches[index].end <= start) index++
        let last = index
        while (last < matches.length && matches[last].start < offset) last++
        return markedText(child.data, matches.slice(index, last), start)
      })
      content = color(source.content)
    } else content = markedText(text, matches)
    const active = matches.some(m => m.id === matchIndex) ? `${search}:${matchIndex}` : ''
    return <CodeBlock raw={raw} label={label} personal={personal} active={active}>{content}</CodeBlock>
  }
  function link(href, title, children) {
    const remote = external(href)
    if (remote) return <a href={remote.href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>
    const ref = /^(job|run):([\w.-]+)$/.exec(href)
    let follow
    if (ref && onReference) follow = () => onReference(ref[1], ref[2])
    if (href.startsWith('knowledge:') || href.startsWith('#')) {
      const [path, ...fragment] = href.replace(/^knowledge:/, '').split('#')
      const id = decode(path), anchor = decode(fragment.join('#'))
      if (!id || id === page.id) follow = () => anchor ? jump(root.current, anchor) : root.current.scrollIntoView()
      else if (onOpen) follow = () => onOpen(id, anchor)
    }
    return follow ? <a href="#" title={title || href} onClick={event => { event.preventDefault(); follow() }}>{children}</a> : children
  }
  function inline(text) {
    return text.split(/(\[\[[^\]\n]+\]\])/g).map((piece, i) => {
      if (!(i % 2)) return markedText(display(piece))
      const path = piece.slice(2, -2).trim()
      return <React.Fragment key={i}>{link(`knowledge:${path}`, path, markedText(display(path)))}</React.Fragment>
    })
  }
  const headingLabel = tokens => tokens.map(item => item.tokens ? headingLabel(item.tokens) : item.text ?? '').join('')
  const render = (list, inLink = false) => list.map((item, i) => <React.Fragment key={i}>{token(item, inLink)}</React.Fragment>)
  function token(t, inLink) {
    const sub = () => render(t.tokens, inLink)
    switch (t.type) {
      case 'heading': {
        const Tag = `h${t.depth}`
        const index = headings.push({ depth: t.depth, label: display(headingLabel(t.tokens) || t.text) }) - 1
        return <Tag data-nw-heading={index}>{sub()}</Tag>
      }
      case 'text': return t.tokens ? sub() : inLink ? markedText(display(t.text)) : inline(t.text)
      case 'paragraph': return <p>{sub()}</p>
      case 'strong': return <strong>{sub()}</strong>
      case 'em': return <em>{sub()}</em>
      case 'del': return <del>{sub()}</del>
      case 'blockquote': return <blockquote>{sub()}</blockquote>
      case 'codespan': return <code>{markedText(display(t.text))}</code>
      case 'code': return block(t.text, t.lang?.split(/\s+/)[0])
      case 'br': return <br />
      case 'hr': return <hr />
      case 'html': return /^<br\s*\/?>$/i.test(t.text.trim()) ? <br /> : markedText(display(t.text))
      case 'escape': return markedText(t.text)
      case 'list': return t.ordered ? <ol start={t.start}>{render(t.items)}</ol> : <ul>{render(t.items)}</ul>
      case 'list_item': return <li>{sub()}</li>
      case 'checkbox': return <input type="checkbox" checked={t.checked} readOnly disabled />
      case 'link': return link(t.href, t.title, render(t.tokens, true))
      case 'image': return <Picture key={t.href} href={t.href} text={t.text} title={t.title} />
      case 'table': {
        const row = (cells, Cell) => cells.map((cell, i) => <Cell key={i} style={{ textAlign: cell.align }}>{render(cell.tokens)}</Cell>)
        return <table><thead><tr>{row(t.header, 'th')}</tr></thead><tbody>{t.rows.map((cells, i) => <tr key={i}>{row(cells, 'td')}</tr>)}</tbody></table>
      }
      default: return null
    }
  }
  const content = <article ref={root} className="nw-article-content">
    {name && !(tokens[0]?.depth === 1 && tokens[0].text === name) && <h1>{markedText(display(name))}</h1>}
    {page.title && page.title !== name && <p className="nw-dim">原题：{markedText(display(page.title))}</p>}
    {page.description && <p className="nw-article-summary">{markedText(display(page.description))}</p>}
    {render(tokens)}
    {page.code != null && block(page.code, page.title?.split('.').pop())}
  </article>
  return { content, headings, count }
}

function Outline({ root, headings }) {
  const nav = React.useRef(null)
  const target = React.useRef(null)
  const [current, setCurrent] = React.useState(0)
  const [expanded, expand] = React.useState(false)
  React.useLayoutEffect(() => {
    const article = root.current
    let scroller = article.parentElement
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
    let frame
    function update() {
      frame = null
      const nodes = article.querySelectorAll('[data-nw-heading]')
      const top = (scroller?.getBoundingClientRect().top ?? 0) + 80
      let lo = 0, hi = nodes.length
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (nodes[mid].getBoundingClientRect().top <= top) lo = mid
        else hi = mid
      }
      // At the bottom several short sections can share the same scroll
      // position. Respect an explicit jump until the reader scrolls away.
      if (target.current) {
        const { node, y } = target.current
        if (article.contains(node) && Math.abs(node.getBoundingClientRect().top - y) < 2) return
        target.current = null
      }
      const end = scroller && scroller.scrollTop > 0 && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 2
      setCurrent(end ? nodes.length - 1 : lo)
    }
    const schedule = () => { frame ??= requestAnimationFrame(update) }
    update()
    const observer = new ResizeObserver(schedule)
    observer.observe(root.current)
    window.addEventListener('scroll', schedule, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', schedule, true)
      cancelAnimationFrame(frame)
    }
  }, [root, headings.length])
  React.useLayoutEffect(() => {
    const item = nav.current.querySelector('[aria-current]')
    if (!item) return
    const box = nav.current.getBoundingClientRect(), rect = item.getBoundingClientRect()
    if (rect.bottom > box.bottom) nav.current.scrollTop += rect.bottom - box.bottom
    else if (rect.top < box.top) nav.current.scrollTop -= box.top - rect.top
  }, [current])
  const base = headings.reduce((depth, h) => Math.min(depth, h.depth), 6)
  return <nav ref={nav} className="nw-outline" data-nw-ui="" aria-label="文章大纲">
    <strong>文章大纲</strong>
    <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>文章大纲 · {headings.length} 节 {expanded ? '▴' : '▾'}</button>
    <div>{headings.map(({ label, depth }, i) => <button key={i} type="button" aria-current={i === current || undefined}
      style={{ paddingLeft: 10 + (depth - base) * 12 }} onClick={() => {
        expand(false)
        requestAnimationFrame(() => {
          const node = root.current?.querySelector(`[data-nw-heading="${i}"]`)
          if (!node) return
          node.scrollIntoView({ block: 'start', behavior: 'instant' })
          target.current = { node, y: node.getBoundingClientRect().top }
          setCurrent(i)
        })
      }}>{label}</button>)}</div>
  </nav>
}

export function Article({ page, onReference, onOpen, query, anchor, personal, personalMode, matchIndex = 0, onMatchCount }) {
  const root = React.useRef(null)
  const tokens = React.useMemo(() => marked.lexer(page.body || ''), [page.body])
  const { content, headings, count } = React.useMemo(() => documentView({ page, tokens, personalMode, personal, query, matchIndex, onOpen, onReference, root }),
    [page, tokens, personalMode, personal, query, matchIndex, onOpen, onReference])
  React.useEffect(() => { onMatchCount?.(count) }, [count, onMatchCount, page.id, query])
  React.useLayoutEffect(() => {
    if (anchor) jump(root.current, anchor)
  }, [anchor, page.id])
  React.useEffect(() => {
    if (!count || !query) return
    const frame = requestAnimationFrame(() => root.current?.querySelector(`[data-nw-hit="${matchIndex}"]`)?.scrollIntoView({ block: 'center', inline: 'nearest' }))
    return () => cancelAnimationFrame(frame)
  }, [page.id, query, matchIndex, count])
  return <div className="nw-article">
    <style data-nw-ui="">{CSS}</style>
    <div className="nw-article-layout" key={page.id}>
      {content}
      {headings.length > 0 && <Outline root={root} headings={headings} />}
    </div>
  </div>
}
