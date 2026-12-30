// Takes a newer version of this program, only when it is signed by our key.
import { execFile } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { copyFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'

/** Public files of the releases; the installers (`public/` of `qara-cad`) take them from here too. */
export const RELEASES = 'https://github.com/la-moore/qara-cli/releases/latest/download/'
/** Ed25519, SPKI in base64: `node release.mjs --new-key` makes the pair. While it is empty no update is looked for. */
export const PUBLIC_KEY = 'MCowBQYDK2VwAyEAYhVrLic7AB2m/smLUAXJcfBx1/78PFF3UV1gMpz/oJY='

export const TARGET = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

export interface UpdateOptions { version: string; target: string; base: string; publicKey: string }
export interface Update { version: string; sha256: string; size: number }

const fileOf = (target: string) => `qara-${target}.gz`

async function download(url: string, limit: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(limit) })
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

/** The newer version there is for this system. */
export async function checkUpdate({ version, target, base, publicKey }: UpdateOptions): Promise<Update | null> {
  if (!publicKey) return null
  const [latest, signature] = await Promise.all(['latest.json', 'latest.json.sig'].map((f) => download(base + f, 30_000)))
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' })
  if (!verify(null, latest, key, Buffer.from(signature.toString(), 'base64'))) throw new Error('The signature of the update is wrong')
  const told = JSON.parse(latest.toString()) as { version: string; files: Record<string, { sha256: string; size: number }> }
  const file = told.files[fileOf(target)]
  return file && /^\d+\.\d+\.\d+$/.test(told.version) && newer(told.version, version) ? { version: told.version, ...file } : null
}

/** Puts the new program in place of `program`, whole or not at all. The old one stays beside as `.old`. */
export async function applyUpdate(update: Update, program: string, { target, base }: UpdateOptions): Promise<void> {
  // Windows starts only a file with this ending
  const draft = program.endsWith('.exe') ? `${program.slice(0, -4)}.new.exe` : `${program}.new`, old = `${program}.old`
  const body = await download(base + fileOf(target), 15 * 60_000)
  if (createHash('sha256').update(body).digest('hex') !== update.sha256) throw new Error('The update is damaged')
  try {
    writeFileSync(draft, gunzipSync(body), { mode: 0o755 })
    let said = ''
    try { said = (await promisify(execFile)(draft, ['--version'], { timeout: 60_000, windowsHide: true })).stdout.trim() } catch { /* Told below. */ }
    if (said !== update.version) throw new Error(`Version ${update.version} does not start on this computer`)
    if (process.platform === 'win32') {
      // a program that runs can be renamed there, not replaced
      rmSync(old, { force: true })
      renameSync(program, old)
      try { renameSync(draft, program) } catch (e) { renameSync(old, program); throw e }
    } else {
      copyFileSync(program, old)
      renameSync(draft, program)
    }
  } finally { rmSync(draft, { force: true }) }
}

export interface UpdaterOptions {
  check(): Promise<Update | null>
  apply(update: Update): Promise<void>
  /** An answer or a call is on its way. */
  busy(): boolean
  /** Starts the new program in place of this one. */
  restart(): void
  log(text: string): void
  now?(): number
  poll?: number
}

const DAY = 24 * 60 * 60_000
/** A page that is newer asks for the bridge every few seconds. */
const PAUSE = 10 * 60_000

export class Updater {
  private readonly options: UpdaterOptions
  private last = -Infinity
  constructor(options: UpdaterOptions) { this.options = options }

  /** Looks now, soon after the start, and then once a day. */
  start(): void {
    setTimeout(() => void this.look(), 60_000).unref()
    setInterval(() => void this.look(), DAY).unref()
  }

  async look(): Promise<void> {
    const { check, apply, restart, log, now = Date.now } = this.options
    if (now() - this.last < PAUSE) return
    this.last = now()
    try {
      const update = await check()
      if (!update) return
      await this.idle()
      await apply(update)
      log(`Updated to ${update.version}`)
      await this.idle()
      restart()
    } catch (e) { log(`Not updated: ${e instanceof Error ? e.message : e}`) }
  }

  private async idle(): Promise<void> { while (this.options.busy()) await sleep(this.options.poll ?? 1000) }
}
