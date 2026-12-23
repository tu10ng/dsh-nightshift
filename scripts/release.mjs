import { build } from 'esbuild'
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { assets, channel, digest, isPreview, loaderVersion, reservedVersion, validVersion } from '../release/verify.mjs'

const [version, destination, notesFile] = process.argv.slice(2)
if (!validVersion(version) || reservedVersion(version) || !destination || !notesFile) throw new Error('用法：node scripts/release.mjs 0.7.0 输出目录 更新说明.md')
const notes = (await readFile(notesFile, 'utf8')).trim()
if (!notes || Buffer.byteLength(notes) > 24000) throw new Error('请提供不超过 24 KB 的更新说明')
const key = createPrivateKey(process.env.NIGHTSHIFT_SIGNING_KEY || '')
if (key.asymmetricKeyType !== 'ed25519') throw new Error('需要 Ed25519 私钥')
delete process.env.NIGHTSHIFT_SIGNING_KEY
const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' })
const out = path.resolve(destination)
await mkdir(out, { recursive: true })
const preview = isPreview(version)
const pkg = JSON.parse(await readFile('package.json'))
const bundle = async entry => (await build({ entryPoints: [entry], platform: 'node', target: 'node22', format: 'esm', bundle: true,
  write: false, define: { NIGHTSHIFT_RELEASE_VERSION: JSON.stringify(version),
    NIGHTSHIFT_RELEASE_TRUST: JSON.stringify({ key: publicKey, ...pkg.engines }) } })).outputFiles[0].text
const files = { 'backend.mjs': await bundle('lib/index.js'), 'browser.js': await readFile('lib/client.js', 'utf8') }
await writeFile(path.join(out, 'runtime.gz'), gzipSync(JSON.stringify(files)))
if (!preview) {
  const temp = await mkdtemp(path.join(tmpdir(), 'nightshift-pack-'))
  const plugin = path.join(temp, 'package')
  await mkdir(path.join(plugin, 'initial'), { recursive: true })
  const manifest = { name: pkg.name, version, license: pkg.license, type: 'module', engines: pkg.engines, dsh: pkg.dsh,
    exports: { ...pkg.exports, '.': './loader.mjs', './client': './client.js' } }
  await writeFile(path.join(plugin, 'package.json'), JSON.stringify(manifest, null, 2))
  await writeFile(path.join(plugin, 'public.pem'), publicKey)
  for (const name of ['locale', 'cordis.patch.yml', 'icon.svg']) await cp(name, path.join(plugin, name), { recursive: true })
  for (const name of ['client.js', 'loader.mjs', 'selection.mjs', 'verify.mjs']) await cp(`release/${name}`, path.join(plugin, name))
  await cp('lib/atomic.js', path.join(plugin, 'atomic.js'))
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(plugin, 'initial', name), content)
  await writeFile(path.join(out, 'server.mjs'), await bundle('server/index.js'))
  const tar = spawnSync('tar', ['-czf', 'plugin.tgz', '-C', temp, 'package'], { cwd: out, stdio: 'inherit' })
  if (tar.status !== 0) throw tar.error || new Error('插件打包失败')
  const manager = { 'index.mjs': await bundle('manager/index.mjs'), 'worker.mjs': await readFile('manager/worker.mjs', 'utf8'),
    'index.html': await readFile('manager/index.html', 'utf8') }
  await writeFile(path.join(out, 'manager.gz'), gzipSync(JSON.stringify(manager)))
  await writeFile(path.join(out, 'public.pem'), publicKey)
}
const hashes = {}
for (const name of preview ? ['runtime.gz'] : [...assets, 'manager.gz']) hashes[name] = digest(await readFile(path.join(out, name)))
function signed(info) {
  const payload = JSON.stringify(info)
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') }
}
const common = { format: 1, channel, protocol: 2, data: 1, ...pkg.engines }
// 0.8.0/1 require all three digest fields but only materialize runtime.gz.
// Bind every field to the same runtime, never to an installable server or plugin.
const hotLoader = preview ? signed({ ...common, version: loaderVersion(version), preview: version, loader: 1, notes: version,
  files: Object.fromEntries(assets.map(name => [name, hashes['runtime.gz']])) }) : undefined
await writeFile(path.join(out, 'release.json'), JSON.stringify(signed({ ...common, version, loader: preview ? 2 : 1, notes, files: hashes, hotLoader })))
// Fixed names only. The importing machine supplies its own trusted public key.
const offline = {}
for (const name of ['release.json', ...Object.keys(hashes)]) offline[name] = await readFile(path.join(out, name), 'base64')
await writeFile(path.join(out, 'update.nightshift'), JSON.stringify(offline))
