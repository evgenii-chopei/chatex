import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AutoClaude } from '../src/core/auto-claude'
import { DemoMessenger } from '../src/core/demo'
import { ChatService } from '../src/core/service'
import { emptyState, upgradeState } from '../src/core/store'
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
const ask = (text: string, over = {}) => tg.receive('-301', text, { outgoing: true, ...over })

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

const DAY = 86_400_000
/** Puts messages into the past without anyone noticing them. */
const old = (count: number, over: (i: number) => object = () => ({})) => {
  const last = tg.messages.at(-1)!
  const made = Array.from({ length: count }, (_, i) => ({ ...last, id: `old${i}`, chatId: '-301', chatTitle: 'Weekend hike', senderId: '201', senderName: 'Olena Kovalenko', outgoing: false, mentioned: false, text: `line ${i}`, at: Date.now() - 300 * DAY + i * 600_000, ...over(i) }))
  tg.messages.unshift(...made)
  return made
}
const notes = () => service.state.memories['-301']?.notes

it('looks up old messages by word and by day, in this chat only', async () => {
  old(400, (i) => (i === 50 ? { text: 'The cabin code word is Badger', senderName: 'Sofia Melnyk' } : {}))
  tg.messages.unshift({ ...tg.messages[0], id: 'else', chatId: '201', text: 'badger in another chat' })
  reply({ action: 'recall', search: ['badger'] })
  writeFileSync(file('next.json'), JSON.stringify({ type: 'result', is_error: false, structured_output: { action: 'answer', text: 'Sofia said it' } }))
  ask('Bot, who wrote about the badger?')
  await until(() => expect(tg.sent).toMatchObject([{ text: 'Bot: Sofia said it' }]))
  expect(calls()).toHaveLength(2)
  const [{ messages }] = calls()[1].input.recalled
  expect(messages.filter((m: any) => m.found)).toMatchObject([{ by: 'other', name: 'Sofia Melnyk', text: 'The cabin code word is Badger' }])
  expect(messages.map((m: any) => m.text)).toEqual(expect.arrayContaining(['line 49', 'line 51']))
  expect(JSON.stringify(calls())).not.toContain('another chat')

  const day = new Date(Date.now() - 300 * DAY)
  const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
  reply({ action: 'recall', date })
  writeFileSync(file('next.json'), JSON.stringify({ type: 'result', is_error: false, structured_output: { action: 'answer', text: 'ok' } }))
  ask('Bot, what about that day?')
  await until(() => expect(tg.sent).toHaveLength(2))
  expect(calls().at(-1).input.recalled[0].messages[0].text).toMatch(/^line/)
})

it('gives up when Claude only keeps searching', async () => {
  reply({ action: 'recall', search: ['nothing'] })
  ask('Bot, find it')
  await until(() => expect(service.activity().some((a) => a.kind === 'failed')).toBe(true))
  expect(calls()).toHaveLength(4)
  expect(calls().at(-1).args.join(' ')).not.toContain('For \"recall\"')
  expect(tg.sent).toEqual([])
})

it('reads the past in parts, keeps notes, and later reads only what is new', async () => {
  old(650)
  reply({ notes: 'Olena: likes maps' })
  await auto.memory.tick()
  const total = tg.messages.filter((m) => m.chatId === '-301').length
  expect(calls().map((c) => c.input.messages.length)).toEqual([300, 300, total - 600])
  expect(calls()[0].input.notes).toBe('')
  expect(calls()[0].input.messages.slice(0, 1)).toMatchObject([{ by: 'other', name: 'Olena Kovalenko', text: 'line 0' }])
  expect(calls()[1].input.notes).toBe('Olena: likes maps')
  expect(calls()[0].args[calls()[0].args.indexOf('--tools') + 1]).toBe('')
  expect(notes()).toBe('Olena: likes maps')
  await auto.memory.tick()
  expect(calls()).toHaveLength(3)

  service.state.settings.autoClaude = false // only listen
  for (let i = 0; i < 40; i++) tg.receive('-301', `new ${i}`)
  service.state.settings.autoClaude = true
  await auto.memory.tick()
  expect(calls()).toHaveLength(4)
  expect(calls()[3].input.messages.map((m: any) => m.text)).toEqual(Array.from({ length: 40 }, (_, i) => `new ${i}`))
})

it('uses the notes in answers, and updates them when asked to remember', async () => {
  service.editMemory('-301', 'Sofia is allergic to jokes about Mondays')
  reply({ action: 'answer', text: 'Noted', remember: true })
  writeFileSync(file('next.json'), JSON.stringify({ type: 'result', is_error: false, structured_output: { notes: 'updated' } }))
  ask('Bot, remember that I hate rain')
  await until(() => expect(notes()).toBe('updated'))
  expect(calls()[0].input.memory).toContain('Mondays')
  expect(calls()[1].input.messages.at(-2)).toMatchObject({ by: 'user', text: 'Bot, remember that I hate rain' })
  expect(calls()[1].input.messages.at(-1)).toMatchObject({ by: 'assistant', text: 'Noted' })
})

it('does not bring back what the user deleted, also not while it is reading', async () => {
  old(20)
  reply({ notes: 'secret' })
  writeFileSync(file('hold'), '')
  const reading = auto.memory.tick()
  await until(() => expect(calls()).toHaveLength(1))
  service.forget('-301')
  rmSync(file('hold'))
  await reading
  expect(notes()).toBe('')
  await auto.memory.tick()
  expect(calls()).toHaveLength(1)
  expect(notes()).toBe('')
})

it('reads nothing when memory is off or Claude has no access', async () => {
  old(20)
  service.saveAssistant({ name: 'Bot', chats: [HIKE], character: '', memory: false })
  await auto.memory.tick()
  service.saveAssistant({ name: 'Bot', chats: [HIKE], character: '', memory: true })
  service.setAccess({ mode: 'except', chats: [HIKE] })
  await auto.memory.tick()
  expect(() => calls()).toThrow()
  expect(upgradeState({}).memories).toEqual({})
})

it('stops for a while after an error and says why', async () => {
  old(20)
  writeFileSync(file('reply.json'), JSON.stringify({ type: 'result', is_error: true, result: 'Usage limit reached' }))
  await auto.memory.tick()
  expect(auto.memory.status.error).toBe('Usage limit reached')
  await auto.memory.tick()
  expect(calls()).toHaveLength(1)
})
