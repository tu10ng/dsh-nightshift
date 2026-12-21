import React from 'react'

import { inScope, listedRows, scopeEntry } from '../lib/scope.js'
import { evidenceRevision, isTableGoal } from '../lib/table-goal.js'
import { useSessionActivity } from './api.js'
import { GOAL_LABEL, RESULT_LABEL, STEP_LABEL, goalTone, taskBadge } from './labels.js'
import { EditableReport, HistoricalRun, useEdit, resultEdit, revisionEdit } from './LedgerEditor.jsx'
import { TableGrid, runLines } from './TableGoal.jsx'
import { Badge, Clamp, Disclosure, Markdown, Time, plainLine, previewLine } from './ui.jsx'

/** A node holds its title and, under it, its run time against the expected time. */
const NODE_H = 44
const MIN_W = 64
/** Content wider than this ellipsizes; the full title is in the tooltip. */
const MAX_W = 200
/** Columns may grow up to this when the panel has room to spare. */
const MAX_GROW_W = 280
const GAP_X = 28
const GAP_Y = 8
const LANE = 6
/** Space between wrapped rows; the edge back to the next row runs through it. */
const ROW_GAP = 22
/** Side margins of a wrapped flow, where edges leave a row and enter the next. */
const GUTTER = 18
/** How far past its node an edge to the next row turns down. */
const EXIT = 9
/** The x of the vertical run down the left margin. */
const ENTRY = 5
const RADIUS = 5

/** An orthogonal polyline with rounded corners. */
function roundedPath(input) {
  const points = input.filter((point, index) => {
    const prev = input[index - 1]
    const next = input[index + 1]
    if (prev && point[0] === prev[0] && point[1] === prev[1]) return false
    return !(prev && next && ((prev[0] === point[0] && point[0] === next[0]) || (prev[1] === point[1] && point[1] === next[1])))
  })
  let d = `M${points[0][0]},${points[0][1]}`
  for (let index = 1; index < points.length - 1; index += 1) {
    const [px, py] = points[index - 1]
    const [x, y] = points[index]
    const [nx, ny] = points[index + 1]
    const r = Math.min(RADIUS, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2)
    d += ` L${x - Math.sign(x - px) * r},${y - Math.sign(y - py) * r} Q${x},${y} ${x + Math.sign(nx - x) * r},${y + Math.sign(ny - y) * r}`
  }
  const [lx, ly] = points.at(-1)
  return `${d} L${lx},${ly}`
}

