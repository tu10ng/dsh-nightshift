import React from 'react'

import { cellPast, codeStep } from '../lib/cell-history.js'
import { degradationText, isTableGoal, keyOf, keyText, metricText, orderedIds, tableKeys } from '../lib/table-goal.js'
import { request } from './api.js'
import { PrLink } from './Nightly.jsx'
import { Markdown, Time } from './ui.jsx'
import CSS from './cell-history.css'

/**
 * 格子历史: a click on a result in the job table floats what the cell showed
 * before next to it, and a click on one of those grows the same layer into
 * the two side by side. It states facts and judges none: no change is called
 * good or bad or coloured, whether a number is wrong is the reader's call.
 *
 * - The newest result is always the one next to the cell, older ones further
 *   away. Between two results the code changed, a line says from what to
 *   what, so whether a number moved with the code shows at a glance.
 * - A result is compared with the cell's own; a line, with the two around it.
 * - The layer goes above the cell, or below when there is no room, never over
 *   it, and stays on that side as it grows. It follows the cell as the table
 *   scrolls and closes once the cell is out of sight.
 * - Esc goes back one step, a click elsewhere closes it. Double click still
 *   edits the cell (its second click has closed the layer).
 */

const EDGE = 12
const GAP = 9
const NARROW = 300
const WIDE = 1000
const LIST_HEIGHT = 420
const WIDE_HEIGHT = 560

const uniq = list => [...new Set(list)]
const shortHash = commit => String(commit ?? '').slice(0, 7)

/** The job table's side of it: `bind` makes a cell open its history, `layer` is the open one. */
export function useCellHistory({ jobs, onOpenRun }) {
  const [open, setOpen] = React.useState(null)
  const close = React.useCallback(() => setOpen(null), [])
  /** Props for a result's cell, over the ones that edit it (`edit`): a plain goal's, or with `line` and `metric` one of a table goal's. */
  const bind = (edit, job, goal, line = null, metric = null) => {
    const cell = JSON.stringify([job.id, goal, line?.id ?? null, metric?.name ?? null])
    const show = (event, keyboard) => {
      const anchor = event.currentTarget
      setOpen(current => (current?.cell === cell ? null : { cell, jobId: job.id, goal, rowId: line?.id ?? null, metric, anchor, keyboard }))
    }
    return {
      ...edit,
      'data-nw-history': '',
      'data-nw-history-open': open?.cell === cell ? '' : undefined,
      tabIndex: 0,
      onClick: event => {
        // Not the second click of an edit, nor the end of selecting text.
        if (event.detail > 1) close()
        else if (window.getSelection()?.type !== 'Range') show(event, false)
      },
      onKeyDown: event => {
        if (event.key === 'Enter') { event.preventDefault(); show(event, true) }
        else if (event.key === 'F2') close()
        edit.onKeyDown?.(event)
      },
    }
  }
  const job = open && jobs.find(item => item.id === open.jobId)
  const past = job ? cellPast(job.runs, open.goal, open.rowId) : []
  const layer = <><style>{CSS}</style>{past.length ? <HistoryLayer key={open.cell} open={open} job={job} past={past} close={close} onOpenRun={onOpenRun} /> : null}</>
  return { bind, layer }
}

