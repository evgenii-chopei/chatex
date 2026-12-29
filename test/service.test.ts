import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DemoMessenger } from '../src/core/demo'
import { callsName } from '../src/core/name'
import { withinHours } from '../src/core/rules'
import { ChatService, MAX_AUTO_REPLIES_PER_HOUR, type RuleInput } from '../src/core/service'
import { emptyState } from '../src/core/store'

let tg: DemoMessenger
let service: ChatService

const text = (over: Partial<RuleInput> = {}): RuleInput => ({
  name: 'Away', delaySeconds: 10, action: { type: 'text', text: 'Hi {first_name}, back soon' }, ...over,
})
const settle = (ms = 10_000) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 0, 5, 12, 0) })
  tg = new DemoMessenger()
  service = new ChatService(emptyState(), () => {})
  service.attach(tg)
})
afterEach(() => vi.useRealTimers())

describe('fixed replies', () => {
  it('answers after the delay and fills in the name', async () => {
    service.saveRule(text(), 'you')
    tg.receive('201', 'hello')
    await settle(9_000)
    expect(tg.sent).toEqual([])
    await settle(1_000)
    expect(tg.sent).toEqual([{ chatId: '201', text: 'Hi Olena, back soon' }])
    expect(service.activity().at(-1)).toMatchObject({ kind: 'auto_reply', incoming: 'hello' })
  })

  it('stays silent when the user answers first', async () => {
    service.saveRule(text(), 'you')
    tg.receive('201', 'hello')
    tg.receive('201', 'hi, I am here', { outgoing: true })
    await settle()
    expect(tg.sent).toEqual([])
  })

  it('replies once per cooldown, also after a restart', async () => {
    service.saveRule(text(), 'you')
    tg.receive('201', 'one')
    await settle()
    tg.receive('201', 'two')
    await settle()
    expect(tg.sent).toHaveLength(1)

    service.detach()
    const restarted = new ChatService(structuredClone(service.state), () => {})
    const tg2 = new DemoMessenger()
    restarted.attach(tg2)
    tg2.receive('201', 'three')
    await settle()
    expect(tg2.sent).toEqual([])
    await settle(60 * 60_000)
    tg2.receive('201', 'four')
    await settle()
    expect(tg2.sent).toHaveLength(1)
  })

  it('prefers a rule for certain people over one for everyone', async () => {
    service.saveRule(text({ action: { type: 'text', text: 'everyone' } }), 'you')
    service.saveRule(text({ people: [{ id: '201', name: 'Olena' }], action: { type: 'text', text: 'just you' } }), 'you')
    tg.receive('201', 'x')
    tg.receive('202', 'x')
    await settle()
    expect(tg.sent.map((s) => s.text).sort()).toEqual(['everyone', 'just you'])
  })

  it('ignores bots, login codes, old messages and unaddressed group chatter', async () => {
    service.saveRule(text({ groups: true }), 'you')
    tg.receive('201', 'x', { senderIsBot: true })
    tg.receive('777000', 'Login code: 12345')
    tg.receive('202', 'x', { at: Date.now() - 10 * 60_000 })
    tg.receive('-301', 'x')
    await settle()
    expect(tg.sent).toEqual([])
    tg.receive('-301', 'x', { mentioned: true })
    await settle()
    expect(tg.sent).toHaveLength(1)
  })

  it('stops when switched off, even for replies already planned', async () => {
    service.saveRule(text(), 'you')
    tg.receive('201', 'x')
    service.setAutoReply(false, 'you')
    await settle()
    expect(tg.sent).toEqual([])
  })

  it('has an hourly limit', async () => {
    service.saveRule(text({ cooldownMinutes: 0, delaySeconds: 0 }), 'you')
    for (let i = 0; i < MAX_AUTO_REPLIES_PER_HOUR + 5; i++) {
      tg.receive('201', 'ping')
      await settle(10)
    }
    expect(tg.sent).toHaveLength(MAX_AUTO_REPLIES_PER_HOUR)
    expect(service.activity().at(-1)?.kind).toBe('failed')
  })
})

