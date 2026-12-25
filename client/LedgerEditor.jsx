import React from 'react'

import { evidenceRevision, tableCases, tableKeys } from '../lib/table-goal.js'
import { request } from './api.js'
import { GOAL_LABEL } from './labels.js'
import { Button, ConfirmButton, Markdown, Time } from './ui.jsx'
import CSS from './ledger-editor.css'

const Editor = React.createContext(null)
export const HistoricalRun = React.createContext(null)
const post = body => request('/edit', { method: 'POST', body })
const json = value => JSON.stringify(value, null, 2)
const date = at => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : ''
const text = (key, label, value, options) => ({ key, label, value: String(value ?? ''), ...options })
const multiline = (key, label, value, options) => text(key, label, value, { type: 'multiline', ...options })
const structured = (key, label, value) => multiline(key, `${label} · JSON`, json(value), { type: 'json' })
const markdown = (key, label, value, maxLength) => multiline(key, label, value, { type: 'markdown', maxLength })
const valuesOf = fields => Object.fromEntries(fields.map(field => [field.key, field.value]))

// Legacy grouped executions keep the last task supplying this goal, like executionsOf.
export function sourceOf(job, name, evidence) {
  if (!evidence?.executionId) return null
  const run = job.runs.find(item => item.executionId === evidence.executionId)
  const task = run?.tasks.findLast(item => Object.hasOwn(item.goals ?? {}, name))
  return task?.status === 'accepted' ? { run, task } : null
}

function sourceLabel({ run, task }) {
  return [run.ordinal && `第 ${run.ordinal} 次执行`, date(run.endedAt), task.title, `${run.runId}/${task.id}`].filter(Boolean).join(' · ')
}

function codeFields(code) {
  const time = value => value == null ? '' : new Date(value).toJSON() ?? ''
  return [
    text('branch', '分支', code?.branch), text('commit', '提交', code?.commit), text('committedAt', '提交时间（ISO，可选）', time(code?.committedAt)),
    text('ascendBranch', 'vLLM-Ascend 分支（可选）', code?.ascend?.branch),
    text('ascendCommit', 'vLLM-Ascend 提交（可选）', code?.ascend?.commit),
    text('ascendCommittedAt', 'vLLM-Ascend 提交时间（ISO，可选）', time(code?.ascend?.committedAt)),
  ]
}

function revisionInput(fields, values) {
  if (fields.every(({ key, value }) => values[key] === value)) return {}
  const { branch, commit, committedAt, ascendBranch, ascendCommit, ascendCommittedAt } = values
  if (!commit.trim() && !ascendCommit.trim()) return {}
  const revision = { branch, commit, committedAt }
  if (ascendCommit.trim()) revision.ascend = { branch: ascendBranch, commit: ascendCommit, committedAt: ascendCommittedAt }
  return { revision }
}

export function revisionEdit(run) {
  if (run?.tasks.length !== 1 || run.tasks[0].status !== 'accepted') return null
  const [task] = run.tasks
  const fields = codeFields(task.revision)
  return {
    title: '整项任务的代码版本', subtitle: `${sourceLabel({ run, task })} · 如有多个版本，请分别编辑目标或指标行。`,
    action: 'editResults', fields, input: values => ({ runId: run.runId, taskId: task.id, ...revisionInput(fields, values) }),
  }
}

