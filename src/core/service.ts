import { randomUUID } from 'node:crypto'
import { MAX_NOTES } from './memory'
import { changedMood, nextMood, type MoodName } from './mood'
import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { callsName, signed, unsigned } from './name'
import { ASSISTANT, PROTECTED_CHATS, fillTemplate, isUnclear, pickRule, quietRules, isPrivate } from './rules'
import { nextTime, stillWorthIt, type Repeat } from './schedule'
import type { Access, Activity, Message, Messenger, Outgoing, Part, Rule, Schedule, State, Waiting, ChatMemory, ReadOptions, Talk } from './types'

const MAX_ACTIVITY = 2000
const MAX_WAITING = 200
/** Safety net against reply loops and Telegram's spam limits. */
export const MAX_AUTO_REPLIES_PER_HOUR = 30
/** Messages older than this arrived while the app was off. Answering them now would look odd. */
const STALE_MS = 5 * 60_000
/** How long a sent message is remembered, to recognise it when Telegram reports it back. */
const ECHO_MS = 10 * 60_000
const MAX_TEXT = 4096
/** As many as Claude sees in the history. */
const MAX_PARTS = 20
const MAX_SENT_IDS = 5000
const MAX_SCHEDULES = 30
export const SAVED = 'Saved Messages'
/** The assistant does not start conversations at night or in chats that have gone quiet for good. */
const FIRST_HOURS = { from: 10, to: 21 }
const HOUR = 3_600_000
/** In a busy chat every message restarts the delay. This is the longest Claude is kept waiting. */
const MAX_WAIT_MS = 30_000

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM')

export const ruleInput = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  people: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  groups: z.boolean().default(false),
  ownMessages: z.boolean().default(false),
  context: z.boolean().default(false),
  keywords: z.array(z.string().trim().min(1)).default([]),
  hours: z.object({ from: time, to: time }).nullable().default(null),
  delaySeconds: z.number().int().min(0).max(3600).default(20),
  /** Defaults to an hour for fixed texts and to none for Claude, so a conversation can continue. */
  cooldownMinutes: z.number().int().min(0).max(10080).optional(),
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(4096) }),
    z.object({ type: z.literal('claude'), instructions: z.string().trim().max(4000).default('') }),
  ]),
})
export type RuleInput = z.input<typeof ruleInput>

type Actor = 'claude' | 'you'

/**
 * The heart of the app. The window and Claude both act through it, so both see the same
 * rules, queue and history.
 *
 * Events: "change" after any state change, "update" when Claude has news for the user.
 */
export class ChatService extends EventEmitter {
  private messenger: Messenger | null = null
  /** Messages in the assistant's chats since its memory was last brought up to date. */
  readonly fresh = new Map<string, { count: number; at: number }>()
  private pending = new Map<string, { timer: NodeJS.Timeout; own: boolean; unclear: boolean; parts: Part[]; since: number }>()
  private sent: { chatId: string; text: string; id?: string; at: number }[] = []
  /** Messages with no text to recognise them by are being sent, so what Telegram reports has to wait. */
  private flying = 0
  private held: Message[] = []
  private lastReply = new Map<string, number>()
  private recentAuto: number[] = []
  /** Per rule, the last message it did not answer and why. For the window only, never saved. */
  readonly quiet = new Map<string, { at: number; chatTitle: string; reason: string }>()

  constructor(
    readonly state: State,
    private save: (s: State) => void,
    private now: () => Date = () => new Date(),
  ) {
    super()
    this.setMaxListeners(100)
    // Cooldowns must survive a restart, so rebuild them from the history.
    for (const a of state.activity) {
      if (a.chatId && a.ruleId && (a.kind === 'auto_reply' || a.kind === 'queued')) {
        const key = `${a.ruleId}:${a.chatId}`
        this.lastReply.set(key, Math.max(a.at, this.lastReply.get(key) ?? 0))
      }
    }
  }

  attach(messenger: Messenger) {
    this.messenger = messenger
    messenger.onMessage((m) => this.handle(m))
  }

  detach() {
    this.messenger = null
    for (const p of this.pending.values()) clearTimeout(p.timer)
    this.pending.clear()
  }

  get connected() {
    return this.messenger !== null
  }

  /** The name in front of the assistant's messages in this chat, or nothing if the user hid it there. */
  nameIn(chatId: string) {
    return this.state.talks[chatId]?.noName ? '' : this.state.settings.assistantName
  }

  // ---- chats ----

  private get chat(): Messenger {
    if (!this.messenger) throw new Error('Telegram is not connected. Open Chatex and sign in first.')
    return this.messenger
  }

  /**
   * The only way a message leaves Chatex. It remembers the text before sending, because Telegram
   * may report the message back before the send finishes, and Chatex must never answer itself.
   */
  private async send(chatId: string, text: string, opts: { replyToId?: string } = {}): Promise<Message> {
    const entry: (typeof this.sent)[number] = { chatId, text: text.trim(), at: Date.now() }
    this.sent = [...this.sent.filter((s) => s.at > Date.now() - ECHO_MS), entry]
    try {
      const m = await this.chat.send(chatId, text, opts)
      entry.id = m.id
      entry.chatId = m.chatId
      this.remember([m])
      return m
    } catch (e) {
      this.sent = this.sent.filter((s) => s !== entry)
      throw e
    }
  }

