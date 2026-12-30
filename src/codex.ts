// Codex of the user, unchanged, with the tools of Qara and nothing else.
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { promisify } from 'node:util'
import { SERVER, type AgentRun } from './agents.ts'
import { AgentError, type AgentProcess } from './chat.ts'
import { openLines } from './lines.ts'

const START_LIMIT = 60_000
/** Tools and habits of its own. An unknown name does no harm. */
const OFF = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'multi_agent', 'multi_agent_v2', 'image_generation', 'view_image', 'browser_use', 'browser_use_external', 'computer_use',
  'in_app_browser', 'tool_suggest', 'skill_mcp_dependency_install', 'hooks', 'goals', 'memories', 'shell_snapshot', 'workspace_dependencies',
  'sleep_tool', 'defer_async_user_messaging', 'model_catalog_lookup', 'code_mode_host']

/**
 * Codex has no list of allowed tools, so besides switching its own off it runs in its sandbox, where it reads nothing but
 * itself and an empty folder, writes nothing and has no network. The sandbox is chosen on the command line, which stands
 * over the settings of the user.
 */
export function codexArguments(program: string, cwd: string, servers: string[]): string[] {
  const strange = servers.find((s) => !/^[\w-]+$/.test(s))
  if (strange !== undefined) throw new AgentError('failed', `The server "${strange}" of Codex cannot be switched off for the chat`)
  // installed by npm it is a script beside the program itself, in a package of its own
  const real = realpathSync(program), at = real.lastIndexOf('/node_modules/@openai/')
  const read = [program, at < 0 ? real : real.slice(0, at + '/node_modules/@openai'.length), cwd]
  return [
    `permissions.qara.filesystem={":minimal"="read",${read.map((p) => `${JSON.stringify(p)}="read"`).join(',')}}`, 'permissions.qara.network.enabled=false',
    'default_permissions="qara"', 'approval_policy="never"', ...servers.map((s) => `mcp_servers.${s}.enabled=false`),
  ].flatMap((x) => ['-c', x])
}

export const configOf = ({ command, args, token }: AgentRun['server']) => ({
  web_search: 'disabled', project_doc_max_bytes: 0, skills: { include_instructions: false },
  agents: { enabled: false }, tools: { experimental_request_user_input: { enabled: false } },
  mcp_servers: { [SERVER]: { command, args, env: { QARA_CHAT: token }, enabled: true, tool_timeout_sec: 900, default_tools_approval_mode: 'approve' } },
  features: Object.fromEntries(OFF.map((n) => [n, false])),
})

export async function startCodex(run: AgentRun): Promise<AgentProcess> {
  const { program, cwd, env, on } = run
  let servers: string[]
  try {
    const { stdout } = await promisify(execFile)(program, ['mcp', 'list', '--json'], { cwd, env, timeout: 15_000, windowsHide: true })
    servers = (JSON.parse(stdout) as { name: string }[]).map((s) => s.name)
  } catch (e) { throw new AgentError('failed', e instanceof Error ? e.message : String(e)) }

  type Waiting = { resolve(result: never): void; reject(e: AgentError): void }
  const waiting = new Map<number, Waiting>()
  let count = 0, gone: AgentError | null = null
  let turn: (Omit<Waiting, 'resolve'> & { resolve(end: 'answered' | 'stopped'): void; id?: string; stopped?: boolean }) | null = null
  const end = (problem: AgentError) => {
    if (gone) return
    gone = problem
    on.ended()
    for (const w of waiting.values()) w.reject(problem)
    turn?.reject(problem)
  }

  const lines = openLines(program, [...codexArguments(program, cwd, servers), 'app-server'], {
    cwd, env,
    onLine(m) {
      if (m.method && m.id !== undefined) {
        // the tools of Qara are allowed beforehand; anything that is asked about is something else
        lines.send({ id: m.id, error: { code: -32601, message: 'Not available in this chat' } })
      } else if (m.id !== undefined) {
        const w = waiting.get(m.id)
        waiting.delete(m.id)
        // the protocol is marked experimental: a method or a parameter may be missing
        if (m.error) w?.reject(new AgentError(m.error.code === -32601 || /^Invalid (request|params)\b/i.test(m.error.message) ? 'old' : 'failed', m.error.message))
        else w?.resolve(m.result as never)
      } else if (m.method === 'item/agentMessage/delta') on.text(m.params.delta, m.params.itemId)
      else if (m.method === 'turn/completed') {
        const { status, error } = m.params.turn
        if (status === 'interrupted') turn?.resolve('stopped')
        else if (status !== 'failed') turn?.resolve('answered')
        else if (error?.codexErrorInfo === 'unauthorized') {
          // the next message starts it again, with the sign-in made meanwhile
          end(new AgentError('login', error.message))
          lines.close()
        } else turn?.reject(new AgentError('failed', error?.message ?? ''))
      }
    },
    onEnd: (said) => end(new AgentError(/unrecognized subcommand|unexpected argument/i.test(said) ? 'old' : 'ended', said)),
  })
  const request = <T>(method: string, params: object) => new Promise<T>((resolve, reject) => {
    if (gone) return reject(gone)
    waiting.set(++count, { resolve, reject })
    lines.send({ id: count, method, params })
  })

  let threadId: string
  const late = setTimeout(() => { end(new AgentError('failed', 'Codex did not start')); lines.close() }, START_LIMIT)
  try {
    await request('initialize', { clientInfo: { name: 'qara', title: 'Qara CAD', version: '1' }, capabilities: null })
    lines.send({ method: 'initialized' })
    const { account, requiresOpenaiAuth } = await request<{ account: object | null; requiresOpenaiAuth: boolean }>('account/read', { refreshToken: false })
    if (!account && requiresOpenaiAuth) throw new AgentError('login')
    const { thread } = await request<{ thread: { id: string } }>('thread/start', { cwd, ephemeral: true, approvalPolicy: 'never', config: configOf(run.server), developerInstructions: run.prompt })
    threadId = thread.id
  } catch (e) { lines.close(); throw e } finally { clearTimeout(late) }

  const interrupt = () => { request('turn/interrupt', { threadId, turnId: turn!.id }).catch(() => {}) }
  return {
    async prompt(text, files) {
      try {
        return await new Promise((resolve, reject) => {
          const own = turn = { resolve, reject } as NonNullable<typeof turn>
          request<{ turn: { id: string } }>('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }, ...files.map(({ type, data }) => ({ type: 'image', url: `data:${type};base64,${data}` }))] }).then(({ turn: { id } }) => {
            own.id = id
            if (own.stopped && turn === own) interrupt()
          }, reject)
        })
      } finally { turn = null }
    },
    cancel() {
      if (!turn) return
      turn.stopped = true
      if (turn.id) interrupt()
    },
    close: lines.close,
  }
}
