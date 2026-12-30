import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import type { Bridge, BridgeOptions } from '../src/bridge'
import { startBridge } from '../src/bridge'
import { Link, type LinkOptions } from '../src/link'
import { serveMcp } from '../src/mcp'
import { siteOf } from '../src/site'
import { State } from '../src/state'
import { AgentLink, type AgentLinkOptions } from '../src/shared/AgentLink'
import { newCode, PROTOCOL } from '../src/shared/protocol'
import type { ToolAnswer } from '../src/shared/tools'

const SITE = 'https://cad.test'
const TOOLS = [{ name: 'look', description: 'Looks', inputSchema: { type: 'object' } }]
const say = (text: string): ToolAnswer => ({ content: [{ type: 'text', text }] })
const textOf = (a: ToolAnswer) => a.content[0].type === 'text' ? a.content[0].text : ''

let dir: string, state: State, ports: number[]
const ends: (() => void)[] = []

/** Ports nothing listens on: the tests of several files run at once. */
async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => resolve(s))
  })))
  const found = servers.map((s) => (s.address() as { port: number }).port)
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))))
  return found
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qara-test-'))
  state = new State(dir)
  ports = await freePorts(2)
})
afterEach(() => {
  for (const end of ends.splice(0).reverse()) end()
  rmSync(dir, { recursive: true, force: true })
})

async function bridgeOf(more: Partial<BridgeOptions> = {}): Promise<Bridge> {
  const bridge = await startBridge({ state, port: ports[0], owner: 'mcp', sites: [SITE], tabWait: 50, ...more })
  ends.push(bridge.close)
  return bridge
}
function linkOf(more: Partial<LinkOptions> = {}): Link {
  const link = new Link({ state, owner: 'mcp', sites: [SITE], ports, bridge: { tabWait: 50 }, ...more })
  ends.push(() => link.stop())
  return link
}
function tabOf(more: Partial<AgentLinkOptions> & { site?: string; saved?: string | null } = {}) {
  const box = { key: more.saved ?? null as string | null }
  const tab = new AgentLink({
    tools: TOOLS, call: async (name) => say(name), ports, retry: 30,
    key: { get: () => box.key, set: (k) => { box.key = k } },
    open: (url) => {
      const socket = new WebSocket(url, { origin: more.site ?? SITE })
      // a page hears only that it closed
      socket.on('error', () => {})
      return socket as never
    }, ...more,
  })
  ends.push(() => tab.release())
  return { tab, box }
}
const codeIn = (answer: ToolAnswer) => /code (\d{6})/.exec(textOf(answer))![1]
/** Five codes that are not this one. */
const wrongFor = (code: string) => ['111111', '222222', '333333', '444444', '555555', '666666'].filter((c) => c !== code).slice(0, 5)
async function linked(link: Link, more: Parameters<typeof tabOf>[0] = {}) {
  const made = tabOf(more)
  expect(await made.tab.pair(codeIn(await link.call('look')))).toBe('linked')
  return made
}
/** What a raw connection is answered with: the status of a refusal, or 0 when it opens. */
const knock = (port: number, path: string, headers: Record<string, string>) => new Promise<number>((resolve) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers })
  socket.on('open', () => { socket.terminate(); resolve(0) })
  socket.on('unexpected-response', (_req, res) => { resolve(res.statusCode!); socket.terminate() })
  socket.on('error', () => {})
})

it('lets in only pages of Qara and processes with the key', async () => {
  const { port, key } = await bridgeOf()
  expect(await knock(port, '/tab', { origin: SITE })).toBe(0)
  expect(await knock(port, '/tab', { origin: 'https://evil.test' })).toBe(403)
  expect(await knock(port, '/tab', { origin: 'http://cad.test' })).toBe(403)
  expect(await knock(port, '/tab', {})).toBe(403)
  expect(await knock(port, '/tab', { origin: SITE, host: `evil.test:${port}` })).toBe(403)
  expect(await knock(port, '/process', { authorization: `Bearer ${key}` })).toBe(0)
  expect(await knock(port, '/process', { authorization: 'Bearer no' })).toBe(403)
  expect(await knock(port, '/process', {})).toBe(403)
  // a page cannot pass for a process even with the key
  expect(await knock(port, '/process', { authorization: `Bearer ${key}`, origin: SITE })).toBe(403)
  const plain = (headers: Record<string, string>) => new Promise<number>((resolve) => { request({ host: '127.0.0.1', port, headers }, (r) => { r.resume(); resolve(r.statusCode!) }).end() })
  expect(await plain({})).toBe(200)
  expect(await plain({ host: 'evil.test' })).toBe(403)
  expect(await plain({ origin: 'https://evil.test' })).toBe(403)
})

