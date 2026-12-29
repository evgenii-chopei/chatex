import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoClaude, MAX_CLAUDE_ANSWERS_PER_HOUR, MAX_CLAUDE_RUNS_PER_HOUR } from '../src/core/auto-claude'
import { checkClaude } from '../src/core/claude-cli'
import { DemoMessenger } from '../src/core/demo'
import { nextMood } from '../src/core/mood'
import { ChatService } from '../src/core/service'
import { emptyState, upgradeState } from '../src/core/store'
import { FAKE } from './fake-claude'

let dir: string
let tg: DemoMessenger
let service: ChatService
let auto: AutoClaude
let problems: string[]

const file = (name: string) => join(dir, name)
const reply = (structured_output: unknown, over = {}) =>
  writeFileSync(file('reply.json'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output, ...over }))
const calls = (): any[] => {
  try {
    return readFileSync(file('calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
const hold = () => writeFileSync(file('hold'), '')
const go = () => rmSync(file('hold'), { force: true })
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 })
const quiet = () => new Promise((r) => setTimeout(r, 250))

function start(timeoutMs = 5000) {
  auto = new AutoClaude(service, { changed() {}, problem: (_, text) => problems.push(text) }, timeoutMs)
  auto.random = () => 0
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chatex-fake-'))
  writeFileSync(file('claude'), FAKE)
  chmodSync(file('claude'), 0o755)
  writeFileSync(file('auth.json'), '{"loggedIn":true}')
  reply({ action: 'answer', text: 'Sure!' })
  problems = []
  tg = new DemoMessenger()
  service = new ChatService(emptyState(), () => {})
  service.attach(tg)
  service.state.settings.autoClaude = true
  service.state.settings.claudePath = file('claude')
  service.saveRule({ name: 'Smart', delaySeconds: 0, action: { type: 'claude', instructions: 'be kind' } }, 'you')
})
afterEach(() => {
  auto.close()
  service.detach()
  rmSync(dir, { recursive: true, force: true })
})

it('answers with only this chat, no tools and an empty folder', async () => {
  start()
  tg.receive('201', 'Dinner at 8?')
  await until(() => expect(tg.sent).toMatchObject([{ chatId: '201', text: 'Sure!' }]))
  const [call] = calls()
  expect(call.input).toMatchObject({ instructions: 'be kind', incoming: [{ by: 'other', name: 'Olena Kovalenko', text: 'Dinner at 8?' }] })
  expect(JSON.stringify(call.input)).not.toContain('Marko')
  expect(call.args[call.args.indexOf('--tools') + 1]).toBe('')
  expect(call.args).toContain('--strict-mcp-config')
  expect(call.args[call.args.indexOf('--setting-sources') + 1]).toBe('')
  expect(call.files).toEqual([])
  expect(service.state.waiting).toEqual([])
})

it('answers the user in a group as a named assistant, and tells its own messages apart', async () => {
  service.setAssistantName('АІ Жендос')
  service.saveRule({ id: service.state.rules[0].id, people: [{ id: '-301', name: 'Weekend hike' }], ownMessages: true }, 'you')
  reply({ action: 'answer', text: 'Жендос тут' })
  start()
  tg.receive('-301', 'ти тут?', { outgoing: true })
  await until(() => expect(tg.sent).toMatchObject([{ chatId: '-301', text: 'АІ Жендос: Жендос тут' }]))
  await quiet()
  expect(calls()).toHaveLength(1)
  tg.receive('-301', 'а ще?', { outgoing: true })
  await until(() => expect(tg.sent).toHaveLength(2))
  const { input } = calls()[1]
  expect(input).toMatchObject({ assistant: 'АІ Жендос', incoming: [{ by: 'user' }] })
  expect(input.history.map((m: any) => m.by)).toEqual(['other', 'user', 'assistant', 'user'])
  expect(input.history[2].text).toBe('Жендос тут')
})

describe('deciding from context', () => {
  const group = { id: '-301', name: 'Weekend hike' }
  beforeEach(() => {
    service.setAssistantName('АІ Жендос')
    service.saveRule({ id: service.state.rules[0].id, people: [group], ownMessages: true, context: true }, 'you')
  })

  it('reads along silently, and leaves no trace in the queue or history', async () => {
    reply({ action: 'ignore' })
    start()
    const before = service.activity().length
    tg.receive('-301', 'Marko, take the tent', { sender: 'Sofia Melnyk', senderId: '203' })
    await until(() => expect(service.quiet.size).toBe(1))
    tg.receive('-301', 'ok, I will', { outgoing: true })
    await until(() => expect(calls()).toHaveLength(2))
    await until(() => expect(service.state.waiting).toEqual([]))
    expect(calls().map((c) => c.input.addressed)).toEqual(['unclear', 'unclear'])
    expect(tg.sent).toEqual([])
    expect(service.activity()).toHaveLength(before)
  })

  it('answers when Claude finds it was asked', async () => {
    start()
    tg.receive('-301', 'and how far is it?')
    await until(() => expect(tg.sent).toMatchObject([{ chatId: '-301', text: 'АІ Жендос: Sure!' }]))
    await quiet()
    expect(calls()).toHaveLength(1)
  })

  it('says so when it was called by name', async () => {
    start()
    tg.receive('-301', 'Жендосе, як далеко?')
    await until(() => expect(calls()[0]?.input.addressed).toBe('yes'))
  })

  it('goes quiet at the hourly limit without an alarm', async () => {
    start()
    ;(auto as any).runs = Array(MAX_CLAUDE_RUNS_PER_HOUR).fill(Date.now())
    tg.receive('-301', 'chatter')
    await until(() => expect([...service.quiet.values()][0]?.reason).toContain('hourly limit'))
    expect(service.state.waiting).toEqual([])
    expect(problems).toEqual([])
  })
})

it('holds a conversation in the assistant chats, even with auto-replies off', async () => {
  service.setAutoReply(false, 'you')
  service.saveAssistant({ name: 'АІ Жендос', chats: [{ id: '-301', name: 'Weekend hike' }], character: 'ironic' })
  start()
  const texts = ['Ку', 'що робиш?', 'ясно']
  for (const [i, t] of texts.entries()) {
    reply({ action: 'answer', text: `відповідь ${i}` })
    tg.receive('-301', t, { outgoing: true })
    await until(() => expect(tg.sent).toHaveLength(i + 1))
  }
  await quiet()
  expect(calls()).toHaveLength(3)
  expect(calls()[2].input).toMatchObject({ instructions: 'ironic', assistant: 'АІ Жендос', incoming: [{ by: 'user', text: 'ясно' }] })
  expect(calls()[2].input.history.slice(1).map((m: any) => m.by)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
  tg.receive('201', 'hi')
  await quiet()
  expect(calls()).toHaveLength(3)
}, 10_000)

it('gives only the assistant the web, opens links only for the user, and never adds other tools', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  start()
  tg.receive('-301', 'weather?', { outgoing: true })
  await until(() => expect(tg.sent).toHaveLength(1))
  tg.receive('201', 'weather?')
  await until(() => expect(tg.sent).toHaveLength(2))
  tg.receive('-301', 'Bot, weather?')
  await until(() => expect(tg.sent).toHaveLength(3))
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: false })
  tg.receive('-301', 'and now?', { outgoing: true })
  await until(() => expect(tg.sent).toHaveLength(4))
  const tools = calls().map((c) => c.args[c.args.indexOf('--tools') + 1])
  expect(tools).toEqual(['WebSearch,WebFetch', '', 'WebSearch', ''])
  expect(calls().every((c) => c.args.includes('--strict-mcp-config') && !c.args.includes('--mcp-config'))).toBe(true)
  expect(calls().map((c) => c.args.includes('--allowed-tools'))).toEqual([true, false, true, false])
}, 10_000)