  /** Like `send`, for messages that only their id can identify. */
  private async track<T extends Message | Message[]>(work: () => Promise<T>): Promise<T> {
    this.flying++
    try {
      const sent = await work()
      this.remember([sent].flat())
      return sent
    } finally {
      this.flying--
      if (!this.flying) for (const m of this.held.splice(0)) this.handle(m)
    }
  }

  private remember(sent: Message[]) {
    this.state.sentIds = [...this.state.sentIds, ...sent.map((m) => `${m.chatId}:${m.id}`)].slice(-MAX_SENT_IDS)
    this.save(this.state)
  }

  /** Whether the assistant wrote this, and not the user. */
  isMine(m: { chatId: string; id: string; text?: string }) {
    if (this.state.sentIds.includes(`${m.chatId}:${m.id}`)) return true
    return m.text !== undefined && unsigned(m.text, this.state.settings.assistantName) !== null
  }

  private isEcho(m: Message) {
    if (this.isMine(m)) return true
    return this.sent.some((s) =>
      s.id === undefined // still being sent, so only the text is known
        ? s.text === m.text.trim() && (s.chatId === m.chatId || s.chatId === 'me')
        : s.id === m.id && s.chatId === m.chatId,
    )
  }

  /** For the window, where the user picks from all their chats. */
  listChats(opts: { query?: string; limit: number }) {
    return this.chat.listChats({ ...opts, allow: (id) => !PROTECTED_CHATS.has(id) })
  }

  /** The one place that decides whether Claude may see or write to a chat. */
  claudeMay(chatId: string): boolean {
    if (PROTECTED_CHATS.has(chatId)) return false
    const { mode, chats } = this.state.settings.access
    return mode === 'all' || chats.some((c) => c.id === chatId) === (mode === 'only')
  }

  private assertClaudeMay(chatId: string) {
    assertAllowed(chatId)
    if (!this.claudeMay(chatId)) {
      throw new Error('The user has not given Claude access to this chat. They can change that in the Claude tab of Chatex.')
    }
  }

  async claudeListChats(opts: { query?: string; limit?: number; unreadOnly?: boolean } = {}) {
    const { query, unreadOnly, limit = 30 } = opts
    return this.chat.listChats({ query, unreadOnly, limit, allow: (id) => this.claudeMay(id) })
  }

  async claudeReadChat(chatId: string, opts: Partial<ReadOptions> = {}) {
    this.assertClaudeMay(chatId)
    return this.chat.readChat(chatId, { ...opts, limit: opts.limit ?? 30 })
  }

  async claudePhoto(chatId: string, messageId: string) {
    this.assertClaudeMay(chatId)
    return this.chat.photo(chatId, messageId)
  }

  /** A reaction comes from the user's account like a message does, so approval applies: then there is none. */
  async claudeReact(item: Waiting, emoji: string) {
    this.assertClaudeMay(item.chatId)
    if (!item.incoming || this.state.settings.approveClaude) return
    if (!(await this.chat.react(item.chatId, item.target ?? item.incoming.id, emoji))) return
    this.log({
      kind: 'claude_reply',
      by: 'claude',
      summary: `Claude reacted in ${item.chatTitle}`,
      chatId: item.chatId,
      chatTitle: item.chatTitle,
      incoming: item.incoming.text,
      outgoing: emoji,
      reaction: true,
    })
  }

  /** The assistant's mood right now. */
  mood(random: () => number = Math.random) {
    const mood = nextMood(this.state.mood, this.now(), random)
    if (mood !== this.state.mood) {
      this.state.mood = mood
      this.changed()
    }
    return mood.name
  }

  setMood(name: MoodName) {
    this.state.mood = changedMood(name, this.now())
    this.changed()
  }

  lastReaction(chatId: string) {
    return this.state.activity.findLast((a) => a.chatId === chatId && a.reaction)?.at ?? 0
  }

  /** The assistant's latest reactions in this chat, newest last. */
  recentReactions(chatId: string): string[] {
    return this.state.activity.filter((a) => a.chatId === chatId && a.reaction).slice(-5).map((a) => a.outgoing!)
  }

  remembered(chatId: string, memory: ChatMemory) {
    this.state.memories[chatId] = memory
    this.changed()
  }

  /** User only. Reading goes on from where it was. */
  editMemory(chatId: string, notes: string) {
    const { id = '', at = 0 } = this.state.memories[chatId] ?? {}
    this.remembered(chatId, { notes: notes.trim().slice(0, MAX_NOTES), id, at })
  }

  /** User only. Old messages are not read again, or everything would come back. */
  forget(chatId: string) {
    this.remembered(chatId, { notes: '', id: '', at: Date.now() })
  }

  async claudeFile(chatId: string, messageId: string) {
    this.assertClaudeMay(chatId)
    return this.chat.file(chatId, messageId)
  }

  async claudeMessage(chatId: string, messageId: string) {
    this.assertClaudeMay(chatId)
    return this.chat.message(chatId, messageId)
  }

  // ---- what the assistant can do besides writing, always in the chat it was asked in ----

  private assertAssistant(item: Waiting) {
    this.assertClaudeMay(item.chatId)
    if (item.ruleId !== ASSISTANT || !this.assistantChats().some((c) => c.id === item.chatId)) throw new Error('The assistant is not on in this chat')
    if (this.state.settings.approveClaude) throw new Error('Answers need approval, so only text can be sent')
  }

