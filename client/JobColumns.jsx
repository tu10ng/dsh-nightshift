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

// Temporarily let the browser measure untruncated contents. Rows can have
// different numbers of leading group cells, so count from the right.
function fit(handle, column) {
  const table = handle.closest('.nw-jt')
  const header = handle.parentElement
  const index = header.cellIndex
  table.classList.add('nw-measuring')
  try {
    if (!column.parts && !header.closest('.nw-tg')) return header.offsetWidth
    const fromEnd = table.tHead.rows[0].cells.length - header.closest('.nw-jt-tg').cellIndex
    const sizes = column.parts?.map(part => part.min) ?? []
    for (const row of table.tBodies[0].rows) {
      const grid = row.cells[row.cells.length - fromEnd].querySelector('.nw-tg')
      if (!grid) continue
      for (const cell of grid.tHead.rows[0].cells) {
        sizes[cell.cellIndex] = Math.max(sizes[cell.cellIndex] ?? 0, cell.offsetWidth + 1)
      }
    }
    if (!column.parts) return sizes[index]
    sizes[sizes.length - 1] += Math.max(0, header.offsetWidth - 17 - sizes.reduce((a, b) => a + b, 0))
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
    onDoubleClick={event => change(fit(event.currentTarget, column))} />
}

export function useJobColumns({ firstCol, restCols, goalCols, tables, folded, brackets, visible }) {
  const [widths, setWidths] = React.useState(restore)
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

  function make(key, label, initial, min = 58) {
    const column = { key, label, min }
    column.width = Number.isFinite(widths[key]) ? clamp(column, widths[key]) : initial
    return column
  }
  const conditions = [firstCol, ...restCols].map((name, index) => make(`c:${name ?? ''}`, name ?? '作业', index ? 104 : 180, index ? 58 : 100))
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
    if (!goal) return make(`g:${name}`, name, 142)
    if (folded.includes(name)) return make(`fold:${name}`, name, 112, 74)
    const part = (kind, label, size) => make(JSON.stringify([name, kind, label]), label, size, 46)
    const parts = [
      ...tableKeys(goal).map(key => part('key', key.name, Math.max(84, key.name.length * 12 + 28))),
      ...goal.metrics.map(metric => part('metric', metric.name, Math.max(102, (metric.name.length + (metric.unit?.length ?? 0)) * 9 + 20))),
      ...(goal.degradation?.metrics ?? []).map(label => part('delta', label, 88)),
    ]
    // The grid has 8px padding on either side and a 1px separator.
    return { key: `g:${name}`, label: name, parts, width: total(parts) + 17, min: parts.length * 46 + 17 }
  })
  const columns = [...conditions, ...goals, make('last', '最近执行', 146)]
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
