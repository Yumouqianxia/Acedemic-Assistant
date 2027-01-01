import { createServer, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fail, tools, type ToolName, type Reply } from './tools'

export function serveLocal(profile: string, run: (name: ToolName, args: any, signal: AbortSignal) => Promise<Reply>) {
  const file = join(profile, 'campus-mcp.json')
  const id = 'campus-' + randomBytes(20).toString('hex')
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + id : join(tmpdir(), id + '.sock')
  const secret = randomBytes(32).toString('hex')
  const active = new Set<Socket>()
  let stopped = false
  const server = createServer(socket => {
    if (active.size >= 12) return socket.destroy()
    active.add(socket)
    const ac = new AbortController()
    socket.on('close', () => { ac.abort(); active.delete(socket) })
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    socket.setEncoding('utf8')
    let line = ''
    const read = async (chunk: string) => {
      line += chunk
      if (line.length > 96000) return socket.destroy()
      if (!line.includes('\n')) return
      socket.off('data', read)
      socket.setTimeout(270000)
      try {
        const req = JSON.parse(line)
        if (req.secret !== secret || !Object.prototype.hasOwnProperty.call(tools, req.name)) return socket.destroy()
        const name = req.name as ToolName
        const args = tools[name].schema.safeParse(req.args)
        if (!args.success) return socket.end(JSON.stringify(fail('INVALID', 'Check tool arguments.')))
        const result = JSON.stringify(await run(name, args.data, ac.signal))
        socket.end(result.length > 8500000 ? JSON.stringify(fail('TOO_LARGE', 'Reduce request size.')) : result)
      } catch {
        socket.end(JSON.stringify(fail('UNAVAILABLE', 'Check the desktop session and network.')))
      }
    }
    socket.on('data', read)
  })
  server.on('error', () => console.warn('[campus-mcp] Local endpoint unavailable'))
  server.listen(endpoint, () => {
    if (stopped) return
    try { writeFileSync(file, JSON.stringify({ endpoint, secret }), { mode: 0o600 }) }
    catch { server.close(); console.warn('[campus-mcp] Profile unavailable') }
  })
  return () => {
    stopped = true
    for (const s of active) s.destroy()
    server.close()
    try { if (JSON.parse(readFileSync(file, 'utf8')).secret === secret) unlinkSync(file) } catch { /* already closed */ }
  }
}