function HistoryLayer({ open, job, past, close, onOpenRun }) {
  const { anchor, metric } = open
  const [above, setAbove] = React.useState(null)
  const [sides, setSides] = React.useState(null)
  const layer = React.useRef(null)
  const box = React.useRef(null)
  const caret = React.useRef(null)
  const list = React.useRef(null)
  const items = React.useRef(null)
  const wasWide = React.useRef(false)
  // Executions by id: a new one arriving while it is open must not shift what is compared.
  const pair = sides?.map(id => past.find(entry => entry.id === id))
  const wide = Boolean(pair?.[0] && pair[1])

  const place = animate => {
    const cell = anchor.getBoundingClientRect()
    const frame = anchor.closest('.nw-jt-frame')?.getBoundingClientRect()
    if (!anchor.isConnected || (frame && (cell.bottom < frame.top || cell.top > frame.bottom || cell.right < frame.left || cell.left > frame.right))) return close()
    const room = { above: cell.top - GAP - EDGE, below: window.innerHeight - cell.bottom - GAP - EDGE }
    const natural = Math.min(items.current.offsetHeight + 18, LIST_HEIGHT)
    // Chosen once, with the grown size in mind: growing must not jump across the cell.
    if (above === null) return setAbove(room.above >= Math.max(natural, 360) || room.above >= room.below)
    const width = Math.min(wide ? WIDE : NARROW, window.innerWidth - EDGE * 2)
    const height = Math.max(80, Math.min(wide ? WIDE_HEIGHT : natural, above ? room.above : room.below))
    const middle = Math.max(cell.left, frame?.left ?? 0) / 2 + Math.min(cell.right, frame?.right ?? window.innerWidth) / 2
    const left = Math.max(EDGE, Math.min(middle - width / 2, window.innerWidth - width - EDGE))
    box.current.classList.toggle('nw-past-moving', animate)
    Object.assign(box.current.style, { width: `${width}px`, height: `${height}px`, left: `${left}px`, top: `${above ? cell.top - GAP - height : cell.bottom + GAP}px` })
    Object.assign(caret.current.style, { left: `${Math.max(left + 14, Math.min(middle, left + width - 14)) - 6}px`, top: `${above ? cell.top - GAP - 7 : cell.bottom + GAP - 5}px` })
  }

  React.useLayoutEffect(() => { layer.current.showPopover?.() }, [])
  React.useLayoutEffect(() => {
    place(above !== null && wide !== wasWide.current)
    wasWide.current = wide
  })
  React.useLayoutEffect(() => {
    if (above === null) return
    if (above) list.current.scrollTop = list.current.scrollHeight
    if (open.keyboard) [...list.current.querySelectorAll('button.nw-past-entry')].at(above ? -1 : 0)?.focus()
  }, [above])

  React.useEffect(() => {
    const inside = event => event.composedPath().includes(layer.current)
    const away = event => {
      // Another result's click opens that one itself.
      if (!inside(event) && !event.composedPath().some(node => node.dataset?.nwHistory !== undefined)) close()
    }
    const back = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (wide) return setSides(null)
      close()
      anchor.focus({ preventScroll: true })
    }
    const follow = event => { if (event.type === 'resize' || !layer.current.contains(event.target)) place(false) }
    document.addEventListener('click', away)
    document.addEventListener('keydown', back, true)
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', follow)
    return () => {
      document.removeEventListener('click', away)
      document.removeEventListener('keydown', back, true)
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', follow)
    }
  })

  const now = past.at(-1)
  const last = past.length - 1
  const title = open.rowId === null ? open.goal : [open.goal, keyText(goalOf(job, open.goal, past), keyOf(goalOf(job, open.goal, past), open.rowId, now.item)), metric.name].join(' · ')
  const compared = entry => wide && pair.includes(entry)
  const rows = past.map((entry, index) => {
    const earlier = past[index - 1]
    const line = earlier ? <StepLine a={earlier} b={entry} on={compared(earlier) && compared(entry)} onClick={() => setSides([earlier.id, entry.id])} /> : null
    const result = <PastEntry entry={entry} now={now} metric={metric} on={compared(entry)} onClick={() => setSides([entry.id, now.id])} />
    // Each row is a result and the line to the one before it, towards the older end.
    return <div key={entry.id} className="nw-past-row">{above === false ? <>{result}{line}</> : <>{line}{result}</>}</div>
  })
  return (
    <div ref={layer} popover="manual" className="nw-past-layer" style={above === null ? { visibility: 'hidden' } : undefined}>
      <div ref={box} role="dialog" aria-label={`${title}的历史结果`} className={`nw-past${above === false ? ' nw-past-below' : ''}`}>
        <div ref={list} className="nw-past-list">
          <div ref={items} className="nw-past-items">
            <h2>{title} · {last === 0 ? '只有这一次' : `${past.length} 次`}</h2>
            {above === false ? rows.reverse() : rows}
          </div>
        </div>
        {wide ? <Sides key={sides.join()} a={pair[0]} b={pair[1]} open={open} job={job} title={title} close={close} onOpenRun={onOpenRun} /> : null}
      </div>
      <i ref={caret} className={`nw-past-caret${above === false ? ' nw-past-caret-up' : ''}`} />
    </div>
  )
}

