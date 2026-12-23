import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { fail } from '../lib/model.js'
import { projectEnvironment, validateRules } from './allocation.js'

const initial = { version: 0, user: '', updatedAt: null, text: '', teams: [], rules: [], summary: '', warnings: [] }
const invalid = message => { throw fail('invalid-request', message) }

function string(value, field, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && (!value.trim() || /[\r\n]/.test(value)))) {
    invalid(`${field}须为${required ? '非空单行' : ''}文本，不超过 ${max} 个字符`)
  }
  return required ? value.trim() : value
}

function unique(rows, field, parse) {
  if (!Array.isArray(rows) || rows.length > 500) invalid(`${field}须为不超过 500 项的数组`)
  const result = rows.map(parse)
  const names = result.map(item => item.name ?? item)
  if (new Set(names).size !== names.length) invalid(`${field}不能重复`)
  return result
}

function directory({ teams }, previous) {
  const known = new Map(previous?.map(team => [team.name, team.id]))
  const ids = new Set()
  function identity(team) {
    // Legacy snapshots must get the same IDs on every read, including restores.
    // Older clients omit IDs; new clients explicitly send null for new rows.
    let id = team.id
    if (id === undefined) id = previous ? known.get(team.name.trim()) : `legacy:${team.name.trim()}`
    else if (previous && id !== null && !previous.some(row => row.id === id)) invalid('团队标识无效，请刷新后重试')
    if (previous && id == null) id = randomUUID()
    if (typeof id !== 'string' || !id || ids.has(id)) invalid('团队标识无效或重复')
    ids.add(id)
    return id
  }
  return {
    teams: unique(teams, '团队', team => ({
      name: string(team?.name, '团队名', 100, true),
      id: identity(team),
      members: unique(team.members, '成员', member => {
        const name = string(member, '成员名', 64, true)
        if (!/^[\p{L}\p{N}_.@-]+$/u.test(name)) invalid('成员名限字母、汉字、数字或 _.@-')
        return name
      }),
      machines: unique(team.machines === undefined ? [] : team.machines, '机器', name => string(name, '机器名', 60, true)),
      contact: string(team.contact ?? '', '联系人', 256),
      description: string(team.description ?? '', '团队说明', 2000),
    })),
  }
}

// Persist references by ID. The allocation engine, UI and Router use names
// resolved against the same revision, never against the latest directory.
function bindRules(document) {
  const ids = new Map(document.teams.map(team => [team.name, team.id]))
  return { ...document, rules: document.rules.map(({ teams, ...rule }) => ({
    ...rule, teamIds: teams.map(name => ids.get(name)),
  })) }
}

function namedRules(document) {
  const names = new Map(document.teams.map(team => [team.id, team.name]))
  return { ...document, rules: document.rules.map(({ teamIds, ...rule }) => ({
    ...rule, teams: teamIds.map(id => names.get(id)),
  })) }
}

function validate(document) {
  string(document.text, '规则原文', 200000)
  string(document.summary, '变更摘要', 4000)
  if (!Array.isArray(document.warnings) || document.warnings.length > 500) invalid('解析提醒须为不超过 500 项的数组')
  for (const warning of document.warnings) string(warning, '解析提醒', 2000)
  validateRules(document)
  if (machines([], document).length > 500) invalid('环境配置中不同的机器不能超过 500 台')
  if (Buffer.byteLength(JSON.stringify(document)) > 2 * 1024 * 1024) throw fail('too-large', '环境配置超过 2 MiB')
}

// An unrelated edit must not restart a relative loan (e.g. “从今天起两天”).
// Match on source as well as ID, since the Router may regenerate an ID.
function checkDates(previous, rules) {
  for (const rule of rules) {
    const matches = previous.filter(old => old.source === rule.source && old.kind === rule.kind)
    const old = matches.find(item => item.id === rule.id) ?? (matches.length === 1 ? matches[0] : null)
    if (old && ['start', 'end'].some(key => (old[key] || rule[key]) && Date.parse(old[key]) !== Date.parse(rule[key]))) {
      invalid(`规则 ${rule.id} 原文未变，请保留原来的起止时间；如需改期请修改对应原文`)
    }
  }
}

function machines(names, ...documents) {
  const all = new Set(names)
  for (const doc of documents) {
    for (const team of doc.teams) for (const machine of team.machines) all.add(machine)
    for (const rule of doc.rules) for (const machine of rule.machines) all.add(machine)
  }
  return [...all]
}

