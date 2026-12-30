// Adds Qara to an agent for its own terminal, by the commands of the agent: its settings are never written here.
import type { AgentId } from './shared/protocol.ts'
import type { Exec } from './service.ts'

const SCOPE: Record<AgentId, string[]> = { claude: ['--scope', 'user'], codex: [] }

/** Whose the entry named `qara` is. */
async function entryOf(id: AgentId, program: string, qara: string, exec: Exec): Promise<'none' | 'ours' | 'other'> {
  const { code, out } = await exec(program, ['mcp', 'get', 'qara', ...id === 'codex' ? ['--json'] : []])
  if (code) {
    if (/no mcp server/i.test(out)) return 'none'
    throw new Error(out.trim())
  }
  let command: string | undefined
  if (id === 'claude') command = /^\s*Command: (.*)$/m.exec(out)?.[1].trim()
  else try { command = JSON.parse(out).transport?.command } catch { /* Not ours, then. */ }
  return command === qara ? 'ours' : 'other'
}

/** `other`: the agent has an entry with this name that is not ours, and it stays. */
export async function register(id: AgentId, program: string, qara: string, exec: Exec): Promise<'added' | 'present' | 'other'> {
  const entry = await entryOf(id, program, qara, exec)
  if (entry !== 'none') return entry === 'ours' ? 'present' : 'other'
  const { code, out } = await exec(program, ['mcp', 'add', ...SCOPE[id], 'qara', '--', qara, 'mcp'])
  if (code) throw new Error(out.trim())
  return 'added'
}

export async function unregister(id: AgentId, program: string, qara: string, exec: Exec): Promise<void> {
  if (await entryOf(id, program, qara, exec) !== 'ours') return
  const { code, out } = await exec(program, ['mcp', 'remove', ...SCOPE[id], 'qara'])
  if (code) throw new Error(out.trim())
}
