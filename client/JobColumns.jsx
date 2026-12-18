import React from 'react'
import { tableKeys } from '../lib/table-goal.js'

const storageKey = 'dsh-nightshift.jobColumnWidths'
const total = columns => columns.reduce((sum, column) => sum + column.width, 0)
const clamp = (column, width) => Math.max(column.min, Math.min(2000, Math.round(width)))

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey))
    return saved && typeof saved === 'object' ? saved : {}
  } catch { return {} }
}

// Measure all columns in one browser layout. Count from the right because
// row-spanning group cells are absent from subsequent rows.
function measure(table, columns) {
  const sizes = {}
  const headers = table.tHead.rows[0].cells
  table.classList.add('nw-measuring')
  try {
    columns.forEach((column, index) => {
      const fromEnd = columns.length - index + 1 // trailing actions
      const header = headers[headers.length - fromEnd]
      const width = Math.ceil(header.getBoundingClientRect().width)
      if (!column.parts) {
        sizes[column.key] = width
        return
      }
      const parts = column.parts
      for (const part of parts) sizes[part.key] = part.min
      for (const row of table.tBodies[0].rows) {
        const grid = row.cells[row.cells.length - fromEnd].querySelector('.nw-tg')
        if (!grid) continue
        for (const cell of grid.tHead.rows[0].cells) {
          const key = parts[cell.cellIndex].key
          sizes[key] = Math.max(sizes[key], Math.ceil(cell.getBoundingClientRect().width))
        }
      }
      const content = parts.reduce((sum, part) => sum + sizes[part.key], 0)
      sizes[parts.at(-1).key] += Math.max(0, width - 17 - content)
    })
    return sizes
  } finally { table.classList.remove('nw-measuring') }
}

function Grip({ column, change }) {
  const start = React.useRef(null)
  return <span className="nw-grip" title="拖动调整列宽，双击适应内容" role="separator" aria-orientation="vertical" aria-label={`${column.label}列宽`} aria-valuenow={column.width} aria-valuemin={column.min} aria-valuemax={Math.max(2000, column.width)} tabIndex={0}
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      change(column.width + (event.key === 'ArrowLeft' ? -10 : 10))
    }}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return
      event.currentTarget.setPointerCapture(event.pointerId)
      start.current = { x: event.clientX, width: column.width, change }
    }}
    onPointerMove={event => {
      const drag = start.current
      if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) drag.change(drag.width + event.clientX - drag.x)
    }}
    onLostPointerCapture={() => { start.current = null }}
    onDoubleClick={() => change(column.parts ? column.parts.map(part => part.natural) : column.natural)} />
}

export function useJobColumns({ firstCol, restCols, goalCols, tables, folded, brackets, visible }, contentDependencies) {
  const [widths, setWidths] = React.useState(restore)
  const [sizes, setSizes] = React.useState({})
  const frame = React.useRef(null)
  const [available, setAvailable] = React.useState(0)
  React.useLayoutEffect(() => {
    if (!visible) return
    const element = frame.current
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [visible])
  React.useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(widths)) } catch { /* local storage unavailable */ }
  }, [widths])

  function make(key, label, min = 36, max = 2000) {
    const natural = Math.max(min, sizes[key] ?? min)
    const width = Number.isFinite(widths[key]) ? clamp({ min }, widths[key]) : Math.min(max, natural)
    return { key, label, min, natural, width }
  }
  const conditions = [firstCol, ...restCols].map((name, index) => index
    ? make(`c:${name}`, name)
    : make(`c:${name ?? ''}`, name ?? '作业', 100, 280))
  let left = brackets * 28
  let edge
  for (const column of conditions) {
    if (left + column.width > available * 0.65) break
    column.style = { left, position: 'sticky' }
    left += column.width
    edge = column
  }
  if (edge) edge.style.boxShadow = '3px 0 5px -3px rgb(0 0 0 / 28%)'

  const goals = goalCols.map(name => {
    const goal = tables.get(name)
    if (!goal) return make(`g:${name}`, name)
    if (folded.includes(name)) return make(`fold:${name}`, name, 54)
    const part = (kind, label) => make(JSON.stringify([name, kind, label]), label, 28)
    const parts = [
      ...tableKeys(goal).map(key => part('key', key.name)),
      ...goal.metrics.map(metric => part('metric', metric.name)),
      ...(goal.degradation?.metrics ?? []).map(label => part('delta', label)),
    ]
    // The grid has 8px padding on either side and a 1px separator.
    return { key: `g:${name}`, label: name, parts, width: total(parts) + 17, min: parts.length * 28 + 17 }
  })
  const columns = [...conditions, ...goals, make('last', '最近执行')]
  // Width changes during a drag must not trigger another natural layout.
  React.useLayoutEffect(() => {
    if (visible && available) setSizes(measure(frame.current.querySelector('.nw-jt'), columns))
  }, [visible, available, ...contentDependencies])
  const byKey = new Map(columns.map(column => [column.key.startsWith('fold:') ? `g:${column.label}` : column.key, column]))
  function grip(column) {
    const change = width => {
      const patch = {}
      if (Array.isArray(width)) {
        column.parts.forEach((part, index) => { patch[part.key] = clamp(part, width[index]) })
      } else if (column.parts) {
        // Resize the whole block from its rightmost edge, keeping earlier columns stable.
        let delta = Math.round(width) - column.width
        for (const part of [...column.parts].reverse()) {
          patch[part.key] = clamp(part, part.width + delta)
          delta -= patch[part.key] - part.width
        }
      } else patch[column.key] = clamp(column, width)
      setWidths(current => ({ ...current, ...patch }))
    }
    return <Grip column={column} change={change} />
  }
  const width = brackets * 28 + total(columns)
  return {
    frame, byKey, first: conditions[0], grip, width: Math.max(available, width + 106),
    reset: Object.keys(widths).length ? () => setWidths({}) : null,
    cols: <colgroup>
      {brackets ? <col span={brackets} style={{ width: 28 }} /> : null}
      {columns.map(column => <col key={column.key} style={{ width: column.width }} />)}
      <col />
    </colgroup>,
  }
}
