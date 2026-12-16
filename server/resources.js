import { fail } from '../lib/model.js'
import { idleTracker } from '../lib/resource-view.js'
import { createCollector } from './collector.js'
import { createClaims } from './claims.js'
import { createEnvironment } from './environment.js'
import { createTopology } from './topology.js'

const names = (sample, active) => [
  ...sample.servers.map(server => server.name),
  ...active.flatMap(claim => claim.resources.map(resource => resource.machine)),
]

export async function createResources(options) {
  const claims = await createClaims(options)
  const environment = await createEnvironment(options)
  const topology = await createTopology(options)
  const tracker = idleTracker()
  const collector = await createCollector({ ...options, onSnapshot: sample => tracker.observe(sample, claims.active()) })
  function dispatch(action, args, user) {
    switch (action) {
      case 'read': {
        const sample = collector.read(args.force === true)
        const active = claims.active()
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
      case 'environmentApply':
        return environment.dispatch(action, args, user, names(collector.read(), claims.active()))
      case 'claim': return claims.claim(args, user)
      case 'release': return claims.release(args, user)
      case 'history': return claims.history(args)
      default: throw fail('invalid-request', '未知服务器操作')
    }
  }
  return { dispatch, close: collector.close }
}
