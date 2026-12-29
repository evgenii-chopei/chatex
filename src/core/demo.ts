import type { Chat, ChatKind, ListOptions, Message, Messenger, Outgoing, Photo, State, ReadOptions } from './types'

const ME = '100'
const minute = 60_000
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/** Invented chats for trying the app and for tests, with no Telegram account involved. */
export class DemoMessenger implements Messenger {
  readonly name = 'Demo'
  readonly sent: { chatId: string; text: string; replyToId?: string }[] = []
  readonly reactions: { chatId: string; messageId: string; emoji: string }[] = []
  private handlers: ((m: Message) => void)[] = []
  readonly messages: Message[] = []
  private nextId = 1
  private chats: { id: string; title: string; kind: ChatKind; username?: string }[] = [
    { id: '201', title: 'Olena Kovalenko', kind: 'person', username: 'olena_k' },
    { id: '202', title: 'Marko Bondar', kind: 'person' },
    { id: '-301', title: 'Weekend hike', kind: 'group' },
    { id: '203', title: 'Sofia Melnyk', kind: 'person', username: 'sofia_m' },
    { id: '777000', title: 'Telegram', kind: 'person' },
  ]

  constructor() {
    this.receive('777000', 'Login code: 00000')
    this.receive('203', 'The invoice is attached, thank you!')
    this.receive('-301', 'Who is bringing the tent?', { sender: 'Sofia Melnyk', senderId: '203' })
    this.receive('202', 'Can we move the call to Thursday?')
    this.receive('201', 'Are we still on for dinner tonight?')
  }

  receive(chatId: string, text: string, over: Partial<Message> & { sender?: string } = {}): Message {
    const chat = this.chats.find((c) => c.id === chatId)!
    const m: Message = {
      id: String(this.nextId++),
      chatId,
      chatTitle: chat.title,
      chatKind: chat.kind,
      senderId: over.senderId ?? (over.outgoing ? '100' : chatId),
      senderName: over.sender ?? chat.title,
      senderIsBot: false,
      outgoing: false,
      mentioned: false,
      text,
      at: Date.now(),
      ...over,
    }
    this.messages.push(m)
    for (const h of this.handlers) h(m)
    return m
  }

  async listChats(opts: ListOptions): Promise<Chat[]> {
    return this.chats
      .filter((c) => !opts.allow || opts.allow(c.id))
      .filter((c) => !opts.query || `${c.title} ${c.username ?? ''}`.toLowerCase().includes(opts.query.toLowerCase()))
      .map((c) => {
        const all = this.messages.filter((m) => m.chatId === c.id)
        const last = all.at(-1)
        return {
          ...c,
          unread: all.filter((m) => !m.outgoing).length,
          lastMessage: last && { text: last.text, at: last.at, outgoing: last.outgoing },
        }
      })
      .slice(0, opts.limit)
  }

  async readChat(chatId: string, opts: ReadOptions) {
    const all = this.messages.filter((m) => m.chatId === chatId && (!opts.beforeAt || m.at < opts.beforeAt))
    const at = all.findIndex((m) => m.id === (opts.beforeId ?? opts.aroundId))
    if (opts.aroundId) return at < 0 ? [] : all.slice(Math.max(0, at - Math.ceil(opts.limit / 2) + 1), at + Math.floor(opts.limit / 2) + 1)
    return (opts.beforeId ? all.slice(0, Math.max(0, at)) : all).slice(-opts.limit)
  }

  async search(query: string, opts: { chatId?: string; limit: number }) {
    return this.messages
      .filter((m) => (!opts.chatId || m.chatId === opts.chatId) && m.text.toLowerCase().includes(query.toLowerCase()))
      .slice(0, opts.limit)
  }

  async photo(chatId: string, messageId: string): Promise<Photo | null> {
    if (!this.messages.some((m) => m.chatId === chatId && m.id === messageId && m.hasPhoto)) return null
    return { type: 'image/png', data: Buffer.from(PIXEL, 'base64') }
  }

  async react(chatId: string, messageId: string, emoji: string) {
    this.reactions.push({ chatId, messageId, emoji })
    return true
  }

  /** What was done to messages, for tests. */
  readonly done: unknown[][] = []
  readonly media: (Outgoing & { chatId: string; caption?: string; replyToId?: string })[] = []
  readonly files = new Map<string, Uint8Array>()

  async file(_chatId: string, messageId: string) {
    return this.files.get(messageId) ?? null
  }

  async message(chatId: string, messageId: string) {
    return this.messages.find((m) => m.chatId === chatId && m.id === messageId) ?? null
  }

  async sendMedia(chatId: string, media: Outgoing, opts: { replyToId?: string; caption?: string } = {}) {
    this.media.push({ ...media, ...opts, chatId })
    return this.own(chatId, [`[${media.type}]`, opts.caption].filter(Boolean).join(' '))
  }