  private assertAsked(item: Waiting) {
    this.assertAssistant(item)
    if (!item.incoming?.own || item.task) throw new Error('Only the user can ask for this')
  }

  private did(item: Waiting, what: string, outgoing?: string) {
    this.log({
      kind: 'claude_reply',
      by: 'claude',
      summary: `Claude ${what} in ${item.chatTitle}`,
      chatId: item.chatId,
      chatTitle: item.chatTitle,
      incoming: item.incoming?.text,
      outgoing,
    })
  }

  assistantChats() {
    return this.state.rules.find((r) => r.id === ASSISTANT)?.people ?? []
  }

  async claudeMedia(item: Waiting, media: Outgoing, caption?: string) {
    this.assertAssistant(item)
    const name = this.nameIn(item.chatId)
    const withCaption = media.type === 'voice' || media.type === 'file'
    const opts = {
      ...(replyTo(item) ? { replyToId: replyTo(item) } : {}),
      // A voice is the user's account talking, so it always says whose voice it is.
      ...(withCaption ? { caption: signed(media.type === 'file' ? (caption ?? '') : '', name).trim() } : {}),
    }
    const sent = await this.track(() => this.chat.sendMedia(item.chatId, media, opts))
    this.did(item, `sent a ${media.type}`, media.type === 'gif' || media.type === 'picture' ? media.query : media.type === 'poll' ? media.question : media.type === 'sticker' ? media.emoji : (caption || (media.type === 'file' ? media.name : undefined)))
    return sent
  }

  async claudeEdit(item: Waiting, target: Message, text: string) {
    this.assertAsked(item)
    this.assertFromHere(target)
    const mine = this.isMine(target)
    await this.chat.edit(item.chatId, target.id, mine ? signed(text, this.nameIn(item.chatId)) : text)
    this.did(item, 'edited a message', `${target.text}\n→ ${text}`)
  }

  async claudeRemove(item: Waiting, targets: Message[]) {
    this.assertAsked(item)
    targets.forEach((t) => this.assertFromHere(t))
    await this.chat.remove(item.chatId, targets.map((t) => t.id))
    if (targets.some((t) => t.id === (item.target ?? item.incoming?.id))) item.gone = true
    this.did(item, `deleted ${targets.length === 1 ? 'a message' : `${targets.length} messages`}`, targets.map((t) => t.text).join('\n'))
  }

  /** Other people's words are not ours to change, even where Telegram would allow it. */
  private assertFromHere(target: Message) {
    if (!target.outgoing) throw new Error('Only messages from the user’s own account can be edited or deleted')
  }

  /** Where the assistant may forward to. Not every chat of the user, so a mistake stays small. */
  forwardTargets() {
    return [...this.assistantChats().filter((c) => c.name !== SAVED && this.claudeMay(c.id)), { id: 'me', name: SAVED }]
  }

  async claudeForward(item: Waiting, targets: Message[], to: string) {
    this.assertAsked(item)
    const chat = this.forwardTargets().find((c) => c.name === to)
    if (!chat) throw new Error(`“${to}” is not a chat the assistant can forward to`)
    await this.track(() => this.chat.forward(item.chatId, targets.map((t) => t.id), chat.id))
    this.did(item, `forwarded ${targets.length === 1 ? 'a message' : `${targets.length} messages`} to ${chat.name}`, targets.map((t) => t.text).join('\n'))
  }

  async claudePin(item: Waiting, target: Message, on: boolean) {
    this.assertAsked(item)
    await this.track(async () => {
      await this.chat.pin(item.chatId, target.id, on)
      return []
    })
    this.did(item, `${on ? 'pinned' : 'unpinned'} a message`, target.text)
  }

  async claudeVote(item: Waiting, target: Message, options: number[]) {
    this.assertAsked(item)
    const { poll } = target
    if (!poll) throw new Error('That message is not a poll')
    if (poll.closed) throw new Error('The poll is closed')
    if (!options.length || options.some((o) => !poll.options[o])) throw new Error('The poll has no such option')
    if (options.length > 1 && !poll.multiple) throw new Error('The poll takes only one answer')
    await this.chat.vote(item.chatId, target.id, options)
    this.did(item, `voted in “${poll.question}”`, options.map((o) => poll.options[o].text).join(', '))
  }

  // ---- things to do later ----

  schedulesIn(chatId: string): Schedule[] {
    return this.state.schedules.filter((s) => s.chatId === chatId)
  }

  claudeSchedule(item: Waiting, input: { at: number; repeat: Repeat; task: string }) {
    this.assertAsked(item)
    if (!(input.at > this.now().getTime())) throw new Error('That time has passed or is not a time')
    if (this.state.schedules.length >= MAX_SCHEDULES) throw new Error('There are too many plans already. Delete some in the Assistant tab')
    this.state.schedules = [...this.state.schedules, { ...input, id: randomUUID().slice(0, 8), chatId: item.chatId, chatTitle: item.chatTitle }]
    this.did(item, 'planned something', input.task)
  }

  claudeUnschedule(item: Waiting, ids: string[]) {
    this.assertAsked(item)
    const here = this.schedulesIn(item.chatId).filter((s) => ids.includes(s.id))
    if (!here.length) throw new Error('There is no such plan in this chat')
    this.state.schedules = this.state.schedules.filter((s) => !here.includes(s))
    this.did(item, 'cancelled a plan', here.map((s) => s.task).join('\n'))
  }

