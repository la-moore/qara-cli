// The one server on this computer that tabs of Qara and processes of this package connect to. It knows nothing of CAD.
import { createServer, type IncomingMessage } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { isCode, newCode, PACKAGE, PROTOCOL, type FromTab, type ToolInfo, type ToTab } from './shared/protocol.ts'
import type { ToolAnswer } from './shared/tools.ts'
import type { Chat, Chats } from './chat.ts'
import { newKey, sameKey, type State } from './state.ts'

export type FromProcess =
  /** `chat`: the process serves the agent of a conversation, named by its token. */
  | { type: 'hello'; protocol: number; sites: string[]; chat?: string }
  | { type: 'call'; id: number; name: string; args?: Record<string, unknown> }
  /** Asks for a code to show to the user. */
  | { type: 'code' }
  /** Takes the code a page made, in place of the one before. */
  | { type: 'offer'; code: string }
  /** Asks the owner to let another process hold the bridge. */
  | { type: 'yield' }
  /** Unlinks all browsers. */
  | { type: 'reset' }

export type ToProcess =
  | { type: 'welcome'; owner: Owner; tabs: number }
  | { type: 'outdated'; protocol: number }
  | { type: 'answer'; id: number; answer: ToolAnswer }
  | { type: 'tools'; tools: readonly ToolInfo[] }
  | { type: 'code'; code: string; expires: number }
  | { type: 'offered' }
  | { type: 'tabs'; count: number }
  | { type: 'reset' }

/** `service` runs in the background and stays; `mcp`, started by an agent in a terminal, gives the bridge up to it. */
export type Owner = 'service' | 'mcp'

export interface BridgeOptions {
  state: State
  port: number
  owner: Owner
  sites: readonly string[]
  /** The chat of the editor; only the service has it. */
  chats?: Chats
  /** A page newer than this program has come. */
  onOutdated?(): void
  /** For tests. */
  now?: () => number
  codeLife?: number
  /** How long a call waits for a tab to connect: a tab in the background looks for the bridge rarely. */
  tabWait?: number
  callLimit?: number
}

export interface Bridge { port: number; key: string; closed: Promise<void>; close(): void; /** An answer or a call is on its way. */ readonly busy: boolean }

const CODE_LIFE = 5 * 60_000, CODE_TRIES = 5
/** A long build of a big part must fit in; past it the agent is told that the outcome is unknown. */
const CALL_LIMIT = 10 * 60_000
const HELLO_LIMIT = 10_000
/** Pictures go through here. */
const MAX_MESSAGE = 128 * 1024 * 1024

export const UNKNOWN = 'The outcome of the call is unknown: use `inspect` before repeating it'
export const refuse = (text: string): ToolAnswer => ({ content: [{ type: 'text', text }], isError: true })

interface Tab { socket: WebSocket; key: string; lookedAt: number; tools?: readonly ToolInfo[]; chat?: Chat }
interface Waiting { tab: Tab; chat?: Chat; resolve(answer: ToolAnswer): void }

export const updateAdvice = (theirs: number) => theirs > PROTOCOL
  ? `The program ${PACKAGE} on this computer is older than the site. Ask the user to run \`${PACKAGE} update\` and to restart the agent`
  : 'The open page of Qara CAD is an old version. Ask the user to reload it'

function send(socket: WebSocket, message: ToTab | ToProcess): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
}

