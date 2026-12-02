import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

// On Windows a rename onto a file that another process (an antivirus scan, an
// indexer, a reader) has open fails for a moment with EPERM / EACCES / EBUSY.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const DELAYS = [20, 50, 100, 200, 400, 800]

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** `rename`, retried for a second or two while the target is held open. */
export async function renameRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to)
    } catch (cause) {
      if (!BUSY.has(cause?.code) || attempt >= DELAYS.length) throw cause
      await sleep(DELAYS[attempt])
    }
  }
}

/** Write `data` to `file` through a temporary file next to it, so readers never see half a file. */
export async function writeAtomic(file, data, tmp = `${file}.${process.pid}.${randomUUID()}.tmp`) {
  await mkdir(path.dirname(file), { recursive: true })
  try {
    await writeFile(tmp, data, 'utf8')
    await renameRetry(tmp, file)
  } catch (cause) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw cause
  }
}
