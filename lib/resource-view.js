// Resource identity is independent of query order, topology and layout. A machine
// name identifies a node; labels identify cards within it. Never infer links from
// adjacent rows or store claim references in a collector snapshot.
export function resourceView(snapshot, hidden = []) {
  const nodes = new Map()
  const muted = new Set(hidden)
  function node(name, sample) {
    const stale = !sample || snapshot.stale || sample.stale || Boolean(sample.error)
    return {
      name, hidden: muted.has(name), stale, updatedAt: sample?.updatedAt ?? null,
      error: sample ? sample.error : '尚无现场数据', claims: [],
      cards: (sample?.cards ?? []).map(card => ({ ...card, claims: [] })),
    }
  }
  for (const sample of snapshot.servers) nodes.set(sample.name, node(sample.name, sample))
  for (const { machine } of snapshot.environment?.views ?? []) if (!nodes.has(machine)) nodes.set(machine, node(machine))
  for (const claim of snapshot.claims) {
    // Do not repeat a multi-machine resource list on every single card.
    const owner = { id: claim.id, source: claim.source, user: claim.user, purpose: claim.purpose }
    for (const { machine, cards } of claim.resources) {
      if (!nodes.has(machine)) nodes.set(machine, node(machine))
      const server = nodes.get(machine)
      server.claims.push(claim)
      for (const card of server.cards) {
        if (!cards || cards.includes(card.label)) card.claims.push(owner)
      }
    }
  }
  for (const server of nodes.values()) {
    for (const card of server.cards) {
      card.available = !server.stale && card.free
      card.unknown = !server.stale && !card.free && !card.owner && !card.claims.some(item => item.source === 'service')
    }
  }
  return { ...snapshot, servers: [...nodes.values()] }
}

// Only consecutive, successful observations of *every* claimed resource count.
// A missing GPU, failed query or service restart breaks the observation window.
export function idleTracker() {
  const since = new Map()
  let previous = 0
  function observe(snapshot, claims) {
    const time = Date.parse(snapshot.updatedAt)
    if (snapshot.stale || !time || time - previous > (2 * snapshot.intervalSeconds + snapshot.timeoutSeconds) * 1000) since.clear()
    previous = time
    if (snapshot.stale || !time) return
    const machines = new Map(snapshot.servers.map(server => [server.name, server]))
    const idle = new Set()
    for (const claim of claims) {
      if (Date.parse(claim.startedAt) > time) continue
      const free = claim.resources.every(({ machine, cards }) => {
        const server = machines.get(machine)
        if (!server?.cards?.length || server.stale || server.error) return false
        if (!cards) return server.cards.every(card => card.free)
        return cards.every(label => server.cards.some(card => card.label === label && card.free))
      })
      if (!free) continue
      idle.add(claim.id)
      if (!since.has(claim.id)) since.set(claim.id, snapshot.updatedAt)
    }
    for (const id of since.keys()) if (!idle.has(id)) since.delete(id)
  }
  return { observe, annotate: claim => since.has(claim.id) ? { ...claim, idleSince: since.get(claim.id) } : claim }
}