/** Rejects when the port is taken. */
export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const { state, owner, chats, now = Date.now, codeLife = CODE_LIFE, tabWait = 8000, callLimit = CALL_LIMIT } = options
  const key = newKey(), sites = new Set(options.sites)
  const tabs = new Set<Tab>(), processes = new Map<WebSocket, Chat | undefined>(), waiting = new Map<number, Waiting>()
  const onTab = new Set<() => void>(), onIdle = new Set<() => void>()
  let next = 1, running = 0, closing = false, port = options.port, stale: number | null = null
  /** `wrong`: the mistakes made so far; a window that waits with a code of its own repeats the same one. */
  let code: { text: string; expires: number; wrong: Set<string> } | null = null

  const setCode = (text: string) => code = { text, expires: now() + codeLife, wrong: new Set() }
  const currentCode = () => code && code.expires > now() ? code : setCode(newCode())
  const tell = (message: ToProcess) => { for (const p of processes.keys()) send(p, message) }
  const latest = () => [...tabs].sort((a, b) => b.lookedAt - a.lookedAt)[0] as Tab | undefined
  /** The tab that answers: of a conversation its own, otherwise the one looked at last. */
  const answering = (chat?: Chat) => chat ? [...tabs].find((t) => t.chat === chat) : latest()
  const tellTools = () => { for (const [p, chat] of processes) { const tools = answering(chat)?.tools; if (tools) send(p, { type: 'tools', tools }) } }

  // ---------- calls ----------

  const waitForTab = () => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); onTab.delete(done); resolve() }
    const timer = setTimeout(done, tabWait)
    onTab.add(done)
  })

  function noTab(): ToolAnswer {
    if (stale !== null) return refuse(updateAdvice(stale))
    const { text } = currentCode()
    const how = `open a part in Qara CAD in Chrome, Edge or Firefox on this computer, press the AI button at the top left, choose “I have a code” and enter the code ${text} (it works once, for 5 minutes)`
    return refuse(state.hasBrowsers()
      ? `Qara CAD is not open in a linked browser. Ask the user to open it and try again. If this browser was not linked yet: ${how}`
      : `Qara CAD is not linked yet. Ask the user to ${how}. Then try again`)
  }

  async function call(name: string, args?: Record<string, unknown>, chat?: Chat): Promise<ToolAnswer> {
    // an agent of the chat works only while a message is answered
    if (chat && !chat.message) return refuse('The user stopped the work. Do nothing more')
    if (!answering(chat) && state.hasBrowsers() && stale === null) await waitForTab()
    const tab = answering(chat)
    if (!tab) return chat ? refuse('The page of Qara CAD was closed') : noTab()
    const message = chat?.message ?? undefined
    if (chat && !message) return refuse('The user stopped the work. Do nothing more')
    const shown = chat?.step(name, args)
    const answer = await new Promise<ToolAnswer>((resolve) => {
      const id = next++
      const done = (answer: ToolAnswer) => { clearTimeout(timer); waiting.delete(id); resolve(answer) }
      const timer = setTimeout(() => done(refuse(`No answer from the page. ${UNKNOWN}`)), callLimit)
      waiting.set(id, { tab, chat, resolve: done })
      send(tab.socket, { type: 'call', id, name, args, message })
    })
    shown?.(answer)
    return answer
  }

  /** The calls of a conversation that are on their way must change nothing any more. */
  function cancelCalls(chat: Chat): void {
    for (const [id, w] of waiting) if (w.chat === chat) send(w.tab.socket, { type: 'cancel', id })
  }

  // ---------- tabs ----------

  function serveTab(socket: WebSocket, site: string): void {
    let tab: Tab | null = null, greeted = false, lookedAt = 0, checking = false
    const join = (withKey: string) => {
      tab = { socket, key: withKey, lookedAt }
      tabs.add(tab)
      stale = null
      send(socket, { type: 'welcome' })
      tell({ type: 'tabs', count: tabs.size })
    }
    const silent = setTimeout(() => { if (!greeted) socket.close() }, HELLO_LIMIT)
    socket.on('close', () => {
      clearTimeout(silent)
      if (!tab) return
      tabs.delete(tab)
      if (tab.chat) chats!.leave(tab.chat)
      for (const w of [...waiting.values()]) if (w.tab === tab) w.resolve(refuse(`The page was closed or reloaded. ${UNKNOWN}`))
      tell({ type: 'tabs', count: tabs.size })
      tellTools()
    })
    listen<FromTab>(socket, (m) => {
      if (!greeted) {
        if (m.type !== 'hello') return socket.close()
        greeted = true
        if (m.protocol !== PROTOCOL) {
          stale = m.protocol
          if (m.protocol > PROTOCOL) options.onOutdated?.()
          send(socket, { type: 'outdated', protocol: PROTOCOL })
          return socket.close()
        }
        lookedAt = Number(m.lookedAt) || 0
        if (typeof m.key === 'string' && state.knows(m.key, site)) join(m.key)
        else send(socket, { type: 'pair' })
        return
      }
      if (!tab) {
        if (m.type !== 'code' || checking) return
        const live = code && code.expires > now() ? code : null
        if (live && m.code === live.text) {
          code = null
          const given = state.link(site)
          send(socket, { type: 'paired', key: given })
          return join(given)
        }
        // a new code after a few mistakes, and a pause after each
        if (live && live.wrong.add(String(m.code).slice(0, 20)).size >= CODE_TRIES) {
          code = null
          const fresh = currentCode()
          tell({ type: 'code', code: fresh.text, expires: fresh.expires })
        }
        checking = true
        setTimeout(() => { checking = false; send(socket, { type: 'wrongCode' }) }, 500)
        return
      }
      const { chat } = tab
      switch (m.type) {
        case 'tools':
          tab.tools = m.tools
          tellTools()
          for (const done of [...onTab]) done()
          break
        case 'looked': tab.lookedAt = Number(m.at) || 0; tellTools(); break
        case 'answer': { const w = waiting.get(m.id); if (w?.tab === tab) w.resolve(m.answer); break }
        case 'chatOpen': void openChat(tab, m.id); break
        case 'chatSend': chat?.say(m.agent, m.message); break
        case 'chatDrop': chat?.drop(m.id); break
        case 'chatStop': if (chat) { chat.stop(); cancelCalls(chat) } break
        case 'chatNew': if (chat) { cancelCalls(chat); chat.reset() } break
        case 'forget': {
          const { key: gone } = tab
          state.unlink(gone)
          for (const t of [...tabs]) if (t.key === gone) t.socket.close()
        }
      }
    })
  }

  async function openChat(tab: Tab, id?: string): Promise<void> {
    if (!chats) return send(tab.socket, { type: 'chat', chat: null })
    if (tab.chat) return
    const chat = await chats.open((message) => send(tab.socket, message), typeof id === 'string' ? id : undefined)
    if (!tabs.has(tab) || tab.chat) return chats.leave(chat)
    tab.chat = chat
    tellTools()
    for (const done of [...onTab]) done()
  }

  // ---------- processes of this package ----------

  function serveProcess(socket: WebSocket): void {
    let greeted = false, chat: Chat | undefined, token: string | undefined
    socket.on('close', () => processes.delete(socket))
    listen<FromProcess>(socket, (m) => {
      if (!greeted) {
        if (m.type !== 'hello') return socket.close()
        greeted = true
        if (m.protocol !== PROTOCOL) {
          send(socket, { type: 'outdated', protocol: PROTOCOL })
          return socket.close()
        }
        if (m.chat !== undefined) {
          token = m.chat
          chat = chats?.by(token)
          if (!chat) return socket.close()
        } else for (const site of m.sites) sites.add(site)
        processes.set(socket, chat)
        send(socket, { type: 'welcome', owner, tabs: tabs.size })
        const tools = answering(chat)?.tools
        if (tools) send(socket, { type: 'tools', tools })
        return
      }
      // the agent of a conversation has the tools and nothing else
      if (chat && (m.type !== 'call' || chat.token !== token)) return socket.close()
      switch (m.type) {
        case 'call':
          running++
          void call(m.name, m.args, chat).then((answer) => {
            send(socket, { type: 'answer', id: m.id, answer })
            if (!--running) for (const done of [...onIdle]) done()
          })
          break
        case 'code': { const c = currentCode(); send(socket, { type: 'code', code: c.text, expires: c.expires }); break }
        case 'offer':
          if (!isCode(m.code)) return socket.close()
          setCode(m.code)
          send(socket, { type: 'offered' })
          break
        // a call on its way is finished first
        case 'yield': if (running) onIdle.add(close); else close(); break
        case 'reset':
          state.unlinkAll()
          code = null
          for (const t of [...tabs]) t.socket.close()
          send(socket, { type: 'reset' })
      }
    })
  }

  // ---------- the server ----------

  const own = (req: IncomingMessage) => req.headers.host === `127.0.0.1:${port}`
  // what another process asks to tell a bridge from another program on the port
  const http = createServer((req, res) => {
    if (!own(req) || req.headers.origin !== undefined || req.url !== '/') { res.writeHead(403).end(); return }
    res.writeHead(200, { 'content-type': 'text/plain' }).end(PACKAGE)
  })
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE })
  http.on('upgrade', (req, stream, head) => {
    const { origin, authorization } = req.headers
    const accept = (serve: (socket: WebSocket) => void) => sockets.handleUpgrade(req, stream, head, serve)
    // a browser always names the site, and a process never does
    if (own(req) && req.url === '/tab' && origin !== undefined && sites.has(origin)) return accept((s) => serveTab(s, origin))
    if (own(req) && req.url === '/process' && origin === undefined && sameKey(authorization ?? '', `Bearer ${key}`)) return accept(serveProcess)
    stream.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })

  let ended = () => {}
  const closed = new Promise<void>((resolve) => { ended = resolve })
  function close(): void {
    if (closing) return
    closing = true
    state.clearBridge(key)
    chats?.close()
    // the port is free only when nothing holds it
    http.close(() => ended())
    for (const s of sockets.clients) s.terminate()
    http.closeAllConnections()
  }

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(options.port, '127.0.0.1', () => { http.off('error', reject); resolve() })
  })
  port = (http.address() as { port: number }).port
  try { state.setBridge({ port, pid: process.pid, key }) } catch (e) { close(); throw e }
  return { port, key, closed, close, get busy() { return running > 0 || !!chats?.busy } }
}

/** Messages of the other side; anything that is not one ends the connection. */
export function listen<T extends { type: string }>(socket: WebSocket, on: (message: T) => void): void {
  socket.on('error', () => socket.terminate())
  socket.on('message', (data) => {
    try {
      const message = JSON.parse(String(data)) as T
      if (typeof message?.type !== 'string') throw new Error('Not a message')
      on(message)
    } catch { socket.close() }
  })
}