export function resultEdit(source, name, line, metric) {
  if (!source) return null
  const { task, run } = source
  const goal = task.goals[name]
  const item = line ? goal?.rows?.[line.id] : goal
  if (!item || item.rows) return null
  const revision = evidenceRevision(item, evidenceRevision(goal, task.revision))
  const code = codeFields(revision)
  const fields = [
    ...(line ? [text('metric', metric.name + (metric.unit ? ` · ${metric.unit}` : ''), item.values?.[metric.name], { type: 'number' })]
      : [text('value', '显示结果（含单位）', item.value), text('number', '趋势数值（单独填写）', item.number, { type: 'number' })]),
    text('status', '结论', item.status, { choices: GOAL_LABEL }),
    multiline('note', line ? '行备注' : '备注', item.note, { maxLength: line ? 2000 : 8000 }),
    ...(line ? [multiline('tableNote', '该次执行的整表备注', goal.note, { maxLength: 8000, advanced: true })] : []),
    ...code.map(field => ({ ...field, advanced: true })),
  ]
  return {
    title: line ? `${name} · ${line.id}` : name, subtitle: [sourceLabel(source), revision?.branch, revision?.commit].filter(Boolean).join(' · '),
    action: 'editResults', fields, base: run.editBase, compact: true,
    input(values) {
      const { status, note } = values
      const change = { name }
      if (line) {
        const metrics = { ...item.values }
        if (values.metric !== fields[0].value) metrics[metric.name] = values.metric === '' ? null : Number(values.metric)
        change.rows = [{ key: item.key ?? line.key, status, note, values: status === 'untested' ? {} : metrics }]
        if (values.tableNote !== (goal.note ?? '')) change.note = values.tableNote
      } else {
        Object.assign(change, { status, note, value: values.value, number: values.number === '' ? null : Number(values.number) })
      }
      return { runId: run.runId, taskId: task.id, goals: [change], ...revisionInput(code, values) }
    },
  }
}

export function conditionEdit(job, name, choices, blank = '') {
  if (!name || job.archivedAt) return null
  const current = job.conditions.find(item => item.name === name)
  return {
    title: `作业条件 · ${name}`, subtitle: `${job.name} · 只改定义，不改历史${blank ? `；留空使用默认值「${blank}」` : '；留空移除此条件'}`,
    action: 'saveJob', compact: true, fields: [text('value', name, current?.value ?? blank, { suggestions: choices })],
    input: ({ value }) => {
      const next = value.trim()
      const conditions = job.conditions.flatMap(item => item.name !== name ? [item] : !next || next === blank ? [] : [{ name, value: next }])
      if (!current && next && next !== blank) conditions.push({ name, value: next })
      return { job: job.id, conditions }
    },
  }
}

export function jobDocument(job) {
  return !job.archivedAt && { title: '作业文档', subtitle: job.name, action: 'saveJob', fields: [markdown('doc', 'Markdown', job.doc, 50000)], input: ({ doc }) => ({ job: job.id, doc }) }
}

export function caseEdit(job, goal) {
  if (job.archivedAt || job.old?.goals?.some(item => item.name === goal.name)) return null
  return {
    title: `${goal.name} · 测试参数`, subtitle: `${job.name} · 仅更改该作业定义。清空全部行后按实测记录。`, action: 'saveJob',
    fields: [{ key: 'rows', type: 'rows', label: '测试参数', columns: tableKeys(goal), value: tableCases(goal) }],
    input: ({ rows }) => ({ job: job.id, cases: { [goal.name]: rows } }),
  }
}

