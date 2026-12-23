import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createTeamClient } from '../lib/team-client.js'
import { ledgerDomain } from '../lib/team-ledger.js'

const dir = await mkdtemp(join(tmpdir(), 'nightshift-reconnect-'))
const seen = new Map()
let ledger
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const { action, args, user } = JSON.parse(raw)
  const count = (seen.get(action) ?? 0) + 1
  seen.set(action, count)
  let result = { user, serverId: 'team' }
  if (action === 'record') result = await ledger(action, args, user)
  if (action === 'record' && count === 1) {
    // Drop the response after commit and reopen from disk before retry.
    ledger = await ledgerDomain({ dir, logger: console })
    return res.destroy()
  }
  if (action === 'submit' || (action === 'list' && count === 1)) return res.destroy()
  res.setHeader('connection', 'close')
  res.end(JSON.stringify({ version: 2, result }))
})
const close = () => new Promise(resolve => server.close(resolve))
try {
  ledger = await ledgerDomain({ dir, logger: console })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const client = await createTeamClient({ dir, logger: console })
  await client.configure({ url: `http://127.0.0.1:${port}`, user: 'pilot' })
  await close()
  const write = client.call('settings', 'save')
  await wait(400)
  server.listen(port, '127.0.0.1')
  await write
  assert.equal(seen.get('save'), 1)
  await client.call('knowledge', 'list')
  assert.equal(seen.get('list'), 2)
  await assert.rejects(client.call('submissions', 'submit'), /写入结果未知/)
  assert.equal(seen.get('submit'), 1)
  const id = randomUUID()
  const run = { id, status: 'finished', plan: { id, tasks: [{ id: 't', job: { id: 'j' }, steps: [] }] }, tasks: { t: { status: 'accepted', results: [] } } }
  await client.call('ledger', 'record', { row: { runId: id }, run })
  assert.equal(seen.get('record'), 2)
  assert.equal((await ledger('snapshot', {})).data.runs.length, 1)
  console.log('Restart reconnect, lost reply, no ambiguous write replay and persisted run deduplication passed')
} finally {
  if (server.listening) await close()
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}