describe('replies from Claude', () => {
  const claude: RuleInput = { name: 'Smart', delaySeconds: 0, action: { type: 'claude', instructions: 'be kind' } }

  it('queues, folds follow-ups in, and wakes a waiting Claude', async () => {
    service.saveRule(claude, 'you')
    const waiting = service.waitForClaude(50_000)
    tg.receive('201', 'dinner?')
    await settle(1)
    const [item] = await waiting
    expect(item).toMatchObject({ instructions: 'be kind', incoming: { text: 'dinner?' } })
    tg.receive('201', 'at 8')
    expect(service.state.waiting).toHaveLength(1)
    expect(service.state.waiting[0].incoming?.text).toBe('dinner?\nat 8')
    await service.answer(item.id, 'Yes!', 'claude')
    expect(tg.sent).toMatchObject([{ chatId: '201', text: 'Yes!' }])
    // The conversation goes on without a cooldown.
    tg.receive('201', 'great')
    await settle(1)
    expect(service.state.waiting).toHaveLength(1)
  })

  it('leaves the queue when the user answers', async () => {
    service.saveRule(claude, 'you')
    tg.receive('201', 'dinner?')
    await settle(1)
    tg.receive('201', 'yes', { outgoing: true })
    expect(service.state.waiting).toEqual([])
  })

  it('returns empty after the wait runs out', async () => {
    const waiting = service.waitForClaude(1_000)
    await settle(1_000)
    expect(await waiting).toEqual([])
  })

  it('cannot get around approval', async () => {
    service.setApproveClaude(true)
    expect(await service.claudeSend({ chatId: '201', text: 'hey' })).toMatchObject({ status: 'waiting_for_approval' })
    expect(tg.sent).toEqual([])
    const [draft] = service.state.waiting
    expect(draft).toMatchObject({ kind: 'for_you', chatTitle: 'Olena Kovalenko' })
    await expect(service.answer(draft.id, 'hey', 'claude')).rejects.toThrow()
    expect(service.saveRule(text(), 'claude').enabled).toBe(false)
    expect(() => service.setAutoReply(true, 'claude')).toThrow()
    await service.answer(draft.id, 'hey, edited', 'you')
    expect(tg.sent).toMatchObject([{ text: 'hey, edited' }])
  })

  it('keeps login codes out of reach', async () => {
    expect((await service.claudeListChats()).some((c) => c.id === '777000')).toBe(false)
    expect(await service.claudeSearch('login code')).toEqual([])
    for (const id of ['777000', '0777000', '+42777', 'telegram', ' 777000']) {
      await expect(service.claudeReadChat(id)).rejects.toThrow()
      await expect(service.claudeSend({ chatId: id, text: 'x' })).rejects.toThrow()
    }
  })
})

