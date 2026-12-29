import { fail } from '../lib/model.js'
import { idleTracker } from '../lib/resource-view.js'
import { createCollector } from './collector.js'
import { createClaims } from './claims.js'
import { createEnvironment } from './environment.js'
import { createTopology } from './topology.js'
import { collectorScripts } from './collector-script.js'

const names = (sample, active) => [
  ...sample.servers.map(server => server.name),
  ...active.flatMap(claim => claim.resources.map(resource => resource.machine)),
]

export async function createResources(options) {
  const claims = await createClaims(options)
  const environment = await createEnvironment(options)
  const topology = await createTopology(options)
  const tracker = idleTracker()
  // Collector callbacks run outside the HTTP queue. Serialize them with
  // human edits so neither atomic write can overwrite the other.
  let writing = Promise.resolve()
  function update(action) {
    const result = writing.then(action)
    writing = result.catch(() => {})
    return result
  }
  const collector = await createCollector({ ...options, onSnapshot: sample => update(async () => {
    await claims.observe(sample)
    tracker.observe(sample, claims.visible(sample).filter(row => row.source === 'manual'))
  }) })
  function dispatch(action, args, user) {
    switch (action) {
      case 'read': {
        const sample = collector.read(args.force === true)
        const active = claims.visible(sample)
        return {
          ...sample, claims: sample.stale ? active : active.map(tracker.annotate),
          environment: environment.read(names(sample, active), args),
          topology: topology.read(),
        }
      }
      case 'layout': return topology.layout(args)
      case 'links': return topology.update(args)
      case 'environmentHistory':
      case 'environmentRead':
      case 'directory':
      case 'environmentPreview':
      case 'environmentApply': {
        const sample = collector.read()
        return environment.dispatch(action, args, user, names(sample, claims.visible(sample)))
      }
      case 'claim': return update(() => claims.claim(args, user, collector.read()))
      case 'retract': return update(() => claims.release({ id: args.id, serviceOnly: true }, user))
      case 'release': return update(() => claims.release(args, user))
      case 'history': return claims.history(args)
      default: throw fail('invalid-request', '未知服务器操作')
    }
  }
  return { dispatch, close: collector.close, custom: [topology.dashboard, ...collectorScripts(options, collector)] }
}
