// The page's end of the way to the program `qara` (the repository `qara-cli`): finds its bridge, links this browser, answers calls.
import { PORTS, PROTOCOL, type AgentId, type ChatMessage, type ChatView, type FromTab, type ToolInfo, type ToTab } from './protocol'
import type { ToolAnswer } from './tools'

/**
 * `off`: this browser is not linked, and local addresses are left alone. `searching`: linked, no bridge runs.
 * `updatePackage`, `updatePage`: one side is too old for the other.
 */
export type LinkState = 'off' | 'searching' | 'connected' | 'updatePackage' | 'updatePage'
export type PairResult = 'linked' | 'wrongCode' | 'noBridge' | 'outdated'

export interface AgentLinkOptions {
  tools: readonly ToolInfo[]
  /** `message`: the message of the chat it is done for; `signal`: the user stopped the answer. */
  call(name: string, args: Record<string, unknown> | undefined, about: { message?: string; signal: AbortSignal }): Promise<ToolAnswer>
  key: { get(): string | null; set(key: string | null): void }
  lookedAt?: () => number
  /** The conversation of this tab, kept over a reload. */
  chatId?: { get(): string | null; set(id: string): void }
  open?: (url: string) => WebSocket
  ports?: readonly number[]
  retry?: number | (() => number)
  /** How often a page tries the code it made. */
  awaitEvery?: number
  /** A browser that asks for the permission keeps the connection waiting until the user answers. */
  openLimit?: number
}

type Found = { kind: 'connected' } | { kind: 'unlinked' } | { kind: 'wrongCode' } | { kind: 'outdated'; protocol: number } | { kind: 'none' }

const HELLO_LIMIT = 5000

export class AgentLink {
  state: LinkState = 'off'
  /** The conversation as the bridge tells it; null when the bridge has no chat, undefined while it has not said. */
  chat: ChatView | null | undefined
  private readonly calls = new Map<number, AbortController>()
  private socket: WebSocket | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private busy: Promise<unknown> = Promise.resolve()
  /** Codes made here that are waited for. */
  private readonly awaited = new Set<string>()
  private listeners = new Set<() => void>()

  constructor(private readonly options: AgentLinkOptions) {}

  on(_event: 'change', cb: () => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /** Looks for the bridge from now on, if this browser is linked. */
  start(): Promise<void> { return this.inTurn(() => this.search()) }

  /** Links this browser by the code the package shows. */
  pair(code: string): Promise<PairResult> {
    return this.inTurn(async () => {
      clearTimeout(this.timer)
      let seen: PairResult = 'noBridge'
      for (const port of this.options.ports ?? PORTS) {
        const found = await this.tryPort(port, code)
        if (found.kind === 'connected') return 'linked'
        if (found.kind === 'wrongCode') seen = 'wrongCode'
        else if (found.kind === 'outdated' && seen === 'noBridge') { this.outdated(found.protocol); seen = 'outdated' }
      }
      if (this.options.key.get()) this.again()
      return seen
    })
  }

  /** Links this browser by a code made here, as soon as the user has run the command with it. Returns what ends the waiting. */
  await(code: string): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined, over = false
    const ask = async () => {
      // the wait may have ended while an earlier search went on
      if (over || this.state === 'connected') return
      if (await this.pair(code) !== 'linked' && !over) timer = setTimeout(ask, this.options.awaitEvery ?? 2000)
    }
    this.awaited.add(code)
    void ask()
    return () => { over = true; clearTimeout(timer); this.awaited.delete(code) }
  }

  /** Forgets the bridge, and the bridge forgets this browser. */
  unlink(): void {
    this.send({ type: 'forget' })
    this.release()
    this.options.key.set(null)
  }

  /** The key was removed, here or in another tab. */
  release(): void {
    clearTimeout(this.timer)
    const { socket } = this
    this.socket = null
    socket?.close()
    this.set('off')
  }

  /** The user looks at this tab: it gets the calls. */
  looked(): void { this.send({ type: 'looked', at: this.lookedAt() }) }

  // ---------- the chat ----------

  /** False when there is nobody to take the message. */
  say(agent: AgentId, message: ChatMessage): boolean { return !!this.chat && this.send({ type: 'chatSend', agent, message }) }
  dropMessage(id: string): void { this.send({ type: 'chatDrop', id }) }
  stopAnswer(): void { this.send({ type: 'chatStop' }) }
  newChat(): void { this.send({ type: 'chatNew' }) }