/** The goal as the job has it, or for one it no longer has, what its results tell. */
function goalOf(job, name, entries) {
  const goal = job.goals.find(item => item.name === name)
  if (isTableGoal(goal)) return goal
  const rows = entries.flatMap(entry => Object.entries((entry.run ?? entry).goals?.[name]?.rows ?? {}))
  return {
    name,
    kind: 'table',
    open: true,
    keys: uniq(rows.flatMap(([, row]) => Object.keys(row.key ?? {}))).map(key => ({ name: key })),
    metrics: uniq(rows.flatMap(([, row]) => Object.keys(row.values ?? {}))).map(metric => ({ name: metric })),
  }
}

/** A result in the cell's own terms: its text, or the metric's number. */
function valueText(item, metric) {
  if (!metric) return item.value
  const value = item.values?.[metric.name]
  return typeof value === 'number' ? metricText(value, metric) : item.status === 'untested' ? '未测成' : '没有数值'
}

const numberOf = (item, metric) => (metric ? item.values?.[metric.name] : item.number)

/** How much a number moved, in percent; nothing when it didn't or can't be told. */
function Change({ from, to }) {
  if (typeof from !== 'number' || typeof to !== 'number' || from === 0 || from === to) return null
  return <span className="nw-dim nw-past-change"> {degradationText(((to - from) / Math.abs(from)) * 100)}</span>
}

function PastEntry({ entry, now, metric, on, onClick }) {
  const inputs = Object.entries(entry.run.inputs ?? {})
  const content = (
    <>
      <strong>{valueText(entry.item, metric)}</strong>
      <span className="nw-dim"><Time value={entry.run.endedAt} /></span>
      <span className="nw-dim">{entry === now ? '格子里的这次' : ''}</span>
      <span className="nw-dim nw-past-inputs">
        {inputs.map(([name, value], index) => <React.Fragment key={name}>{index ? '，' : ''}{name} {now.run.inputs?.[name] === value ? value : <b title="和格子里的这次不同">{value}</b>}</React.Fragment>)}
      </span>
    </>
  )
  const className = `nw-past-entry${on ? ' nw-past-on' : ''}`
  return entry === now ? <div className={className} aria-current="true">{content}</div> : <button type="button" className={className} onClick={onClick} title="和格子里的这次比较">{content}</button>
}

/** Between two results: what the code went from and to; the same code, a line only under the pointer. */
function StepLine({ a, b, on, onClick }) {
  const step = codeStep(a.revision, b.revision)
  const text = {
    branch: `换了分支 ${a.revision?.branch} → ${b.revision?.branch}`,
    code: `换了代码 ${shortHash(a.revision?.commit)} → ${shortHash(b.revision?.commit)}`,
    unknown: '有一次没记录代码版本',
  }[step] ?? '代码没换'
  return <button type="button" className={`nw-past-step${step ? '' : ' nw-past-step-same'}${on ? ' nw-past-on' : ''}`} onClick={onClick} title="比较前后这两次"><span>{text}</span></button>
}

// ------------------------------------------------------ two side by side

const cardsText = cards => Object.entries(cards ?? {}).map(([machine, list]) => `${machine}：${list.join('、')}`).join('；')

