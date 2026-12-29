import { createHash } from 'node:crypto'
import { fail } from '../lib/model.js'

// HTTP queues this domain with servers, including page edits and legacy tools.
export function customDomain(items) {
  const registry = new Map(items.map(item => [item.id, item]))
  if (registry.size !== items.length) throw new Error('重复的自定义项')
  return async function dispatch(action, args, user, authorization) {
    if (action === 'list') return items.map(({ id, title, type, description }) => ({ id, title, type, description }))
    if (action !== 'read' && action !== 'save') throw fail('invalid-request', '未知自定义操作')
    const item = registry.get(args.id)
    if (!item) throw fail('not-found', '未注册的自定义项')
    const target = await item.open(user, authorization)
    const version = createHash('sha256').update(JSON.stringify([item.id, target.revision, target.content])).digest('hex')
    if (action === 'read') return { id: item.id, version, instructions: item.instructions, content: target.content }
    if (!args.version || typeof args.content !== 'string') throw fail('invalid-request', '需要版本及完整文本')
    if (version !== args.version) throw fail('conflict', '自定义项已变更，请重新读取并合并')
    await target.save(args.content)
    return { id: item.id, message: item.saved }
  }
}
