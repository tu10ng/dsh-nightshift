import React from 'react'
import { basicSetup } from 'codemirror'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { undo, redo, indentWithTab } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { javascript } from '@codemirror/lang-javascript'
import { oneDark } from '@codemirror/theme-one-dark'
import { diffLines } from 'diff'
import { Article } from './Article.jsx'
import { KnowledgeInsights } from './KnowledgeInsights.jsx'
import { Button, ConfirmButton } from './ui.jsx'
import { request } from './api.js'
import CSS from './editor.css'

const readPage = (id, version) => request(`/knowledge/entry?${new URLSearchParams({ id, ...(version ? { version } : {}) })}`)
const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false })
const fields = { id: '路径', title: '标题', description: '说明', body: '正文', code: '脚本' }

function DiffField({ label, before, after }) {
  const [full, setFull] = React.useState(false)
  const chunks = React.useMemo(() => diffLines(before, after, { timeout: 100 }) ?? [
    { removed: true, value: before }, { added: true, value: after },
  ], [before, after])
  let oldLine = 1, newLine = 1, collapsed = false
  const rows = chunks.map(({ added, removed, value }, i) => {
    if (!value) return null
    const lines = value.replace(/\n$/, '').split('\n')
    const oldStart = oldLine, newStart = newLine
    if (!added) oldLine += lines.length
    if (!removed) newLine += lines.length
    const first = i === 0 ? 0 : 3, last = i === chunks.length - 1 ? 0 : 3
    const fold = !added && !removed && lines.length > first + last + 1
    if (fold) collapsed = true
    const row = index => <div key={index} className={added ? 'nw-ins' : removed ? 'nw-del' : ''}>
      <i>{added ? '' : oldStart + index}</i><i>{removed ? '' : newStart + index}</i><i>{added ? '+' : removed ? '−' : ' '}</i>
      <span>{lines[index]}{index === lines.length - 1 && !value.endsWith('\n') && <small title="末尾没有换行"> ∅</small>}</span>
    </div>
    return <React.Fragment key={i}>{fold && !full ? <>
      {Array.from({ length: first }, (_, n) => row(n))}
      <button type="button" onClick={() => setFull(true)}>展开 {lines.length - first - last} 行未变化内容</button>
      {Array.from({ length: last }, (_, n) => row(lines.length - last + n))}
    </> : lines.map((_, n) => row(n))}</React.Fragment>
  })
  return <section className="nw-revision"><header><strong>{label}</strong>
    <span>{oldLine - 1} 行 → {newLine - 1} 行</span>
    {collapsed && full && <button type="button" className="nw-link" onClick={() => setFull(false)}>仅看差异</button>}
  </header><div className="nw-revision-lines">{rows}</div></section>
}

function Difference({ before, after }) {
  const changed = Object.keys(fields).filter(key => (before[key] ?? '') !== (after[key] ?? ''))
  return changed.length ? changed.map(key => <DiffField key={key} label={fields[key]} before={before[key] ?? ''} after={after[key] ?? ''} />) : <p className="nw-hint">内容相同。</p>
}

export function History({ page, onRestore, busy, onReference, personal, onOpen, links }) {
  const changes = [...page.changes].reverse()
  const [from, setFrom] = React.useState(changes[1]?.at ?? page.updatedAt)
  const [to, setTo] = React.useState(page.updatedAt)
  const [result, setResult] = React.useState(null)
  React.useEffect(() => {
    let active = true
    const get = at => at === page.updatedAt ? page : readPage(page.id, at)
    Promise.all([get(from), get(to)]).then(([before, after]) => {
      if (active) setResult({ from, to, before, after })
    }, cause => { if (active) setResult({ from, to, error: cause.message }) })
    return () => { active = false }
  }, [from, to, page])
  const options = changes.map(change => <option key={change.at} value={change.at}>{date(change.at)} · {change.author}</option>)
  return <section className="nw-revisions">
    <style>{CSS}</style>
    <div className="nw-row">
      <label>查看版本 <select className="nw-input" value={from} onChange={event => setFrom(event.target.value)}>{options}</select></label>
      <Button small title="交换版本" aria-label="交换版本" onClick={() => { setFrom(to); setTo(from) }}>⇄</Button>
      <label>对比至 <select className="nw-input" value={to} onChange={event => setTo(event.target.value)}>{options}</select></label>
    </div>
    {result?.from !== from || result.to !== to ? <p>正在读取…</p> : result.error ? <p className="nw-error-text">{result.error}</p> : <React.Fragment key={`${from}:${to}`}>
      <div className="nw-row">
        <span className="nw-dim">− 移除 / + 新增 · 左右行号分别对应两个版本</span>
        {from !== page.updatedAt && <ConfirmButton small busy={busy} question={`以 ${date(from)} 的内容生成新版本？`} confirmLabel="确认恢复" onConfirm={() => onRestore(from)}>恢复所查看版本</ConfirmButton>}
      </div>
      <Difference before={result.before} after={result.after} />
      <details><summary>查看所选版本全文</summary><Article page={result.before} personal={personal} onReference={onReference} onOpen={onOpen} links={links} /></details>
    </React.Fragment>}
    <strong>版本历史</strong>
    <ol>{changes.map(({ at, author, source }) => <li key={at} aria-current={at === from ? 'true' : undefined}>
      <button className="nw-link" type="button" onClick={() => setFrom(at)}>{date(at)}</button> {author}
      {source && <div>来源：<button type="button" className="nw-link" disabled={!onReference} onClick={() => onReference('run', source.runId, source.taskId)}>{source.runId} / {source.taskId}</button>{source.lesson && <p>{source.lesson}</p>}</div>}
    </li>)}</ol>
  </section>
}

