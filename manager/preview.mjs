import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { isPreview, newer } from '../release/verify.mjs'

// Routing is management data. It never travels in team backups or client POSTs.
export async function createPreview(root, catalog, log) {
  const file = path.join(root, 'preview.json')
  let saved = { version: null, previous: null, auto: true, members: [] }
  let release = null, notes = '', available = null, error = '', invalid = false
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(value.members) || !value.members.every(row => typeof row?.id === 'string' && /^[a-f0-9-]{36}$/.test(row.id)) ||
        typeof value.auto !== 'boolean' || ![value.version, value.previous].every(v => v === null || isPreview(v))) throw new Error('预览配置格式错误')
    saved = value
  } catch (cause) {
    if (cause.code !== 'ENOENT') {
      invalid = true
      saved.auto = false
      error = `预览配置无法读取，已停用预览，请检查管理目录：${cause.message}`
      log(error)
    }
  }
  if (saved.version) {
    try {
      release = await catalog.resolvePreview(saved.version)
      notes = (await catalog.info(saved.version)).notes
    } catch (cause) {
      error = `预览包不可用，暂跟随正式版：${cause.message}`
      log(error)
    }
  }
  const usable = (version, stable) => version && newer(version, stable) ? version : null
  const active = stable => usable(release?.version, stable)
  function view(stable) {
    const version = active(stable)
    return { version, previous: usable(saved.previous, stable), auto: saved.auto, notes: version ? notes : '', available, error }
  }
  function routing(stable) {
    return { members: saved.members.map(row => row.id), preview: active(stable) ? release : null }
  }
  function rows(clients, stable) {
    const members = new Map(saved.members.map(row => [row.id, row]))
    const list = [...clients.values()].reverse()
    // Keep absent installations removable even after a management restart.
    for (const row of saved.members) if (!clients.has(row.id)) list.push({ ...row, kind: 'release', seen: 0 })
    return list.map(row => {
      const assigned = members.has(row.id)
      return { ...row, channel: assigned ? 'preview' : 'stable', desired: assigned && row.previewCapable && active(stable) || stable }
    })
  }
  async function save(changes) {
    if (invalid) throw new Error(error)
    const next = { ...saved, ...changes }
    await writeAtomic(file, JSON.stringify(next) + '\n')
    saved = next
  }
  async function assign({ id, channel }, clients) {
    const row = clients.get(id)
    const members = saved.members.filter(item => item.id !== id)
    if (channel === 'preview') {
      if (row?.kind !== 'release' || !row.previewCapable || Date.now() - row.seen >= 90_000) throw new Error('仅可加入在线且支持预览的正式安装实例')
      members.push({ id, computer: row.computer, member: row.member })
    } else if (channel !== 'stable' || members.length === saved.members.length) throw new Error('未找到该预览实例')
    await save({ members })
    log(`实例 ${id} 已切换到${channel === 'preview' ? '预览' : '正式'}通道`)
  }
  async function select(stable, version, auto) {
    if (!usable(version, stable)) throw new Error('预览版不能早于当前正式版')
    const next = await catalog.resolvePreview(version)
    const info = await catalog.info(version)
    const previous = active(stable) ?? usable(saved.previous, stable)
    await save({ version, previous: previous === version ? null : previous, auto })
    release = next
    notes = info.notes
    available = null
    error = ''
    log(`预览组目标版本 ${version}${auto ? '' : '，已暂停自动跟进'}`)
  }
  async function perform(action, input, stable, clients) {
    const { version } = input
    const current = view(stable)
    const expected = action === 'previewUpdate' ? available?.version : action === 'previewRollback' ? current.previous : stable
    if (!expected || expected !== version) throw new Error('目标版本已变化，请重新确认')
    if (invalid) throw new Error(error)
    if (action === 'assign') return assign(input, clients)
    if (action === 'previewPause') {
      await save({ version: null, previous: current.version ?? current.previous, auto: false })
      release = null
      error = ''
      log('预览已暂停，预览组跟随正式版')
      return
    }
    if (action === 'previewUpdate' || action === 'previewRollback') return select(stable, version, action === 'previewUpdate')
    if (action === 'previewResume') await save({ auto: true })
    try {
      const next = await catalog.checkPreview(stable, current.version)
      if (next || !available?.offline) available = next
      if (next && saved.auto && action !== 'previewCheck') await select(stable, next.version, true)
      else if (next) log(`预览版 ${next.version} 已验证，等待确认`)
      if (!saved.version || release) error = ''
    } catch (cause) {
      error = cause.message
      throw cause
    }
  }
  return { view, routing, rows, perform, stage(info) { available = info; error = '' } }
}
