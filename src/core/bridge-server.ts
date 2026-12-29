import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** Where the running app and the Claude extension find each other. */
export const bridgeDir = () => process.env.CHATEX_DIR ?? join(homedir(), '.chatex')

export interface Endpoint {
  socket: string
  token: string
  /** How to start the app when it is not running. */
  launch: { command: string; args: string[] }
}

export type Handler = (method: string, params: any) => Promise<unknown>

/**
 * Newline-delimited JSON over a local socket. Nothing listens on the network, and every
 * connection must present the token from a file only this user can read.
 */
export function startBridgeServer(handler: Handler, launch: Endpoint['launch']): Promise<Server> {
  const dir = bridgeDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const token = randomBytes(32).toString('hex')
  const socket =
    process.platform === 'win32' ? `\\\\.\\pipe\\chatex-${randomBytes(8).toString('hex')}` : join(dir, 'app.sock')
  if (process.platform !== 'win32') rmSync(socket, { force: true })

  const server = createServer((conn) => serve(conn, token, handler))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, () => {
      if (process.platform !== 'win32') chmodSync(socket, 0o600)
      const file = join(dir, 'endpoint.json')
      writeFileSync(file, JSON.stringify({ socket, token, launch } satisfies Endpoint), { mode: 0o600 })
      chmodSync(file, 0o600)
      resolve(server)
    })
  })
}

function serve(conn: Socket, token: string, handler: Handler) {
  let trusted = false
  conn.on('error', () => conn.destroy())
  const reply = (msg: unknown) => conn.writable && conn.write(`${JSON.stringify(msg)}\n`)
  createInterface({ input: conn }).on('line', async (line) => {
    let msg: { id: number; method: string; params?: any }
    try {
      msg = JSON.parse(line)
    } catch {
      return conn.destroy()
    }
    if (!trusted) {
      const given = Buffer.from(String(msg.params?.token ?? ''))
      const want = Buffer.from(token)
      if (msg.method !== 'hello' || given.length !== want.length || !timingSafeEqual(given, want)) return conn.destroy()
      trusted = true
      return reply({ id: msg.id, result: true })
    }
    try {
      reply({ id: msg.id, result: (await handler(msg.method, msg.params ?? {})) ?? null })
    } catch (e) {
      reply({ id: msg.id, error: e instanceof Error ? e.message : String(e) })
    }
  })
}
