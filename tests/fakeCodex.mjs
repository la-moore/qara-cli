#!/usr/bin/env node
// Codex for the tests: `codex mcp list` and `codex app-server`.
import { createInterface } from 'node:readline'
import { answer, toolsOf } from './fakeWords.mjs'

const args = process.argv.slice(2), how = process.env.FAKE_AGENT
if (args.join(' ') === 'mcp list --json') { console.log(JSON.stringify([{ name: 'qara' }, { name: 'my-files' }])); process.exit() }
if (args.at(-1) !== 'app-server') process.exit(2)
if (how === 'older') { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2) }
const put = (m) => process.stdout.write(JSON.stringify(m) + '\n')
let tools, thread, stop = () => {}, answered = () => {}, turns = 0
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, error } = JSON.parse(line)
  if (!method) return answered(error ? 'no' : 'yes')
  const ok = (result) => put({ id, result })
  if (method === 'initialize') return ok({ userAgent: 'fake' })
  if (method === 'account/read') return ok(how === 'signedout' ? { account: null, requiresOpenaiAuth: true } : { account: { type: 'chatgpt' }, requiresOpenaiAuth: true })
  if (method === 'thread/start') {
    if (how === 'old') return put({ id, error: { code: -32600, message: 'Invalid request: unknown variant `thread/start`' } })
    thread = params
    tools = await toolsOf(params.config.mcp_servers.qara_chat)
    return ok({ thread: { id: 't' } })
  }
  if (method === 'turn/interrupt') { ok({}); return params.turnId === `u${turns}` && stop() }
  if (method !== 'turn/start') return
  const turn = { id: `u${++turns}`, status: 'inProgress' }
  ok({ turn })
  put({ method: 'turn/started', params: { threadId: 't', turn } })
  const end = await answer(params.input[0].text, {
    tools, how: { input: params.input, args, thread }, stopped: new Promise((r) => { stop = () => r('stopped') }),
    say: (delta, itemId) => put({ method: 'item/agentMessage/delta', params: { threadId: 't', turnId: turn.id, itemId, delta } }),
    ask: () => new Promise((r) => { answered = r; put({ id: 0, method: 'item/commandExecution/requestApproval', params: {} }) }),
  })
  const done = end === 'stopped' ? { status: 'interrupted' } : end === 'login' ? { status: 'failed', error: { message: 'Sign in', codexErrorInfo: 'unauthorized' } } : { status: 'completed' }
  put({ method: 'turn/completed', params: { threadId: 't', turn: { ...turn, ...done } } })
}).on('close', () => process.exit())
