/** Only the order that owns a task can grant it machines or cards. */
export const taskPool = (task, night) => task?.orderPool ?? night

/** Display only: a union is not permission for any individual task. */
export function combinedPool(night, tasks = []) {
  const cards = new Map()
  for (const pool of [night, ...(night?.orders ?? []), ...tasks.map(task => task.orderPool)]) {
    for (const name of pool?.machines ?? []) {
      const labels = pool.machineCards?.[name]
      // An unrestricted machine stays unrestricted in the overview, in either order.
      if (!Array.isArray(labels)) cards.set(name, null)
      else if (cards.get(name) !== null) {
        if (!cards.has(name)) cards.set(name, new Set())
        for (const label of labels) cards.get(name).add(label)
      }
    }
  }
  return {
    machineFeature: night?.machineFeature ?? '机器',
    machines: [...cards.keys()],
    machineCards: Object.fromEntries([...cards].filter(([, labels]) => labels !== null).map(([name, labels]) => [name, [...labels]])),
  }
}
