import { fail } from '../lib/model.js'
import { idleTracker } from '../lib/resource-view.js'
import { createCollector } from './collector.js'
import { createClaims } from './claims.js'

export async function createResources(options) {
  const claims = await createClaims(options)
  const tracker = idleTracker()
  const collector = await createCollector({ ...options, onSnapshot: sample => tracker.observe(sample, claims.active()) })
  function dispatch(action, args, user) {
    switch (action) {
      case 'read': {
        const sample = collector.read(args.force === true)
        const active = claims.active()
        return { ...sample, claims: sample.stale ? active : active.map(tracker.annotate) }
      }
      case 'claim': return claims.claim(args, user)
      case 'release': return claims.release(args, user)
      case 'history': return claims.history(args)
      default: throw fail('invalid-request', '未知服务器操作')
    }
  }
  return { dispatch, close: collector.close }
}
