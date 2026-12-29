import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DemoMessenger } from '../src/core/demo'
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
    expect(reason(rule.id)).toBe('you sent it yourself')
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