it('shows the assistant photos from the chat, but not rules', async () => {
  tg.receive('201', '[photo]', { hasPhoto: true })
  start()
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls()[0].args).not.toContain('stream-json')
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  tg.receive('-301', '[photo] що це?', { outgoing: true, hasPhoto: true })
  await until(() => expect(tg.sent).toHaveLength(2))
  const { content } = calls()[1].input.message
  expect(JSON.parse(content[0].text).history.at(-1)).toMatchObject({ by: 'user', photo: 1 })
  expect(content[2]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } })
})

it('reacts to messages, with or without an answer', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  reply({ action: 'ignore', reaction: '🔥' })
  start()
  const m = tg.receive('-301', 'We made it to the top!', { sender: 'Sofia Melnyk', senderId: '203' })
  await until(() => expect(tg.reactions).toEqual([{ chatId: '-301', messageId: m.id, emoji: '🔥' }]))
  expect(tg.sent).toEqual([])
  expect(service.activity().at(-1)).toMatchObject({ outgoing: '🔥' })

  reply({ action: 'answer', text: 'Nope', reaction: '👎' })
  tg.receive('-301', 'Pineapple pizza?', { outgoing: true })
  await until(() => expect(tg.reactions).toHaveLength(2))
  expect(calls().at(-1).input.recentReactions).toEqual(['🔥'])
  expect(tg.sent).toHaveLength(1)
})