  /** User only. */
  deleteSchedule(id: string) {
    this.state.schedules = this.state.schedules.filter((s) => s.id !== id)
    this.changed()
  }

  /** Called every minute or so. Puts what is due into the queue for Claude. */
  async tick(chance = 1 / 240) {
    if (!this.messenger || !this.state.settings.autoClaude) return
    const now = this.now().getTime()
    const chats = this.assistantChats().filter((c) => this.claudeMay(c.id))
    const due = this.state.schedules.filter((s) => s.at <= now)
    if (due.length) {
      this.state.schedules = this.state.schedules.flatMap((s) => {
        if (s.at > now) return [s]
        const at = nextTime(s.at, s.repeat, now)
        return at === null ? [] : [{ ...s, at }]
      })
      for (const s of due) {
        if (chats.some((c) => c.id === s.chatId) && stillWorthIt(s, now)) this.queueTask(s.chatId, s.chatTitle, s.task, `${s.id}:${s.at}`)
      }
      this.changed()
    }

    if (!this.state.settings.assistantFirst) return
    const hour = this.now().getHours()
    if (hour < FIRST_HOURS.from || hour >= FIRST_HOURS.to) return
    for (const c of chats) {
      if (now - (this.state.wroteFirst[c.id] ?? 0) < 20 * HOUR || Math.random() >= chance) continue
      const last = (await this.chat.readChat(c.id, { limit: 1 }).catch(() => [])).at(-1)
      // Never write twice in a row without an answer, and leave a running or a dead conversation alone.
      if (!last || this.isMine(last) || now - last.at < 3 * HOUR || now - last.at > 7 * 24 * HOUR) continue
      if (this.state.waiting.some((w) => w.chatId === c.id)) continue
      this.state.wroteFirst = { ...this.state.wroteFirst, [c.id]: now }
      this.queueTask(c.id, c.name, '', `first:${now}`, true)
    }
  }

  private queueTask(chatId: string, chatTitle: string, text: string, id: string, idea = false) {
    const rule = this.state.rules.find((r) => r.id === ASSISTANT)
    this.state.waiting = [
      ...this.state.waiting,
      {
        id: randomUUID(),
        at: Date.now(),
        kind: 'for_claude' as const,
        chatId,
        chatTitle,
        incoming: { id, sender: '', text, at: Date.now(), own: true },
        instructions: rule?.action.type === 'claude' ? rule.action.instructions : '',
        ruleId: ASSISTANT,
        task: true,
        // An idea may come to nothing, and then nobody needs to hear about it.
        unclear: idea,
      },
    ].slice(-MAX_WAITING)
    this.changed()
  }

  async claudeSearch(query: string, opts: { chatId?: string; limit?: number } = {}) {
    const { chatId, limit = 30 } = opts
    if (chatId) this.assertClaudeMay(chatId)
    const { mode, chats } = this.state.settings.access
    let found: Message[]
    if (!chatId && mode === 'only') {
      // A search across everything could fill its limit with chats Claude may not see.
      found = []
      for (const c of chats) found.push(...(await this.chat.search(query, { chatId: c.id, limit })))
      found = found.sort((a, b) => b.at - a.at).slice(0, limit)
    } else {
      found = await this.chat.search(query, { chatId, limit })
    }
    return found.filter((m) => this.claudeMay(m.chatId) && !PROTECTED_CHATS.has(m.senderId))
  }

  /** Claude sends a message. With approval turned on it becomes a draft instead. */
  async claudeSend(input: { chatId: string; text: string; replyToId?: string }) {
    this.assertClaudeMay(input.chatId)
    if (this.state.settings.approveClaude) {
      const item = this.hold(input.chatId, await this.chat.title(input.chatId), input.text)
      return { status: 'waiting_for_approval' as const, id: item.id }
    }
    const sent = await this.send(input.chatId, input.text, { replyToId: input.replyToId })
    this.settle(input.chatId)
    this.log({
      kind: 'claude_reply',
      by: 'claude',
      summary: `Claude wrote to ${sent.chatTitle}`,
      chatId: input.chatId,
      chatTitle: sent.chatTitle,
      outgoing: input.text,
    })
    return { status: 'sent' as const, messageId: sent.id }
  }

  // ---- queue ----

  private hold(chatId: string, chatTitle: string, draft: string, from?: Waiting): Waiting {
    const item: Waiting = { ...from, id: from?.id ?? randomUUID(), at: Date.now(), kind: 'for_you', chatId, chatTitle, draft }
    this.state.waiting = [...this.state.waiting.filter((w) => w.id !== item.id), item]
    this.changed()
    return item
  }

  private take(id: string): Waiting {
    const item = this.state.waiting.find((w) => w.id === id)
    if (!item) throw new Error('That item is no longer waiting. It was answered or dismissed.')
    return item
  }

  private drop(id: string) {
    this.state.waiting = this.state.waiting.filter((w) => w.id !== id)
  }