  async edit(...args: unknown[]) {
    this.done.push(['edit', ...args])
  }

  async remove(...args: unknown[]) {
    this.done.push(['remove', ...args])
  }

  async forward(chatId: string, ids: string[], toChatId: string) {
    this.done.push(['forward', chatId, ids, toChatId])
    return Promise.all(ids.map(async (id) => this.own(toChatId, (await this.message(chatId, id))!.text)))
  }

  async pin(...args: unknown[]) {
    this.done.push(['pin', ...args])
  }

  async vote(...args: unknown[]) {
    this.done.push(['vote', ...args])
  }

  async title(chatId: string) {
    return this.chats.find((c) => c.id === chatId)?.title ?? 'Unknown chat'
  }

  async send(chatId: string, text: string, opts: { replyToId?: string } = {}) {
    this.sent.push({ chatId, text, ...opts })
    return this.own(chatId, text)
  }

  private async own(chatId: string, text: string) {
    const m: Message = {
      id: String(this.nextId++),
      chatId,
      chatTitle: chatId === 'me' ? 'Saved Messages' : await this.title(chatId),
      chatKind: 'person',
      senderId: ME,
      senderName: 'You',
      senderIsBot: false,
      outgoing: true,
      mentioned: false,
      text,
      at: Date.now(),
    }
    this.messages.push(m)
    // The worst case: the update about a sent message arrives before send() returns.
    for (const h of this.handlers) h(m)
    return m
  }

  onMessage(h: (m: Message) => void) {
    this.handlers.push(h)
  }
}

export function demoState(): State {
  const now = Date.now()
  return {
    settings: { autoReply: true, approveClaude: false, access: { mode: 'all', chats: [] }, assistantName: '', assistantWeb: true, assistantMemory: true, assistantFirst: false, assistantVoice: 6, autoClaude: false, claudePath: '' },
    memories: {},
    talks: {},
    schedules: [],
    sentIds: [],
    wroteFirst: {},
    rules: [
      {
        id: 'r1', name: 'Olena, any time', enabled: true, people: [{ id: '201', name: 'Olena Kovalenko' }], groups: false, ownMessages: false, context: false,
        keywords: [], hours: null, delaySeconds: 30, cooldownMinutes: 0,
        action: { type: 'claude', instructions: 'Warm and short. Check what we agreed earlier in the chat. Never promise a time I have not confirmed.' },
      },
      {
        id: 'r2', name: 'Asleep', enabled: true, people: [], groups: false, ownMessages: false, context: false, keywords: [], hours: { from: '23:00', to: '07:30' },
        delaySeconds: 20, cooldownMinutes: 480, action: { type: 'text', text: 'Hi {first_name}, I’m asleep right now. I’ll write back in the morning.' },
      },
      {
        id: 'r3', name: 'Invoices', enabled: false, people: [], groups: false, ownMessages: false, context: false, keywords: ['invoice', 'рахунок'], hours: null,
        delaySeconds: 20, cooldownMinutes: 60, action: { type: 'text', text: 'Got it, thank you. I’ll take care of it this week.' },
      },
    ],
    waiting: [
      {
        id: 'w1', at: now - 4 * minute, kind: 'for_you', chatId: '202', chatTitle: 'Marko Bondar',
        incoming: { id: '4', sender: 'Marko Bondar', text: 'Can we move the call to Thursday?' }, draft: 'Thursday works. Same time, 15:00?', ruleName: 'Work',
      },
      {
        id: 'w2', at: now - minute, kind: 'for_claude', chatId: '201', chatTitle: 'Olena Kovalenko',
        incoming: { id: '5', sender: 'Olena Kovalenko', text: 'Are we still on for dinner tonight?' }, instructions: 'Warm and short.', ruleName: 'Olena, any time',
      },
    ],
    activity: [
      { id: 'a1', at: now - 600 * minute, kind: 'auto_reply', by: 'rule', ruleId: 'r2', chatId: '203', chatTitle: 'Sofia Melnyk', summary: '“Asleep” answered Sofia Melnyk', incoming: 'Are you up?', outgoing: 'Hi Sofia, I’m asleep right now. I’ll write back in the morning.' },
      { id: 'a2', at: now - 95 * minute, kind: 'rule_change', by: 'claude', ruleId: 'r2', summary: 'Claude changed the rule “Asleep”' },
      { id: 'a3', at: now - 42 * minute, kind: 'claude_reply', by: 'claude', chatId: '201', chatTitle: 'Olena Kovalenko', summary: 'Claude answered Olena Kovalenko', incoming: 'Did you find the photos?', outgoing: 'Yes! Sending them this evening.' },
      { id: 'a4', at: now - 12 * minute, kind: 'update', by: 'claude', summary: 'Quiet afternoon. I answered Olena about the photos. Marko wants to move Thursday’s call, and that one needs you.' },
    ],
  }
}
