// Claude Code of the user, unchanged, with the tools of Qara and nothing else.
import { randomUUID } from 'node:crypto'
import { SERVER, type AgentRun } from './agents.ts'
import { AgentError, type AgentProcess } from './chat.ts'
import { openLines } from './lines.ts'

/** No tools of its own, no settings, hooks, plugins or servers of the user, nothing kept on the disk. */
const claudeArguments = ({ server: { command, args }, prompt }: AgentRun) => [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--tools', '', '--strict-mcp-config',
  // the token goes by the environment: other users of the computer see the arguments
  '--mcp-config', JSON.stringify({ mcpServers: { [SERVER]: { command, args, env: { QARA_CHAT: '${QARA_CHAT}' } } } }),
  '--allowedTools', `mcp__${SERVER}`, '--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true }),
  '--no-session-persistence', '--permission-mode', 'default', '--system-prompt', prompt,
]

export async function startClaude(run: AgentRun): Promise<AgentProcess> {
  let turn: { resolve(end: 'answered' | 'stopped'): void; reject(e: AgentError): void } | null = null
  let gone: AgentError | null = null, message = ''
  const end = (problem: AgentError) => {
    if (gone) return
    gone = problem
    run.on.ended()
    turn?.reject(problem)
  }
  const lines = openLines(run.program, claudeArguments(run), {
    cwd: run.cwd,
    // an answer over the limit would be put into a file, which the agent cannot read
    env: { ...run.env, MAX_MCP_OUTPUT_TOKENS: '100000', QARA_CHAT: run.server.token },
    onLine(m) {
      if (m.type === 'stream_event') {
        const { event } = m
        if (event.type === 'message_start') message = event.message.id
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') run.on.text(event.delta.text, `${message}:${event.index}`)
      } else if (m.type === 'control_request') {
        // the tools of Qara are allowed beforehand; anything that is asked about is something else
        lines.send({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Not available in this chat' } })
      } else if (m.type === 'result') {
        const text = String(m.result ?? m.errors?.join('\n') ?? '')
        if (String(m.terminal_reason).startsWith('aborted')) turn?.resolve('stopped')
        else if (!m.is_error) turn?.resolve('answered')
        else if (/not logged in|\/login/i.test(text)) {
          // the next message starts it again, with the sign-in made meanwhile
          end(new AgentError('login', text))
          lines.close()
        } else turn?.reject(new AgentError('failed', text))
      }
    },
    onEnd: (said) => end(new AgentError(/unknown option/i.test(said) ? 'old' : 'ended', said)),
  })
  return {
    async prompt(text, files) {
      try {
        return await new Promise((resolve, reject) => {
          turn = { resolve, reject }
          if (gone) return reject(gone)
          lines.send({ type: 'user', message: { role: 'user', content: [...files.map(({ kind, name, type, data }) => {
            const source = { type: 'base64', media_type: type, data }
            return kind === 'pdf' ? { type: 'document', source, title: name } : { type: 'image', source }
          }), { type: 'text', text }] } })
        })
      } finally { turn = null }
    },
    cancel() { lines.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }) },
    close: lines.close,
  }
}
