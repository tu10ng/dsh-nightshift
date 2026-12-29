import { createHash } from 'node:crypto'
import { fail } from '../lib/model.js'

export const customVersion = (id, target) => createHash('sha256').update(JSON.stringify([id, target.revision, target.content])).digest('hex')

// Dashboard edits share the servers queue. Script revisions use a separate queue.
export function customDomain(items) {
  const registry = new Map(items.map(item => [item.id, item]))
  if (registry.size !== items.length) throw new Error('重复的自定义项')
  return async function dispatch(action, args) {
    if (action === 'list') return Promise.all(items.map(async ({ id, title, type, description, status, readOnly }) => {
      const reason = await status?.() || ''
      return { id, title, type, description, available: !reason, reason, readOnly: Boolean(readOnly) }
    }))
    if (action !== 'read' && action !== 'save') throw fail('invalid-request', '未知自定义操作')
    const item = registry.get(args.id)
    if (!item) throw fail('not-found', '未注册的自定义项')
    const target = await item.open()
    const version = customVersion(item.id, target)
    if (action === 'read') return { id: item.id, version, instructions: target.instructions ?? item.instructions, content: target.content }
    if (item.readOnly) throw fail('forbidden', '此项只读')
    if (!args.version || typeof args.content !== 'string') throw fail('invalid-request', '需要版本及完整文本')
    if (version !== args.version) throw fail('conflict', '自定义项已变更，请重新读取并合并')
    const result = await target.save(args.content)
    return { id: item.id, message: item.saved, ...result }
  }
}
