import { expect, it, vi } from 'vitest'
import { register, unregister } from '../src/register'
import type { Exec } from '../src/service'
import { offerTerminal } from '../src/setup'

const QARA = '/home/a b/qara'
/** An agent with this entry named `qara`, answering as the real ones do. */
function agent(id: 'claude' | 'codex', entry: string | null) {
  const calls: string[] = []
  const exec: Exec = async (_program, args) => {
    calls.push(args.join(' '))
    if (args[1] !== 'get') return { code: 0, out: '' }
    if (entry === null) return { code: 1, out: 'No MCP server named "qara"' }
    return { code: 0, out: id === 'claude' ? `qara:\n  Scope: User config\n  Type: stdio\n  Command: ${entry}\n  Args: mcp\n` : JSON.stringify({ name: 'qara', transport: { type: 'stdio', command: entry, args: ['mcp'] } }) }
  }
  return { calls, exec }
}

it('adds Qara by the command of the agent itself', async () => {
  const claude = agent('claude', null), codex = agent('codex', null)
  expect(await register('claude', 'claude', QARA, claude.exec)).toBe('added')
  expect(await register('codex', 'codex', QARA, codex.exec)).toBe('added')
  expect(claude.calls.at(-1)).toBe(`mcp add --scope user qara -- ${QARA} mcp`)
  expect(codex.calls.at(-1)).toBe(`mcp add qara -- ${QARA} mcp`)
})

it.each(['claude', 'codex'] as const)('leaves an entry of %s named qara that is not ours', async (id) => {
  const other = agent(id, 'npx')
  expect(await register(id, id, QARA, other.exec)).toBe('other')
  await unregister(id, id, QARA, other.exec)
  expect(other.calls.every((c) => c.startsWith('mcp get'))).toBe(true)
  const own = agent(id, QARA)
  expect(await register(id, id, QARA, own.exec)).toBe('present')
  await unregister(id, id, QARA, own.exec)
  expect(own.calls.at(-1)).toBe(id === 'claude' ? 'mcp remove --scope user qara' : 'mcp remove qara')
})

it('fails when the agent does not take the entry', async () => {
  await expect(register('claude', 'claude', QARA, async () => ({ code: 1, out: 'broken' }))).rejects.toThrow('broken')
})

it('adds nothing without a yes, and does not ask without a terminal', async () => {
  const found = [{ id: 'claude' as const, name: 'Claude', program: 'claude' }]
  for (const said of [null, '', 'n']) {
    const { calls, exec } = agent('claude', null)
    await offerTerminal(found, { ask: async () => said, qara: QARA, exec, print: () => {} })
    expect(calls.filter((c) => c.includes('add'))).toEqual([])
  }
  const { calls, exec } = agent('claude', null), ask = vi.fn(async () => 'y')
  await offerTerminal(found, { ask, qara: QARA, exec, print: () => {} })
  expect(calls.at(-1)).toContain('mcp add')
  // nothing to ask about when it is there already
  await offerTerminal(found, { ask, qara: QARA, exec: agent('claude', QARA).exec, print: () => {} })
  expect(ask).toHaveBeenCalledOnce()
})