/**
 * Lay steps out left to right. Declared `dependsOn` decides the columns
 * (longest path); a task whose steps declare no dependencies at all is a
 * chain in declaration order, which is how its Worker works through them.
 * When the columns fit on one line each is as wide as its widest title and
 * they share any spare width. When they don't, they wrap into an even grid
 * and the edge into the next row runs back along the gap between rows. Edges
 * between adjacent columns are curves; an edge that skips columns runs in its
 * own lane above its row.
 * @param natural - measured title width per step id (0 when unknown).
 * @param available - the width the flow may fill (0 when unknown: one row).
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

  const wanted = columns.map(ids => Math.min(MAX_W, Math.max(MIN_W, ...ids.map(id => natural.get(id) || 92))))
  const total = wanted.reduce((sum, width) => sum + width, 0) + GAP_X * (columns.length - 1)
  const wrap = available > 0 && total > available
  const pad = wrap ? GUTTER : 0
  let perRow = columns.length
  let widths
  if (wrap) {
    // An even grid sized for typical titles; the few longer ones ellipsize.
    const inner = Math.max(MIN_W, available - 2 * GUTTER)
    const typical = [...wanted].sort((x, y) => x - y)[Math.floor((wanted.length - 1) * 0.75)]
    perRow = Math.max(1, Math.min(columns.length, Math.floor((inner + GAP_X) / (typical + GAP_X))))
    const cell = Math.floor(Math.min(MAX_GROW_W, (inner - GAP_X * (perRow - 1)) / perRow))
    widths = wanted.map(() => cell)
  } else {
    const spare = available > total ? (available - total) / columns.length : 0
    widths = wanted.map(width => Math.min(MAX_GROW_W, width + spare))
  }
  const rows = []
  const rowOf = []
  columns.forEach((_, c) => {
    if (c % perRow === 0) rows.push([])
    rows.at(-1).push(c)
    rowOf[c] = rows.length - 1
  })
  const left = []
  for (const row of rows) row.reduce((x, c) => { left[c] = x; return x + widths[c] + GAP_X }, pad)

  const column = id => rank.get(id)
  const edges = steps.flatMap(step => parents.get(step.id).map(from => ({ from, to: step.id })))
  const lanes = rows.map(() => [])
  for (const edge of edges) {
    const row = rowOf[column(edge.from)]
    if (row === rowOf[column(edge.to)] && column(edge.to) - column(edge.from) > 1) lanes[row].push(edge)
  }
  const bandTop = []
  const nodeTop = []
  const bandBottom = []
  rows.reduce((y, row, index) => {
    bandTop[index] = y
    nodeTop[index] = y + (lanes[index].length > 0 ? lanes[index].length * LANE + 4 : 0)
    const count = Math.max(...row.map(c => columns[c].length))
    bandBottom[index] = nodeTop[index] + count * NODE_H + (count - 1) * GAP_Y
    return bandBottom[index] + ROW_GAP
  }, 0)

  const box = new Map()
  columns.forEach((ids, c) => ids.forEach((id, index) => {
    box.set(id, { x: left[c], y: nodeTop[rowOf[c]] + index * (NODE_H + GAP_Y), width: widths[c] })
  }))
  const paths = edges.map(edge => {
    const key = `${edge.from}>${edge.to}`
    const a = box.get(edge.from)
    const b = box.get(edge.to)
    const sx = a.x + a.width
    const sy = a.y + NODE_H / 2
    const tx = b.x - 2
    const ty = b.y + NODE_H / 2
    const from = rowOf[column(edge.from)]
    const to = rowOf[column(edge.to)]
    if (from === to) {
      const lane = lanes[from].indexOf(edge)
      if (lane < 0) {
        const bend = (tx - sx) / 2
        return { key, d: `M${sx},${sy} C${sx + bend},${sy} ${tx - bend},${ty} ${tx},${ty}` }
      }
      const y = bandTop[from] + 2 + lane * LANE
      return { key, d: roundedPath([[sx, sy], [sx + GAP_X / 2, sy], [sx + GAP_X / 2, y], [tx - GAP_X / 2 + 2, y], [tx - GAP_X / 2 + 2, ty], [tx, ty]]) }
    }
    // Down past the source's row, back along the gap, into the target from its left.
    const ex = sx + EXIT
    const below = bandBottom[from] + ROW_GAP / 2
    const above = bandTop[to] - ROW_GAP / 2
    const vx = b.x === pad ? ENTRY : b.x - GAP_X / 2
    const route = to === from + 1
      ? [[sx, sy], [ex, sy], [ex, below], [vx, below], [vx, ty], [tx, ty]]
      : [[sx, sy], [ex, sy], [ex, below], [ENTRY, below], [ENTRY, above], [vx, above], [vx, ty], [tx, ty]]
    return { key, d: roundedPath(route) }
  })
  return {
    box,
    paths,
    width: Math.max(...rows.map(row => left[row.at(-1)] + widths[row.at(-1)])) + pad,
    height: bandBottom.at(-1),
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

/** The current time, ticking every second while `active`. */
function useNow(active) {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** A duration with its units, for the card and its step nodes: "24s", "3min24s", "15min", "2h30min". */
function short(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}min${seconds % 60 ? `${seconds % 60}s` : ''}`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${minutes % 60 ? `${minutes % 60}min` : ''}`
}

