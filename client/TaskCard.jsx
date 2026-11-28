import React from 'react'

import { useSessionActivity } from './api.js'
import { RESULT_LABEL, STEP_LABEL, taskBadge } from './labels.js'
import { Badge, Clamp, Disclosure, Markdown, Time } from './ui.jsx'

const NODE_H = 34
const MIN_W = 64
/** Content wider than this ellipsizes; the full title is in the tooltip. */
const MAX_W = 200
/** Columns may grow up to this when the panel has room to spare. */
const MAX_GROW_W = 280
const GAP_X = 28
const GAP_Y = 8
const LANE = 6

/**
 * Lay steps out left to right. Declared `dependsOn` decides the columns
 * (longest path); a task whose steps declare no dependencies at all is a
 * chain in declaration order, which is how its Worker works through them.
 * Each column is as wide as its widest title, and columns share any spare
 * width so the flow fills the card. Edges between adjacent columns are
 * curves; an edge that skips columns runs in its own lane above the nodes.
 * @param natural - measured title width per step id (0 when unknown).
 * @param available - the width the flow may fill.
 */
function layoutSteps(steps, natural, available) {
  const byId = new Map(steps.map(step => [step.id, step]))
  const declared = steps.some(step => step.dependsOn?.some(id => byId.has(id)))
  const parents = new Map(steps.map((step, index) => [
    step.id,
    declared ? (step.dependsOn ?? []).filter(id => byId.has(id) && id !== step.id) : index > 0 ? [steps[index - 1].id] : [],
  ]))
  const rank = new Map()
  const rankOf = (id, seen = new Set()) => {
    if (rank.has(id)) return rank.get(id)
    if (seen.has(id)) return 0
    seen.add(id)
    const value = parents.get(id).reduce((max, parent) => Math.max(max, rankOf(parent, seen) + 1), 0)
    rank.set(id, value)
    return value
  }
  const columns = []
  for (const step of steps) (columns[rankOf(step.id)] ??= []).push(step.id)

  const widths = columns.map(ids => Math.min(MAX_W, Math.max(MIN_W, ...ids.map(id => natural.get(id) || 92))))
  const used = widths.reduce((sum, width) => sum + width, 0) + GAP_X * (columns.length - 1)
  if (available > used) {
    const extra = (available - used) / columns.length
    widths.forEach((width, index) => { widths[index] = Math.max(width, Math.min(MAX_GROW_W, width + extra)) })
  }
  const left = []
  widths.reduce((x, width, index) => { left[index] = x; return x + width + GAP_X }, 0)

  const edges = steps.flatMap(step => parents.get(step.id).map(from => ({ from, to: step.id })))
  const skips = edges.filter(edge => rank.get(edge.to) - rank.get(edge.from) > 1)
  const top = skips.length > 0 ? skips.length * LANE + 4 : 0
  const box = new Map()
  columns.forEach((ids, column) => ids.forEach((id, row) => {
    box.set(id, { x: left[column], y: top + row * (NODE_H + GAP_Y), width: widths[column] })
  }))
  const paths = edges.map(edge => {
    const a = box.get(edge.from)
    const b = box.get(edge.to)
    const sx = a.x + a.width
    const sy = a.y + NODE_H / 2
    const tx = b.x - 2
    const ty = b.y + NODE_H / 2
    const lane = skips.indexOf(edge)
    if (lane < 0) {
      const bend = (tx - sx) / 2
      return { key: `${edge.from}>${edge.to}`, d: `M${sx},${sy} C${sx + bend},${sy} ${tx - bend},${ty} ${tx},${ty}` }
    }
    const y = 2 + lane * LANE
    return { key: `${edge.from}>${edge.to}`, d: `M${sx},${sy} H${sx + GAP_X / 2} V${y} H${tx - GAP_X / 2 + 2} V${ty} H${tx}` }
  })
  const rows = Math.max(1, ...columns.map(ids => ids.length))
  return {
    box,
    paths,
    width: left.at(-1) + widths.at(-1),
    height: top + rows * NODE_H + (rows - 1) * GAP_Y,
  }
}

