import React from 'react'
import { Button } from './ui.jsx'
import CSS from './topology.css'

const width = 264, height = 158
const point = (x, y) => ({ x, y })
const indexByName = positions => new Map(positions.map(p => [p.machine, p]))

// Place unsaved machines in empty cells, including filtered machines in the
// calculation. Once edited, coordinates are shared in world (not screen) units.
function place(machines, positions) {
  const result = indexByName(positions)
  const columns = Math.min(4, Math.ceil(Math.sqrt(machines.length)))
  let cell = 0
  for (const machine of machines.slice().sort()) {
    if (result.has(machine)) continue
    let x, y
    do {
      x = (cell % columns) * (width + 122)
      y = Math.floor(cell / columns) * (height + 78)
      cell++
    } while ([...result.values()].some(p => Math.abs(p.x - x) < width + 20 && Math.abs(p.y - y) < height + 20))
    result.set(machine, { machine, x, y })
  }
  return result
}

function fit(nodes, size) {
  if (!nodes.length || !size.x) return { x: 0, y: 0, scale: 1 }
  const xs = nodes.map(p => p.x), ys = nodes.map(p => p.y)
  const left = Math.min(...xs), top = Math.min(...ys)
  const w = Math.max(...xs) - left + width, h = Math.max(...ys) - top + height
  const scale = Math.min(1.12, (size.x - 32) / (w + 72), (size.y - 32) / (h + 72))
  return { x: (size.x - w * scale) / 2 - left * scale, y: (size.y - h * scale) / 2 - top * scale, scale }
}

function pairBelongs(row, pair) {
  return row.resources.some(r => r.machine === pair.from) && row.resources.some(r => r.machine === pair.to)
}

function connections(links, visible) {
  const pairs = new Map()
  for (const link of links) {
    if (!visible.has(link.from) || !visible.has(link.to)) continue
    const key = JSON.stringify([link.from, link.to].sort())
    if (!pairs.has(key)) pairs.set(key, { key, from: link.from, to: link.to, labels: [] })
    const pair = pairs.get(key)
    pair.labels.push({ text: link.label, direction: !link.directed ? 0 : link.from === pair.from ? 1 : -1 })
  }
  return [...pairs.values()]
}

// Clip to the card boundaries. Detour around intervening cards on a long
// straight run so neither the line nor its caption disappears under a node.
function route(a, b, nodes) {
  const dx = b.x - a.x, dy = b.y - a.y
  const horizontal = Math.abs(dx) * height >= Math.abs(dy) * width
  const mx = (a.x + b.x + width) / 2, my = (a.y + b.y + height) / 2
  const margin = Math.min(.5, .5 / Math.max(Math.abs(dx) / width, Math.abs(dy) / height))
  const start = point(a.x + width / 2 + dx * margin, a.y + height / 2 + dy * margin)
  const end = point(b.x + width / 2 - dx * margin, b.y + height / 2 - dy * margin)
  for (const node of nodes) {
    if (node === a || node === b) continue
    const t = horizontal ? (node.x - a.x) / dx : (node.y - a.y) / dy
    if (!(t > 0 && t < 1)) continue
    if (horizontal && Math.abs(node.y - a.y - t * dy) < height / 2 + 10) {
      const y = Math.min(a.y, b.y, node.y) - 36
      const x1 = a.x + width / 2, x2 = b.x + width / 2
      return { path: `M${x1} ${a.y} V${y} H${x2} V${b.y}`, x: mx, y, angle: dx > 0 ? 0 : 180 }
    }
    if (!horizontal && Math.abs(node.x - a.x - t * dx) < width / 2 + 10) {
      const x = Math.min(a.x, b.x, node.x) - 56
      return { path: `M${a.x} ${a.y + height / 2} H${x} V${b.y + height / 2} H${b.x}`, x, y: my, angle: dy > 0 ? 90 : -90 }
    }
  }
  return { path: `M${start.x} ${start.y} L${end.x} ${end.y}`, x: mx, y: my, angle: Math.atan2(dy, dx) * 180 / Math.PI }
}