  private hear(message: Extract<ToTab, { type: 'chat' | 'chatItem' | 'chatState' }>): void {
    if (message.type === 'chat') {
      this.chat = message.chat
      if (message.chat) this.options.chatId?.set(message.chat.id)
    } else if (!this.chat) return
    else if (message.type === 'chatItem') this.chat.items[message.at] = message.item
    else Object.assign(this.chat, { agent: message.agent, status: message.status, queue: message.queue })
    this.tell()
  }

  private lookedAt() { return this.options.lookedAt?.() ?? 0 }
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.busy.then(work)
    this.busy = done.catch(() => {})
    return done
  }
  private set(state: LinkState): void {
    if (state !== 'connected') {
      this.chat = undefined
      for (const call of this.calls.values()) call.abort()
      this.calls.clear()
    }
    if (state === this.state) return
    this.state = state
    this.tell()
  }
  private tell(): void { for (const cb of this.listeners) cb() }
  private outdated(theirs: number) { this.set(theirs < PROTOCOL ? 'updatePackage' : 'updatePage') }
  private send(message: FromTab, socket = this.socket): boolean {
    if (socket?.readyState !== 1) return false
    socket.send(JSON.stringify(message))
    return true
  }

  private async search(): Promise<void> {
    clearTimeout(this.timer)
    if (this.socket || !this.options.key.get()) return
    let refused = 0, state: LinkState = 'searching'
    for (const port of this.options.ports ?? PORTS) {
      const found = await this.tryPort(port)
      if (found.kind === 'connected') return
      if (found.kind === 'unlinked') refused++
      if (found.kind === 'outdated') state = found.protocol < PROTOCOL ? 'updatePackage' : 'updatePage'
    }
    if (!this.options.key.get()) return this.set('off')
    // the bridge no longer knows this browser: all were unlinked
    if (refused && state === 'searching' && !this.awaited.size) { this.options.key.set(null); return this.set('off') }
    this.set(state)
    this.again()
  }
  private again() {
    clearTimeout(this.timer)
    const { retry = 10_000 } = this.options
    this.timer = setTimeout(() => void this.start(), typeof retry === 'number' ? retry : retry())
  }

  private tryPort(port: number, code?: string): Promise<Found> {
    return new Promise((resolve) => {
      let socket: WebSocket
      try { socket = (this.options.open ?? ((url) => new WebSocket(url)))(`ws://127.0.0.1:${port}/tab`) } catch { return resolve({ kind: 'none' }) }
      const done = (found: Found) => {
        clearTimeout(timer)
        resolve(found)
        if (found.kind !== 'connected') socket.close()
      }
      let timer = setTimeout(() => done({ kind: 'none' }), this.options.openLimit ?? 60_000)
      socket.onopen = () => {
        clearTimeout(timer)
        timer = setTimeout(() => done({ kind: 'none' }), HELLO_LIMIT)
        const key = this.options.key.get()
        this.send({ type: 'hello', protocol: PROTOCOL, ...(key && code === undefined && { key }), lookedAt: this.lookedAt() }, socket)
      }
      socket.onclose = () => {
        done({ kind: 'none' })
        if (this.socket !== socket) return
        this.socket = null
        this.set('searching')
        void this.start()
      }
      socket.onmessage = ({ data }) => {
        let message: ToTab
        try { message = JSON.parse(String(data)) } catch { return socket.close() }
        switch (message.type) {
          case 'pair': if (code === undefined) done({ kind: 'unlinked' }); else this.send({ type: 'code', code }, socket); break
          case 'wrongCode': done({ kind: 'wrongCode' }); break
          case 'outdated': done({ kind: 'outdated', protocol: message.protocol }); break
          case 'paired': this.options.key.set(message.key); break
          case 'welcome': {
            const before = this.socket
            this.socket = socket
            before?.close()
            this.send({ type: 'tools', tools: this.options.tools })
            this.send({ type: 'chatOpen', id: this.options.chatId?.get() ?? undefined })
            this.set('connected')
            done({ kind: 'connected' })
            break
          }
          case 'call': void this.answer(socket, message); break
          case 'cancel': this.calls.get(message.id)?.abort(); break
          case 'chat': case 'chatItem': case 'chatState': if (this.socket === socket) this.hear(message)
        }
      }
    })
  }

  private async answer(socket: WebSocket, { id, name, args, message }: Extract<ToTab, { type: 'call' }>): Promise<void> {
    let answer: ToolAnswer
    const call = new AbortController()
    this.calls.set(id, call)
    try { answer = await this.options.call(name, args, { message, signal: call.signal }) }
    catch (e) { answer = { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true } }
    if (this.calls.get(id) === call) this.calls.delete(id)
    this.send({ type: 'answer', id, answer }, socket)
  }
}
