import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { fail } from './model.js'
import { parseNightlySettings } from './nightly.js'

// Only nightly settings are team-editable. The collector is server-local.
export async function settingsDomain({ dir, logger }) {
  return async (action, args, user) => {
    const kind = args?.kind
    const parse = kind === 'nightly' ? parseNightlySettings : null
    if (!parse || !['read', 'save'].includes(action)) throw fail('invalid-request', '未知团队设置操作')
    const file = path.join(dir, `${kind}-shared.json`)
    let shared = null
    try {
      shared = parse(JSON.parse(await readFile(file, 'utf8')))
    } catch (cause) {
      if (cause?.code !== 'ENOENT') throw cause
    }
    const version = () => createHash('sha256').update(JSON.stringify(shared)).digest('hex')
    // The server serializes domain calls, including the read/compare/write below.
    if (action === 'save') {
      if (args.expectedVersion !== version()) throw fail('invalid-state', '团队设置已更改，请重新打开设置再保存')
      const next = parse(args.shared)
      // Older clients don't know about the team's timeline repositories.
      if (shared && args.shared.prRepos === undefined) next.prRepos = shared.prRepos
      shared = next
      await writeAtomic(file, `${JSON.stringify(shared, null, 2)}\n`)
      logger?.info?.(`Nightwatch: ${user} 更新了 ${kind} 团队设置`)
    }
    return { shared, version: version() }
  }
}

// A job merge has already been authorized. Only move its roster entry; never accept
// commands or other settings from a ledger request.
export async function carryNightlyJob(dir, fromId, intoId, intoName) {
  const settings = await settingsDomain({ dir })
  const { shared, version } = await settings('read', { kind: 'nightly' })
  if (!shared?.jobs.some(item => item.id === fromId)) return
  const jobs = shared.jobs.some(item => item.id === intoId)
    ? shared.jobs.filter(item => item.id !== fromId)
    : shared.jobs.map(item => item.id === fromId ? { ...item, id: intoId, name: intoName } : item)
  await settings('save', { kind: 'nightly', shared: { ...shared, jobs }, expectedVersion: version })
}