/** What the two executions ran on, each as the text of both sides. */
function conditionsOf(a, b) {
  const names = uniq([a, b].flatMap(entry => Object.keys(entry.run.inputs ?? {})))
  const both = (name, read, missing = '没有记录') => {
    const values = [read(a), read(b)]
    return { name, values: values.map(value => value || missing), same: Boolean(values[0]) && values[0] === values[1], known: values.some(Boolean) }
  }
  return [
    both('分支', entry => entry.revision?.branch),
    {
      ...both('代码', entry => shortHash(entry.revision?.commit)),
      same: codeStep(a.revision, b.revision) === null,
      known: true,
      show: ({ revision }) => (revision?.commit ? <><span className="nw-mono" title={revision.commit}>{shortHash(revision.commit)}</span>{revision.committedAt ? <span className="nw-dim"> <Time value={revision.committedAt} /> 提交</span> : null}</> : '没有记录'),
    },
    ...names.map(name => both(name, entry => entry.run.inputs?.[name], '没有填')),
    both('卡', entry => cardsText(entry.run.machineCards), '没有指定'),
    both('作业定义', entry => entry.run.jobVersion && `v${entry.run.jobVersion}`),
  ].filter(item => item.known)
}

function Sides({ a, b, open, job, title, close, onOpenRun }) {
  const { metric } = open
  const conditions = conditionsOf(a, b)
  const alike = conditions.filter(item => item.same)
  const noteOf = entry => [entry.item.note, entry.item === entry.result ? '' : entry.result.note].filter(Boolean).join('\n\n')
  const notes = [a, b].map(noteOf)
  const both = render => [a, b].map((entry, index) => <td key={index}>{render(entry, index)}</td>)
  return (
    <section className="nw-past-sides">
      <header><strong>{title}</strong><span className="nw-dim">{job.name}</span><button type="button" className="nw-x" onClick={close} aria-label="收起">×</button></header>
      <table className="nw-past-two">
        <thead><tr><th />{both(entry => <button type="button" className="nw-link" title="查看这一次执行" onClick={() => onOpenRun(entry.run)}><Time value={entry.run.endedAt} /> ›</button>)}</tr></thead>
        <tbody>
          <tr className="nw-past-value"><th scope="row">结果</th>{both((entry, index) => <>{valueText(entry.item, metric)}{index ? <Change from={numberOf(a.item, metric)} to={numberOf(b.item, metric)} /> : null}</>)}</tr>
          {notes.some(Boolean) ? <tr><th scope="row">说明</th>{both((entry, index) => (notes[index] ? <div className="nw-past-note"><Markdown text={notes[index]} /></div> : <span className="nw-dim">没有说明</span>))}</tr> : null}
          {conditions.filter(item => !item.same).map(item => <tr key={item.name}><th scope="row">{item.name}</th>{both((entry, index) => (item.show ? item.show(entry) : item.values[index]))}</tr>)}
        </tbody>
      </table>
      {alike.length ? <p className="nw-past-alike">两次相同：{alike.map(item => `${item.name} ${item.values[1]}`).join('，')}</p> : null}
      <PrsBetween a={a.revision} b={b.revision} />
      <OtherResults a={a} b={b} open={open} job={job} />
    </section>
  )
}

// Between two commits nothing more gets merged, so an answer holds for the page's life.
const answers = new Map()

