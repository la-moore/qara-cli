#!/usr/bin/env node
// Claude Code for the tests: `claude -p` with stream-json.
import { createInterface } from 'node:readline'
import { answer, toolsOf } from './fakeWords.mjs'

const args = process.argv.slice(2)
if (process.env.FAKE_AGENT === 'old') { console.error("error: unknown option '--strict-mcp-config'"); process.exit(1) }
const put = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const { qara_chat: server } = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers
const env = Object.fromEntries(Object.entries(server.env ?? {}).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_, n) => process.env[n])]))
let tools, stop = () => {}, answered = () => {}
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request.subtype === 'interrupt') { put({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } }); return stop() }
  if (m.type === 'control_response') return answered(m.response)
  if (m.type !== 'user') return
  tools ??= await toolsOf({ ...server, env })
  put({ type: 'system', subtype: 'init', tools: ['mcp__qara_chat__run'] })
  let open
  const end = await answer(m.message.content.at(-1).text, {
    tools, how: { input: m.message.content, args, env: { QARA_CHAT: process.env.QARA_CHAT } }, stopped: new Promise((r) => { stop = () => r('stopped') }),
    say(text, id) {
      if (open !== id) put({ type: 'stream_event', event: { type: 'message_start', message: { id } } })
      open = id
      put({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
    },
    ask: () => new Promise((r) => { answered = (a) => r(a.subtype === 'error' ? 'no' : 'yes'); put({ type: 'control_request', request_id: 'q', request: { subtype: 'can_use_tool', tool_name: 'Bash' } }) }),
  })
  if (end === 'login') { put({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', terminal_reason: 'completed' }); process.exitCode = 1; return setTimeout(() => process.exit(), 20) }
  put(end === 'stopped' ? { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' } : { type: 'result', subtype: 'success', is_error: false, result: '', terminal_reason: 'completed' })
}).on('close', () => process.exit())
