import React from 'react'

export function Button({ tone = 'plain', busy = false, small = false, className = '', disabled, children, ...rest }) {
  return (
    <button
      type="button"
      {...rest}
      className={`nw-btn nw-btn-${tone}${small ? ' nw-btn-sm' : ''}${className ? ` ${className}` : ''}`}
      disabled={Boolean(disabled || busy)}
      aria-busy={busy || undefined}
    >
      {busy ? <span className="nw-spin" aria-hidden="true" /> : null}
      <span>{children}</span>
    </button>
  )
}

/**
 * A button that asks once, in place: the first click turns it into
 * "<question> [confirm] [cancel]" instead of opening a browser dialog.
 */
export function ConfirmButton({ question, confirmLabel, onConfirm, tone = 'plain', busy, disabled, small, children }) {
  const [asking, setAsking] = React.useState(false)
  if (busy || !asking) {
    return <Button tone={tone} small={small} busy={busy} disabled={disabled} onClick={() => setAsking(true)}>{children}</Button>
  }
  return (
    <span className="nw-ask" role="group">
      <span className="nw-ask-text">{question}</span>
      <Button tone={tone === 'plain' ? 'primary' : tone} small onClick={() => { setAsking(false); onConfirm() }}>{confirmLabel}</Button>
      <Button small onClick={() => setAsking(false)}>取消</Button>
    </span>
  )
}

export function Badge({ tone = 'muted', children }) {
  return <span className={`nw-badge nw-tone-${tone}`}>{children}</span>
}

const DATE = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

export function formatTime(value) {
  return typeof value === 'number' && value > 0 ? DATE.format(new Date(value)) : ''
}

export function Time({ value }) {
  if (!(typeof value === 'number' && value > 0)) return null
  return <time dateTime={new Date(value).toISOString()}>{formatTime(value)}</time>
}

export function Disclosure({ summary, children, defaultOpen = false, className = '' }) {
  return (
    <details className={`nw-disclosure ${className}`} open={defaultOpen || undefined}>
      <summary>{summary}</summary>
      <div className="nw-disclosure-body">{children}</div>
    </details>
  )
}

export function Empty({ title, children }) {
  return (
    <div className="nw-empty">
      {title ? <strong>{title}</strong> : null}
      {children ? <p>{children}</p> : null}
    </div>
  )
}

export function Field({ label, children }) {
  return (
    <div className="nw-field">
      <div className="nw-field-label">{label}</div>
      <div className="nw-field-value">{children}</div>
    </div>
  )
}

/** Text that is long by nature: clamped to a few lines with an expand toggle. */
export function Clamp({ text, lines = 4 }) {
  const [open, setOpen] = React.useState(false)
  const long = text.length > 240 || text.split('\n').length > lines
  return (
    <div className="nw-clampwrap">
      <div className={`nw-pre${!open && long ? ' nw-clamp' : ''}`} style={{ WebkitLineClamp: lines }}>{text}</div>
      {long ? <button type="button" className="nw-link" onClick={() => setOpen(!open)}>{open ? '收起' : '展开全部'}</button> : null}
    </div>
  )
}

// ------------------------------------------------------------- markdown

/** A folded box's one line: the first line of text under the headings, else the first heading. */
export function previewLine(text) {
  const value = String(text ?? '')
  return plainLine(value.split('\n').filter(line => !/^#+\s/.test(line)).join('\n')) || plainLine(value)
}

/** First line of Markdown as plain text, for one-line previews. */
export function plainLine(text) {
  const line = String(text ?? '').split('\n').find(item => item.trim() && !item.startsWith('```')) ?? ''
  return line
    .replace(/^#+\s*|^\s*(?:[-*]|\d+\.)\s+/, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim()
}

function inline(text, keyBase) {
  const parts = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let match
  let index = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index))
    const token = match[0]
    parts.push(token.startsWith('`')
      ? <code key={`${keyBase}-${index}`}>{token.slice(1, -1)}</code>
      : <strong key={`${keyBase}-${index}`}>{token.slice(2, -2)}</strong>)
    index += 1
    last = match.index + token.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim())

/**
 * A small, safe Markdown subset for reports: headings, lists, fenced code,
 * pipe tables, inline code and bold. Everything else renders as text.
 */
export function Markdown({ text }) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('```')) {
      const body = []
      i += 1
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++])
      i += 1
      blocks.push(<pre key={blocks.length} className="nw-code">{body.join('\n')}</pre>)
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push(<div key={blocks.length} className={`nw-md-h nw-md-h${heading[1].length}`}>{inline(heading[2], blocks.length)}</div>)
      i += 1
      continue
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++])
      const body = rows.filter(row => !/^\s*\|[\s:|-]+\|\s*$/.test(row)).map(cells)
      const [head, ...rest] = body
      blocks.push(
        <div key={blocks.length} className="nw-table-wrap">
          <table className="nw-table">
            {head ? <thead><tr>{head.map((cell, c) => <th key={c}>{inline(cell, `h${c}`)}</th>)}</tr></thead> : null}
            <tbody>{rest.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{inline(cell, `${r}-${c}`)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      )
      continue
    }
    if (/^\s*(?:[-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line)
      const items = []
      while (i < lines.length && /^\s*(?:[-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*(?:[-*]|\d+\.)\s+/, ''))
      const List = ordered ? 'ol' : 'ul'
      blocks.push(<List key={blocks.length} className="nw-md-list">{items.map((item, n) => <li key={n}>{inline(item, n)}</li>)}</List>)
      continue
    }
    if (!line.trim()) {
      i += 1
      continue
    }
    const paragraph = []
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*\||\s*(?:[-*]|\d+\.)\s)/.test(lines[i])) paragraph.push(lines[i++])
    if (paragraph.length === 0) paragraph.push(lines[i++])
    blocks.push(<p key={blocks.length} className="nw-md-p">{inline(paragraph.join('\n'), blocks.length)}</p>)
  }
  return <div className="nw-md">{blocks}</div>
}