/** Step nodes show only their title; status is the node's colour, amber once past its time limit. */
export function StepFlow({ steps, cancelled = false, now = Date.now(), previous = null }) {
  const marker = `nw-arrow-${React.useId().replace(/[^\w-]/g, '')}`
  const scrollRef = React.useRef(null)
  const measureRef = React.useRef(null)
  const available = useAvailableWidth(scrollRef)
  const [natural, setNatural] = React.useState(() => new Map())
  const titles = steps.map(step => `${step.title}\t${step.limitMinutes ?? ''}`).join('\n')

  // Measure each node as it would draw, before paint: its title over the widest its clock line gets.
  React.useLayoutEffect(() => {
    const nodes = measureRef.current?.children ?? []
    setNatural(new Map([...nodes].map((node, index) => [steps[index]?.id, Math.ceil(node.getBoundingClientRect().width)])))
  }, [titles]) // eslint-disable-line react-hooks/exhaustive-deps

  const layout = React.useMemo(() => layoutSteps(steps, natural, available), [steps, natural, available])
  return (
    <div className="nw-flow-scroll" ref={scrollRef}>
      <div className="nw-flow-measure" ref={measureRef} aria-hidden="true">
        {steps.map(step => (
          <span key={step.id} className="nw-node">
            <span className="nw-node-title">{step.title}</span>
            <span className="nw-node-clock">{`88min88s${step.limitMinutes ? ` / ${short(step.limitMinutes * 60_000)}` : ''}`}</span>
          </span>
        ))}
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
          const late = status === 'running' && step.deadline != null && now > step.deadline
          const label = status === 'stopped' ? '已停止' : late ? '进行中，已超时限' : STEP_LABEL[status]
          const timing = [
            step.limitMinutes ? `时限 ${short(step.limitMinutes * 60_000)}${step.limitBasis ? `（${step.limitBasis}）` : ''}` : '',
            step.startedAt ? `用时 ${short((step.endedAt ?? (status === 'running' ? now : step.at ?? now)) - step.startedAt)}` : '',
          ].filter(Boolean).join(' · ')
          const used = step.startedAt ? (step.endedAt ?? (status === 'running' ? now : step.at ?? now)) - step.startedAt : null
          const limit = step.limitMinutes ? short(step.limitMinutes * 60_000) : ''
          const clock = used != null
            ? `${short(used)}${limit ? ` / ${limit}` : ''}`
            : limit ? (status === 'pending' ? `预计 ${limit}` : `未计时 / ${limit}`) : ''
          const before = previous?.steps.find(item => item.id === step.id)
          const tip = [`${step.title}（${label}）`, timing, before ? `上一次：${pastLabel(before, false)}` : '', step.detail, step.summary].filter(Boolean).join('\n')
          return (
            <div key={step.id} className={`nw-node nw-node-${status}${late ? ' nw-node-late' : ''}`} style={{ left: x, top: y, width, height: NODE_H }} title={tip} aria-label={`${step.title}：${label}`}>
              <span className="nw-node-title">{step.title}</span>
              {clock ? <span className="nw-node-clock">{clock}</span> : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}


/**
 * The task's job as the plan saw it, and the goals this execution tests (its
 * scope: all of them, or some, a table goal's rows counted), each with its
 * verdict once reported; below, what this execution was given for the
 * inputs its job asks (which machines and so on), set apart to be seen at once.
 */
function JobLine({ job, inputs = {}, results = {}, scope = null }) {
  const given = Object.entries(inputs ?? {})
  const goals = job.goals ?? []
  const outside = goals.filter(goal => !inScope(scope, goal.name))
  return (
    <>
      <div className="nw-goalline">
        <span className="nw-prompt-label">作业：</span>
        {/* A job is called by its conditions; a record from before has a name of its own. */}
        {job.name !== (job.conditions ?? []).map(item => item.value).join(' · ') ? <strong title={`定义 v${job.version}`}>{job.name}</strong> : null}
        {(job.conditions ?? []).map(item => <span key={item.name} className="nw-cond" title={`定义 v${job.version}`}><span className="nw-dim">{item.name}</span> {item.value}</span>)}
        {goals.filter(goal => inScope(scope, goal.name)).map(goal => {
          const result = results?.[goal.name]
          const rows = scope && isTableGoal(goal) ? scopeEntry(scope, goal.name).rows : null
          return (
            <span key={goal.name} className="nw-goalchip" title={[result ? `${GOAL_LABEL[result.status]} · ${result.value}` : '还没有结果', rows ? `这次只测：${rows.join('、')}` : ''].filter(Boolean).join('\n')}>
              <i className={`nw-gdot nw-tone-${result ? goalTone(result.status) : 'muted'}`} />{goal.name}
              {rows ? <span className="nw-dim">{listedRows(goal).length ? `${rows.length}/${listedRows(goal).length} 行` : `${rows.length} 行`}</span> : null}
            </span>
          )
        })}
        {outside.length ? <span className="nw-dim" title={`这次不测：${outside.map(goal => goal.name).join('、')}（沿用以前的结果）`}>另 {outside.length} 个目标这次不测</span> : null}
      </div>
      {given.length ? (
        <div className="nw-goalline">
          <span className="nw-prompt-label">本次输入：</span>
          {given.map(([name, value]) => {
            const asked = job.inputs?.find(item => item.name === name)
            return (
              <span key={name} className="nw-inputchip" title={asked ? `条件 ${name} = ${asked.condition}\n填法：${asked.input}` : name}>
                <span className="nw-dim">{name}</span> <strong>{value}</strong>
              </span>
            )
          })}
        </div>
      ) : null}
    </>
  )
}

/** The folded result line's goal verdicts, one dot each. */
function GoalDots({ results = {} }) {
  const entries = Object.entries(results ?? {})
  if (entries.length === 0) return null
  return (
    <span className="nw-goaldots">
      {entries.map(([name, result]) => <i key={name} className={`nw-gdot nw-tone-${goalTone(result.status)}`} title={`${name}：${result.value}`} />)}
    </span>
  )
}

/**
 * What the task reported for each goal, and the code it ran. A table goal is
 * its grid: the cases this run tested against their latest earlier results,
 * the others carried over from `earlier`.
 */
function GoalTable({ task, results = {}, revision = null, goals = [], earlier = null }) {
  const detail = React.useContext(HistoricalRun)
  const bind = useEdit()
  const source = detail && task.status === 'accepted' && task.job ? {
    run: { runId: detail.id, endedAt: detail.endedAt, editBase: detail.editBase },
    task: { id: task.id, title: task.title, goals: results, revision, status: task.status },
  } : null
  const entries = Object.entries(results ?? {})
  if (entries.length === 0 && !revision) return null
  return (
    <div className="nw-goaltable">
      {entries.map(([name, result]) => {
        const goal = goals.find(item => item.name === name)
        const measured = evidenceRevision(result, revision)
        if (result.rows && isTableGoal(goal)) {
          return (
            <div key={name} className="nw-goalgrid">
              <span className="nw-goalname"><i className={`nw-gdot nw-tone-${goalTone(result.status)}`} />{name}</span>
              <TableGrid goal={goal} lines={runLines(goal, result, earlier?.[name], measured)} showRevision editMetric={(line, metric) => bind(source && !line.stale && (() => resultEdit(source, name, line, metric)))} />
              {result.note ? <span className="nw-goalnote" title={result.note}>{plainLine(result.note)}</span> : null}
            </div>
          )
        }
        return (
          <div key={name} className="nw-goalrow" {...bind(source && !result.rows && (() => resultEdit(source, name)))}>
            <span className="nw-goalname"><i className={`nw-gdot nw-tone-${goalTone(result.status)}`} />{name}</span>
            <span className="nw-goalvalue">{result.value} <span className="nw-dim nw-mono" title={measured?.commit}>{measured?.commit ? `${measured.branch ? `${measured.branch}@` : ''}${measured.commit.slice(0, 10)}` : '版本未知'}</span></span>
            {result.note ? <span className="nw-goalnote" title={result.note}>{plainLine(result.note)}</span> : null}
          </div>
        )
      })}
      {entries.length === 0 && revision?.commit ? <div className="nw-dim nw-mono" {...bind(source && (() => ({ ...revisionEdit({ ...source.run, tasks: [source.task] }), base: detail.editBase })))}>代码 {revision.branch ? `${revision.branch}@` : ''}{revision.commit.slice(0, 10)}</div> : null}
    </div>
  )
}

/** Folded, the box keeps one line: the verdict and the result's first line; clicking it unfolds. */
function ResultBox({ task, folded = false, onUnfold, earlier = null }) {
  const results = task.results ?? []
  const result = results.at(-1)
  // A skipped task may keep a report (an early finish's wrap-up): it reads as skipped, never as done.
  const skipped = task.status === 'skipped'
  const supplementing = task.status === 'running' && result
  const displayedGoals = supplementing ? result.goals ?? {} : task.goalResults
  const displayedRevision = supplementing ? result.revision : task.revision
  const kind = skipped ? 'skipped' : result?.kind
  const badge = result ? <Badge tone={skipped ? 'muted' : result.kind === 'done' ? 'success' : 'error'}>{skipped ? '跳过' : RESULT_LABEL[result.kind]}</Badge> : null
  if (folded && result) {
    return (
      <button type="button" className={`nw-resultbox nw-resultbox-folded nw-resultbox-${kind}`} title="展开结果" onClick={onUnfold}>
        <span className="nw-result-head">
          {badge}
          <GoalDots results={displayedGoals} />
          <span className="nw-result-preview">{supplementing ? '上一版：' : ''}{previewLine(result.summary)}</span>
          <span className="nw-dim"><Time value={result.at} /></span>
        </span>
      </button>
    )
  }
  let empty = null
  if (!result) {
    empty = task.status === 'pending' ? '尚未开始'
      : task.status === 'running' ? '执行中，完成后结果显示在这里'
        : task.status === 'skipped' ? '本轮跳过'
          : task.status === 'cancelled' ? '已取消，没有结果' : '尚未提交结果'
  }
  return (
    <div className={`nw-resultbox${result ? ` nw-resultbox-${kind}` : ''}`}>
      {supplementing ? <p className="nw-hint">任务已恢复执行，以下是上一版结果：</p> : null}
      {result ? (
        <>
          <div className="nw-result-head">
            {badge}
            {results.length > 1 ? <span className="nw-dim">第 {result.version} 版</span> : null}
            <span className="nw-dim nw-push"><Time value={result.at} /></span>
          </div>
          {result.synthetic ? <p className="nw-hint">Worker 没有主动汇报，以下是它结束时的回答。</p> : null}
          <GoalTable task={task} results={displayedGoals} revision={displayedRevision} goals={task.job?.goals ?? []} earlier={earlier} />
          <EditableReport task={task} field="summary" label="任务摘要" value={result.summary}><Markdown text={result.summary} /></EditableReport>
          {result.details && result.details !== result.summary ? (
            <Disclosure summary="完整结果">
              <div className="nw-scrollbox"><EditableReport task={task} field="report" label="任务报告" value={result.details}><Markdown text={result.details} /></EditableReport></div>
            </Disclosure>
          ) : <EditableReport task={task} field="report" label="任务报告" value={result.details} />}
          {result.artifacts?.length ? (
            <ul className="nw-artifacts">
              {result.artifacts.map((item, index) => <li key={index}><span>{item.label}</span><code>{item.target}</code></li>)}
            </ul>
          ) : null}
          {result.issues?.length ? <ul className="nw-issues">{result.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul> : null}
          {result.lessons?.length ? (
            <div className="nw-lessons">
              <span className="nw-dim">经验</span>
              <ul>{result.lessons.map((lesson, index) => <li key={index}>{lesson}</li>)}</ul>
            </div>
          ) : null}
        </>
      ) : <p className="nw-hint">{empty}</p>}
      {task.review ? (
        <div className="nw-review">
          <span className="nw-dim">{task.status === 'skipped' ? '跳过原因' : 'Router 验收'}：</span>
          <Markdown text={task.review.notes || '已验收'} />
        </div>
      ) : null}
    </div>
  )
}

function Records({ task }) {
  const older = (task.results ?? []).slice(0, -1)
  const events = [
    ...(task.events ?? []),
    ...(task.followups ?? []).map(item => ({ ...item, label: 'Router 追问' })),
  ].sort((a, b) => b.at - a.at)
  const progress = task.progress ?? []
  if (older.length + events.length + progress.length + (task.extensions?.length ?? 0) === 0) return null
  return (
    <Disclosure summary="过程记录" className="nw-records">
      {events.map((item, index) => (
        <div key={item.id ?? `event-${index}`} className="nw-log">
          <span className="nw-dim"><Time value={item.at} /> {item.label}</span>
          {item.text ? <div className="nw-pre">{item.text}</div> : null}
        </div>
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
      {(task.extensions ?? []).map((item, index) => (
        <div key={`x${index}`} className="nw-log">
          <span className="nw-dim"><Time value={item.at} /> Router 延长时限</span>
          <div>{item.stepId ? `「${task.steps.find(step => step.id === item.stepId)?.title ?? item.stepId}」` : '整个任务'}再给 {short(item.minutes * 60_000)}{item.reason ? `：${item.reason}` : ''}</div>
        </div>
      ))}
      {task.worker ? <div className="nw-dim nw-mono">Worker {task.worker.name}</div> : null}
    </Disclosure>
  )
}

/** One task: title, the user's original words, the step flow, and its result. */
/** The plan's expectation for a task: its own limit, else its steps' limits added up. */
function expectedMinutes(task) {
  if (task.limitMinutes) return task.limitMinutes
  const sum = task.steps.reduce((total, step) => total + (step.limitMinutes ?? 0), 0)
  return sum > 0 ? Math.round(sum * 10) / 10 : null
}

/** Elapsed time starts at first dispatch. A renewed deadline does not reset that clock. */
function Timing({ task, now, late }) {
  const expected = expectedMinutes(task)
  const plan = expected ? `预计 ${short(expected * 60_000)} 内` : ''
  const latest = task.results?.at(-1)
  let text = ''
  if (task.status === 'running' && task.startedAt) {
    const limit = task.deadline == null ? plan : late ? `已超时 ${short(now - task.deadline)}` : `距时限 ${short(task.deadline - now)}`
    text = `已运行 ${short(now - task.startedAt)}${limit ? ` · ${limit}` : ''}`
  } else if (latest && task.startedAt && latest.at >= task.startedAt) {
    text = `用时 ${short(latest.at - task.startedAt)}${plan ? `（${plan}）` : ''}`
  } else if ((task.status === 'cancelled' || task.status === 'skipped') && task.startedAt) {
    text = `运行 ${short((task.updatedAt ?? now) - task.startedAt)} 后${task.status === 'cancelled' ? '取消' : '跳过'}${plan ? `（${plan}）` : ''}`
  } else if (task.status === null || task.status === 'pending') {
    text = plan
  }
  if (!text) return null
  return <div className={`nw-dim nw-task-timing${late ? ' nw-late' : ''}`}>{text}</div>
}

/** A task or step in the comparison run, in words: what came of it and how long it took. */
function pastLabel(item, isTask) {
  const status = isTask
    ? { skipped: '跳过', cancelled: '取消' }[item.status] ?? (item.outcome ? RESULT_LABEL[item.outcome] : '未做')
    : { done: '完成', failed: '失败', blocked: '阻塞', skipped: '跳过', running: '中断', pending: '未做' }[item.status] ?? item.status
  return item.ms != null ? `${status} · ${short(item.ms)}` : status
}

/** A task appended or changed while the plan was running, when and why. */
function changeMark(task) {
  if (!task.amendment) return null
  return { label: task.amendment.kind === 'added' ? '执行中追加' : '执行中修改', reason: task.amendment.reason, at: task.amendment.at }
}

function CopySource({ source }) {
  const [status, setStatus] = React.useState('')
  React.useEffect(() => {
    if (status !== 'copied') return
    const timer = setTimeout(() => setStatus(''), 1800)
    return () => clearTimeout(timer)
  }, [status])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(source)
      setStatus('copied')
    } catch {
      setStatus('manual')
    }
  }
  return status === 'manual'
    ? <input aria-label="请手动复制任务来源" className="nw-input" readOnly autoFocus value={source} onFocus={event => event.target.select()} onBlur={() => setStatus('')} />
    : <button type="button" className="nw-open-worker" title={`复制到知识库编辑器的来源栏：${source}`} onClick={copy}>{status === 'copied' ? '已复制' : '复制来源'}</button>
}

export function TaskCard({ task, titles, services, parentSessionId, baseline = null, earlier = null, source, targeted }) {
  const mark = changeMark(task)
  const previous = baseline?.task ?? null
  const plan = task.status === null
  const badge = taskBadge(task)
  const activity = useSessionActivity(services, task.status === 'running' ? task.worker?.sessionId : null)
  const open = task.worker && parentSessionId ? services?.openWorker?.() : null
  const running = task.status === 'running'
  const now = useNow(running)
  const late = running && task.deadline != null && now > task.deadline
  const [folded, setFolded] = React.useState(!targeted)
  const card = React.useRef(null)
  React.useEffect(() => {
    if (!targeted) return
    setFolded(false)
    card.current?.scrollIntoView({ block: 'start' })
  }, [targeted])
  const foldable = (task.results?.length ?? 0) > 0
  return (
    <li ref={card} className="nw-task" data-status={task.status ?? 'plan'} style={targeted ? { borderColor: 'var(--nw-brand)', scrollMarginTop: 12 } : undefined}>
      <div className="nw-task-head">
        <span className={`nw-dot nw-tone-${badge?.tone ?? 'muted'}${task.status === 'running' && activity !== 'idle' ? ' nw-pulse' : ''}`} aria-hidden="true" />
        <span className="nw-task-title">{task.title}</span>
        {mark ? <Badge tone="warn">{mark.label}</Badge> : null}
        {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
        {source && <CopySource source={source} />}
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
      <Timing task={task} now={now} late={late} />
      {task.error && task.status !== 'cancelled' ? <p className="nw-error-text">{task.error}</p> : null}
      {mark?.reason ? <div className="nw-dim nw-task-deps"><Time value={mark.at} /> {mark.label}：{mark.reason}</div> : null}
      {previous ? (
        <div className="nw-dim nw-task-deps" title={`对照：${baseline.ordinal ? `作业第 ${baseline.ordinal} 次执行` : '同一计划上一次完成的执行'}`}>
          上一次：{pastLabel(previous, true)}（<Time value={baseline.endedAt} />）
        </div>
      ) : null}
      {task.dependsOn.length ? <div className="nw-dim nw-task-deps" title="这些任务成功后才执行；它们失败时这一项跳过">依赖「{task.dependsOn.map(id => titles.get(id) ?? id).join('」「')}」</div> : null}
      {task.job ? <JobLine job={task.job} inputs={task.inputs} results={task.goalResults} scope={task.scope ?? null} /> : null}
      {task.originalPrompt ? (
        <div className="nw-prompt">
          <span className="nw-prompt-label">原始 prompt：</span>
          <Clamp text={`“${task.originalPrompt}”`} lines={3} />
        </div>
      ) : null}
      {task.steps.length ? <StepFlow steps={task.steps} cancelled={task.status === 'cancelled'} now={now} previous={previous} /> : null}
      {plan ? null : (
        <>
          {foldable ? (
            <button type="button" className="nw-label nw-fold" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
              <span aria-hidden="true">{folded ? '▸' : '▾'}</span> 结果
            </button>
          ) : <span className="nw-label">结果</span>}
          <ResultBox task={task} folded={foldable && folded} onUnfold={() => setFolded(false)} earlier={earlier} />
          {foldable && folded ? null : <Records task={task} />}
        </>
      )}
    </li>
  )
}

export function TaskList({ tasks, services, parentSessionId, baselines = null, earlier = null, runId, targetTaskId }) {
  const titles = new Map(tasks.map(task => [task.id, task.title]))
  return (
    <ul className="nw-tasks">
      {tasks.map(task => <TaskCard key={task.id} task={task} source={runId && `${runId}/${task.id}`} targeted={targetTaskId === task.id} titles={titles} services={services} parentSessionId={parentSessionId} baseline={baselines?.[task.id] ?? null} earlier={earlier?.[task.id] ?? null} />)}
    </ul>
  )
}
