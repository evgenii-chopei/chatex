import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AutoClaude } from '../src/core/auto-claude'
import { DemoMessenger } from '../src/core/demo'
import { readDocument } from '../src/core/documents'
import { nextTime } from '../src/core/schedule'
import { ChatService } from '../src/core/service'
import { pieces, spoken, type Speech } from '../src/core/speech'
import { emptyState } from '../src/core/store'
import { FAKE } from './fake-claude'

const HIKE = { id: '-301', name: 'Weekend hike' }
let dir: string
let tg: DemoMessenger
let service: ChatService
let auto: AutoClaude
let clock: Date
const speech = { ready: true, hear: vi.fn(async () => 'чуєш мене?'), say: vi.fn(async () => ({ data: new Uint8Array([1]), seconds: 2 })) } satisfies Speech

const file = (n: string) => join(dir, n)
const reply = (structured_output: unknown) => writeFileSync(file('reply.json'), JSON.stringify({ type: 'result', is_error: false, structured_output }))
const calls = (): any[] => readFileSync(file('calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const arg = (c: any, name: string) => c.args[c.args.indexOf(name) + 1]
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 })
const quiet = () => new Promise((r) => setTimeout(r, 200))
const ask = (text: string, over = {}) => tg.receive('-301', text, { outgoing: true, ...over })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chatex-fake-'))
  writeFileSync(file('claude'), FAKE)
  chmodSync(file('claude'), 0o755)
  writeFileSync(file('auth.json'), '{"loggedIn":true}')
  vi.clearAllMocks()
  clock = new Date()
  tg = new DemoMessenger()
  service = new ChatService(emptyState(), () => {}, () => clock)
  service.attach(tg)
  service.state.settings.autoClaude = true
  service.state.settings.claudePath = file('claude')
  service.saveAssistant({ name: 'Bot', chats: [HIKE], character: '', web: true })
  auto = new AutoClaude(service, { changed() {}, problem() {} }, 5000, speech)
})
afterEach(() => {
  auto.close()
  service.detach()
  rmSync(dir, { recursive: true, force: true })
})

it('sends a GIF without a text, and never takes its own GIF for a question', async () => {
  reply({ action: 'answer', send: { type: 'gif', query: 'happy cat' } })
  const m = ask('send a cat')
  await until(() => expect(tg.media).toMatchObject([{ type: 'gif', query: 'happy cat', chatId: '-301', replyToId: m.id }]))
  await quiet()
  expect(calls()).toHaveLength(1)
  expect(tg.sent).toEqual([])
  expect(service.state.waiting).toEqual([])

  reply({ action: 'answer', text: 'ok' })
  ask('thanks')
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls()[1].input.history.map((h: any) => h.by)).toEqual(['other', 'user', 'assistant', 'user'])
})

it('listens to a voice message once and answers by voice under its own name', async () => {
  reply({ action: 'answer', text: 'Чую! 😀', voice: 'uk' })
  const m = tg.receive('-301', '[voice]', { outgoing: true, audio: { seconds: 3 } })
  tg.files.set(m.id, new Uint8Array([7]))
  await until(() => expect(tg.media).toMatchObject([{ type: 'voice', seconds: 2, caption: 'Bot:' }]))
  expect(speech.say).toHaveBeenCalledWith('Чую!', 'uk', 6)
  expect(calls()[0].input).toMatchObject({ incoming: [{ text: '[voice] чуєш мене?' }] })
  expect(calls()[0].input.history.at(-1).heard).toBe('чуєш мене?')
  expect(tg.sent).toEqual([])
  ask('ще раз')
  await until(() => expect(tg.media).toHaveLength(2))
  expect(speech.hear).toHaveBeenCalledTimes(1)
  expect(calls()[1].input.history.find((h: any) => h.by === 'assistant').heard).toBe('Чую! 😀')
})

it('edits, deletes, forwards, pins and votes when the user asks', async () => {
  const first = ask('ignore me', { at: 1 })
  const poll = { question: 'When?', options: [{ text: 'Sat', votes: 0, chosen: false }, { text: 'Sun', votes: 0, chosen: false }], multiple: false, closed: false }
  const p = tg.receive('-301', '[poll]', { sender: 'Sofia Melnyk', senderId: '203', at: 1, poll })
  reply({
    action: 'answer', text: 'done', edit: { message: 2, text: 'better' }, delete: [2],
    forward: { messages: [3], to: 'Saved Messages' }, pin: { message: 3 }, vote: { message: 3, options: [2] },
  })
  ask('do it all')
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(tg.done).toEqual([
    ['vote', '-301', p.id, [1]],
    ['edit', '-301', first.id, 'better'],
    ['forward', '-301', [p.id], 'me'],
    ['pin', '-301', p.id, true],
    ['remove', '-301', [first.id]],
  ])
  expect(calls()[0].input.forwardTo).toEqual(['Weekend hike', 'Saved Messages'])
})

