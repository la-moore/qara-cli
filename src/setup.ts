// What the installer calls, and what takes everything away again.
import { execFile, spawn } from 'node:child_process'
import { closeSync, openSync, readSync, rmSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { PACKAGE, type AgentId } from './shared/protocol.ts'
import { agentPrograms, SELF, type FoundAgent } from './agents.ts'
import { Link } from './link.ts'
import { register, unregister } from './register.ts'
import { serviceOf, type Exec, type Service } from './service.ts'
import { State } from './state.ts'
import { applyUpdate, checkUpdate, PUBLIC_KEY, RELEASES, TARGET } from './update.ts'

const WINDOWS = process.platform === 'win32'
const START_LIMIT = 10_000

export const execHere: Exec = (program, args) => new Promise((resolve) => {
  // in the home folder: a project has servers of its own
  execFile(program, args, { cwd: homedir(), timeout: 30_000, windowsHide: true }, (e, stdout, stderr) =>
    resolve({ code: e ? typeof e.code === 'number' ? e.code : 1 : 0, out: `${stdout}${stderr}` || (e?.message ?? '') }))
})

/** Asks the user; null when there is no terminal. Under `curl … | sh` the input is the script, so the terminal is opened by name. */
export async function askUser(question: string): Promise<string | null> {
  if (WINDOWS) {
    if (!process.stdin.isTTY) return null
    const lines = createInterface({ input: process.stdin, output: process.stdout })
    return new Promise((resolve) => {
      lines.once('close', () => resolve(null))
      lines.question(question, (line) => { resolve(line.trim()); lines.close() })
    })
  }
  let tty: number
  try { tty = openSync('/dev/tty', 'r+') } catch { return null }
  try {
    writeSync(tty, question)
    // read at once and not as a stream: a stream waits for one more line, and the program could not end
    const line = Buffer.alloc(1024)
    return line.toString('utf8', 0, readSync(tty, line)).trim()
  } catch { return null } finally { closeSync(tty) }
}

function program(): string {
  if (SELF.args.length) throw new Error('From the sources run `serve`: only the built program is installed')
  return SELF.command
}
const service = (state: State): Service =>
  serviceOf({ platform: process.platform, home: homedir(), program: program(), exec: execHere, args: ['--service'], pid: () => state.service() })

interface TerminalOptions { ask(question: string): Promise<string | null>; qara: string; exec: Exec; print(text: string): void }

/** Offers to add Qara to the agents for their own terminal. The chat in the page does not need it. */
export async function offerTerminal(agents: FoundAgent[], { ask, qara, exec, print }: TerminalOptions): Promise<void> {
  for (const { id, name, program } of agents) {
    try {
      const probe = await register(id, program, qara, async (p, args) => {
        // looked at first: nothing is changed before the answer
        if (args[1] !== 'add') return exec(p, args)
        const said = await ask(`Add Qara to ${name} in the terminal too? The chat in the browser works without it. [y/N] `)
        return said && /^y(es)?$/i.test(said) ? exec(p, args) : { code: 1, out: '' }
      })
      if (probe === 'added') print(`Qara is added to ${name}.`)
      if (probe === 'other') print(`${name} already has another server named "qara": it is left as it is.`)
    } catch (e) { if (e instanceof Error && e.message) print(`Qara was not added to ${name}: ${e.message}`) }
  }
}

/** The service, once it answers. */
async function reach(state: State, sites: string[], limit: number): Promise<Link | null> {
  for (const end = Date.now() + limit; ;) {
    const link = new Link({ state, owner: 'mcp', sites, visit: true })
    try { await link.start(); if (link.heldBy === 'service') return link } catch { /* Not yet. */ }
    link.stop()
    if (Date.now() > end) return null
    await sleep(200)
  }
}

/** `sites`: besides the public one. */
export async function setup(sites: string[], code?: string): Promise<void> {
  const state = new State(), known = [...new Set([...state.sites(), ...sites])]
  if (sites.length) state.setSites(known)
  const started = await service(state).install()
  const link = await reach(state, known, START_LIMIT)
  if (!link) throw new Error(`Qara did not start. See ${state.log}`)
  if (code) await link.offerCode(code)
  link.stop()
  console.log(code ? 'Qara is running. Go back to the browser: it connects by itself.' : 'Qara is running.')
  if (started === 'manual') console.log('This system does not start it by itself: after a restart of the computer run `qara serve`.')

  // the service has a shorter PATH than this terminal, and so may the terminal of the next installation
  const agents = agentPrograms(state.programs())
  state.setPrograms({ ...state.programs(), ...Object.fromEntries(agents.map((a) => [a.id, a.program])) })
  if (!agents.length) return console.log(`\nNo agent was found on this computer. Install Claude Code (https://claude.com/claude-code)${WINDOWS ? '' : ' or Codex (https://developers.openai.com/codex)'} and sign in there; Qara will find it.`)
  console.log(`Found: ${agents.map((a) => a.name).join(', ')}.`)
  await offerTerminal(agents, { ask: askUser, qara: program(), exec: execHere, print: console.log })
}

/** `qara mcp setup`: running it is the consent. */
export async function setupTerminal(): Promise<void> {
  const agents = agentPrograms(new State().programs())
  if (!agents.length) throw new Error('No agent was found on this computer')
  await offerTerminal(agents, { ask: async () => 'y', qara: program(), exec: execHere, print: console.log })
}

/** Shows a code for another browser. */
export async function connect(sites: string[], reset: boolean): Promise<void> {
  const state = new State()
  const link = new Link({
    state, owner: 'mcp', sites, visit: true,
    onCode(code) {
      console.log(`Code: ${code.slice(0, 3)} ${code.slice(3)}\nEnter it in Qara CAD: the AI button at the top left of an open part, “I have a code”. It works once, for 5 minutes.`)
      link.stop()
      process.exit(0)
    },
  })
  await link.start()
  if (reset) { await link.reset(); console.log('All browsers are unlinked.') }
  link.askCode()
}

/** Takes a newer version now and starts it. */
export async function update(version: string): Promise<void> {
  if (!PUBLIC_KEY) return console.log('This build does not update itself: run the command of the installation again.')
  const options = { version, target: TARGET, base: RELEASES, publicKey: PUBLIC_KEY }, found = await checkUpdate(options)
  if (!found) return console.log(`${PACKAGE} ${version} is the latest version.`)
  console.log(`Downloading ${PACKAGE} ${found.version}...`)
  await applyUpdate(found, program(), options)
  await service(new State()).install()
  console.log(`Updated to ${found.version}.`)
}

export async function status(version: string): Promise<void> {
  const state = new State(), link = await reach(state, [], 0)
  console.log(`qara ${version}`)
  console.log(link ? `Running. Pages of Qara CAD connected: ${link.tabs}` : 'Not running')
  link?.stop()
  const agents = agentPrograms(state.programs())
  console.log(agents.length ? agents.map((a) => `${a.name}: ${a.program}`).join('\n') : 'No agent was found')
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }

export async function uninstall(): Promise<void> {
  const state = new State(), qara = program()
  for (const { id, name, program } of agentPrograms(state.programs())) {
    try { await unregister(id as AgentId, program, qara, execHere) } catch (e) { console.error(`${name}: ${e instanceof Error ? e.message : e}`) }
  }
  const running = state.service()
  await service(state).remove()
  // it writes its last words into the folder that is removed next
  for (let i = 0; running && alive(running) && i < 50; i++) await sleep(100)
  rmSync(state.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  if (WINDOWS) {
    // a program that runs cannot be removed there: its folder goes a moment later
    spawn('cmd.exe', ['/d', '/s', '/c', `"ping -n 3 127.0.0.1 >nul & rmdir /s /q "${dirname(qara)}""`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref()
  } else for (const file of [qara, `${qara}.old`]) rmSync(file, { force: true })
  console.log('Qara is removed.')
}
