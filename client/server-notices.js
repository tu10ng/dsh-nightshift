import { marked } from 'marked'

// Attach display hints to a fresh response only. The full article remains visible
// even when a heading or card label doesn't match anything in this snapshot.
export function annotateServers(data) {
  const body = data.notices?.body
  if (!body) return data
  const machines = new Map(data.servers.map(server => [server.name, server]))
  let targets = []
  let heading = ''
  for (const token of marked.lexer(body)) {
    if (token.type === 'heading') {
      heading = token.text.trim()
      const names = machines.has(heading) ? [heading] : heading.split(/\s+\+\s+/)
      targets = token.depth === 2 ? [...new Set(names)].map(name => machines.get(name)).filter(Boolean) : []
    }
    if (!targets.length || token.type !== 'list') continue
    for (const item of token.items) {
      const text = item.text.trim()
      const labels = /^卡\s*([^：:\n]+)[：:]/.exec(text)?.[1].split(/[、,，]/).map(s => s.trim())
      for (const server of targets) {
        const line = heading === server.name ? text : `${heading} · ${text}`
        ;(server.hints ??= []).push(line)
        if (labels) for (const card of server.cards) {
          if (labels.includes(card.label)) (card.hints ??= []).push(line)
        }
      }
    }
  }
  return data
}