// A toolbar action and its keyboard shortcut create the same single undo step.
function wrap(left, right, sample, block = false) {
  return view => {
    const { from, to } = view.state.selection.main
    const text = view.state.sliceDoc(from, to) || sample
    const prefix = (block && view.state.doc.lineAt(from).from !== from ? '\n' : '') + left
    const suffix = right + (block && view.state.doc.lineAt(to).to !== to ? '\n' : '')
    const anchor = from + prefix.length
    view.dispatch({ changes: { from, to, insert: prefix + text + suffix }, selection: { anchor, head: anchor + text.length }, scrollIntoView: true, userEvent: 'input' })
    return true
  }
}
const format = [
  ['H2', '二级标题', wrap('## ', '', '章节', true)], ['H3', '三级标题', wrap('### ', '', '小节', true)],
  ['B', '加粗', wrap('**', '**', '粗体'), 'Mod-b'], ['I', '斜体', wrap('*', '*', '斜体'), 'Mod-i'],
  ['列表', '无序列表', wrap('- ', '', '列表项', true)], ['引用', '引用', wrap('> ', '', '引用内容', true)],
  ['行内代码', '行内代码', wrap('`', '`', 'code')], ['代码块', '代码块', wrap('```\n', '\n```', '命令', true)],
  ['表格', '插入表格', wrap('| ', ' | 说明 |\n| --- | --- |\n| 示例 | 内容 |', '名称', true)],
  ['链接', '链接', wrap('[', '](https://)', '文字'), 'Mod-k'], ['条目', '引用知识条目', wrap('[[', ']]', '路径')],
]
const common = [['个人配置', '个人配置占位符', wrap('{个人:', '}', '名称')], ['↶', '撤销', undo], ['↷', '重做', redo]]
const languages = { markdown, py: python, js: javascript, mjs: javascript, cjs: javascript, ts: () => javascript({ typescript: true }) }

function TextEditor({ label, value, language, disabled, onChange }) {
  const host = React.useRef(null)
  const view = React.useRef(null)
  const notify = React.useRef(onChange)
  const plain = language === 'markdown'
  const [mode] = React.useState(() => new Compartment())
  const [lock] = React.useState(() => new Compartment())
  React.useLayoutEffect(() => { notify.current = onChange })
  React.useLayoutEffect(() => {
    const shortcuts = plain ? format.filter(item => item[3]).map(([, , run, key]) => ({ key, run })) : []
    const editor = new EditorView({ parent: host.current, doc: value || '', extensions: [
      Prec.highest(keymap.of([...shortcuts, indentWithTab])), basicSetup, oneDark, EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': label }), mode.of([]), lock.of([]),
      EditorView.updateListener.of(update => { if (update.docChanged) notify.current(update.state.doc.toString()) }),
    ] })
    view.current = editor
    return () => { editor.destroy(); view.current = null }
  }, [])
  React.useLayoutEffect(() => {
    view.current.dispatch({ effects: mode.reconfigure(Object.hasOwn(languages, language) ? languages[language]() : []) })
  }, [language])
  React.useLayoutEffect(() => {
    view.current.dispatch({ effects: lock.reconfigure([EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)]) })
  }, [disabled])
  return <div className="nw-write-code">
    <div className="nw-row"><strong>{label}</strong><span className="nw-dim">{value?.length ?? 0} 字 · Ctrl+F 查找</span></div>
    <div role="group" aria-label={`${label}工具栏`} className="nw-write-tools">
      {[...(plain ? format : []), ...common].map(([text, name, run, key]) => <button key={name} type="button" title={key ? `${name} · ${key.replace('Mod-', 'Ctrl+').toUpperCase()}` : name} aria-label={name}
        onMouseDown={event => event.preventDefault()} onClick={() => { run(view.current); view.current.focus() }}>{text}</button>)}
    </div>
    <div ref={host} />
  </div>
}

