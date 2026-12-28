// DSH fronts the selected blank when creating from the sidebar. Nightshift
// creates on the Host instead, sometimes without navigating there at all.
export function followNightshiftSessions(ctx) {
  const workspaces = ctx.get('workspaces').list
  let previous
  function update() {
    const { phase, state, items, archivedSessionIds, pinnedSessionIds } = workspaces.getSnapshot()
    if (phase !== 'ready' || state === 'loading') return
    // This is the dedicated directory created in lib/index.js, not its editable title.
    const workspace = items.find(item => /(?:^|[\\/])nightshift-workspace[\\/]?$/.test(item.path))
    const members = workspace?.sessionIds ?? []
    if (members === previous) return
    const before = previous
    previous = members
    // Never re-sort existing conversations on startup or plugin reload.
    if (!before || !workspace) return
    const known = new Set([...before, ...archivedSessionIds, ...pinnedSessionIds])
    const added = members.filter(id => !known.has(id))
    if (!added.length) return

    // The sidebar registration shares its live view store. Use its manual-only
    // action, not Pin (global) or setSessionOrder (switches the user's mode).
    const entry = ctx.slots.entries('sidebar.workspaces')[0]
    const view = entry?.store?.create?.()
    const snapshot = view?.getSnapshot?.()
    if (snapshot?.orderBy !== 'manual' || !view.actions?.syncSessionOrders) return
    const fresh = new Set(added)
    const orders = {}
    for (const key of [workspace.workspaceId, '__flat_session_order__']) {
      const saved = snapshot.sessionOrderByAccount[key] ?? []
      orders[key] = [...added, ...saved.filter(id => !fresh.has(id))]
    }
    view.actions.syncSessionOrders(orders)
  }
  update()
  return workspaces.subscribe(update)
}