  async answer(id: string, text: string, by: Actor) {
    const item = this.take(id)
    if (by === 'claude') {
      text = signed(unsigned(text, this.state.settings.assistantName) ?? text, this.nameIn(item.chatId))
      if (text.length > MAX_TEXT) throw new Error('The answer is too long for one Telegram message.')
      this.assertClaudeMay(item.chatId)
      if (item.kind === 'for_you') throw new Error('This draft is waiting for the user, not for Claude.')
      if (this.state.settings.approveClaude) {
        this.hold(item.chatId, item.chatTitle, text, item)
        return { status: 'waiting_for_approval' as const, id }
      }
    }
    // Take it off the queue before sending, so two answers can't both go out.
    this.drop(id)
    try {
      await this.send(item.chatId, text, { replyToId: replyTo(item) })
    } catch (e) {
      this.state.waiting.push(item)
      this.changed()
      throw e
    }
    this.log({
      kind: 'claude_reply',
      by,
      summary: by === 'claude' ? `Claude answered ${item.chatTitle}` : `You approved a reply to ${item.chatTitle}`,
      chatId: item.chatId,
      chatTitle: item.chatTitle,
      incoming: item.incoming?.text,
      outgoing: text,
    })
    return { status: 'sent' as const }
  }

  dismiss(id: string, by: Actor, reason?: string) {
    const item = this.take(id)
    if (by === 'claude') this.assertClaudeMay(item.chatId)
    if (by === 'claude' && item.kind === 'for_you') throw new Error('Only the user can dismiss a draft.')
    this.drop(id)
    this.log({
      kind: 'dismissed',
      by,
      summary: `${by === 'claude' ? 'Claude' : 'You'} skipped ${item.chatTitle}${reason ? `: ${reason}` : ''}`,
      chatId: item.chatId,
      chatTitle: item.chatTitle,
      incoming: item.incoming?.text,
    })
  }

  /** The answer was something other than text, and it is already in the history. */
  finish(id: string) {
    this.drop(id)
    this.changed()
  }

  waitingForClaude(): Waiting[] {
    return this.state.waiting.filter((w) => w.kind === 'for_claude' && this.claudeMay(w.chatId))
  }

  /** Resolves as soon as something is waiting for Claude, or with [] after the timeout. */
  waitForClaude(timeoutMs: number): Promise<Waiting[]> {
    const ready = () => this.waitingForClaude()
    if (ready().length) return Promise.resolve(ready())
    return new Promise((resolve) => {
      const done = (items: Waiting[]) => {
        clearTimeout(timer)
        this.off('change', check)
        resolve(items)
      }
      const check = () => ready().length && done(ready())
      const timer = setTimeout(() => done([]), timeoutMs)
      this.on('change', check)
    })
  }

  // ---- rules and settings ----

  /** Claude does not learn about rules that name a chat it may not see. */
  claudeRules(): Rule[] {
    return this.state.rules.filter((r) => r.id !== ASSISTANT && r.people.every((p) => this.claudeMay(p.id)))
  }

  /** User only. The assistant writes to someone first, and goes on talking with them. */
  startTalk(chat: Rule['people'][number], input: { about: string; noName: boolean }) {
    const { settings } = this.state
    const chats = this.assistantChats()
    if (!chats.some((c) => c.id === chat.id)) {
      const rule = this.state.rules.find((r) => r.id === ASSISTANT)
      this.saveAssistant({
        name: settings.assistantName,
        chats: [...chats, { id: chat.id, name: chat.name }],
        character: rule?.action.type === 'claude' ? rule.action.instructions : '',
        web: settings.assistantWeb,
        first: settings.assistantFirst,
      })
    }
    this.assertClaudeMay(chat.id)
    this.setTalk(chat.id, input)
    // A second press must not send a second message.
    this.state.waiting = this.state.waiting.filter((w) => !(w.chatId === chat.id && w.kind === 'for_claude' && w.task))
    this.queueTask(chat.id, chat.name, input.about.trim() || 'Write to them first and start a conversation that fits them.', `talk:${Date.now()}`)
  }

  /** User only. */
  setTalk(chatId: string, change: Talk) {
    const talk = { ...this.state.talks[chatId], ...change }
    this.state.talks[chatId] = { about: (talk.about ?? '').trim().slice(0, 2000), noName: Boolean(talk.noName) }
    this.changed()
  }

  /** User only. The assistant leaves this chat, also in the middle of an answer. */
  stopTalk(chatId: string) {
    this.state.rules = this.state.rules.flatMap((r) => {
      if (r.id !== ASSISTANT) return [r]
      const people = r.people.filter((p) => p.id !== chatId)
      return people.length ? [{ ...r, people }] : []
    })
    delete this.state.talks[chatId]
    this.cancelPending((ruleId, chat) => ruleId === ASSISTANT && chat === chatId)
    this.state.waiting = this.state.waiting.filter((w) => !(w.chatId === chatId && w.ruleId === ASSISTANT))
    this.changed()
  }

