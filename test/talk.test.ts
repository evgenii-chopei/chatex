import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AutoClaude } from '../src/core/auto-claude'
import { DemoMessenger } from '../src/core/demo'
import { ChatService } from '../src/core/service'
import { emptyState } from '../src/core/store'
import { FAKE } from './fake-claude'

const HIKE = { id: '-301', name: 'Weekend hike' }
let dir: string
let tg: DemoMessenger
let service: ChatService
let auto: AutoClaude
let clock: Date

const file = (n: string) => join(dir, n)
const reply = (structured_output: unknown) => writeFileSync(file('reply.json'), JSON.stringify({ type: 'result', is_error: false, structured_output }))
const calls = (): any[] => readFileSync(file('calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chatex-fake-'))
  writeFileSync(file('claude'), FAKE)
  chmodSync(file('claude'), 0o755)
  writeFileSync(file('auth.json'), '{"loggedIn":true}')
  clock = new Date()
  tg = new DemoMessenger()
  service = new ChatService(emptyState(), () => {}, () => clock)
  service.attach(tg)
  service.state.settings.autoClaude = true
  service.state.settings.claudePath = file('claude')
  service.saveAssistant({ name: 'Bot', chats: [HIKE], character: '', web: true })
  auto = new AutoClaude(service, { changed() {}, problem() {} }, 5000)
})
afterEach(() => {
  auto.close()
  service.detach()
  rmSync(dir, { recursive: true, force: true })
})

const OLENA = { id: '201', name: 'Olena Kovalenko' }
const later = () => new Promise((r) => setTimeout(r, 1300))

it('writes to someone first, without the name, and goes on talking', async () => {
  reply({ action: 'answer', text: 'Bot: Hi, how was the move?' })
  service.startTalk(OLENA, { about: 'Ask about the move', noName: true })
  await until(() => expect(tg.sent).toMatchObject([{ chatId: '201', text: 'Hi, how was the move?' }]))
  expect(calls()[0].input).toMatchObject({ topic: 'Ask about the move', noName: true, alone: true, incoming: [{ by: 'plan', text: 'Ask about the move' }] })
  expect(service.assistantChats().map((c) => c.id)).toEqual(['-301', '201'])

  reply({ action: 'answer', text: 'Nice!' })
  tg.receive('201', 'All done')
  await until(() => expect(tg.sent).toHaveLength(2))
  expect(tg.sent[1].text).toBe('Nice!')
  expect(calls().at(-1).input.history.at(-2)).toMatchObject({ by: 'assistant', text: 'Hi, how was the move?' })

  // The other chat keeps the name.
  tg.receive('-301', 'Bot, hello')
  await until(() => expect(tg.sent).toHaveLength(3))
  expect(tg.sent[2].text).toBe('Bot: Nice!')
})

it('leaves alone what the user writes to the person, and answers when called', async () => {
  reply({ action: 'answer', text: 'ok' })
  service.setTalk('201', { noName: false })
  service.saveAssistant({ name: 'Bot', chats: [HIKE, OLENA], character: '' })
  tg.receive('201', 'Are you there?')
  tg.receive('201', 'Yes, it is me', { outgoing: true }) // before the assistant could answer
  await later()
  expect(() => calls()).toThrow()
  tg.receive('201', 'Bot, tell her a joke', { outgoing: true })
  await until(() => expect(tg.sent).toMatchObject([{ chatId: '201', text: 'Bot: ok' }]))
})

it('stops in one chat at once', async () => {
  reply({ action: 'answer', text: 'ok' })
  writeFileSync(file('hold'), '')
  service.startTalk(OLENA, { about: '', noName: false })
  await until(() => expect(calls()).toHaveLength(1))
  service.stopTalk('201')
  rmSync(file('hold'))
  tg.receive('201', 'hello?')
  await later()
  expect(tg.sent).toEqual([])
  expect(service.assistantChats().map((c) => c.id)).toEqual(['-301'])
  expect(service.state.talks).toEqual({})
})

it('writes to nobody Claude has no access to, and asks first when approval is on', async () => {
  service.setAccess({ mode: 'only', chats: [HIKE] })
  expect(() => service.startTalk(OLENA, { about: 'x', noName: false })).toThrow('no access')
  expect(service.state.waiting).toEqual([])
  service.setAccess({ mode: 'all', chats: [] })
  service.setApproveClaude(true)
  reply({ action: 'answer', text: 'Hi' })
  service.startTalk(OLENA, { about: 'x', noName: false })
  await until(() => expect(service.state.waiting).toMatchObject([{ kind: 'for_you', draft: 'Bot: Hi' }]))
  expect(tg.sent).toEqual([])
})