function PrsBetween({ a, b }) {
  const step = codeStep(a, b)
  const branches = step === 'branch'
  const dated = Boolean(a?.committedAt && b?.committedAt)
  const key = step === 'code' && dated ? JSON.stringify([b.branch || a.branch, a.commit, b.commit]) : null
  const [answer, setAnswer] = React.useState(() => answers.get(key) ?? null)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    if (!key || answers.has(key)) return undefined
    let gone = false
    setAnswer(null)
    const code = ({ commit, committedAt }) => ({ commit, committedAt })
    request('/nightly', { method: 'POST', body: { action: 'prs-between', branch: b.branch || a.branch, from: code(a), to: code(b) } })
      .then(data => { if (!data.error) answers.set(key, data); return data }, error => ({ error: error.message }))
      .then(data => { if (!gone) setAnswer(data) })
    return () => { gone = true }
  }, [key, attempt])
  if (step === null || step === 'unknown') return null
  const back = !branches && dated && a.committedAt > b.committedAt
  let body
  if (branches) body = <p className="nw-dim">两次的分支不同（{a.branch}、{b.branch}），没有共同的合入记录可列。</p>
  else if (!dated) body = <p className="nw-dim">有一次没记录提交时间，查不出中间合入的 PR。</p>
  else if (!answer) body = <p className="nw-dim" role="status"><span className="nw-spin" aria-hidden="true" /> 正在查…</p>
  else if (answer.error) body = <p className="nw-dim">查不了：{answer.error}。<button type="button" className="nw-link" onClick={() => { setAnswer(null); setAttempt(value => value + 1) }}>再查一次</button></p>
  else {
    body = (
      <>
        {answer.warnings.length ? <p className="nw-dim">可能不全：{answer.warnings.join('；')}</p> : null}
        {answer.list.length ? (
          <ul className="nw-past-prs">
            {answer.list.map(pr => <li key={`${pr.repo}#${pr.number}`}><PrLink pr={pr} /><span>{pr.title}</span><span className="nw-dim">{pr.author} · <Time value={pr.mergedAt} /></span></li>)}
          </ul>
        ) : <p className="nw-dim">没有查到合入{b.branch ? ` ${b.branch}` : ''}的 PR。</p>}
      </>
    )
  }
  return <><h3>{back ? '后一次的代码更旧，少了这些 PR' : '中间合入的 PR'}</h3>{body}</>
}

/** What else the two executions measured: whether only this result moved, or others with it. */
function OtherResults({ a, b, open, job }) {
  const names = uniq([open.goal, ...job.goals.map(goal => goal.name), ...Object.keys(a.run.goals), ...Object.keys(b.run.goals)])
  const alike = []
  const lines = names.flatMap(name => {
    const [x, y] = [a.run.goals[name], b.run.goals[name]]
    if (!x && !y) return []
    if (x?.rows || y?.rows) return [<BothGrids key={name} goal={goalOf(job, name, [a, b])} a={x} b={y} open={open.goal === name ? open : null} />]
    if (name === open.goal) return []
    if (x && y && x.value === y.value && x.status === y.status) {
      alike.push(`${name} ${y.value}`)
      return []
    }
    return [<p key={name}>{name}：{x ? x.value : <span className="nw-dim">没测</span>} <span className="nw-dim">→</span> {y ? y.value : <span className="nw-dim">没测</span>}<Change from={x?.number} to={y?.number} /></p>]
  })
  if (!lines.length && !alike.length) return null
  return (
    <>
      <h3>同一次执行的其他结果</h3>
      <div className="nw-past-others">
        {lines}
        {alike.length ? <p className="nw-dim">两次相同：{alike.join('，')}</p> : null}
      </div>
    </>
  )
}

/** A table goal of both executions as one grid, each number from the earlier to the later. */
function BothGrids({ goal, a, b, open }) {
  const keys = tableKeys(goal)
  const number = value => (typeof value === 'number' ? value : '—')
  const measured = orderedIds({ ...goal, open: true }, [a?.rows, b?.rows]).filter(id => a?.rows?.[id] || b?.rows?.[id])
  return (
    <div className="nw-past-grid">
      <span className="nw-dim">{goal.name}</span>
      <table>
        <thead><tr>{keys.map(key => <th key={key.name}>{key.name}</th>)}{goal.metrics.map(metric => <th key={metric.name}>{metric.name}{metric.unit ? ` ${metric.unit}` : ''}</th>)}</tr></thead>
        <tbody>
          {measured.map(id => {
            const [x, y] = [a?.rows?.[id], b?.rows?.[id]]
            const key = keyOf(goal, id, y ?? x)
            return (
              <tr key={id}>
                {keys.map(column => <th key={column.name} scope="row">{key[column.name]}</th>)}
                {goal.metrics.map(metric => {
                  const [from, to] = [x?.values?.[metric.name], y?.values?.[metric.name]]
                  return (
                    <td key={metric.name} className={open?.rowId === id && open.metric?.name === metric.name ? 'nw-past-this' : ''}>
                      {from === to ? <span className="nw-dim">{number(to)}</span> : <><span className="nw-dim">{number(from)} →</span> {number(to)}<Change from={from} to={to} /></>}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
