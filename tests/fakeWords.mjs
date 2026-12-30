// What the agents of the tests do: what the first word of a message says, with the tools of the server they were given.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

export async function toolsOf({ command, args, env }) {
  const tools = new Client({ name: 'fake', version: '1' })
  await tools.connect(new StdioClientTransport({ command, args, env: { ...process.env, ...env } }))
  return tools
}

let count = 0
/** `say(text, id)`; `ask()`: the answer to a request for permission; `stopped`: settles when the user stops. */
export async function answer(text, { tools, say, ask, stopped, how }) {
  const [what, ...rest] = text.split('</qara_context>\n\n')[1].split(' ')
  const id = `m${++count}`, said = rest.join(' ')
  const run = async (args) => (await tools.callTool({ name: 'run', arguments: args })).content[0].text
  if (what === 'echo') say(text, id)
  if (what === 'how') say(JSON.stringify(how), id)
  if (what === 'pieces') { say('Hel', id); say('lo', id); say('Next', 'other' + id) }
  if (what === 'run') { say('First. ', id); say(await run({ title: said }), 'after' + id) }
  if (what === 'slow' && await Promise.race([run({ title: said }), stopped]) === 'stopped') return 'stopped'
  if (what === 'late') { await stopped; say(await run({}), id); return 'stopped' }
  if (what === 'stubborn') await new Promise(() => {})
  if (what === 'ask') say(await ask(), id)
  if (what === 'login') return 'login'
  if (what === 'die') process.exit(1)
  return 'answered'
}
