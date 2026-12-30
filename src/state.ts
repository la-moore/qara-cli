// Files in ~/.qara: how processes of the package find each other, and which browsers are linked.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentId } from './shared/protocol.ts'

export interface BridgeInfo { port: number; pid: number; key: string }
interface Browser { hash: string; site: string }

export const newKey = () => randomBytes(32).toString('base64url')
const hashOf = (key: string) => createHash('sha256').update(key).digest('hex')
export function sameKey(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(hashOf(a)), Buffer.from(hashOf(b)))
}

export class State {
  readonly dir: string

  constructor(dir = join(homedir(), '.qara')) { this.dir = dir }

  private read<T>(name: string): T | null {
    try { return JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as T } catch { return null }
  }

  /** Whole or not at all, and only for this user. */
  private write(name: string, value: unknown): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.dir, 0o700)
    const path = join(this.dir, name), draft = `${path}.${process.pid}`
    writeFileSync(draft, JSON.stringify(value), { mode: 0o600 })
    renameSync(draft, path)
  }

  bridge(): BridgeInfo | null { return this.read<BridgeInfo>('bridge.json') }
  setBridge(info: BridgeInfo): void { this.write('bridge.json', info) }
  /** Only one's own: another process may have taken over. */
  clearBridge(key: string): void {
    if (this.bridge()?.key === key) rmSync(join(this.dir, 'bridge.json'), { force: true })
  }

  /** The process of the service, for it to be stopped where the system does not keep it. */
  service(): number | null { return this.read<{ pid: number }>('service.json')?.pid ?? null }
  setService(pid: number): void { this.write('service.json', { pid }) }
  get log(): string { return join(this.dir, 'qara.log') }

  /** Addresses of Qara CAD trusted besides the public one. */
  sites(): string[] { return this.read('sites.json') ?? [] }
  setSites(sites: string[]): void { this.write('sites.json', sites) }

  /** Where the programs of the agents were when Qara was installed. */
  programs(): Partial<Record<AgentId, string>> { return this.read('agents.json') ?? {} }
  setPrograms(programs: Partial<Record<AgentId, string>>): void { this.write('agents.json', programs) }

  private browsers(): Browser[] {
    const list = this.read<Browser[]>('browsers.json')
    return Array.isArray(list) ? list : []
  }
  hasBrowsers(): boolean { return this.browsers().length > 0 }
  /** A key works only on the site it was given to. */
  knows(key: string, site: string): boolean {
    const hash = hashOf(key)
    return this.browsers().some((b) => b.hash === hash && b.site === site)
  }
  link(site: string): string {
    const key = newKey()
    this.write('browsers.json', [...this.browsers(), { hash: hashOf(key), site }])
    return key
  }
  unlink(key: string): void { this.write('browsers.json', this.browsers().filter((b) => b.hash !== hashOf(key))) }
  unlinkAll(): void { this.write('browsers.json', []) }
}
