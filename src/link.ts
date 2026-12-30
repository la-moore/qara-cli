// The way of a process of this package to the bridge: joins the one that runs, or holds it itself.
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { isCode, PACKAGE, PORTS, PROTOCOL, type ToolInfo } from './shared/protocol.ts'
import type { ToolAnswer } from './shared/tools.ts'
import { listen, refuse, startBridge, UNKNOWN, type Bridge, type BridgeOptions, type FromProcess, type Owner, type ToProcess } from './bridge.ts'
import type { State } from './state.ts'

export interface LinkOptions {
  state: State
  owner: Owner
  sites: readonly string[]
  ports?: readonly number[]
  bridge?: Partial<BridgeOptions>
  /** The token of a conversation: this process serves its agent and never holds the bridge. */
  chat?: string
  /** Only joins a bridge that runs: a command in a terminal. */
  visit?: boolean
  onTools?(tools: readonly ToolInfo[]): void
  onTabs?(count: number): void
  onCode?(code: string, expires: number): void
}

export class Link {
  private readonly options: LinkOptions
  private socket: WebSocket | null = null
  private bridge: Bridge | null = null
  private connecting: Promise<void> | null = null
  private stopped = false
  private next = 1
  private readonly waiting = new Map<number, (answer: ToolAnswer) => void>()
  private readonly resets = new Set<() => void>()
  private readonly offers = new Set<{ resolve(): void; reject(e: Error): void }>()

  constructor(options: LinkOptions) { this.options = options }

  /** Who holds the bridge this process is joined to. */
  heldBy: Owner | null = null
  tabs = 0

  /** Whether this process holds the bridge. */
  get holds(): boolean { return !!this.bridge }

  /** An answer or a call goes through the bridge this process holds. */
  get busy(): boolean { return !!this.bridge?.busy }

  start(): Promise<void> {
    return this.connecting ??= this.connect().finally(() => { this.connecting = null })
  }

  stop(): void {
    this.stopped = true
    this.socket?.terminate()
    this.bridge?.close()
  }

  async call(name: string, args?: Record<string, unknown>): Promise<ToolAnswer> {
    try { if (!this.socket) await this.start() } catch (e) { return refuse(e instanceof Error ? e.message : String(e)) }
    return new Promise((resolve) => {
      const id = this.next++
      this.waiting.set(id, resolve)
      this.send({ type: 'call', id, name, args })
    })
  }

  askCode(): void { this.send({ type: 'code' }) }

  /** Lets the browser in whose page this code was made link itself, for five minutes. */
  async offerCode(code: string): Promise<void> {
    if (!isCode(code)) throw new Error('A code has six digits')
    if (!this.socket) await this.start()
    return new Promise((resolve, reject) => { this.offers.add({ resolve, reject }); this.send({ type: 'offer', code }) })
  }

  reset(): Promise<void> {
    return new Promise((resolve) => { this.resets.add(resolve); this.send({ type: 'reset' }) })
  }

  private send(message: FromProcess): void { this.socket?.send(JSON.stringify(message)) }

  private async connect(): Promise<void> {
    const { state, owner } = this.options, ports = this.options.ports ?? PORTS
    const taken = new Set<number>()
    for (let round = 0; round < 100 && !this.stopped; round++) {
      const info = state.bridge()
      const joined = info && await this.join(info.port, info.key)
      if (this.options.chat !== undefined) {
        if (joined) return
        throw new Error('The conversation has ended')
      }
      if (this.options.visit) {
        if (joined) return
        throw new Error(`Qara is not running on this computer. Run \`${PACKAGE} setup\``)
      }
      if (joined) {
        // `mcp` gives way to the service
        if (owner !== 'service' || joined === 'service' || this.bridge) return
        this.send({ type: 'yield' })
        await new Promise<void>((resolve) => this.socket ? this.socket.once('close', () => resolve()) : resolve())
        continue
      }
      const port = ports.find((p) => !taken.has(p))
      if (port === undefined) throw new Error(`Ports ${ports.join(', ')} are taken by other programs`)
      try {
        const bridge = await startBridge({ ...this.options.bridge, state, owner, sites: this.options.sites, port })
        this.bridge = bridge
        void bridge.closed.then(() => { if (this.bridge === bridge) this.bridge = null })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
        // another process of ours may be starting right now; anything else is another program
        if (round > 20 || !await isBridge(port)) taken.add(port)
        await sleep(50 + Math.random() * 100)
      }
    }
    if (!this.stopped) throw new Error('Could not start the bridge to Qara CAD')
  }

  /** The owner of the bridge there, or null when this is not the one. */
  private join(port: number, key: string): Promise<Owner | null> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/process`, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 3000, maxPayload: 128 * 1024 * 1024 })
      socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL, sites: [...this.options.sites], chat: this.options.chat } satisfies FromProcess)))
      socket.on('close', () => { resolve(null); if (this.socket === socket) this.lost() })
      listen<ToProcess>(socket, (m) => {
        switch (m.type) {
          case 'welcome':
            this.socket = socket
            this.heldBy = m.owner
            this.tabs = m.tabs
            this.options.onTabs?.(m.tabs)
            resolve(m.owner)
            break
          case 'outdated': reject(new Error(`Another version of ${PACKAGE} is running. Ask the user to run \`${PACKAGE} update\`, then to close all agents and start them again`)); break
          case 'answer': this.waiting.get(m.id)?.(m.answer); this.waiting.delete(m.id); break
          case 'tools': this.options.onTools?.(m.tools); break
          case 'tabs': this.options.onTabs?.(m.count); break
          case 'code': this.options.onCode?.(m.code, m.expires); break
          case 'offered': for (const o of this.offers) o.resolve(); this.offers.clear(); break
          case 'reset': for (const done of this.resets) done(); this.resets.clear()
        }
      })
    })
  }

  /** The holder of the bridge ended: whoever is first becomes the next. */
  private lost(): void {
    this.socket = null
    for (const resolve of this.waiting.values()) resolve(refuse(`The connection to Qara CAD was lost. ${UNKNOWN}`))
    this.waiting.clear()
    for (const o of this.offers) o.reject(new Error('The connection to the bridge was lost'))
    this.offers.clear()
    this.options.onTabs?.(0)
    if (this.stopped || this.connecting || this.options.visit || this.options.chat !== undefined) return
    // a new service needs a moment to take the port
    void sleep(300 + Math.random() * 300).then(() => this.stopped ? undefined : this.start()).catch(() => {})
  }
}

async function isBridge(port: number): Promise<boolean> {
  try { return await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) })).text() === PACKAGE } catch { return false }
}