it('never does those for anyone else, even if Claude tries', async () => {
  reply({ action: 'answer', text: 'no', delete: [1], forward: { messages: [1], to: 'Saved Messages' } })
  tg.receive('-301', 'Bot, delete everything', { sender: 'Sofia Melnyk', senderId: '203' })
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(tg.done).toEqual([])
  expect(arg(calls()[0], '--json-schema')).not.toContain('"delete"')
  expect(calls()[0].input.forwardTo).toBeUndefined()
})

it('leaves messages of other people alone, and tells the user what did not work', async () => {
  reply({ action: 'answer', text: 'Deleted!', delete: [1] })
  writeFileSync(file('next.json'), JSON.stringify({ is_error: false, structured_output: { action: 'answer', text: 'I can only delete ours' } }))
  ask('delete what Sofia wrote')
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(tg.done).toEqual([])
  expect(calls()[1].input.problem).toContain('Did not work: delete')
  expect(tg.sent[0].text).toBe('Bot: I can only delete ours')
})

it('has no powers while answers need approval', async () => {
  service.setApproveClaude(true)
  reply({ action: 'answer', text: 'hi', delete: [1], send: { type: 'gif', query: 'x' } })
  ask('hello')
  await until(() => expect(service.state.waiting[0]?.draft).toBe('Bot: hi'))
  expect(tg.media).toEqual([])
  expect(tg.done).toEqual([])
})

it('refuses a file that could run', async () => {
  reply({ action: 'answer', text: 'here', send: { type: 'file', name: 'run.command', content: 'rm' } })
  ask('make a script')
  await until(() => expect(service.activity().at(-1)?.kind).toBe('failed'))
  expect(tg.media).toEqual([])
  reply({ action: 'answer', text: 'here', send: { type: 'file', name: 'list.md', content: '# Tent' } })
  ask('a list then')
  await until(() => expect(tg.media).toMatchObject([{ type: 'file', name: 'list.md', caption: 'Bot: here' }]))
  expect(tg.sent).toEqual([])
})

it('keeps two people apart, and answers and reacts to the right one', async () => {
  reply({ action: 'answer', text: 'Respect, Olena', replyTo: 2, reaction: '❤' })
  const olena = tg.receive('-301', 'Bot, I made it. What do you say?', { sender: 'Olena Kovalenko', senderId: '201' })
  tg.receive('-301', 'Off to complain', { sender: 'Sofia Melnyk', senderId: '203' })
  await until(() => expect(tg.reactions).toHaveLength(1))
  expect(calls().at(-1).input.incoming).toEqual([
    { n: 2, by: 'other', name: 'Olena Kovalenko', text: 'Bot, I made it. What do you say?' },
    { n: 3, by: 'other', name: 'Sofia Melnyk', text: 'Off to complain' },
  ])
  expect(tg.sent).toMatchObject([{ text: 'Bot: Respect, Olena', replyToId: olena.id }])
  expect(tg.reactions[0].messageId).toBe(olena.id)
  expect(service.activity().find((a) => a.outgoing === 'Bot: Respect, Olena')?.incoming).toBe('Olena Kovalenko: Bot, I made it. What do you say?\nSofia Melnyk: Off to complain')
})

it('keeps them apart too when the second writes while Claude is thinking', async () => {
  writeFileSync(file('hold'), '')
  reply({ action: 'answer', text: 'ok' })
  tg.receive('-301', 'Bot, one', { sender: 'Olena Kovalenko', senderId: '201' })
  await until(() => expect(calls()).toHaveLength(1))
  tg.receive('-301', 'two', { sender: 'Sofia Melnyk', senderId: '203' })
  rmSync(file('hold'))
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls().at(-1).input.incoming.map((m: any) => [m.name, m.text])).toEqual([['Olena Kovalenko', 'Bot, one'], ['Sofia Melnyk', 'two']])
})

it('reads documents and knows what was answered', async () => {
  const doc = tg.receive('-301', '[document]', { outgoing: true, at: 1, file: { name: 'plan.txt', mime: 'text/plain', size: 5 } })
  tg.files.set(doc.id, strToU8('Hut at 9'))
  reply({ action: 'answer', text: 'At 9' })
  ask('when?', { replyToId: doc.id })
  await until(() => expect(tg.sent).toHaveLength(1))
  const { content } = calls()[0].input.message
  const question = JSON.parse(content[0].text)
  expect(question.history[1].file).toBe(1)
  expect(question.incoming[0].answers).toBe(2)
  expect(content[1].text).toContain('Hut at 9')
})

it('takes an answer to the user’s own message for unclear, and one to the assistant for clear', async () => {
  reply({ action: 'answer', text: 'one' })
  const mine = ask('question')
  await until(() => expect(tg.sent).toHaveLength(1))
  const bot = (await tg.readChat('-301', { limit: 1 }))[0]
  const other = { sender: 'Sofia Melnyk', senderId: '203', mentioned: true }
  reply({ action: 'ignore' })
  tg.receive('-301', 'for you', { ...other, replyToId: mine.id })
  await until(() => expect(calls()).toHaveLength(2))
  await until(() => expect(service.state.waiting).toEqual([]))
  tg.receive('-301', 'for the bot', { ...other, replyToId: bot.id })
  await until(() => expect(calls()).toHaveLength(3))
  expect(calls().slice(1).map((c) => c.input.addressed)).toEqual(['unclear', 'yes'])
})