  /** User only. One place for everything about talking with Claude: its name, its chats, its character. */
  saveAssistant(input: { name: string; chats: Rule['people']; character: string; web?: boolean; memory?: boolean; first?: boolean; voice?: number }) {
    for (const c of input.chats) {
      assertAllowed(c.id)
      if (!this.claudeMay(c.id)) throw new Error(`Claude has no access to ${c.name}. Allow it in the Claude tab first.`)
    }
    this.setAssistantName(input.name)
    this.state.settings.assistantWeb = Boolean(input.web)
    this.state.settings.assistantFirst = Boolean(input.first)
    this.state.settings.assistantMemory = input.memory ?? this.state.settings.assistantMemory
    if (Number.isInteger(input.voice) && input.voice! >= 0 && input.voice! < 10) this.state.settings.assistantVoice = input.voice!
    const others = this.state.rules.filter((r) => r.id !== ASSISTANT)
    this.cancelPending((ruleId) => ruleId === ASSISTANT)
    this.quiet.delete(ASSISTANT)
    this.state.rules = others
    if (input.chats.length) {
      const rule = ruleInput.parse({
        id: ASSISTANT,
        name: 'Assistant',
        people: input.chats,
        ownMessages: true,
        context: true,
        delaySeconds: 1,
        cooldownMinutes: 0,
        action: { type: 'claude', instructions: input.character },
      })
      this.state.rules = [...others, rule as Rule]
    }
    const where = input.chats.map((c) => c.name).join(', ')
    this.log({ kind: 'rule_change', by: 'you', summary: where ? `You can talk with ${input.name.trim() || 'Claude'} in ${where}` : 'You turned the assistant off' })
  }

  /** With an id, changes only the given fields of that rule. Without one, adds a new rule. */
  saveRule(input: Partial<RuleInput>, by: Actor): Rule {
    const visible = by === 'claude' ? this.claudeRules() : this.state.rules
    const existing = input.id ? visible.find((r) => r.id === input.id) : undefined
    if (input.id && !existing) throw new Error(`No rule with id ${input.id}`)
    const parsed = ruleInput.parse({ ...existing, ...input })
    for (const p of parsed.people) {
      assertAllowed(p.id)
      if (by === 'claude') this.assertClaudeMay(p.id)
      else if (parsed.action.type === 'claude' && !this.claudeMay(p.id)) {
        throw new Error(`Claude has no access to ${p.name}. Allow it in the Claude tab, or send a fixed message instead.`)
      }
    }
    const rule: Rule = {
      ...parsed,
      id: existing?.id ?? randomUUID(),
      // A fixed text in reply to oneself makes no sense.
      ownMessages: parsed.ownMessages && parsed.action.type === 'claude',
      context: parsed.context && parsed.action.type === 'claude',
      cooldownMinutes: parsed.cooldownMinutes ?? (parsed.action.type === 'claude' ? 0 : 60),
    }
    if (rule.ownMessages && !rule.people.length) {
      throw new Error('To answer your own messages, choose the chats this rule is for. Otherwise it would answer everywhere you write.')
    }
    if (rule.context && !rule.people.length) {
      throw new Error('To let Claude decide from context, choose the chats this rule is for. Otherwise it would read every group.')
    }
    // A rule from Claude must not become a way around approval, or a way to write to chats
    // it has no access to. The user looks at it and switches it on.
    const reachesHidden = this.state.settings.access.mode !== 'all' && rule.people.length === 0
    if (by === 'claude' && (this.state.settings.approveClaude || reachesHidden)) rule.enabled = false
    this.state.rules = existing
      ? this.state.rules.map((r) => (r.id === rule.id ? rule : r))
      : [...this.state.rules, rule]
    this.quiet.delete(rule.id)
    if (existing) this.cancelPending((ruleId) => ruleId === rule.id)
    this.log({
      kind: 'rule_change',
      by,
      ruleId: rule.id,
      summary: `${by === 'claude' ? 'Claude' : 'You'} ${existing ? 'changed' : 'added'} the rule “${rule.name}”`,
    })
    return rule
  }

  deleteRule(id: string, by: Actor) {
    const rule = (by === 'claude' ? this.claudeRules() : this.state.rules).find((r) => r.id === id)
    if (!rule) throw new Error(`No rule with id ${id}`)
    this.state.rules = this.state.rules.filter((r) => r.id !== id)
    this.cancelPending((ruleId) => ruleId === id)
    this.log({ kind: 'rule_change', by, summary: `${by === 'claude' ? 'Claude' : 'You'} deleted the rule “${rule.name}”` })
  }

  setAutoReply(on: boolean, by: Actor) {
    if (on && by === 'claude' && this.state.settings.approveClaude) {
      throw new Error('Approval is on, so only the user can turn auto-replies on, in the Chatex window.')
    }
    this.state.settings.autoReply = on
    if (!on) this.cancelPending((ruleId) => ruleId !== ASSISTANT)
    this.log({ kind: 'rule_change', by, summary: `${by === 'claude' ? 'Claude' : 'You'} turned auto-replies ${on ? 'on' : 'off'}` })
  }

  /** User only. Claude must not be able to lift its own approval step. */
  setApproveClaude(on: boolean) {
    this.state.settings.approveClaude = on
    this.changed()
  }

  /** User only. */
  setAutoClaude(on: boolean) {
    this.state.settings.autoClaude = on
    this.log({ kind: 'rule_change', by: 'you', summary: `You turned answers in the background ${on ? 'on' : 'off'}` })
  }

  /** User only. */
  setAssistantName(name: string) {
    name = name.trim().replace(/\s+/g, ' ')
    if (name.length > 40) throw new Error('Use at most 40 characters for the name.')
    if (name && !/\p{L}{2}/u.test(name)) throw new Error('The name needs at least two letters.')
    this.state.settings.assistantName = name
    this.changed()
  }

