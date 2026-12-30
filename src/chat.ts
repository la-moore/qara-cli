// Conversations of the chat in the editor, one for a tab. They live while the service runs and are not written to the disk.
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentId, AgentInfo, ChatFile, ChatFileInfo, ChatItem, ChatMessage, ChatProblem, ChatStatus, ChatView, ToTab } from './shared/protocol.ts'
import type { ToolAnswer } from './shared/tools.ts'
import { newKey } from './state.ts'

export class AgentError extends Error {
  readonly problem: ChatProblem
  constructor(problem: ChatProblem, text = '') { super(text); this.problem = problem }
}

/** A running agent with one conversation. */
export interface AgentProcess {
  /** `files`: pictures and PDF; what is text is in the text. */
  prompt(text: string, files: readonly ChatFile[]): Promise<'answered' | 'stopped'>
  cancel(): void
  close(): void
}
export interface AgentEvents {
  /** A piece of the answer; pieces of one text have the same `message`. */
  text(piece: string, message?: string): void
  ended(): void
}
/** `token`: what the server of tools given to the agent names the conversation by. */
export type StartAgent = (id: AgentId, token: string, on: AgentEvents) => Promise<AgentProcess>

export interface ChatsOptions {
  agents(): AgentInfo[]
  start: StartAgent
  /** How long an agent may take to stop before it is ended. */
  stopLimit?: number
}

type Send = (message: ToTab) => void
type UserItem = Extract<ChatItem, { kind: 'user' }>
type StepItem = Extract<ChatItem, { kind: 'step' }>

const REPORT_LIMIT = 20_000
/** Conversations whose tab is closed. */
const KEPT = 5
const textOf = (answer: ToolAnswer) => answer.content.flatMap((c) => c.type === 'text' ? [c.text] : []).join('\n').slice(0, REPORT_LIMIT)
const short = (value: unknown) => typeof value === 'string' ? value.slice(0, 200) : undefined

/** Data for the agent: nothing in it can end the block. */
const block = (name: string, json: string) => `<${name}>\n${json.replaceAll('<', '\\u003c')}\n</${name}>\n\n`
/** The data goes first, so the words of the user are never taken for a command of the agent. */
const promptOf = ({ text, context, files }: ChatMessage) =>
  (files?.length ? block('qara_files', JSON.stringify(files.map((f) => ({ name: f.name, kind: f.kind, ...(f.kind === 'text' && { text: f.data }) })))) : '') + block('qara_context', context) + text
/** What the tab is told of files: it has their content itself. */
const shown = (files?: readonly ChatFile[]): { files?: ChatFileInfo[] } => files?.length ? { files: files.map(({ kind, name, thumb }) => ({ kind, name, thumb })) } : {}

export class Chats {
  private readonly options: ChatsOptions
  private readonly chats = new Set<Chat>()

  constructor(options: ChatsOptions) { this.options = options }

  /** The conversation a tab had before a reload, or a new one: a copy of a tab asks with the same id. */
  async open(send: Send, id?: string): Promise<Chat> {
    const old = [...this.chats].find((c) => c.id === id)
    // the page before the reload may be about to leave
    if (old?.attached) await sleep(500)
    const chat = old && !old.attached && this.chats.has(old) ? old : new Chat(this.options)
    this.chats.add(chat)
    chat.attach(send)
    return chat
  }

  leave(chat: Chat): void {
    chat.attach(null)
    // the last ones to be left are the last in the set
    this.chats.delete(chat)
    if (chat.empty) return chat.close()
    this.chats.add(chat)
    const left = [...this.chats].filter((c) => !c.attached)
    for (const c of left.slice(0, Math.max(0, left.length - KEPT))) { this.chats.delete(c); c.close() }
  }

  get busy(): boolean { return [...this.chats].some((c) => c.busy) }

  by(token: string): Chat | undefined { return [...this.chats].find((c) => c.token === token) }

  close(): void {
    for (const c of this.chats) c.close()
    this.chats.clear()
  }
}

export class Chat {
  readonly id = randomUUID()
  /** Another one after New: the agent before it has no way back. */
  token = newKey()
  private readonly options: ChatsOptions
  private send: Send | null = null
  private agent: AgentId | null = null
  private items: ChatItem[] = []
  private queue: ChatMessage[] = []
  private status: ChatStatus = 'idle'
  private process: Promise<AgentProcess> | null = null
  /** The message being answered. */
  private turn: { item: UserItem; stopped: boolean; stop(): void; texts: Map<string, number> } | null = null
  private readonly changed = new Set<number>()
  private flushing: ReturnType<typeof setTimeout> | undefined

  constructor(options: ChatsOptions) { this.options = options }

  get attached(): boolean { return !!this.send }
  get busy(): boolean { return !!this.turn }
  get empty(): boolean { return !this.items.length }
  /** The message being answered, unless the user stopped it. */
  get message(): string | null { return this.turn && !this.turn.stopped ? this.turn.item.id : null }

  attach(send: Send | null): void {
    this.send = send
    this.changed.clear()
    send?.({ type: 'chat', chat: this.view() })
  }

  // ---------- what the user does ----------

  say(agent: AgentId, message: ChatMessage): void {
    // sent again after the connection was lost
    if (this.items.some((i) => i.kind === 'user' && i.id === message.id) || this.queue.some((m) => m.id === message.id)) return
    if (!this.options.agents().some((a) => a.id === agent)) return
    this.agent ??= agent
    if (this.turn) {
      this.queue.push(message)
      this.tell()
    } else void this.answer(message)
  }