export function Topology({ machines, shown, topology, save, renderNode, service }) {
  const frame = React.useRef(null)
  const gesture = React.useRef(null)
  const [size, setSize] = React.useState(point(0, 0))
  const [camera, setCamera] = React.useState(null)
  const [hover, setHover] = React.useState(null)
  const [draft, setDraft] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState('')
  const positions = place(machines, draft ? [...draft.positions.values()] : topology.positions)
  const visible = new Set(shown.map(server => server.name))
  const nodes = [...visible].map(name => positions.get(name))
  const pairs = connections(topology.links, visible)
  const focus = !draft && visible.has(hover) ? hover : null
  const neighbors = new Set(pairs.filter(p => p.from === focus || p.to === focus).flatMap(p => [p.from, p.to]))
  const view = camera ?? fit(nodes, size)
  const conflict = draft && !saving && topology.layoutVersion !== draft.version
  const overlap = draft?.dirty && machines.find((name, i) => machines.slice(i + 1).some(other => {
    const a = positions.get(name), b = positions.get(other)
    return Math.abs(a.x - b.x) < width && Math.abs(a.y - b.y) < height
  }))
  const selection = JSON.stringify([...visible].sort())
  React.useLayoutEffect(() => { setCamera(null); setHover(null) }, [selection, topology.layoutVersion])
  React.useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize(point(entry.contentRect.width, entry.contentRect.height)))
    observer.observe(frame.current)
    return () => observer.disconnect()
  }, [])
  function zoom(factor, x = size.x / 2, y = size.y / 2) {
    if (gesture.current) return
    const scale = Math.max(.1, Math.min(2.5, view.scale * factor))
    setCamera({ x: x - (x - view.x) * scale / view.scale, y: y - (y - view.y) * scale / view.scale, scale })
  }
  React.useLayoutEffect(() => {
    const element = frame.current
    const wheel = event => {
      const inner = event.target.closest('.nw-map-slots, .nw-map-owners')
      if (inner && inner.scrollHeight > inner.clientHeight) return
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - rect.left, event.clientY - rect.top)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  })
  function start(event) {
    if (event.button !== 0 || gesture.current || saving) return
    const machine = event.target.closest('[data-machine]')?.dataset.machine
    if (machine && !draft) return
    frame.current.setPointerCapture(event.pointerId)
    gesture.current = { id: event.pointerId, machine, origin: positions.get(machine) ?? view, view, x: event.clientX, y: event.clientY }
  }
  function move(event) {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    const dx = event.clientX - g.x, dy = event.clientY - g.y
    if (!g.machine) return setCamera({ ...g.view, x: g.view.x + dx, y: g.view.y + dy })
    const x = Math.round(g.origin.x + dx / g.view.scale), y = Math.round(g.origin.y + dy / g.view.scale)
    setCamera(g.view)
    positions.set(g.machine, { machine: g.machine, x, y })
    setDraft({ ...draft, positions, dirty: true })
  }
  async function publish() {
    setSaving(true)
    try {
      await save({ action: 'layout', layoutVersion: draft.version, positions: machines.map(name => positions.get(name)) })
      setDraft(null)
      setError('')
    } catch (cause) { setError(cause.message) } finally { setSaving(false) }
  }
  return <section className="nw-map">
    <style>{CSS}</style>
    <div className="nw-env-line">
      <strong>{visible.size} 台 · {pairs.length} 对连接</strong>
      <span className={overlap ? 'nw-env-warning' : 'nw-dim'}>{overlap ? `机器重叠（含隐藏机器）：${overlap}` : draft ? '拖动机器调整团队布局' : '拖动空白处平移 · 滚轮缩放'}</span>
      <Button small className="nw-push" aria-label="缩小" onClick={() => zoom(.8)}>−</Button>
      <span className="nw-dim">{Math.round(view.scale * 100)}%</span>
      <Button small aria-label="放大" onClick={() => zoom(1.25)}>＋</Button>
      <Button small onClick={() => setCamera(null)}>适应画布</Button>
      {draft ? <>
        <Button small disabled={saving} onClick={() => { setDraft(null); setError(''); setCamera(null) }}>取消</Button>
        <Button small tone="primary" busy={saving} disabled={Boolean(overlap) || conflict || !draft.dirty} onClick={publish}>保存布局</Button>
      </> : <Button small disabled={!nodes.length} onClick={() => { setCamera(view); setDraft({ positions, version: topology.layoutVersion }) }}>编辑布局</Button>}
    </div>
    {(conflict || error) && <span className="nw-error-text" role="alert">{conflict ? '团队布局已变化，请取消后按最新布局重新调整。' : error}</span>}
    <div className={`nw-map-frame${draft ? ' editing' : ''}`} ref={frame} onPointerDown={start} onPointerMove={move}
      onLostPointerCapture={event => { if (gesture.current?.id === event.pointerId) gesture.current = null }}>
      <div className="nw-map-world" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}>
        {pairs.map(pair => {
          const { path, x, y, angle } = route(positions.get(pair.from), positions.get(pair.to), nodes)
          const active = service ? service.rows.some(row => pairBelongs(row, pair)) : pair.from === focus || pair.to === focus
          return <div key={pair.key} className={`nw-map-edge${active ? ' active' : service || focus ? ' faded' : ''}`}>
            <svg width="1" height="1" aria-hidden="true"><path d={path} fill="none" stroke="currentColor" strokeWidth={active ? 3 : 2} strokeLinejoin="round" /></svg>
            <div className="nw-map-labels" style={{ left: x, top: y }}>{pair.labels.map(({ text, direction }, i) => <span key={i} title={`${pair.from} ${direction === 1 ? '→' : direction ? '←' : '—'} ${pair.to} · ${text}`}>
              {text}{!!direction && <b style={{ transform: `rotate(${angle + (direction < 0 ? 180 : 0)}deg)` }}>➜</b>}
            </span>)}</div>
          </div>
        })}
        {shown.map(server => {
          const { name } = server, { x, y } = positions.get(name)
          const tone = service ? service.machines.has(name) ? ' active' : ' faded'
            : focus === name ? ' active' : neighbors.has(name) ? ' related' : focus ? ' faded' : ''
          return <div key={name} data-machine={name} className={`nw-map-node${tone}`} style={{ left: x, top: y, width, height }}
            onPointerEnter={() => setHover(name)} onPointerLeave={() => setHover(null)}>
            {renderNode(server, Boolean(draft))}
          </div>
        })}
      </div>
    </div>
    {!topology.links.length && <span className="nw-dim">暂无连线，可让夜班 Router 根据知识库整理服务器连接。</span>}
  </section>
}
