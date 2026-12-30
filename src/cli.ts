#!/usr/bin/env node
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { isCode, PACKAGE, SITES } from './shared/protocol.ts'
import manifest from '../package.json' with { type: 'json' }
import { agentList, agentStarter, SELF } from './agents.ts'
import { Chats } from './chat.ts'
import { Link } from './link.ts'
import { launchDetached } from './service.ts'
import { connect, setup, setupTerminal, status, uninstall, update } from './setup.ts'
import { siteOf } from './site.ts'
import { State } from './state.ts'
import { applyUpdate, checkUpdate, PUBLIC_KEY, RELEASES, TARGET, Updater } from './update.ts'

const HELP = `${PACKAGE} ${manifest.version}: links AI agents on this computer to Qara CAD in the browser.

  ${PACKAGE} setup [code]   starts it in the background and links the browser that shows the code
  ${PACKAGE} connect        shows a code to link another browser
  ${PACKAGE} status         what runs and which agents are found
  ${PACKAGE} mcp setup      adds Qara to Claude Code and Codex for their own terminal
  ${PACKAGE} update         takes the latest version now; it is also looked for once a day
  ${PACKAGE} uninstall      removes everything

  ${PACKAGE} serve          runs it in this window
  ${PACKAGE} mcp            MCP server over stdio, started by the agent

  --site <address>   another address of Qara CAD, may be repeated
  --reset            with connect: unlinks all browsers
`
const LOG_LIMIT = 1024 * 1024

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { site: { type: 'string', multiple: true }, code: { type: 'string' }, service: { type: 'boolean' }, reset: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } },
  })
  if (values.version) return console.log(manifest.version)
  if (values.help || !positionals.length) return console.log(HELP)
  const own = (values.site ?? []).map(siteOf), sites = [...SITES, ...new State().sites(), ...own]
  const [command, first] = positionals, code = values.code ?? (command === 'setup' ? first : undefined)
  if (code !== undefined && !isCode(code)) throw new Error('A code has six digits')
  switch (command === 'setup' && positionals.length <= 2 ? 'setup' : positionals.join(' ')) {
    case 'setup': return done(setup(own, code))
    case 'serve': return serve(sites, code, !!values.service)
    case 'connect': return connect(sites, !!values.reset)
    case 'update': return done(update(manifest.version))
    case 'status': return done(status(manifest.version))
    case 'uninstall': return done(uninstall())
    case 'mcp setup': return done(setupTerminal())
    case 'mcp': return mcp(sites)
    default: throw new Error(`Unknown command: ${positionals.join(' ')}\n\n${HELP}`)
  }
}

/** A question asked in the terminal would keep the program waiting for one more line. */
const done = (work: Promise<void>) => work.then(() => process.exit(0))

async function mcp(sites: string[]): Promise<void> {
  const [{ StdioServerTransport }, { serveMcp }] = await Promise.all([import('@modelcontextprotocol/sdk/server/stdio.js'), import('./mcp.ts')])
  const link = await serveMcp(new StdioServerTransport(), manifest.version, { state: new State(), sites, chat: process.env.QARA_CHAT })
  const end = () => { link.stop(); process.exit(0) }
  // the agent is gone
  process.stdin.on('end', end).on('close', end)
  process.on('SIGINT', end).on('SIGTERM', end)
}

/** The bridge with the chat. It ends well only when asked to, so the system starts it again after anything else. `service`: started by it. */
async function serve(sites: string[], code: string | undefined, service: boolean): Promise<void> {
  const state = new State()
  // neither codes nor anything said in the chat
  const log = (text: string) => {
    if (process.stdout.isTTY) return console.log(text)
    try {
      mkdirSync(state.dir, { recursive: true, mode: 0o700 })
      try { if (statSync(state.log).size > LOG_LIMIT) renameSync(state.log, `${state.log}.old`) } catch { /* The first line. */ }
      appendFileSync(state.log, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 })
    } catch { /* A full disk is no reason to stop. */ }
  }
  const fail = (e: unknown) => { log(e instanceof Error ? e.stack ?? e.message : String(e)); process.exit(1) }
  process.on('uncaughtException', fail).on('unhandledRejection', fail)
  let tabs = 0
  const options = { version: manifest.version, target: TARGET, base: RELEASES, publicKey: PUBLIC_KEY }
  // a window of the user and the sources are left as they are
  const updater = SELF.args.length || !service ? null : new Updater({
    check: () => checkUpdate(options), apply: (u) => applyUpdate(u, SELF.command, options), busy: () => link.busy, log,
    restart() {
      link.stop()
      // nothing keeps it running on Windows, or on Linux without systemd
      if (process.platform !== 'darwin' && !process.env.INVOCATION_ID) setTimeout(() => { launchDetached(SELF.command, ['serve', '--service']); process.exit(0) }, 500)
      else process.exit(1)
    },
  })
  const link = new Link({
    state, owner: 'service', sites,
    bridge: { onOutdated: () => void updater?.look(), chats: new Chats({ agents: () => agentList(state.programs()), start: agentStarter({ dir: state.dir, known: () => state.programs() }) }) },
    onTabs(count) {
      if (count !== tabs) log(`Pages of Qara CAD connected: ${count}`)
      tabs = count
    },
  })
  const end = () => { link.stop(); log('Stopped'); process.exit(0) }
  process.on('SIGINT', end).on('SIGTERM', end).on('SIGHUP', end)
  await link.start()
  if (code) await link.offerCode(code)
  if (!link.holds) {
    log(`${PACKAGE} is already running`)
    link.stop()
    process.exit(0)
  }
  state.setService(process.pid)
  log(`${PACKAGE} ${manifest.version} is running`)
  updater?.start()
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
