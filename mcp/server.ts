import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { tools, fail, instructions, type Reply, type ToolName } from './tools'

const server = new Server({ name: 'acedemic-assistant', version: '1.3.0' }, {
  capabilities: { tools: {} }, instructions,
})
const catalog = Object.entries(tools).map(([name, t]) => ({
  name, description: t.description,
  inputSchema: z.toJSONSchema(t.schema, { target: 'draft-7' }) as Tool['inputSchema'],
  annotations: { readOnlyHint: t.readOnly, destructiveHint: name === 'submit_webwork_answer', idempotentHint: t.readOnly },
}))
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: catalog }))

// The endpoint rotates on every launch. Never put its secret in command line arguments.
async function call(name: string, args: unknown, signal: AbortSignal): Promise<Reply> {
  const root = process.env.AA_PROFILE || join(process.env.APPDATA || '', 'acedemic-assistant')
  const { endpoint, secret } = JSON.parse(await readFile(join(root, 'campus-mcp.json'), 'utf8'))
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: endpoint, signal })
    socket.setTimeout(275000, () => socket.destroy(new Error('timeout')))
    socket.on('error', reject)
    socket.once('connect', () => socket.write(JSON.stringify({ name, args, secret }) + '\n'))
    let response = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      response += chunk
      if (response.length > 9_000_000) socket.destroy(new Error('too large'))
    })
    socket.once('end', () => {
      try { resolve(JSON.parse(response)) } catch { reject(new Error('disconnected')) }
    })
  })
}
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const name = params.name as ToolName
  const parsed = Object.hasOwn(tools, name) && tools[name].schema.safeParse(params.arguments || {})
  if (!parsed || !parsed.success) return { isError: true, content: [{ type: 'text', text: 'Invalid tool or arguments. Check the input schema.' }] }
  const { images = [], ...data } = await call(name, parsed.data, signal).catch(() =>
    fail('OFFLINE', 'Open Acedemic Assistant and enable local MCP in its tray menu. If disconnected mid-action, check status before retrying.'))
  return {
    isError: !['OK', 'REPAIR', 'NEEDS_AGENT', 'INCORRECT', 'RUNNING', 'COMPLETE', 'STOPPED'].includes(data.code),
    content: [{ type: 'text' as const, text: JSON.stringify(data) }, ...images.flatMap(url => {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(url)
      return match ? [{ type: 'image' as const, mimeType: match[1], data: match[2] }] : []
    })],
  }
})
server.connect(new StdioServerTransport()).catch(() => { process.exitCode = 1 })