export function definitionEdit(item, feature = false) {
  if (!item) return null
  const fields = [multiline('note', feature ? '特性说明' : '判定标准', item.note)]
  if (feature) {
    fields.push(multiline('input', '每次执行的输入要求（留空取消）', item.input), text('blank', '默认值', item.blank),
      text('in_group', '组内对比', !!item.inGroup, { choices: { true: '开启', false: '关闭' } }),
      multiline('value_order', '取值顺序（每行一个，留空恢复自然排序）', item.order?.join('\n')))
  } else fields.push(markdown('doc', '怎么测 · Markdown', item.doc))
  const rules = [structured('when', '适用条件', item.when ?? [])]
  if (feature) rules.push(structured('value_when', '各取值的适用条件', item.valueWhen ?? []))
  else if (item.kind === 'table') {
    rules.push(text('open', '接受未预设的行', !!item.open, { choices: { true: '是', false: '否' } }),
      structured('keys', '键列', tableKeys(item)), structured('metrics', '指标列', item.metrics), structured('degradation', '劣化对比', item.degradation ?? {}))
  }
  return {
    title: `${feature ? '特性' : '团队目标'} · ${item.name}`, subtitle: '团队共用 · 会影响所有适用作业，不改写已执行的结果。', action: feature ? 'saveFeature' : 'saveGoal',
    fields: [...fields, ...rules.map(field => ({ ...field, advanced: true }))],
    input(values) {
      const input = { name: item.name }
      for (const field of [...fields, ...rules]) {
        const value = values[field.key]
        if (value === field.value) continue
        if (field.type === 'json') {
          try { input[field.key] = JSON.parse(value) } catch { throw new Error(`${field.label} 格式有误`) }
        } else if (field.choices) input[field.key] = value === 'true'
        else if (field.key === 'value_order') input.value_order = value.split('\n').map(line => line.trim()).filter(Boolean)
        else input[field.key] = value
      }
      if (input.value_when) {
        if (!Array.isArray(input.value_when)) throw new Error('各取值的适用条件必须是数组')
        for (const rule of item.valueWhen ?? []) if (!input.value_when.some(entry => entry.value === rule.value)) input.value_when.push({ value: rule.value, when: [] })
      }
      if (input.keys || input.metrics) { input.keys ??= tableKeys(item); input.metrics ??= item.metrics }
      return input
    },
  }
}

// Never rebase an open draft on a newer SSE frame.
export function useEdit() {
  const editor = React.useContext(Editor)
  return (make, cell) => {
    if (!editor || !make) return {}
    const open = event => {
      const spec = make()
      if (!spec) return
      event.preventDefault()
      event.stopPropagation()
      editor.open(spec, event.currentTarget)
    }
    return { 'data-nw-edit': cell ?? '', onDoubleClick: open, onKeyDown: event => { if (event.key === 'F2') open(event) }, tabIndex: 0 }
  }
}

export function EditableReport({ task, field, label, value, children }) {
  const run = React.useContext(HistoricalRun)
  const bind = useEdit()
  if (!run || (task && (task.status !== 'accepted' || !task.job))) return children
  const limits = { runSummary: 10000, runReport: 200000, summary: 12000, report: 120000 }
  const props = bind(() => ({
    title: label, subtitle: `${date(run.endedAt)} · ${task?.title ?? '整轮执行'} · ${run.id}${task ? `/${task.id}` : ''}`,
    base: run.editBase, action: 'editResults', fields: [markdown(field, 'Markdown', value, limits[field])],
    input: values => ({ runId: run.id, taskId: task?.id, [field]: values[field] }),
  }))
  return <div {...props} title={`双击编辑${label}`}>{children ?? <span className="nw-dim">双击填写{label}</span>}</div>
}

function Rows({ field, value, update }) {
  return <div className="nw-edit-rows">
    <table><thead><tr>{field.columns.map(({ name }) => <th key={name}>{name}</th>)}<th /></tr></thead>
      <tbody>{value.map((row, index) => <tr key={index}>
        {field.columns.map(({ name }) => <td key={name}><input className="nw-input" required aria-label={`第 ${index + 1} 行 ${name}`} value={row[name] ?? ''} onChange={e => update(value.map((item, at) => at === index ? { ...item, [name]: e.target.value } : item))} /></td>)}
        <td><button type="button" className="nw-link" onClick={() => update(value.filter((_, at) => at !== index))}>移除</button></td>
      </tr>)}</tbody>
    </table>
    <Button small onClick={() => update([...value, {}])}>添加一行</Button>
  </div>
}

