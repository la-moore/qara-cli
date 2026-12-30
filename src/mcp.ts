// The MCP server an agent starts: tools of the open tab over stdio.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ToolInfo } from './shared/protocol.ts'
import { INSTRUCTIONS, TOOLS } from './shared/tools.ts'
import { Link, type LinkOptions } from './link.ts'

export async function serveMcp(transport: Transport, version: string, options: Omit<LinkOptions, 'owner' | 'onTools'>): Promise<Link> {
  // until a tab tells its own
  let tools: readonly ToolInfo[] = TOOLS
  const server = new Server({ name: 'qara-cad', version }, { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS })
  const link = new Link({
    ...options, owner: 'mcp',
    onTools(now) {
      if (JSON.stringify(now) === JSON.stringify(tools)) return
      tools = now
      server.sendToolListChanged().catch(() => {})
    },
  })
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: structuredClone(tools) as never }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({ ...await link.call(params.name, params.arguments) }))
  server.onclose = () => link.stop()
  await server.connect(transport)
  // tabs look for the bridge from now on, not from the first call
  link.start().catch((e) => console.error(e instanceof Error ? e.message : e))
  return link
}