  /** User only: this decides which program runs. */
  setClaudePath(path: string) {
    this.state.settings.claudePath = path
    this.changed()
  }

  /** Claude read along and the message was not for it. That is no news, so it stays out of the history. */
  notForClaude(id: string, reason: string) {
    const item = this.take(id)
    this.drop(id)
    if (item.ruleId) this.quiet.set(item.ruleId, { at: item.incoming?.at ?? item.at, chatTitle: item.chatTitle, reason })
    this.changed()
  }

  /** A background answer did not work out. The message stays in the queue. */
  claudeFailed(item: Waiting, reason: string) {
    this.log({
      kind: 'failed',
      by: 'claude',
      summary: `Claude could not answer ${item.chatTitle}: ${reason}`,
      chatId: item.chatId,
      chatTitle: item.chatTitle,
      incoming: item.incoming?.text,
    })
  }

  /** User only, for the same reason. */
  setAccess(access: Access) {
    for (const c of access.chats) assertAllowed(c.id)
    this.state.settings.access = access
    this.state.waiting = this.state.waiting.filter((w) => w.kind !== 'for_claude' || this.claudeMay(w.chatId))
    this.changed()
  }

  // ---- history and updates ----

  claudeActivity(opts: { since?: number; limit?: number } = {}): Activity[] {
    const visible = new Set(this.claudeRules().map((r) => r.id))
    // Rule names can hold a person's name, so news about a hidden rule is hidden too.
    const hidden = new Set(this.state.rules.filter((r) => !visible.has(r.id)).map((r) => r.id))
    return this.state.activity
      .filter((a) => a.at >= (opts.since ?? 0) && (!a.chatId || this.claudeMay(a.chatId)) && !(a.ruleId && hidden.has(a.ruleId)))
      .slice(-(opts.limit ?? 100))
  }

  activity(opts: { since?: number; limit?: number } = {}): Activity[] {
    return this.state.activity.filter((a) => a.at >= (opts.since ?? 0)).slice(-(opts.limit ?? 100))
  }

  async sendUpdate(text: string, alsoTelegram: boolean) {
    // Saved Messages only ever reaches the user, so approval does not apply.
    if (alsoTelegram) await this.send('me', text)
    this.log({ kind: 'update', by: 'claude', summary: text })
    this.emit('update', text)
  }

  // ---- auto-reply ----

  private noteQuiet(rule: Rule, m: Message, reason: string | null) {
    if (reason) this.quiet.set(rule.id, { at: m.at, chatTitle: m.chatTitle, reason })
    else if (!this.quiet.delete(rule.id)) return
    this.emit('change')
  }

  private handle(m: Message) {
    if (m.outgoing && this.flying) return void this.held.push(m)
    this.fresh.set(m.chatId, { count: (this.fresh.get(m.chatId)?.count ?? 0) + 1, at: m.at })
    if (m.outgoing && this.isEcho(m)) return
    const name = this.state.settings.assistantName
    // Talking with the assistant is not an auto-reply, so that switch does not touch it.
    const active = this.state.settings.autoReply ? this.state.rules : this.state.rules.filter((r) => r.id === ASSISTANT)
    if (active.length) {
      for (const { rule, reason } of quietRules(active, m, this.now(), name)) this.noteQuiet(rule, m, reason)
    }
    // Never hand Claude a chat it may not see. A fixed reply can still answer there.
    const usable = active.filter((r) => r.action.type === 'text' || this.claudeMay(m.chatId))
    const fresh = this.now().getTime() - m.at <= STALE_MS
    const answersMe = m.replyToId !== undefined && this.isMine({ chatId: m.chatId, id: m.replyToId })
    // What the user writes to a person is for that person, unless they call the assistant.
    const personal = m.outgoing && (isPrivate(m) || this.state.talks[m.chatId]?.noName) && m.senderId !== m.chatId && !answersMe && !callsName(m.text, name)
    const picked = fresh ? pickRule(usable, m, this.now(), name) : undefined
    const rule = picked?.id === ASSISTANT && personal ? undefined : picked
    // An own message that a rule answers is a question. Any other one means the user answered.
    if (m.outgoing && !rule) this.settle(m.chatId, true)
    if (!rule) return

    const key = `${rule.id}:${m.chatId}`
    // Telegram also counts an answer to the user's own message as a mention, and that one is not for the assistant.
    const unclear = !answersMe && (isUnclear(rule, m, name) || (rule.id === ASSISTANT && !callsName(m.text, name)))
    // Only a background run can read along. A Claude chat would drown in small talk.
    if (unclear && !this.state.settings.autoClaude) return this.noteQuiet(rule, m, 'background answers are off')
    const part: Part = { id: m.id, sender: m.senderName, text: m.text, own: m.outgoing }
    // While a question is already waiting for Claude, fold follow-ups into it.
    const open = this.state.waiting.find((w) => w.kind === 'for_claude' && w.chatId === m.chatId && !w.task)
    if (rule.action.type === 'claude' && open?.incoming) {
      open.parts = [...(open.parts ?? []), part].slice(-MAX_PARTS)
      open.incoming = { id: m.id, sender: m.senderName, text: together(open.parts), at: m.at, own: open.incoming.own && m.outgoing }
      open.unclear = open.unclear && unclear
      this.changed()
      return
    }
    if (this.inCooldown(rule, key)) return this.noteQuiet(rule, m, `it already answered this chat in the last ${rule.cooldownMinutes} minutes`)
    this.noteQuiet(rule, m, null)
    const before = this.pending.get(key)
    clearTimeout(before?.timer)
    // Small talk right after a question must not push the question out.
    const parts = before && rule.action.type === 'claude' ? [...before.parts, part].slice(-MAX_PARTS) : [part]
    const next = {
      parts,
      own: m.outgoing && (before?.own ?? true),
      unclear: unclear && (before?.unclear ?? true),
      since: before?.since ?? Date.now(),
    }
    const delay = Math.min(rule.delaySeconds * 1000, Math.max(0, next.since + Math.max(MAX_WAIT_MS, rule.delaySeconds * 1000) - Date.now()))
    this.pending.set(
      key,
      {
        ...next,
        timer: setTimeout(() => {
          this.pending.delete(key)
          void this.run(rule, { ...m, text: together(parts), outgoing: next.own }, key, next.unclear, parts)
        }, delay),
      },
    )
  }