function Field({ field, value, update, disabled }) {
  const id = React.useId()
  const [preview, setPreview] = React.useState(false)
  if (field.type === 'rows') return <Rows field={field} value={value} update={update} />
  const props = { id, value, disabled, className: 'nw-input', maxLength: field.maxLength, onChange: e => update(e.target.value) }
  return <div className="nw-edit-field">
    <label htmlFor={id}>{field.label}</label>
    {field.type === 'markdown' && <button type="button" className="nw-link" onClick={() => setPreview(!preview)}>{preview ? '返回编辑' : '预览'}</button>}
    {preview ? <div className="nw-edit-preview"><Markdown text={value} /></div>
      : field.choices ? <select {...props}>{Object.entries(field.choices).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
        : ['multiline', 'markdown', 'json'].includes(field.type) ? <textarea {...props} rows={field.type === 'markdown' ? 12 : field.type === 'json' ? 5 : 2} />
          : <input {...props} type={field.type ?? 'text'} step={field.type === 'number' ? 'any' : undefined} list={field.suggestions ? `${id}-list` : undefined} />}
    {field.suggestions && <datalist id={`${id}-list`}>{field.suggestions.map(value => <option key={value} value={value} />)}</datalist>}
  </div>
}

function Dialog({ title, onCancel, children, anchor }) {
  const node = React.useRef(null)
  React.useLayoutEffect(() => {
    const dialog = node.current
    dialog.showModal()
    const first = dialog.querySelector('input:not(:disabled), textarea, select')
    first?.focus()
    if (first?.tagName === 'INPUT' && first.type === 'text') first.select()
    if (anchor) {
      const place = () => {
        dialog.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - dialog.offsetWidth - 8))}px`
        dialog.style.top = `${Math.max(8, Math.min(anchor.top - (first?.offsetTop ?? 0), window.innerHeight - dialog.offsetHeight - 8))}px`
      }
      place()
      const observer = new ResizeObserver(place)
      observer.observe(dialog)
      window.addEventListener('resize', place)
      return () => { observer.disconnect(); window.removeEventListener('resize', place); dialog.close() }
    }
    return () => dialog.close()
  }, [])
  return <dialog className={`nw-edit-dialog${anchor ? ' nw-edit-compact' : ''}`} ref={node} aria-label={title} onCancel={event => { event.preventDefault(); onCancel() }} onKeyDown={event => event.stopPropagation()}>
    <div className="nw-edit-head"><strong>{title}</strong><button type="button" className="nw-x nw-push" aria-label="关闭" onClick={onCancel}>×</button></div>
    {children}
  </dialog>
}

function Draft({ spec, close, saved }) {
  const [values, setValues] = React.useState(() => valuesOf(spec.fields))
  const [reason, setReason] = React.useState('')
  const [error, setError] = React.useState('')
  const [pending, setPending] = React.useState(false)
  const dirty = spec.fields.some(({ key, value }) => values[key] !== value)
  const save = async direction => {
    if (pending) return
    if (!dirty) { close(direction); return }
    setError('')
    setPending(true)
    try {
      const input = spec.input(values)
      if (reason.trim()) input[spec.action === 'saveJob' ? 'note' : 'reason'] = reason.trim()
      const response = await post({ action: spec.action, input, base: spec.base })
      saved(response, direction)
    } catch (cause) { setError(cause.message); setPending(false) }
  }
  const render = field => <Field key={field.key} field={field} value={values[field.key]} disabled={values.status === 'untested' && ['metric', 'value', 'number'].includes(field.key)} update={value => setValues(previous => ({ ...previous, [field.key]: value }))} />
  const advanced = spec.fields.filter(field => field.advanced)
  return <Dialog title={spec.title} anchor={spec.compact ? spec.rect : null} onCancel={() => !pending && close()}>
    <form onSubmit={e => { e.preventDefault(); save() }} onKeyDown={event => {
      if (pending || event.nativeEvent.isComposing || event.keyCode === 229) return
      const tab = event.key === 'Tab' && spec.cell && event.target === event.currentTarget.querySelector('input:not(:disabled)')
      if (tab || (event.key === 'Enter' && (event.ctrlKey || event.metaKey || event.target.tagName === 'INPUT'))) {
        event.preventDefault()
        if (event.currentTarget.reportValidity()) save(tab ? event.shiftKey ? -1 : 1 : 0)
      }
    }}>
      <fieldset disabled={pending}>
        <div className="nw-dim nw-edit-source">{spec.subtitle}</div>
        {spec.fields.filter(field => !field.advanced).map(render)}
        {values.status === 'untested' && <div className="nw-edit-warning">未测会清空该项实测值。</div>}
        {advanced.length > 0 && <details><summary>{spec.action === 'editResults' ? '来源版本与说明' : '适用范围与高级设置'}</summary>{advanced.map(render)}</details>}
        <Field field={text('reason', '修改原因（选填）', '', { maxLength: 1000 })} value={reason} update={setReason} />
      </fieldset>
      {error && <p role="alert" className="nw-error-text">{error}</p>}
      <footer><span className="nw-dim">{spec.cell ? 'Enter 保存 · Tab 下一格' : 'Ctrl + Enter 保存'} · Esc 取消</span>
        <Button small className="nw-push" disabled={pending} onClick={() => close()}>取消</Button>
        <Button small type="submit" tone="primary" busy={pending} disabled={!dirty}>保存到团队</Button>
      </footer>
    </form>
  </Dialog>
}

const fieldNames = { summary: '任务摘要', report: '任务报告', runSummary: '整轮摘要', runReport: '整轮报告', goals: '目标', revision: '版本', ascend: 'vLLM-Ascend', branch: '分支', commit: '提交', committedAt: '提交时间', rows: '行', values: '指标', value: '结果', number: '趋势值', note: '说明', status: '结论', doc: '文档', conditions: '条件', cases: '参数行' }
function differences(before, after, path = []) {
  if (before === after) return []
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key => {
      if ((key === 'at' || key === 'updatedAt') && typeof after[key] === 'number') return []
      return differences(before[key], after[key], [...path, Object.hasOwn(fieldNames, key) ? fieldNames[key] : key])
    })
  }
  const display = value => typeof value === 'string' ? value || '（空）' : json(value) ?? '—'
  return [{ path: path.join(' / '), before: display(before), after: display(after) }]
}

function Changes({ base, close, saved }) {
  const [page, setPage] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [refresh, setRefresh] = React.useState(0)
  const [offset, setOffset] = React.useState(0)
  const restored = React.useRef(null)
  React.useEffect(() => {
    let disposed = false
    const snapshot = restored.current ?? base
    setError(''); setPage(null)
    post({ action: 'changes', offset, limit: 50 }).then(response => {
      if (!disposed) { restored.current = null; setPage({ ...response, base: snapshot }) }
    }, cause => { if (!disposed) setError(cause.message) })
    return () => { disposed = true }
  }, [offset, refresh])
  const restore = async id => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const response = await post({ action: 'restore', id, base: page.base })
      restored.current = response.editBase
      saved(response)
      setOffset(0); setRefresh(n => n + 1)
    } catch (cause) { setError(cause.message) } finally { setBusy(false) }
  }
  return <Dialog title="团队修改记录" onCancel={() => !busy && close()}>
    <div className="nw-edit-list">
      {error && <p className="nw-error-text" role="alert">{error}</p>}
      {!page && !error && '正在读取…'}
      {page?.changes.length === 0 && '暂无修改记录'}
      {page?.changes.map(change => <details key={change.id}>
        <summary><Time value={change.at} /> · {change.user} · {change.source === 'router' ? 'Router' : '手动'}{change.restoredFrom ? '恢复' : '修改'} · <strong>{change.label}</strong></summary>
        {change.reason && <p>{change.reason}</p>}
        {differences(change.before, change.after).map((item, i) => <div className="nw-edit-diff" key={i}>
          <b>{item.path}</b><pre>− {item.before}</pre><pre>+ {item.after}</pre>
        </div>)}
        {change.canRestore ? <ConfirmButton small disabled={busy} question="恢复到此次修改前？会新增一条记录。" confirmLabel="确认恢复" onConfirm={() => restore(change.id)}>恢复</ConfirmButton> : <span className="nw-dim">不可恢复</span>}
      </details>)}
    </div>
    <footer>
      <Button small disabled={busy} onClick={() => setRefresh(n => n + 1)}>刷新</Button>
      <span className="nw-dim nw-push">{page && `共 ${page.total} 条 · 第 ${1 + offset / 50} 页`}</span>
      <Button small disabled={busy || !offset} onClick={() => setOffset(offset - 50)}>上一页</Button>
      <Button small disabled={busy || page?.nextOffset == null} onClick={() => setOffset(page.nextOffset)}>下一页</Button>
    </footer>
  </Dialog>
}

function Definitions({ data, open, close }) {
  return <Dialog title="团队定义" onCancel={close}>
    <div className="nw-edit-list">{[['features', '特性'], ['goals', '目标']].map(([key, label]) => <section key={key}>
      <strong>{label} · {data[key].length}</strong>
      {data[key].map(item => <button type="button" key={item.name} onClick={() => open(definitionEdit(item, key === 'features'))}>
        <b>{item.name}</b><span className="nw-dim">{item.note || item.input || '编辑定义'}</span>
      </button>)}
    </section>)}</div>
  </Dialog>
}

export function LedgerEditor({ data, children }) {
  const [draft, setDraft] = React.useState(null)
  const [panel, setPanel] = React.useState('')
  const [next, setNext] = React.useState(null)
  const [notice, setNotice] = React.useState('')
  const root = React.useRef(null)
  const base = data?.editBase
  const cells = () => [...root.current.querySelectorAll('[data-nw-edit]:not([data-nw-edit=""])')]
  function open(spec, element) {
    if (!base || !spec) return
    setNext(null)
    const cell = element?.dataset.nwEdit
    const list = cell ? cells() : []
    const index = list.indexOf(element)
    setDraft({ ...spec, base: spec.base ?? base, cell, rect: element?.getBoundingClientRect(), previous: list[index - 1]?.dataset.nwEdit, next: list[index + 1]?.dataset.nwEdit })
  }
  function close(direction, expected = base) {
    setDraft(null)
    const key = direction && (direction < 0 ? draft.previous : draft.next)
    if (key) setNext({ key, expected })
  }
  function saved(response, direction) {
    setNotice(response.editBase ?? 'ok')
    if (draft) close(direction, response.editBase)
  }
  React.useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 2600)
    return () => clearTimeout(timer)
  }, [notice])
  React.useEffect(() => {
    if (!next) return
    if (base !== next.expected) {
      const timer = setTimeout(() => setNext(null), 12000)
      return () => clearTimeout(timer)
    }
    setNext(null)
    const target = cells().find(cell => cell.dataset.nwEdit === next.key)
    if (!target) return
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  }, [next, base])
  return <Editor.Provider value={base ? { open } : null}>
    <style>{CSS}</style>
    <div ref={root} className="nw-edit-root">
      {data?.connected && <div className="nw-edit-bar">
        {base ? <><span className="nw-dim">双击编辑 · 保存到团队</span>
          <button type="button" className="nw-link" onClick={() => setPanel('definitions')}>团队定义</button>
          <button type="button" className="nw-link" onClick={() => setPanel('changes')}>修改记录</button>
          {notice && <span role="status">已保存到团队</span>}
        </> : <span className="nw-dim">当前只读，请升级团队服务以启用编辑。</span>}
      </div>}
      {children}
    </div>
    {panel === 'definitions' && base && <Definitions data={data} open={open} close={() => setPanel('')} />}
    {panel === 'changes' && <Changes base={base} close={() => setPanel('')} saved={saved} />}
    {draft && <Draft spec={draft} close={close} saved={saved} />}
  </Editor.Provider>
}