it('links a browser once by a code, and then by its key', async () => {
  const link = linkOf()
  await link.start()
  const answer = await link.call('look'), code = codeIn(answer)
  expect(answer.isError).toBe(true)
  const { tab, box } = tabOf()
  expect(await tab.pair(code)).toBe('linked')
  expect(tab.state).toBe('connected')
  expect(textOf(await link.call('look'))).toBe('look')

  // the key is not on the disk, and only the user reads the files
  expect(readFileSync(join(dir, 'browsers.json'), 'utf8')).not.toContain(box.key)
  if (process.platform !== 'win32') expect(statSync(join(dir, 'bridge.json')).mode & 0o777).toBe(0o600)

  expect(await tabOf().tab.pair(code)).toBe('wrongCode')
  tab.release()
  const again = tabOf({ saved: box.key })
  await again.tab.start()
  expect(again.tab.state).toBe('connected')
})

it('changes the code after five mistakes and after its time', async () => {
  let time = 1000
  const link = linkOf({ bridge: { tabWait: 10, now: () => time } })
  await link.start()
  const first = codeIn(await link.call('look')), wrong = wrongFor(first)
  expect(codeIn(await link.call('look'))).toBe(first)
  expect(await Promise.all(wrong.map((w) => tabOf().tab.pair(w)))).toEqual(Array(5).fill('wrongCode'))
  const second = codeIn(await link.call('look'))
  expect(second).not.toBe(first)
  time += 5 * 60_000
  expect(await tabOf().tab.pair(second)).toBe('wrongCode')
  expect(codeIn(await link.call('look'))).not.toBe(second)
})

it('links by a code the page made, once', async () => {
  const service = linkOf({ owner: 'service' })
  await service.start()
  const { tab } = tabOf({ awaitEvery: 20 })
  // the window is open before the command is run
  ends.push(tab.await('482913'))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(tab.state).not.toBe('connected')
  // the command runs in another process
  await linkOf().offerCode('482913')
  await vi.waitFor(() => expect(tab.state).toBe('connected'), 3000)
  expect(await tabOf().tab.pair('482913')).toBe('wrongCode')
})

it('takes an offered code for five minutes, and only the last one', async () => {
  let time = 1000
  const link = linkOf({ bridge: { now: () => time } })
  await link.offerCode('482913')
  await link.offerCode('729104')
  expect(await tabOf().tab.pair('482913')).toBe('wrongCode')
  expect(await tabOf().tab.pair('729104')).toBe('linked')
  await link.offerCode('482913')
  time += 5 * 60_000
  expect(await tabOf().tab.pair('482913')).toBe('wrongCode')
})

it('counts a wrong code once, however often a window in another browser repeats it', async () => {
  const link = linkOf()
  await link.offerCode('482913')
  for (let i = 0; i < 2; i++) await Promise.all(Array.from({ length: 5 }, () => tabOf().tab.pair('111111')))
  expect(await tabOf().tab.pair('482913')).toBe('linked')
  await link.offerCode('482913')
  await Promise.all(wrongFor('482913').map((w) => tabOf().tab.pair(w)))
  expect(await tabOf().tab.pair('482913')).toBe('wrongCode')
})

it('refuses an offer that is not a code', async () => {
  const link = linkOf()
  await expect(link.offerCode('48291')).rejects.toThrow('six digits')
  await expect(link.offerCode('48291a')).rejects.toThrow('six digits')
})

it('stops asking when the window is closed', async () => {
  const open = vi.fn(() => { throw new Error('nobody') })
  const { tab } = tabOf({ open, awaitEvery: 10 }), stop = tab.await('482913')
  await vi.waitFor(() => expect(open.mock.calls.length).toBeGreaterThan(4))
  stop()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const asked = open.mock.calls.length
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(open).toHaveBeenCalledTimes(asked)
})

