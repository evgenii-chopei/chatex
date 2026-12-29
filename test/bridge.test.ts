import { mkdtempSync, rmSync, statSync } from 'node:fs'
import type { Server } from 'node:net'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startBridgeServer } from '../src/core/bridge-server'
import { claudeApi } from '../src/core/claude-api'
import { DemoMessenger } from '../src/core/demo'
import { ChatService } from '../src/core/service'
import { emptyState } from '../src/core/store'

const dir = mkdtempSync(join(tmpdir(), 'chatex-'))
const tg = new DemoMessenger()
const service = new ChatService(emptyState(), () => {})
let server: Server
let claude: Client

const call = async (name: string, args = {}) => {
  const r: any = await claude.callTool({ name, arguments: args })
  return { error: Boolean(r.isError), text: r.content[0].text as string }
}

beforeAll(async () => {
  process.env.CHATEX_DIR = dir
  service.attach(tg)
  const api = claudeApi(service, () => ({ step: 'online', account: { id: '100', name: 'Me' } }))
  server = await startBridgeServer(api, { command: 'false', args: [] })
  await build({ entryPoints: ['src/mcp/index.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: join(dir, 'mcp.cjs') })
  claude = new Client({ name: 'test', version: '1' })
  await claude.connect(new StdioClientTransport({ command: process.execPath, args: [join(dir, 'mcp.cjs')], env: { ...process.env, CHATEX_DIR: dir } as any }))
}, 30_000)

afterAll(async () => {
  await claude?.close()
  server?.close()
  rmSync(dir, { recursive: true, force: true })
})

it('lets Claude read, write, set rules and answer the queue', async () => {
  expect(JSON.parse((await call('list_chats', { query: 'olena' })).text)).toMatchObject([{ id: '201' }])
  expect((await call('read_chat', { chatId: '201' })).text).toContain('dinner')
  await call('send_message', { chatId: '201', text: 'On my way' })
  expect(tg.sent.at(-1)).toMatchObject({ chatId: '201', text: 'On my way' })

  const saved = await call('save_rule', { name: 'Smart', delaySeconds: 0, action: { type: 'claude', instructions: 'short' } })
  expect(saved.error).toBe(false)
  const waiting = call('get_waiting', { waitSeconds: 10 })
  tg.receive('202', 'Thursday?')
  const [item] = JSON.parse((await waiting).text)
  expect(item).toMatchObject({ chatTitle: 'Marko Bondar', instructions: 'short' })
  expect((await call('answer_waiting', { id: item.id, text: 'Yes' })).text).toContain('sent')
  expect(tg.sent.at(-1)).toMatchObject({ chatId: '202', text: 'Yes' })
  expect((await call('get_activity')).text).toContain('Claude answered Marko Bondar')
})

it('reports refusals as errors Claude can read', async () => {
  expect(await call('read_chat', { chatId: '777000' })).toMatchObject({ error: true, text: expect.stringContaining('off limits') })
})

it('offers prompts', async () => {
  expect((await claude.listPrompts()).prompts.map((p) => p.name)).toContain('keep_watch')
})

it.skipIf(process.platform === 'win32')('is private to this user and needs the token', async () => {
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(join(dir, 'endpoint.json')).mode & 0o777).toBe(0o600)
  const closed = await new Promise<boolean>((resolve) => {
    const s = connect(join(dir, 'app.sock'), () => s.write('{"id":1,"method":"list_chats"}\n'))
    s.on('data', () => resolve(false))
    s.on('close', () => resolve(true))
    s.on('error', () => {})
  })
  expect(closed).toBe(true)
})