// Store the unexpanded document only, never the user's personal settings. Keep the
// base revision so a recovered draft can't silently replace a newer team version.
function recover(key, initial) {
  try {
    const stored = key && JSON.parse(localStorage.getItem(key))
    if (stored?.entry === initial.entry && stored && Boolean(stored.script) === Boolean(initial.script) && typeof stored.path === 'string') {
      if (!initial.entry && stored.script && stored.title) {
        stored.path = stored.path.slice(0, stored.path.lastIndexOf('/') + 1) + stored.title
        delete stored.title
      }
      return stored
    }
  } catch { /* storage can be unavailable */ }
  return initial
}

export function Editor({ initial, busy, onSave, onCancel, connectionId, personal, links }) {
  // Keep the existing draft keys for edits and root creation. A folder's
  // “new” action must not reopen an unrelated draft from another directory.
  const folder = !initial.entry && initial.path && initial.path !== 'scripts/' ? initial.path : null
  const key = connectionId && `nw:knowledge:draft:${JSON.stringify([connectionId, initial.entry ?? folder, Boolean(initial.script)])}`
  const [draft, setDraft] = React.useState(() => recover(key, initial))
  const [recovered] = React.useState(draft !== initial)
  const [preview, setPreview] = React.useState(true)
  const [checking, setChecking] = React.useState(false)
  const [latest, setLatest] = React.useState(() => initial.entry && draft.expected !== initial.expected ? { ...initial, id: initial.entry, updatedAt: initial.expected } : null)
  const [error, setError] = React.useState('')
  const [storageError, setStorageError] = React.useState(false)
  const dirty = draft !== initial
  const update = (name, value) => setDraft(previous => ({ ...previous, [name]: value }))
  const source = draft.source ?? {}
  const pending = Boolean(latest && latest.updatedAt !== draft.expected)
  const leaf = draft.path.trim().split('/').at(-1).trim()
  const filename = draft.entry && leaf === draft.entry.split('/').at(-1) ? initial.title : leaf
  const missing = ['path', 'body', ...(draft.script ? ['code'] : [])].filter(name => !draft[name]?.trim())
  const problem = !leaf ? (draft.script ? '请填写带后缀的脚本文件名' : '请填写条目名')
    : draft.script && !/\.\w+$/.test(filename) ? '脚本路径需包含文件后缀，如 .py 或 .sh'
    : missing.length ? `还需填写：${missing.map(name => ({ path: '路径', ...fields })[name]).join('、')}`
    : draft.path.trim().startsWith('scripts/') !== Boolean(draft.script) ? '脚本必须且只能在 scripts/ 下'
      : draft.source && (!source.runId?.trim() || !source.taskId?.trim()) ? '请补全来源的执行和任务 ID，或清除来源'
        : pending ? '请先核对团队最新版本' : ''
  const deferred = React.useDeferredValue(React.useMemo(() => ({
    ...draft, title: draft.script ? filename : initial.title === initial.entry?.split('/').at(-1) ? leaf : initial.title,
    description: initial.description,
  }), [draft, initial, filename, leaf]))
  React.useLayoutEffect(() => {
    if (!dirty) return
    try {
      if (key) localStorage.setItem(key, JSON.stringify(draft))
      setStorageError(!key)
    } catch { setStorageError(true) }
  }, [key, draft, dirty])
  React.useEffect(() => {
    if (!storageError) return
    const warn = event => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [storageError])
  const clear = () => {
    try {
      if (key && localStorage.getItem(key) === JSON.stringify(draft)) localStorage.removeItem(key)
    } catch { /* browser storage blocked */ }
  }
  const save = async () => {
    if (busy || checking || problem) return
    if (await onSave(draft)) clear()
  }
  const compare = async () => {
    setChecking(true)
    setError('')
    try { setLatest(await readPage(initial.entry)) } catch (cause) { setError(cause.message) } finally { setChecking(false) }
  }
  const updateSource = event => {
    const raw = event.target.value.trim()
    const split = raw.indexOf('/')
    const runId = split < 0 ? raw : raw.slice(0, split)
    const taskId = split < 0 ? undefined : raw.slice(split + 1)
    update('source', raw ? { ...source, runId, taskId } : undefined)
  }
  return <section className="nw-write" onKeyDownCapture={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault(); event.stopPropagation()
      if (!event.repeat && !event.nativeEvent.isComposing) save()
    }
  }}>
    <style>{CSS}</style>
    <div className="nw-row nw-write-bar">
      <strong>{initial.entry ? '编辑' : '新建'}{draft.script ? '脚本' : '条目'}</strong>
      <Button small onClick={() => setPreview(!preview)}>{preview ? '收起预览' : '实时预览'}</Button>
      {initial.entry && <Button small disabled={busy} busy={checking} onClick={compare}>对比团队最新版本</Button>}
      <Button small disabled={Boolean(problem) || checking} busy={busy} tone="primary" onClick={save} title={problem || 'Ctrl+S'}>保存到团队</Button>
      <Button small disabled={busy || storageError} onClick={onCancel}>{dirty && !storageError ? '保留草稿退出' : '取消'}</Button>
      {dirty && <ConfirmButton small disabled={busy} question="丢弃未保存的修改？" confirmLabel="丢弃" onConfirm={() => { clear(); onCancel() }}>丢弃草稿</ConfirmButton>}
    </div>
    <div className="nw-row" role="status">
      {storageError ? <span className="nw-error-text">浏览器无法暂存，请勿离开页面。</span> : dirty && <span className="nw-dim">{recovered ? '已恢复本机草稿 · ' : ''}已暂存于此浏览器</span>}
      <span className="nw-dim">{problem || 'Ctrl+S 保存到团队'}</span>
    </div>
    {error && <p className="nw-error-text">{error}</p>}
    {latest && <section className="nw-card nw-revisions">
      <strong>团队版本 {date(latest.updatedAt)} → 当前草稿</strong>
      <Difference before={latest} after={{ ...deferred, id: deferred.path }} />
      {pending ? <>
        <p className="nw-hint">团队条目已更新。请在下方草稿中合并要保留的改动，再确认所用版本。确认后仍需单独保存。</p>
        <Button small disabled={checking || busy} onClick={() => update('expected', latest.updatedAt)}>已核对，以此版本为基础</Button>
      </> : <Button small disabled={checking || busy} onClick={() => setLatest(null)}>关闭对比</Button>}
    </section>}
    <div className={preview ? 'nw-editor-grid' : ''}>
      <fieldset disabled={busy} className="nw-editor">
        <label>路径<input className="nw-input" placeholder={draft.script ? 'scripts/check.py' : '目录/条目名'} spellCheck={false} value={draft.path} onChange={event => update('path', event.target.value)} /></label>
        <span className="nw-hint">{draft.script
          ? filename !== leaf ? `沿用原脚本文件名 ${filename}。改名时请在路径中写完整文件名。` : '放在 scripts/ 下，路径包含文件后缀，如 scripts/部署/check.py。'
          : '路径最后一段是条目名，用 / 分目录。常驻/ 下的规定会进入每轮上下文。'}</span>
        <KnowledgeInsights page={deferred} personal={personal} editing />
        <TextEditor label={draft.script ? '使用方法 · Markdown' : '正文 · Markdown'} language="markdown" value={draft.body} disabled={busy} onChange={text => update('body', text)} />
        <span className="nw-hint">关联：[[条目路径]] · [作业名](job:ID) · [执行记录](run:ID)</span>
        {draft.script && <TextEditor label="源码" language={filename?.split('.').pop().toLowerCase()} value={draft.code} disabled={busy} onChange={text => update('code', text)} />}
        <details><summary>本次修改的执行来源{draft.source ? ` · ${source.runId ?? ''} / ${source.taskId ?? ''}` : '（可选）'}</summary>
          <label>执行 ID / 任务 ID<input className="nw-input" placeholder="从历史任务卡「复制来源」后粘贴 runId/taskId" value={(source.runId ?? '') + (source.taskId == null ? '' : '/' + source.taskId)} onChange={updateSource} /></label>
          {draft.source && <label>经验原文（可选）<textarea className="nw-input" rows={2} value={source.lesson ?? ''} onChange={event => update('source', { ...source, lesson: event.target.value || undefined })} /></label>}
          {draft.source && <Button small onClick={() => update('source', undefined)}>清除来源</Button>}
        </details>
      </fieldset>
      {preview && <Article page={deferred} links={links} personal={personal} />}
    </div>
  </section>
}