it('reacts only now and then to what others write', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '' })
  reply({ action: 'ignore', reaction: '🔥' })
  start()
  const other = { sender: 'Sofia Melnyk', senderId: '203' }
  tg.receive('-301', 'one', other)
  await until(() => expect(tg.reactions).toHaveLength(1))
  tg.receive('-301', 'two', other) // too soon
  await until(() => expect(calls()).toHaveLength(3))
  await until(() => expect(service.state.waiting).toEqual([]))
  expect(calls()[2].args.at(-1)).not.toContain('"reaction"')
  service.state.activity = []
  auto.random = () => 0.9 // not in the mood
  tg.receive('-301', 'three', other)
  await until(() => expect(calls()).toHaveLength(4))
  await until(() => expect(service.state.waiting).toEqual([]))
  expect(tg.reactions).toHaveLength(1)
})

it('has a mood that people can change', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '' })
  reply({ action: 'answer', text: 'Friends!', mood: 'warm' })
  start()
  tg.receive('-301', 'Bot, let us be friends', { sender: 'Sofia Melnyk', senderId: '203' })
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls()[0].input).toMatchObject({ mood: expect.stringContaining('Playful'), yourShare: expect.stringMatching(/^0 of the last/) })
  expect(service.state.mood?.name).toBe('warm')
  const at = service.state.mood!.until
  expect(nextMood(service.state.mood, new Date(at - 1), () => 0).name).toBe('warm')
  expect(nextMood(service.state.mood, new Date(at + 1), () => 0.3).name).not.toBe('warm')
})

it('does not react with unknown emoji, under approval, or for rules', async () => {
  start()
  reply({ action: 'answer', text: 'Hi', reaction: '👍' })
  tg.receive('201', 'hello')
  await until(() => expect(tg.sent).toHaveLength(1))
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  reply({ action: 'answer', text: 'Hi', reaction: 'x' })
  tg.receive('-301', 'hello', { outgoing: true })
  await until(() => expect(tg.sent).toHaveLength(2))
  service.setApproveClaude(true)
  reply({ action: 'answer', text: 'Hi', reaction: '👍' })
  tg.receive('-301', 'again', { outgoing: true })
  await until(() => expect(service.state.waiting).toHaveLength(1))
  await quiet()
  expect(tg.reactions).toEqual([])
})

it('answers even if the chat allows no reactions', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  tg.react = async () => { throw new Error('REACTION_INVALID') }
  reply({ action: 'answer', text: 'Hi', reaction: '👍' })
  start()
  tg.receive('-301', 'hello', { outgoing: true })
  await until(() => expect(tg.sent).toHaveLength(1))
  await quiet()
  expect(problems).toEqual([])
  expect(service.activity().some((a) => a.kind === 'failed')).toBe(false)
})

it('waits for the preview of a new link and passes it on', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  start()
  const link = { url: 'https://www.tiktok.com/@a/video/1', site: 'TikTok', title: 'A cat on a robot vacuum' }
  auto.previewWaitMs = 50
  const m = tg.receive('-301', 'https://www.tiktok.com/@a/video/1', { outgoing: true })
  setTimeout(() => Object.assign(m, { link, hasPhoto: true }), 10)
  await until(() => expect(tg.sent).toHaveLength(1))
  const seen = JSON.parse(calls()[0].input.message.content[0].text).history.at(-1)
  expect(seen).toMatchObject({ link, photo: 1 })
})