// The servers HTTP queue serializes the version check and atomic rename. Each
// numbered file is a complete publication, so history needs no second commit.
export async function createEnvironment({ dir }) {
  const folder = path.join(dir, 'environment')
  const file = version => path.join(folder, `${version}.json`)
  const previews = new Map()
  const versions = []
  const metadata = ({ version, user, updatedAt, summary }) => ({ version, user, updatedAt, summary })
  let current = initial
  async function load(version) {
    const raw = JSON.parse(await readFile(file(version), 'utf8'))
    if (raw?.version !== version || !raw.user || !Number.isFinite(Date.parse(raw.updatedAt))) {
      throw new Error('环境配置文件格式错误或版本不兼容')
    }
    const { groups, ...document } = raw
    // Resolve references against this revision only. [] means global, so a
    // rule targeting only empty groups must stay inactive, never become global.
    if (groups) {
      const targets = new Map(groups.map(group => [group.name, group.machines]))
      document.rules = raw.rules.flatMap(({ groups: refs, ...rule }) => {
        if (!refs.length) return [rule]
        const machines = new Set(rule.machines)
        for (const ref of refs) {
          if (!targets.has(ref)) invalid('旧规则引用不存在的机器集合：' + ref)
          for (const machine of targets.get(ref)) machines.add(machine)
        }
        return machines.size ? [{ ...rule, machines: [...machines] }] : []
      })
    }
    const normalized = { ...document, ...directory(document) }
    if (normalized.rules.some(rule => 'teamIds' in rule)) {
      validate(namedRules(normalized))
      return normalized
    }
    validate(normalized)
    return bindRules(normalized)
  }
  const files = await readdir(folder).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const numbers = files.filter(name => /^[1-9]\d*\.json$/.test(name)).map(name => Number.parseInt(name, 10))
  for (const version of numbers.sort((a, b) => a - b)) {
    if (version !== current.version + 1) throw new Error('环境配置历史版本不连续，请检查数据目录')
    current = await load(version)
    versions.push(metadata(current))
  }

  function historical(version) {
    if (!Number.isSafeInteger(version) || version < 0 || version > current.version) throw fail('not-found', '环境版本不存在')
    return version === current.version ? current : version === 0 ? initial : load(version)
  }
  function view(document, names, { at, until } = {}) {
    return projectEnvironment(namedRules(document), machines(names, document), at, until)
  }
  async function publish(next, names) {
    const document = { ...next, updatedAt: new Date().toISOString() }
    const result = view(document, names)
    await writeAtomic(file(document.version), JSON.stringify(document, null, 2) + '\n')
    current = document
    versions.push(metadata(document))
    previews.clear()
    return result
  }
  async function dispatch(action, args, user, names) {
    if (action === 'environmentHistory') return { versions: versions.slice().reverse() }
    if (action === 'environmentRead') return view(await historical(args.version), names, args)
    if (args.version !== current.version) {
      throw fail('conflict', `环境配置已更新至版本 ${current.version}（${current.user}），请刷新后合并修改并重新预览`)
    }
    const revision = { version: current.version + 1, user, updatedAt: new Date().toISOString() }
    if (action === 'directory') {
      if ('groups' in args) invalid('请先更新夜班插件，再保存团队')
      const next = { ...current, ...directory(args, current.teams), ...revision, summary: '更新团队' }
      const kept = new Set(next.teams.map(team => team.id))
      const blocked = []
      for (const team of current.teams) {
        if (kept.has(team.id)) continue
        const refs = current.rules.filter(rule => rule.teamIds.includes(team.id))
        if (refs.length) blocked.push(`${team.name}：${refs.map(rule => rule.id).join('、')}`)
      }
      if (blocked.length) invalid(`不能移除仍被规则引用的团队，请先修改规则。${blocked.join('；')}`)
      validate(namedRules(next))
      return publish(next, names)
    }
    if (action === 'environmentPreview') {
      let next
      if (args.restoreVersion !== undefined) {
        next = { ...await historical(args.restoreVersion), ...revision, summary: `恢复环境配置版本 ${args.restoreVersion}` }
      } else {
        const { text, rules, summary = '', warnings = [] } = args
        next = { ...current, ...revision, text, rules, summary, warnings }
        validate(next)
        checkDates(current.rules, rules)
        next = bindRules(next)
      }
      const inventory = machines(names, current, next)
      const before = projectEnvironment(namedRules(current), inventory)
      const after = projectEnvironment(namedRules(next), inventory, before.at, before.until)
      const token = randomUUID()
      if (previews.size >= 32) previews.delete(previews.keys().next().value)
      previews.set(token, next)
      return { token, before, after }
    }
    if (action === 'environmentApply') {
      const next = previews.get(args.token)
      if (!next || next.user !== user) throw fail('conflict', '预览已失效或不是本人预览，请重新预览')
      return publish(next, names)
    }
    throw fail('invalid-request', '未知环境操作')
  }
  return { read: (names, args) => view(current, names, args), dispatch }
}
