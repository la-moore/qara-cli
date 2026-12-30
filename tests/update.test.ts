import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyUpdate, checkUpdate, Updater, type UpdateOptions } from '../src/update'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const TARGET = 'linux-x64', FILE = `qara-${TARGET}.gz`
/** A program that tells its version. */
const programOf = (version: string) => `#!/bin/sh\necho ${version}\n`

let dir: string, program: string, files: Record<string, Buffer>, cut: boolean, server: Server, base: string
const asked: { url: string; headers: object }[] = []

function publish(version: string, { key = privateKey, says = version } = {}) {
  const body = gzipSync(programOf(says))
  const latest = Buffer.from(JSON.stringify({ version, files: { [FILE]: { sha256: createHash('sha256').update(body).digest('hex'), size: body.length } } }))
  files = { [FILE]: body, 'latest.json': latest, 'latest.json.sig': Buffer.from(sign(null, latest, key).toString('base64')) }
}
const options = (more: Partial<UpdateOptions> = {}): UpdateOptions => ({ version: '1.2.0', target: TARGET, base, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), ...more })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qara-update-'))
  program = join(dir, 'qara')
  writeFileSync(program, programOf('1.2.0'), { mode: 0o755 })
  cut = false
  asked.length = 0
  server = createServer((req, res) => {
    asked.push({ url: req.url!, headers: req.headers })
    const body = files[req.url!.slice(1)]
    if (!body) return res.writeHead(404).end()
    res.writeHead(200, { 'content-length': body.length })
    if (cut && req.url!.endsWith('.gz')) return res.write(body.subarray(0, 20), () => res.destroy())
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
})
afterEach(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
const kept = () => { expect(readFileSync(program, 'utf8')).toBe(programOf('1.2.0')); expect(readdirSync(dir)).toEqual(['qara']) }

it('replaces the program by a newer one and keeps the old', async () => {
  publish('1.10.0')
  const update = await checkUpdate(options())
  expect(update).toMatchObject({ version: '1.10.0' })
  await applyUpdate(update!, program, options())
  expect(readFileSync(program, 'utf8')).toBe(programOf('1.10.0'))
  expect(readFileSync(`${program}.old`, 'utf8')).toBe(programOf('1.2.0'))
  expect(existsSync(`${program}.new`)).toBe(false)
  // nothing is told of the user
  expect(JSON.stringify(asked)).not.toContain('1.2.0')
})

it('takes only what is signed by our key', async () => {
  publish('1.3.0', { key: generateKeyPairSync('ed25519').privateKey })
  await expect(checkUpdate(options())).rejects.toThrow('signature')
  publish('1.3.0')
  files['latest.json'] = Buffer.from(files['latest.json'].toString().replace('1.3.0', '1.4.0'))
  await expect(checkUpdate(options())).rejects.toThrow('signature')
  publish('1.3.0')
  const update = await checkUpdate(options())
  files[FILE] = gzipSync(programOf('evil'))
  await expect(applyUpdate(update!, program, options())).rejects.toThrow('damaged')
  kept()
})

it('never goes back, and looks for nothing without a key', async () => {
  for (const version of ['1.2.0', '1.1.9', '0.9.0']) { publish(version); expect(await checkUpdate(options())).toBeNull() }
  publish('1.3.0')
  expect(await checkUpdate(options({ target: 'plan9-x64' }))).toBeNull()
  asked.length = 0
  expect(await checkUpdate(options({ publicKey: '' }))).toBeNull()
  expect(asked).toEqual([])
})

it('keeps the old program when the download breaks or the new one does not start', async () => {
  publish('1.3.0')
  const update = await checkUpdate(options())
  cut = true
  await expect(applyUpdate(update!, program, options())).rejects.toThrow()
  kept()
  cut = false
  publish('1.3.0', { says: 'nothing' })
  await expect(applyUpdate((await checkUpdate(options()))!, program, options())).rejects.toThrow('does not start')
  kept()
})

it('waits for the end of the answer, and does not ask again and again', async () => {
  let busy = true, time = 0
  const check = vi.fn(async () => ({ version: '1.3.0', sha256: '', size: 0 })), apply = vi.fn(async () => {}), restart = vi.fn()
  const updater = new Updater({ check, apply, restart, busy: () => busy, log: () => {}, now: () => time, poll: 5 })
  const done = updater.look()
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect([apply.mock.calls.length, restart.mock.calls.length]).toEqual([0, 0])
  busy = false
  await done
  expect([apply.mock.calls.length, restart.mock.calls.length]).toEqual([1, 1])

  const none = vi.fn(async () => null), quiet = new Updater({ check: none, apply, restart, busy: () => false, log: () => {}, now: () => time })
  await quiet.look()
  await quiet.look()
  expect(none).toHaveBeenCalledOnce()
  time += 11 * 60_000
  await quiet.look()
  expect(none).toHaveBeenCalledTimes(2)
})