it('still answers when a photo cannot be loaded', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  tg.photo = async () => { throw new Error('gone') }
  start()
  tg.receive('-301', '[photo]', { outgoing: true, hasPhoto: true })
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls()[0].input.history.at(-1).photo).toBeUndefined()
})

it('reads along with Haiku, and lets Sonnet answer anyone who talks to the assistant', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  start()
  tg.receive('-301', 'and what do you think?', { sender: 'Sofia Melnyk', senderId: '203' })
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls().map((c) => [c.args[c.args.indexOf('--model') + 1], c.input.addressed])).toEqual([['haiku', 'unclear'], ['sonnet', 'unclear']])
  expect(calls().map((c) => c.input.sorting)).toEqual([true, undefined])
  // Now it takes part, so the better model reads along itself.
  reply({ action: 'ignore' })
  tg.receive('-301', 'the sack is offended', { sender: 'Sofia Melnyk', senderId: '203' })
  await until(() => expect(calls()).toHaveLength(3))
  expect(calls()[2].args[calls()[2].args.indexOf('--model') + 1]).toBe('sonnet')
})

it('fetches the forecast when Claude asks for it, then answers from it', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  reply({ action: 'weather', place: 'Ужгород' })
  start()
  const asked: string[] = []
  auto.weather = async (place) => {
    asked.push(place)
    reply({ action: 'answer', text: 'Завтра +3, дощ' })
    return { days: [{ date: '2026-12-30', max: 3 }] }
  }
  tg.receive('-301', 'погода завтра в Ужі', { outgoing: true })
  await until(() => expect(tg.sent).toMatchObject([{ text: 'Bot: Завтра +3, дощ' }]))
  expect(asked).toEqual(['Ужгород'])
  const [first, second] = calls()
  expect(first.args[first.args.indexOf('--json-schema') + 1]).toContain('weather')
  expect(second.args[second.args.indexOf('--json-schema') + 1]).not.toContain('weather')
  expect(second.input.weather.days[0].max).toBe(3)
  expect(first.args[first.args.indexOf('--model') + 1]).toBe('sonnet')
})

it('tells Claude when the forecast could not be fetched', async () => {
  service.saveAssistant({ name: 'Bot', chats: [{ id: '-301', name: 'Weekend hike' }], character: '', web: true })
  reply({ action: 'weather', place: 'Nowhere' })
  start()
  auto.weather = async () => {
    reply({ action: 'answer', text: 'found by search' })
    throw new Error('no such place')
  }
  tg.receive('-301', 'weather?', { outgoing: true })
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls()[1].input.weather).toEqual({ error: 'no such place' })
})

it('skips with a reason', async () => {
  reply({ action: 'skip', reason: 'Needs your decision' })
  start()
  tg.receive('201', 'Can you lend me money?')
  await until(() => expect(service.activity().at(-1)).toMatchObject({ kind: 'dismissed', summary: expect.stringContaining('Needs your decision') }))
  expect(tg.sent).toEqual([])
})

it('makes a draft when approval is on', async () => {
  service.setApproveClaude(true)
  start()
  tg.receive('201', 'x')
  await until(() => expect(service.state.waiting).toMatchObject([{ kind: 'for_you', draft: 'Sure!' }]))
  await quiet()
  expect(tg.sent).toEqual([])
  expect(calls()).toHaveLength(1)
})

it('stops a run that takes too long, and does not repeat it', async () => {
  hold()
  start(400)
  tg.receive('201', 'x')
  await until(() => expect(service.activity().at(-1)).toMatchObject({ kind: 'failed', summary: expect.stringContaining('did not finish') }))
  await quiet()
  const [{ pid }] = calls()
  expect(() => process.kill(pid, 0)).toThrow()
  expect(calls()).toHaveLength(1)
  expect(problems).toHaveLength(1)
  expect(auto.stuck()).toEqual([service.state.waiting[0].id])
  go()
  auto.retry(service.state.waiting[0].id)
  await until(() => expect(tg.sent).toHaveLength(1))
})

