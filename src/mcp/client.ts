import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { bridgeDir, type Endpoint } from '../core/bridge-server'

const NOT_FOUND = 'Chatex has not been opened on this computer yet. Open the Chatex app once, sign in, and try again.'

/** Talks to the running app, and starts it in the background if it is closed. */
export class AppClient {
  private conn: Promise<Socket> | null = null
  private calls = new Map<number, { resolve(v: any): void; reject(e: Error): void }>()
  private nextId = 1

  async call(method: string, params: unknown = {}): Promise<any> {
    this.conn ??= this.open().catch((e) => {
      this.conn = null
      throw e
    })
    const conn = await this.conn
    return this.request(conn, method, params)
  }

  private request(conn: Socket, method: string, params: unknown) {
    const id = this.nextId++
    return new Promise<any>((resolve, reject) => {
      this.calls.set(id, { resolve, reject })
      conn.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  private endpoint(): Endpoint {
    const file = join(bridgeDir(), 'endpoint.json')
    if (!existsSync(file)) throw new Error(NOT_FOUND)
    return JSON.parse(readFileSync(file, 'utf8'))
  }

  private async open(): Promise<Socket> {
    const first = this.endpoint()
    try {
      return await this.dial(first)
    } catch {
      launch(first)
    }
    // Read the file again each time: a fresh start writes a new token.
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500))
      try {
        return await this.dial(this.endpoint())
      } catch {}
    }
    throw new Error('Chatex did not start. Open the app and try again.')
  }

  private async dial(ep: Endpoint): Promise<Socket> {
    const conn = await new Promise<Socket>((resolve, reject) => {
      const s = connect(ep.socket)
      s.once('connect', () => resolve(s))
      s.once('error', reject)
    })
    conn.on('error', () => {})
    conn.on('close', () => {
      this.conn = null
      for (const c of this.calls.values()) c.reject(new Error('Chatex was closed. Try again.'))
      this.calls.clear()
    })
    createInterface({ input: conn }).on('line', (line) => {
      const msg = JSON.parse(line)
      const c = this.calls.get(msg.id)
      this.calls.delete(msg.id)
      if (msg.error !== undefined) c?.reject(new Error(msg.error))
      else c?.resolve(msg.result)
    })
    await this.request(conn, 'hello', { token: ep.token })
    return conn
  }
}

function launch({ launch: { command, args } }: Endpoint) {
  // Claude Desktop may run this file with Electron acting as Node. The app must not inherit that.
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  spawn(command, [...args, '--hidden'], { detached: true, stdio: 'ignore', env })
    .on('error', () => {})
    .unref()
}