it('stays with a browser the installed-anew program forgot, and links it by the code', async () => {
  const { tab, box } = tabOf({ saved: 'forgotten', awaitEvery: 300 })
  await tab.start()
  expect(tab.state).toBe('searching')
  const states: string[] = []
  tab.on('change', () => states.push(tab.state))
  ends.push(tab.await('482913'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  await linkOf().offerCode('482913')
  await vi.waitFor(() => expect(tab.state).toBe('connected'), 3000)
  expect(states).not.toContain('off')
  expect(box.key).not.toBe('forgotten')
})

it('makes codes of six digits', () => {
  const codes = Array.from({ length: 200 }, newCode)
  expect(codes.every((c) => /^\d{6}$/.test(c))).toBe(true)
  expect(new Set(codes).size).toBeGreaterThan(190)
})

it('does nothing before the browser is linked', async () => {
  const { port } = await bridgeOf(), open = vi.fn()
  await tabOf({ open }).tab.start()
  expect(open).not.toHaveBeenCalled()
  const socket = new WebSocket(`ws://127.0.0.1:${port}/tab`, { origin: SITE }), got: string[] = []
  socket.on('message', (d) => got.push(JSON.parse(String(d)).type))
  await new Promise((resolve) => socket.on('open', resolve))
  socket.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL, lookedAt: 0, key: 'made up' }))
  socket.send(JSON.stringify({ type: 'tools', tools: [] }))
  await vi.waitFor(() => expect(got).toEqual(['pair']))
  socket.terminate()
})

it('gives calls to the tab looked at last', async () => {
  const link = linkOf()
  await link.start()
  let looked = 10
  const a = await linked(link, { call: async () => say('a'), lookedAt: () => looked })
  const b = tabOf({ saved: a.box.key, call: async () => say('b'), lookedAt: () => 5 })
  await b.tab.start()
  expect(textOf(await link.call('look'))).toBe('a')
  looked = 1
  a.tab.looked()
  await vi.waitFor(async () => expect(textOf(await link.call('look'))).toBe('b'))
  b.tab.release()
  await vi.waitFor(async () => expect(textOf(await link.call('look'))).toBe('a'))
})

it('says that the outcome is unknown when the page closes during a call', async () => {
  const link = linkOf()
  await link.start()
  const called = vi.fn()
  const { tab } = await linked(link, { call: () => { called(); return new Promise(() => {}) } })
  const answer = link.call('run')
  await vi.waitFor(() => expect(called).toHaveBeenCalled())
  tab.release()
  expect(textOf(await answer)).toContain('outcome of the call is unknown')
})

it('waits for a linked tab that is only looking for the bridge', async () => {
  const link = linkOf({ bridge: { tabWait: 3000 } })
  await link.start()
  const { tab, box } = await linked(link)
  tab.release()
  const back = tabOf({ saved: box.key })
  setTimeout(() => void back.tab.start(), 300)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(textOf(await link.call('look'))).toBe('look')
})

it('unlinks a browser from both sides', async () => {
  const link = linkOf()
  await link.start()
  const one = await linked(link), old = one.box.key
  one.tab.unlink()
  expect(one.box.key).toBeNull()
  await vi.waitFor(() => expect(state.hasBrowsers()).toBe(false))
  const late = tabOf({ saved: old })
  await late.tab.start()
  expect([late.tab.state, late.box.key]).toEqual(['off', null])

  const two = await linked(link)
  await link.reset()
  await vi.waitFor(() => expect([two.tab.state, two.box.key]).toEqual(['off', null]))
})

it('shares one bridge, and passes it on when its holder ends', async () => {
  const first = linkOf(), second = linkOf()
  await Promise.all([first.start(), second.start()])
  expect([first.holds, second.holds].filter(Boolean)).toHaveLength(1)
  const [holder, other] = first.holds ? [first, second] : [second, first]
  const { tab } = await linked(holder)
  expect(textOf(await other.call('look'))).toBe('look')
  holder.stop()
  await vi.waitFor(() => { expect(other.holds).toBe(true); expect(tab.state).toBe('connected') }, 5000)
  expect(textOf(await other.call('look'))).toBe('look')
})

it('gives the bridge up to the service after the call on its way', async () => {
  const mcp = linkOf()
  await mcp.start()
  let finish = (_: ToolAnswer) => {}
  await linked(mcp, { call: () => new Promise((resolve) => { finish = resolve }) })
  const answer = mcp.call('run')
  const service = linkOf({ owner: 'service' }), taken = service.start()
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(mcp.holds).toBe(true)
  finish(say('done'))
  expect(textOf(await answer)).toBe('done')
  await taken
  expect([mcp.holds, service.holds]).toEqual([false, true])

  const again = linkOf({ owner: 'service' })
  await again.start()
  expect([again.holds, service.holds]).toEqual([false, true])
})