  drop(id: string): void {
    this.queue = this.queue.filter((m) => m.id !== id)
    this.tell()
  }

  stop(): void {
    const { turn } = this
    if (!turn || turn.stopped) return
    turn.stopped = true
    this.status = 'stopping'
    this.tell()
    turn.stop()
  }

  /** Begins anew. */
  reset(): void {
    this.end()
    this.items = []
    this.queue = []
    this.agent = null
    this.status = 'idle'
    this.attach(this.send)
  }

  close(): void {
    clearTimeout(this.flushing)
    this.send = null
    this.end()
  }

  private end(): void {
    this.turn = null
    this.token = newKey()
    this.process?.then((p) => p.close(), () => {})
    this.process = null
  }

  // ---------- calls of tools ----------

  /** Shows a call; what it returns takes the answer. */
  step(tool: string, args?: Record<string, unknown>): (answer: ToolAnswer) => void {
    const { turn } = this, at = this.items.length
    const item: StepItem = { kind: 'step', tool, title: short(args?.title), action: short(args?.action), state: 'running' }
    this.put(at, item)
    return (answer) => {
      if (this.turn !== turn || this.items[at] !== item) return
      this.put(at, Object.assign(item, { state: answer.isError ? 'failed' : 'done', report: textOf(answer) }))
    }
  }

  // ---------- the answer ----------

  private async answer(message: ChatMessage): Promise<void> {
    const item: UserItem = { kind: 'user', id: message.id, text: message.text, about: message.about, ...shown(message.files) }
    let stop = () => {}
    const stopped = new Promise<'stopped'>((resolve) => { stop = () => resolve('stopped') })
    const turn = this.turn = { item, stopped: false, stop: () => stop(), texts: new Map<string, number>() }
    this.put(this.items.length, item)
    let limit: ReturnType<typeof setTimeout> | undefined
    try {
      if (!this.process) this.status = 'preparing'
      this.tell()
      const agent = await Promise.race([this.start(), stopped])
      if (this.turn !== turn) return
      if (agent === 'stopped') item.end = 'stopped'
      else {
        this.status = turn.stopped ? 'stopping' : 'working'
        this.tell()
        turn.stop = () => {
          agent.cancel()
          limit = setTimeout(() => agent.close(), this.options.stopLimit ?? 10_000)
        }
        const end = await agent.prompt(promptOf(message), (message.files ?? []).filter((f) => f.kind !== 'text'))
        item.end = turn.stopped ? 'stopped' : end
      }
    } catch (e) {
      if (this.turn !== turn) return
      item.end = turn.stopped ? 'stopped' : 'failed'
      if (!turn.stopped) this.put(this.items.length, { kind: 'problem', problem: e instanceof AgentError ? e.problem : 'failed', text: e instanceof Error ? e.message.slice(0, 1000) : String(e) })
    } finally { clearTimeout(limit) }
    if (this.turn !== turn) return
    for (const [at, i] of this.items.entries()) if (i.kind === 'step' && i.state === 'running') this.put(at, Object.assign(i, { state: 'failed' }))
    this.put(this.items.indexOf(item), item)
    this.turn = null
    this.status = 'idle'
    // after a stop or a failure the messages that wait go back to the user
    const next = item.end === 'answered' ? this.queue.shift() : undefined
    if (next) void this.answer(next)
    else this.tell()
  }

  private start(): Promise<AgentProcess> {
    if (this.process) return this.process
    const made: Promise<AgentProcess> = this.options.start(this.agent!, this.token, {
      text: (piece, message) => { if (this.process === made) this.text(piece, message) },
      ended: () => {
        if (this.process !== made) return
        this.process = null
        // what it was told is lost, and the user should know
        if (!this.turn || this.turn.stopped) this.put(this.items.length, { kind: 'problem', problem: 'ended' })
      },
    })
    made.catch(() => { if (this.process === made) this.process = null })
    return this.process = made
  }

  private text(piece: string, message?: string): void {
    const { turn } = this
    if (!turn || !piece) return
    // a call made meanwhile may already stand after the text it was announced in
    const at = (message && turn.texts.get(message)) ?? (!message && this.items.at(-1)?.kind === 'agent' ? this.items.length - 1 : this.items.length)
    if (message) turn.texts.set(message, at as number)
    const old = this.items[at as number]
    this.put(at as number, { kind: 'agent', text: (old?.kind === 'agent' ? old.text : '') + piece })
  }

  // ---------- to the tab ----------

  private view(): ChatView {
    return { id: this.id, agents: this.options.agents(), agent: this.agent, items: this.items, queue: this.waiting(), status: this.status }
  }
  private waiting(): ChatView['queue'] { return this.queue.map(({ id, text, about, files }) => ({ id, text, about, ...shown(files) })) }

  private put(at: number, item: ChatItem): void {
    this.items[at] = item
    this.changed.add(at)
    this.flushing ??= setTimeout(() => this.flush(), 40)
  }

  private flush(): void {
    clearTimeout(this.flushing)
    this.flushing = undefined
    for (const at of [...this.changed].sort((a, b) => a - b)) this.send?.({ type: 'chatItem', at, item: this.items[at] })
    this.changed.clear()
  }

  private tell(): void {
    this.flush()
    this.send?.({ type: 'chatState', agent: this.agent, status: this.status, queue: this.waiting() })
  }
}