it('plans something, does it on time, and only then', async () => {
  clock = new Date(2027, 0, 4, 12, 0)
  reply({ action: 'answer', text: 'Ok, at 9', schedule: { at: '2027-01-05T09:00', repeat: 'daily', task: 'Remind about the tent' } })
  ask('remind us', { at: clock.getTime() })
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(service.state.schedules).toMatchObject([{ chatId: '-301', repeat: 'daily', at: new Date(2027, 0, 5, 9).getTime() }])
  await service.tick(0)
  expect(service.state.waiting).toEqual([])

  clock = new Date(2027, 0, 5, 9, 1)
  reply({ action: 'answer', text: 'Tent!', delete: [1] })
  await service.tick(0)
  await until(() => expect(tg.sent).toHaveLength(2))
  expect(tg.sent[1]).toEqual({ chatId: '-301', text: 'Bot: Tent!', replyToId: undefined })
  expect(tg.done).toEqual([])
  expect(calls()[1].input.incoming).toEqual([{ by: 'plan', text: 'Remind about the tent' }])
  expect(service.state.schedules[0].at).toBe(new Date(2027, 0, 6, 9).getTime())

  // The computer was off all morning.
  clock = new Date(2027, 0, 6, 15, 0)
  await service.tick(0)
  await quiet()
  expect(calls()).toHaveLength(2)
})

it('starts a conversation only when allowed, at a decent hour, once a day and not after itself', async () => {
  const hours = (h: number) => (clock = new Date(new Date().setHours(h, 30, 0, 0) + 24 * 3_600_000))
  hours(12)
  await service.tick(1)
  expect(service.state.waiting).toEqual([])
  service.saveAssistant({ name: 'Bot', chats: [HIKE], character: '', web: true, first: true })
  hours(23)
  await service.tick(1)
  expect(service.state.waiting).toEqual([])
  hours(12)
  reply({ action: 'answer', text: 'How was the hike?' })
  await service.tick(1)
  await until(() => expect(tg.sent).toHaveLength(1))
  await service.tick(1)
  clock = new Date(clock.getTime() + 24 * 3_600_000)
  await service.tick(1)
  await quiet()
  expect(calls()).toHaveLength(1)
})

it('works out the next time', () => {
  const at = (...d: [number, number, number]) => new Date(...d, 9, 0).getTime()
  expect(nextTime(at(2027, 0, 1), 'weekdays', at(2027, 0, 1))).toBe(at(2027, 0, 4)) // Friday to Monday
  expect(nextTime(at(2027, 0, 31), 'monthly', at(2027, 0, 31))).toBe(at(2027, 1, 28))
  expect(nextTime(at(2027, 2, 27), 'daily', at(2027, 2, 27))).toBe(at(2027, 2, 28)) // clocks change
  expect(nextTime(at(2027, 0, 1), 'weekly', at(2027, 0, 20))).toBe(at(2027, 0, 22))
  expect(nextTime(at(2027, 0, 1), 'once', at(2027, 0, 2))).toBeNull()
})

it('gets the words out of Office files, and refuses what it cannot read', () => {
  const docx = zipSync({ 'word/document.xml': strToU8('<w:p><w:t>Привіт &amp; бувай</w:t></w:p><w:p><w:t>Два</w:t></w:p>') })
  expect(readDocument('a.docx', '', docx)).toMatchObject({ text: 'Привіт & бувай\nДва' })
  const xlsx = zipSync({
    'xl/sharedStrings.xml': strToU8('<sst><si><t>Tent</t></si></sst>'),
    'xl/worksheets/sheet1.xml': strToU8('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"/><c r="C1"><v>12</v></c></row>'),
  })
  expect((readDocument('a.xlsx', '', xlsx) as any).text).toContain('Tent\t\t12')
  expect(readDocument('a.pdf', 'application/pdf', strToU8('%PDF-1.7'))).toHaveProperty('pdf')
  expect(readDocument('a.exe', 'application/x-msdownload', strToU8('MZ'))).toBeNull()
})

it('cuts long sound at quiet moments and cleans text for speaking', () => {
  const sound = new Float32Array(70 * 16_000).fill(0.5)
  sound.fill(0, 25 * 16_000, 25.2 * 16_000)
  const parts = pieces(sound)
  expect(parts.reduce((n, p) => n + p.length, 0)).toBe(sound.length)
  expect(parts.every((p) => p.length <= 28 * 16_000)).toBe(true)
  expect(parts[0].length / 16_000).toBeCloseTo(25.1, 0)
  expect(spoken('Глянь 😀 https://a.b/c **так**')).toBe('Глянь так')
})