/** The width this element's content box offers, kept current as the panel resizes. */
function useAvailableWidth(ref) {
  const [width, setWidth] = React.useState(0)
  React.useLayoutEffect(() => {
    const element = ref.current
    if (!element) return undefined
    const read = () => setWidth(element.clientWidth)
    read()
    if (typeof window.ResizeObserver !== 'function') return undefined
    const observer = new window.ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return width
}

/** Step nodes show only their title; status is the node's colour. */
export function StepFlow({ steps, cancelled = false }) {
  const marker = `nw-arrow-${React.useId().replace(/[^\w-]/g, '')}`
  const scrollRef = React.useRef(null)
  const measureRef = React.useRef(null)
  const available = useAvailableWidth(scrollRef)
  const [natural, setNatural] = React.useState(() => new Map())
  const titles = steps.map(step => step.title).join('\n')

  // Measure each title as a node would draw it, before paint.
  React.useLayoutEffect(() => {
    const nodes = measureRef.current?.children ?? []
    setNatural(new Map([...nodes].map((node, index) => [steps[index]?.id, Math.ceil(node.getBoundingClientRect().width)])))
  }, [titles]) // eslint-disable-line react-hooks/exhaustive-deps

  const layout = React.useMemo(() => layoutSteps(steps, natural, available), [steps, natural, available])
  return (
    <div className="nw-flow-scroll" ref={scrollRef}>
      <div className="nw-flow-measure" ref={measureRef} aria-hidden="true">
        {steps.map(step => <span key={step.id} className="nw-node">{step.title}</span>)}
      </div>
      <div className="nw-flow" style={{ width: layout.width, height: layout.height }}>
        <svg className="nw-flow-edges" width={layout.width} height={layout.height} aria-hidden="true">
          <defs>
            <marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0,0 L8,4 L0,8 z" />
            </marker>
          </defs>
          {layout.paths.map(path => <path key={path.key} d={path.d} markerEnd={`url(#${marker})`} />)}
        </svg>
        {steps.map(step => {
          const status = cancelled && step.status === 'running' ? 'stopped' : step.status ?? 'pending'
          const { x, y, width } = layout.box.get(step.id)
          const label = status === 'stopped' ? '已停止' : STEP_LABEL[status]
          const tip = [`${step.title}（${label}）`, step.detail, step.summary].filter(Boolean).join('\n')
          return (
            <div key={step.id} className={`nw-node nw-node-${status}`} style={{ left: x, top: y, width, height: NODE_H }} title={tip} aria-label={`${step.title}：${label}`}>
              {step.title}
            </div>
          )
        })}
      </div>
    </div>
  )
}


function ResultBox({ task }) {
  const results = task.results ?? []
  const result = results.at(-1)
  const supplementing = task.status === 'running' && result
  let empty = null
  if (!result) {
    empty = task.status === 'pending' ? '尚未开始'
      : task.status === 'running' ? '执行中，完成后结果显示在这里'
        : task.status === 'skipped' ? '本轮跳过'
          : task.status === 'cancelled' ? '已取消，没有结果' : '尚未提交结果'
  }
  return (
    <div className={`nw-resultbox${result ? ` nw-resultbox-${result.kind}` : ''}`}>
      {supplementing ? <p className="nw-hint">Router 已追问，Worker 正在补充。以下是上一版结果：</p> : null}
      {result ? (
        <>
          <div className="nw-result-head">
            <Badge tone={result.kind === 'done' ? 'success' : 'error'}>{RESULT_LABEL[result.kind]}</Badge>
            {results.length > 1 ? <span className="nw-dim">第 {result.version} 版</span> : null}
            <span className="nw-dim nw-push"><Time value={result.at} /></span>
          </div>
          {result.synthetic ? <p className="nw-hint">Worker 没有主动汇报，以下是它结束时的回答。</p> : null}
          <Markdown text={result.summary} />
          {result.details && result.details !== result.summary ? (
            <Disclosure summary="完整结果">
              <div className="nw-scrollbox"><Markdown text={result.details} /></div>
            </Disclosure>
          ) : null}
          {result.artifacts?.length ? (
            <ul className="nw-artifacts">
              {result.artifacts.map((item, index) => <li key={index}><span>{item.label}</span><code>{item.target}</code></li>)}
            </ul>
          ) : null}
          {result.issues?.length ? <ul className="nw-issues">{result.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul> : null}
        </>
      ) : <p className="nw-hint">{empty}</p>}
      {task.review ? (
        <div className="nw-review">
          <span className="nw-dim">{task.status === 'skipped' ? '跳过原因' : 'Router 验收'}：</span>
          <Markdown text={task.review.notes || '已验收'} />
        </div>
      ) : null}
      {task.error && task.status !== 'cancelled' ? <p className="nw-error-text">{task.error}</p> : null}
    </div>
  )
}

function Records({ task }) {
  const older = (task.results ?? []).slice(0, -1)
  const followups = task.followups ?? []
  const progress = task.progress ?? []
  if (older.length + followups.length + progress.length === 0) return null
  return (
    <Disclosure summary="过程记录" className="nw-records">
      {followups.map(item => (
        <div key={item.id} className="nw-log"><span className="nw-dim"><Time value={item.at} /> Router 追问</span><div className="nw-pre">{item.text}</div></div>
      ))}
      {[...older].reverse().map(item => (
        <div key={item.id} className="nw-log">
          <span className="nw-dim"><Time value={item.at} /> 第 {item.version} 版结果 · {RESULT_LABEL[item.kind]}</span>
          <Markdown text={item.summary} />
        </div>
      ))}
      {progress.length ? (
        <ul className="nw-progress-log">
          {[...progress].reverse().map((item, index) => <li key={index}><span className="nw-dim"><Time value={item.at} /></span> {item.summary}</li>)}
        </ul>
      ) : null}
      {task.worker ? <div className="nw-dim nw-mono">Worker {task.worker.name}</div> : null}
    </Disclosure>
  )
}

/** One task: title, the user's original words, the step flow, and its result. */
export function TaskCard({ task, titles, services, parentSessionId }) {
  const plan = task.status === null
  const badge = taskBadge(task)
  const activity = useSessionActivity(services, task.status === 'running' ? task.worker?.sessionId : null)
  const open = task.worker && parentSessionId ? services?.openWorker?.() : null
  return (
    <li className="nw-task" data-status={task.status ?? 'plan'}>
      <div className="nw-task-head">
        <span className={`nw-dot nw-tone-${badge?.tone ?? 'muted'}${task.status === 'running' && activity !== 'idle' ? ' nw-pulse' : ''}`} aria-hidden="true" />
        <span className="nw-task-title">{task.title}</span>
        {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
        {open ? (
          <button
            type="button"
            className="nw-open-worker"
            title={`在右侧栏打开 Worker 会话 ${task.worker.name}`}
            aria-label="在右侧栏打开 Worker 会话"
            onClick={() => {
              try {
                open(parentSessionId, task.worker.sessionId)
              } catch (error) {
                console.warn('[dsh-nightshift] 打开 Worker 会话失败', error)
              }
            }}
          >
            Worker ↗
          </button>
        ) : null}
      </div>
      {task.dependsOn.length ? <div className="nw-dim nw-task-deps">在「{task.dependsOn.map(id => titles.get(id) ?? id).join('」「')}」之后</div> : null}
      <div className="nw-prompt">
        <span className="nw-prompt-label">原始 prompt：</span>
        <Clamp text={`“${task.originalPrompt}”`} lines={3} />
      </div>
      {task.steps.length ? <StepFlow steps={task.steps} cancelled={task.status === 'cancelled'} /> : null}
      {plan ? null : (
        <>
          <span className="nw-label">结果</span>
          <ResultBox task={task} />
          <Records task={task} />
        </>
      )}
    </li>
  )
}

export function TaskList({ tasks, services, parentSessionId }) {
  const titles = new Map(tasks.map(task => [task.id, task.title]))
  return (
    <ul className="nw-tasks">
      {tasks.map(task => <TaskCard key={task.id} task={task} titles={titles} services={services} parentSessionId={parentSessionId} />)}
    </ul>
  )
}