  private inCooldown(rule: Rule, key: string) {
    const last = this.lastReply.get(key)
    return last !== undefined && Date.now() - last < rule.cooldownMinutes * 60_000
  }

  private async run(rule: Rule, m: Message, key: string, unclear = false, parts: Part[] = []) {
    if (rule.action.type === 'claude') {
      if (!this.claudeMay(m.chatId)) return // access was taken away during the delay
      this.lastReply.set(key, Date.now())
      this.state.waiting = [
        ...this.state.waiting,
        {
          id: randomUUID(),
          at: Date.now(),
          kind: 'for_claude' as const,
          chatId: m.chatId,
          chatTitle: m.chatTitle,
          incoming: { id: m.id, sender: m.senderName, text: m.text, at: m.at, own: m.outgoing },
          parts,
          instructions: rule.action.instructions,
          ruleName: rule.name,
          ruleId: rule.id,
          unclear,
        },
      ].slice(-MAX_WAITING)
      if (unclear) return this.changed()
      this.log({
        kind: 'queued',
        by: 'rule',
        ruleId: rule.id,
        summary: `${m.chatTitle} is waiting for Claude`,
        chatId: m.chatId,
        chatTitle: m.chatTitle,
        incoming: m.text,
      })
      return
    }

    const hourAgo = Date.now() - 3_600_000
    this.recentAuto = this.recentAuto.filter((t) => t > hourAgo)
    const base = { by: 'rule' as const, ruleId: rule.id, chatId: m.chatId, chatTitle: m.chatTitle, incoming: m.text }
    if (this.recentAuto.length >= MAX_AUTO_REPLIES_PER_HOUR) {
      this.log({ ...base, kind: 'failed', summary: `Held back a reply to ${m.chatTitle}: hourly limit reached` })
      return
    }
    this.recentAuto.push(Date.now())
    this.lastReply.set(key, Date.now())
    const text = fillTemplate(rule.action.text, m)
    try {
      await this.send(m.chatId, text)
      this.log({ ...base, kind: 'auto_reply', summary: `“${rule.name}” answered ${m.chatTitle}`, outgoing: text })
    } catch (e) {
      this.log({ ...base, kind: 'failed', summary: `Could not answer ${m.chatTitle}: ${(e as Error).message}` })
    }
  }

  /** Someone answered this chat, so anything still planned for it is moot. */
  private settle(chatId: string, keepOwn = false) {
    // What the user asked the assistant is not answered by the user writing more.
    this.cancelPending((_, id, own) => id === chatId && !(keepOwn && own))
    const left = this.state.waiting.filter(
      (w) => w.chatId !== chatId || w.kind !== 'for_claude' || w.task || (keepOwn && w.incoming?.own),
    )
    if (left.length !== this.state.waiting.length) {
      this.state.waiting = left
      this.changed()
    }
  }

  private cancelPending(match: (ruleId: string, chatId: string, own: boolean) => boolean) {
    for (const [key, { timer, own }] of this.pending) {
      const cut = key.indexOf(':')
      if (match(key.slice(0, cut), key.slice(cut + 1), own)) {
        clearTimeout(timer)
        this.pending.delete(key)
      }
    }
  }

  private log(a: Omit<Activity, 'id' | 'at'>) {
    this.state.activity = [...this.state.activity, { ...a, id: randomUUID(), at: Date.now() }].slice(-MAX_ACTIVITY)
    this.changed()
  }

  private changed() {
    this.save(this.state)
    this.emit('change')
  }
}

/** Names only when they matter: when more than one person wrote. */
function together(parts: Part[]): string {
  const several = new Set(parts.map((p) => p.sender)).size > 1
  return parts.map((p) => (several ? `${p.sender}: ${p.text}` : p.text)).join('\n').slice(-4000)
}

const replyTo = (item: Waiting) => (item.task || item.gone || item.plain ? undefined : (item.target ?? item.incoming?.id))

function assertAllowed(chatId: string) {
  // Plain ids only. Names and phone numbers could be used to reach a protected chat.
  if (!/^-?[1-9]\d*$/.test(chatId)) throw new Error(`“${chatId}” is not a chat id. Look it up with list_chats.`)
  if (PROTECTED_CHATS.has(chatId)) {
    throw new Error('This chat carries Telegram login codes, so Chatex keeps it off limits.')
  }
}