it('recognises a missing sign-in, and tries again with the next message', async () => {
  reply(undefined, { is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login' })
  start()
  tg.receive('201', 'one')
  await until(() => expect(auto.status?.state).toBe('signed_out'))
  await quiet()
  expect(calls()).toHaveLength(1)
  expect(service.state.waiting).toHaveLength(1)
  reply({ action: 'answer', text: 'Back' })
  tg.receive('201', 'two')
  await until(() => expect(tg.sent).toMatchObject([{ text: 'Back' }]))
  expect(calls()[1].input.incoming.map((m: any) => m.text)).toEqual(['one', 'two'])
})

it.each([['empty', ' '], ['too long', 'a'.repeat(4097)]])('treats %s text as a failure', async (_, text) => {
  reply({ action: 'answer', text })
  start()
  tg.receive('201', 'x')
  await until(() => expect(service.activity().at(-1)?.kind).toBe('failed'))
  expect(tg.sent).toEqual([])
  expect(service.state.waiting).toHaveLength(1)
})

it('sends nothing when the user answers first', async () => {
  hold()
  start()
  tg.receive('201', 'x')
  await until(() => expect(calls()).toHaveLength(1))
  tg.receive('201', 'I am here', { outgoing: true })
  go()
  await until(() => expect(auto.active).toBeNull())
  expect(tg.sent).toEqual([])
  expect(problems).toEqual([])
})

it('starts over when a new message arrives', async () => {
  hold()
  reply({ action: 'answer', text: 'late' })
  start()
  tg.receive('201', 'one')
  await until(() => expect(calls()).toHaveLength(1))
  tg.receive('201', 'two')
  go()
  await until(() => expect(tg.sent).toHaveLength(1))
  expect(calls()).toHaveLength(2)
  expect(calls()[1].input.incoming.map((m: any) => m.text)).toEqual(['one', 'two'])
})

it('works on one chat at a time', async () => {
  hold()
  start()
  tg.receive('201', 'x')
  tg.receive('202', 'y')
  await until(() => expect(calls()).toHaveLength(1))
  await quiet()
  expect(calls()).toHaveLength(1)
  go()
  await until(() => expect(tg.sent).toHaveLength(2))
})

it('stops at once when switched off', async () => {
  hold()
  start()
  tg.receive('201', 'x')
  await until(() => expect(calls()).toHaveLength(1))
  auto.setOn(false)
  await until(() => expect(auto.active).toBeNull())
  go()
  await quiet()
  expect(tg.sent).toEqual([])
  expect(problems).toEqual([])
})

it('has an hourly limit', async () => {
  start()
  ;(auto as any).answers = Array(MAX_CLAUDE_ANSWERS_PER_HOUR - 1).fill(Date.now())
  tg.receive('201', 'x')
  await until(() => expect(tg.sent).toHaveLength(1))
  tg.receive('202', 'y')
  await until(() => expect(service.activity().at(-1)?.summary).toContain('Hourly limit'))
  expect(tg.sent).toHaveLength(1)
  expect(calls()).toHaveLength(1)
})

it('leaves old messages alone after a start, until something new arrives', async () => {
  const at = Date.now() - 6 * 60_000
  service.state.waiting = [{ id: 'old', at, kind: 'for_claude', chatId: '201', chatTitle: 'Olena', incoming: { id: '5', sender: 'Olena', text: 'old', at } }]
  start()
  await quiet()
  expect(calls()).toEqual([])
  tg.receive('201', 'hello?')
  await until(() => expect(tg.sent).toHaveLength(1))
})

it('is off by default, also for a file from an older version', () => {
  start()
  const old: any = emptyState()
  delete old.settings.autoClaude
  delete old.settings.claudePath
  old.settings.approveClaude = true
  expect(upgradeState(old).settings).toMatchObject({ autoClaude: false, claudePath: '', approveClaude: true })
})

it('reports whether Claude Code is there and signed in', async () => {
  start()
  expect((await checkClaude(file('claude'))).state).toBe('ready')
  writeFileSync(file('auth.json'), '{"loggedIn":false}')
  expect((await checkClaude(file('claude'))).state).toBe('signed_out')
  expect((await checkClaude(file('nope'))).state).toBe('missing')
})