describe('chat access', () => {
  const olena = { id: '201', name: 'Olena Kovalenko' }
  const marko = { id: '202', name: 'Marko Bondar' }

  it.each([
    ['only', ['201']],
    ['except', ['-301', '202', '203']],
  ] as const)('limits everything Claude can do in "%s" mode', async (mode, allowed) => {
    service.setAccess({ mode, chats: [olena] })
    const blocked = mode === 'only' ? marko : olena
    expect((await service.claudeListChats()).map((c) => c.id).sort()).toEqual([...allowed].sort())
    // The limit counts allowed chats only, so hidden ones can't crowd them out.
    expect(await service.claudeListChats({ limit: 1 })).toHaveLength(1)
    for (const m of await service.claudeSearch('')) expect(allowed).toContain(m.chatId)
    await expect(service.claudeSearch('x', { chatId: blocked.id })).rejects.toThrow('access')
    await expect(service.claudeReadChat(blocked.id)).rejects.toThrow('access')
    await expect(service.claudeSend({ chatId: blocked.id, text: 'x' })).rejects.toThrow('access')
    expect(() => service.saveRule(text({ people: [blocked] }), 'claude')).toThrow('access')
    expect(tg.sent).toEqual([])
    // The user still picks from all chats.
    expect(await service.listChats({ limit: 20 })).toHaveLength(4)
  })

  it('gives nothing when no chat is chosen', async () => {
    service.setAccess({ mode: 'only', chats: [] })
    expect(await service.claudeListChats()).toEqual([])
    expect(await service.claudeSearch('')).toEqual([])
  })

  it('keeps hidden chats out of the queue, history and rules', async () => {
    const fixed = service.saveRule(text({ people: [marko] }), 'you')
    service.saveRule({ name: 'Smart', delaySeconds: 0, action: { type: 'claude', instructions: '' } }, 'you')
    tg.receive('201', 'waiting')
    await settle(1)
    expect(service.waitingForClaude()).toHaveLength(1)
    const [item] = service.waitingForClaude()

    service.setAccess({ mode: 'only', chats: [{ id: '203', name: 'Sofia Melnyk' }] })
    expect(service.state.waiting).toEqual([])
    await expect(service.answer(item.id, 'x', 'claude')).rejects.toThrow()
    tg.receive('201', 'again')
    tg.receive('202', 'secret')
    await settle()
    expect(service.waitingForClaude()).toEqual([])
    // The user's own fixed reply still goes out, but Claude does not hear about it.
    expect(tg.sent).toMatchObject([{ chatId: '202' }])
    expect(JSON.stringify(service.claudeActivity())).not.toContain('secret')
    expect(service.claudeActivity().every((a) => !a.chatId)).toBe(true)
    expect(service.claudeRules().map((r) => r.id)).not.toContain(fixed.id)
    expect(() => service.deleteRule(fixed.id, 'claude')).toThrow('No rule')
    expect(() => service.saveRule({ id: fixed.id, enabled: false }, 'claude')).toThrow('No rule')
  })

  it('respects access taken away during the delay', async () => {
    service.saveRule({ name: 'Smart', delaySeconds: 10, action: { type: 'claude', instructions: '' } }, 'you')
    tg.receive('201', 'x')
    service.setAccess({ mode: 'except', chats: [olena] })
    await settle()
    expect(service.state.waiting).toEqual([])
  })

  it('does not let Claude reach hidden chats through a rule for everyone', () => {
    service.setAccess({ mode: 'only', chats: [olena] })
    expect(service.saveRule(text(), 'claude').enabled).toBe(false)
    expect(service.saveRule(text({ people: [olena] }), 'claude').enabled).toBe(true)
  })
})

describe('why a rule stays quiet', () => {
  const aiTest = { id: '-301', name: 'Weekend hike' }
  const reason = (id: string) => service.quiet.get(id)?.reason

  it('answers a mention in a group picked by name, without the groups option', async () => {
    const rule = service.saveRule(text({ people: [aiTest], groups: false }), 'you')
    tg.receive('-301', '@me', { outgoing: true })
    expect(reason(rule.id)).toContain('you sent it yourself')
    tg.receive('-301', 'hello all')
    expect(reason(rule.id)).toContain('nobody mentioned you')
    tg.receive('-301', '@me', { mentioned: true })
    expect(reason(rule.id)).toBeUndefined()
    await settle()
    expect(tg.sent).toMatchObject([{ chatId: '-301' }])
  })

  it('still ignores groups that were not picked', async () => {
    service.saveRule(text({ people: [{ id: '203', name: 'Sofia' }] }), 'you')
    tg.receive('-301', '@me', { mentioned: true, senderId: '203' })
    await settle()
    expect(tg.sent).toEqual([])
  })

  it('names words, hours and cooldown, and says nothing about unrelated chats', async () => {
    const words = service.saveRule(text({ name: 'w', people: [{ id: '201', name: 'Olena' }], keywords: ['invoice'] }), 'you')
    const hours = service.saveRule(text({ name: 'h', people: [{ id: '202', name: 'Marko' }], hours: { from: '23:00', to: '07:00' } }), 'you')
    const cool = service.saveRule(text({ name: 'c', people: [{ id: '203', name: 'Sofia' }] }), 'you')
    for (const id of ['201', '202', '203']) tg.receive(id, 'hi')
    await settle()
    tg.receive('203', 'again')
    expect(reason(words.id)).toContain('words')
    expect(reason(hours.id)).toContain('hours')
    expect(reason(cool.id)).toContain('already answered')
  })
})