it('joins without ever holding the bridge, for a command of the terminal', async () => {
  const visit = linkOf({ visit: true })
  await expect(visit.start()).rejects.toThrow('not running')
  expect(visit.holds).toBe(false)
  const service = linkOf({ owner: 'service' })
  await service.start()
  const again = linkOf({ visit: true })
  await again.start()
  expect(again.heldBy).toBe('service')
  service.stop()
  await new Promise((resolve) => setTimeout(resolve, 800))
  expect(again.holds).toBe(false)
})

it('goes to the next port when another program has the first', async () => {
  const other = createServer((s) => s.destroy())
  await new Promise<void>((resolve) => other.listen(ports[0], '127.0.0.1', resolve))
  ends.push(() => other.close())
  const link = linkOf()
  await link.start()
  expect(state.bridge()!.port).toBe(ports[1])
  await linked(link)
})

it('tells which side to update', async () => {
  const link = linkOf()
  await link.start()
  const old = await new Promise<{ type: string; protocol: number }>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${ports[0]}/tab`, { origin: SITE })
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL + 1, lookedAt: 0 })))
    socket.on('message', (d) => resolve(JSON.parse(String(d))))
  })
  expect(old).toEqual({ type: 'outdated', protocol: PROTOCOL })
  expect(textOf(await link.call('look'))).toContain('`qara update`')

  const answering = (protocol: number) => () => {
    const fake = { readyState: 1, send: () => fake.onmessage({ data: JSON.stringify({ type: 'outdated', protocol }) }), close() {}, onopen() {}, onmessage(_: object) {} }
    queueMicrotask(() => fake.onopen())
    return fake as never
  }
  const { tab } = tabOf({ open: answering(PROTOCOL - 1) })
  expect(await tab.pair('123456')).toBe('outdated')
  expect(tab.state).toBe('updatePackage')
  const newer = tabOf({ open: answering(PROTOCOL + 1), saved: 'x', retry: 60_000 })
  await newer.tab.start()
  expect(newer.tab.state).toBe('updatePage')
})

it('tells of a page newer than the program, and whether work goes on', async () => {
  const onOutdated = vi.fn(), link = linkOf({ bridge: { tabWait: 50, onOutdated } })
  await link.start()
  let finish = (_: ToolAnswer) => {}
  await linked(link, { call: () => new Promise((resolve) => { finish = resolve }) })
  for (const protocol of [PROTOCOL - 1, PROTOCOL + 1]) await new Promise<void>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${ports[0]}/tab`, { origin: SITE })
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol, lookedAt: 0 })))
    socket.on('close', () => resolve())
  })
  expect(onOutdated).toHaveBeenCalledOnce()
  expect(link.busy).toBe(false)
  const answer = link.call('run')
  await vi.waitFor(() => expect(link.busy).toBe(true))
  await new Promise((resolve) => setTimeout(resolve, 50))
  finish(say('done'))
  await answer
  expect(link.busy).toBe(false)
})

it('serves the tools of the tab over MCP', async () => {
  const [mine, theirs] = InMemoryTransport.createLinkedPair()
  const link = await serveMcp(mine, '1.0.0', { state, sites: [SITE], ports, bridge: { tabWait: 50 } })
  ends.push(() => link.stop())
  const client = new Client({ name: 'test', version: '1' }), changed = vi.fn()
  client.setNotificationHandler(ToolListChangedNotificationSchema, changed)
  await client.connect(theirs)
  expect(client.getInstructions()).toContain('Qara CAD')
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['docs', 'files', 'inspect', 'look', 'run', 'undo'])
  const refused = await client.callTool({ name: 'look', arguments: {} }) as ToolAnswer
  expect(refused.isError).toBe(true)
  const seen = vi.fn(async (_name: string, args?: object) => say(JSON.stringify(args)))
  expect(await tabOf({ call: seen }).tab.pair(codeIn(refused))).toBe('linked')
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['look'])
  expect(textOf(await client.callTool({ name: 'look', arguments: { a: 1 } }) as ToolAnswer)).toBe('{"a":1}')
})

it('trusts only sites with HTTPS or of this computer', () => {
  expect(siteOf('https://cad.test/part/1')).toBe(SITE)
  expect(siteOf('http://localhost:5173/')).toBe('http://localhost:5173')
  expect(() => siteOf('http://cad.test')).toThrow('https')
  expect(() => siteOf('cad.test')).toThrow()
})