describe('calling the assistant by name', () => {
  const NAME = 'АІ Жендос'
  const group = { id: '-301', name: 'Weekend hike' }
  const ask = (over: Partial<RuleInput> = {}) =>
    service.saveRule({ name: 'Smart', delaySeconds: 3, people: [group], ownMessages: true, action: { type: 'claude', instructions: '' }, ...over }, 'you')
  const mine = (t: string, chat = '-301') => tg.receive(chat, t, { outgoing: true })
  beforeEach(() => service.setAssistantName(NAME))

  it.each(['АІ Жендос, привіт', 'AI Жендос?', 'жендос', 'Ей, ЖЕНДОС!', 'Жендосе, допоможи', 'скажи Жендосу', '@Жендос'])('hears "%s"', (t) => {
    expect(callsName(t, NAME)).toBe(true)
  })
  it.each(['привіт', 'АІ це цікаво', 'Жендосик', 'неЖендос', ''])('does not hear "%s"', (t) => {
    expect(callsName(t, NAME)).toBe(false)
  })
  it('never matches without a name', () => expect(callsName('anything', '')).toBe(false))

  it('answers every own message in a chat the rule names, and only there', async () => {
    ask()
    mine('котра година?')
    mine('Жендос?', '201')
    await settle()
    expect(service.waitingForClaude()).toMatchObject([{ chatId: '-301', incoming: { text: 'котра година?', own: true } }])
  })

  it('needs the option, and the option needs chosen chats', async () => {
    const rule = ask({ ownMessages: false })
    mine('Жендос?')
    await settle()
    expect(service.waitingForClaude()).toEqual([])
    expect(service.quiet.get(rule.id)?.reason).toContain('own messages')
    expect(() => ask({ people: [] })).toThrow('choose the chats')
  })

  it('counts the name from others in a group as a mention', async () => {
    ask({ ownMessages: false })
    tg.receive('-301', 'Жендос, ти де?')
    await settle()
    expect(service.waitingForClaude()).toHaveLength(1)
  })

  it('reads along only in chosen groups, and only with background answers on', async () => {
    expect(() => ask({ people: [], ownMessages: false, context: true })).toThrow('choose the chats')
    const rule = ask({ context: true })
    tg.receive('-301', 'chatter')
    await settle()
    expect(service.waitingForClaude()).toEqual([])
    expect(service.quiet.get(rule.id)?.reason).toContain('background answers')
    service.setAutoClaude(true)
    tg.receive('-301', 'chatter')
    await settle()
    expect(service.waitingForClaude()).toMatchObject([{ unclear: true }])
  })

  it('keeps a question when small talk follows, and does not wait forever in a busy chat', async () => {
    service.setAutoClaude(true)
    ask({ context: true, delaySeconds: 10 })
    tg.receive('-301', 'Жендос, як далеко?')
    await settle(1_000)
    tg.receive('-301', 'ha ha')
    await settle()
    expect(service.waitingForClaude()).toMatchObject([{ unclear: false, incoming: { text: 'Жендос, як далеко?\nha ha' } }])
    service.dismiss(service.waitingForClaude()[0].id, 'you')
    for (let i = 0; i < 7; i++) {
      tg.receive('-301', `line ${i}`)
      await settle(5_000)
    }
    expect(service.waitingForClaude()).toHaveLength(1)
  })

  it('keeps the assistant ahead of other rules, private from Claude, and removable', async () => {
    service.setAutoClaude(true)
    ask({ ownMessages: false })
    service.saveAssistant({ name: NAME, chats: [group], character: 'x' })
    mine('Ку')
    await settle()
    expect(service.waitingForClaude()).toMatchObject([{ ruleId: 'assistant' }])
    expect(service.claudeRules().map((r) => r.id)).not.toContain('assistant')
    expect(() => service.saveRule({ id: 'assistant', enabled: false }, 'claude')).toThrow('No rule')
    // In a private chat, the other person usually writes to the user, not to the assistant.
    service.saveAssistant({ name: NAME, chats: [{ id: '201', name: 'Olena' }], character: '' })
    tg.receive('201', 'dinner?')
    await settle()
    expect(service.waitingForClaude().find((w) => w.chatId === '201')?.unclear).toBe(true)
    service.saveAssistant({ name: NAME, chats: [], character: '' })
    expect(service.state.rules).toHaveLength(1)
  })

  it('still takes an own message as the answer in other chats', async () => {
    ask()
    ask({ people: [], ownMessages: false })
    tg.receive('201', 'hi')
    await settle()
    expect(service.waitingForClaude()).toHaveLength(1)
    mine('hi!', '201')
    expect(service.waitingForClaude()).toEqual([])
  })

  it.each(['', NAME])('talks back and forth without ever answering itself (name "%s")', async (name) => {
    service.setAssistantName(name)
    ask({ delaySeconds: 0 })
    for (let turn = 1; turn <= 3; turn++) {
      mine('Так') // the same words as the answer below, on purpose
      await settle()
      expect(service.waitingForClaude()).toHaveLength(1)
      await service.answer(service.waitingForClaude()[0].id, 'Так', 'claude')
      await service.claudeSend({ chatId: '-301', text: 'extra' })
      // Telegram may report a sent message once more, later.
      const echoes = (await tg.readChat('-301', { limit: 2 })).map((m) => ({ ...m }))
      for (const e of echoes) tg.receive('-301', e.text, e)
      await settle()
      expect(service.waitingForClaude()).toEqual([])
      expect(tg.sent).toHaveLength(turn * 2)
    }
  })

  it('does not answer its own updates in Saved Messages', async () => {
    ask({ people: [{ id: '201', name: 'Saved Messages' }], delaySeconds: 0 })
    const send = tg.send.bind(tg)
    // In Telegram, "me" comes back under the user's own id.
    tg.send = async (_id, t) => send('201', t)
    await service.sendUpdate('news', true)
    await settle()
    expect(service.waitingForClaude()).toEqual([])
  })

  it('signs answers and drafts from Claude once, but not fixed texts', async () => {
    ask({ delaySeconds: 0 })
    service.setApproveClaude(true)
    mine('Жендос?')
    await settle()
    await service.answer(service.waitingForClaude()[0].id, `${NAME}: так`, 'claude')
    expect(service.state.waiting[0].draft).toBe(`${NAME}: так`)
    await service.answer(service.state.waiting[0].id, service.state.waiting[0].draft!, 'you')
    service.saveRule(text({ people: [{ id: '201', name: 'Olena' }] }), 'you')
    tg.receive('201', 'hi')
    await settle()
    expect(tg.sent.map((s) => s.text)).toEqual([`${NAME}: так`, 'Hi Olena, back soon'])
  })
})

describe('rules', () => {
  it('changes only the given fields', () => {
    const rule = service.saveRule(text({ keywords: ['a'] }), 'you')
    const next = service.saveRule({ id: rule.id, enabled: false }, 'claude')
    expect(next).toEqual({ ...rule, enabled: false })
  })

  it('handles hours that cross midnight', () => {
    const night = { from: '23:00', to: '07:30' }
    const at = (h: number, m = 0) => new Date(2026, 0, 5, h, m)
    expect(withinHours(night, at(23))).toBe(true)
    expect(withinHours(night, at(7, 29))).toBe(true)
    expect(withinHours(night, at(7, 30))).toBe(false)
    expect(withinHours(night, at(12))).toBe(false)
  })
})
