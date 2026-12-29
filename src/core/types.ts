import type { Mood } from './mood'
import type { Repeat } from './schedule'

export type ChatKind = 'person' | 'bot' | 'group' | 'channel'

export interface Chat {
  id: string
  title: string
  kind: ChatKind
  username?: string
  unread: number
  lastMessage?: { text: string; at: number; outgoing: boolean }
}

export interface Message {
  id: string
  chatId: string
  chatTitle: string
  chatKind: ChatKind
  senderId: string
  senderName: string
  senderIsBot: boolean
  outgoing: boolean
  /** The user was mentioned or replied to. */
  mentioned: boolean
  text: string
  at: number
  /** It has a picture that can be fetched with `photo`: a photo, a sticker, or the cover of a video or link. */
  hasPhoto?: boolean
  /** What the messenger's own preview says about a link in the message. */
  link?: LinkPreview
  /** The message this one answers. */
  replyToId?: string
  /** It has sound that can be fetched with `file`: a voice message, a video or a recording. */
  audio?: { seconds: number }
  /** A document that can be fetched with `file`. */
  file?: { name: string; mime: string; size: number }
  poll?: { question: string; options: { text: string; votes: number; chosen: boolean }[]; multiple: boolean; closed: boolean }
}

/** Something other than text to send. */
export type Outgoing =
  | { type: 'voice'; data: Uint8Array; seconds: number }
  | { type: 'gif' | 'picture'; query: string }
  | { type: 'sticker'; emoji: string }
  | { type: 'file'; name: string; data: Uint8Array }
  | { type: 'poll'; question: string; options: string[]; multiple: boolean }

export interface LinkPreview {
  url: string
  site?: string
  title?: string
  author?: string
  description?: string
}

export interface Photo {
  type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
  data: Uint8Array
}

export interface Account {
  id: string
  name: string
  username?: string
}

export interface ListOptions {
  query?: string
  limit: number
  unreadOnly?: boolean
  /** Chats that fail this are left out before the limit is applied. */
  allow?: (chatId: string) => boolean
}

export interface ReadOptions {
  limit: number
  beforeId?: string
  beforeAt?: number
  aroundId?: string
}

/** Everything the app needs from a messenger. WhatsApp will be a second implementation. */
export interface Messenger {
  readonly name: string
  listChats(opts: ListOptions): Promise<Chat[]>
  /** The newest messages, or the ones before a message or a time, or around a message. Oldest first. */
  readChat(chatId: string, opts: ReadOptions): Promise<Message[]>
  search(query: string, opts: { chatId?: string; limit: number }): Promise<Message[]>
  /** The picture of a message, or null if there is none any more. */
  photo(chatId: string, messageId: string): Promise<Photo | null>
  /** Puts an emoji on a message. False if the user already reacted to it, which stays as it is. */
  react(chatId: string, messageId: string, emoji: string): Promise<boolean>
  /** The bytes behind `audio` or `file`, or null if there are none any more. */
  file(chatId: string, messageId: string): Promise<Uint8Array | null>
  message(chatId: string, messageId: string): Promise<Message | null>
  /** Only a voice message or a file can have a caption. */
  sendMedia(chatId: string, media: Outgoing, opts?: { replyToId?: string; caption?: string }): Promise<Message>
  edit(chatId: string, messageId: string, text: string): Promise<void>
  /** Deletes for everyone. */
  remove(chatId: string, messageIds: string[]): Promise<void>
  forward(chatId: string, messageIds: string[], toChatId: string): Promise<Message[]>
  pin(chatId: string, messageId: string, on: boolean): Promise<void>
  /** Options count from 0. */
  vote(chatId: string, messageId: string, options: number[]): Promise<void>
  /** The real name of a chat, never one that Claude supplied. */
  title(chatId: string): Promise<string>
  send(chatId: string, text: string, opts?: { replyToId?: string }): Promise<Message>
  /** Fires for incoming messages and for ones the user sends from any device. */
  onMessage(handler: (m: Message) => void): void
}

export type RuleAction =
  | { type: 'text'; text: string }
  | { type: 'claude'; instructions: string }

export interface Rule {
  id: string
  name: string
  enabled: boolean
  /** Empty means everyone. */
  people: { id: string; name: string }[]
  /** Answer in groups too, but only when the user is mentioned or replied to. */
  groups: boolean
  /** Also answer the user's own messages, in chats picked by name only. For the claude action. */
  ownMessages: boolean
  /** In chats picked by name, let Claude read every message and decide which ones are for it. */
  context: boolean
  /** Any of these words, case-insensitive. Empty means any message. */
  keywords: string[]
  /** Local time window, "HH:MM". May cross midnight. */
  hours: { from: string; to: string } | null
  /** Wait this long first. If the user answers in the meantime, nothing is sent. */
  delaySeconds: number
  /** At most one reply per chat in this many minutes. */
  cooldownMinutes: number
  action: RuleAction
}

export interface Part {
  id: string
  sender: string
  text: string
  own: boolean
}

/** A message waiting for Claude to answer, or a Claude draft waiting for the user. */
export interface Waiting {
  id: string
  at: number
  kind: 'for_claude' | 'for_you'
  chatId: string
  chatTitle: string
  /** The newest message, with the text of all that came together. */
  incoming?: { id: string; sender: string; text: string; at?: number; own?: boolean }
  /** The same messages one by one, because different people may have written them. */
  parts?: Part[]
  /** The message to answer, if it is not the newest one. */
  target?: string
  /** The answer comes right under the message, so it does not have to quote it. */
  plain?: boolean
  instructions?: string
  draft?: string
  ruleName?: string
  ruleId?: string
  /** The message was deleted, so an answer can't point to it. */
  gone?: boolean
  /** Not a message: something the assistant does on its own, planned or as an idea. */
  task?: boolean
  /** Nobody clearly called the assistant. Claude decides if the message is for it. */
  unclear?: boolean
}

export type ActivityKind =
  | 'auto_reply'
  | 'claude_reply'
  | 'queued'
  | 'dismissed'
  | 'rule_change'
  | 'update'
  | 'failed'

export interface Activity {
  id: string
  at: number
  kind: ActivityKind
  by: 'rule' | 'claude' | 'you'
  summary: string
  chatId?: string
  chatTitle?: string
  incoming?: string
  outgoing?: string
  /** `outgoing` is an emoji put on the message, not a text. */
  reaction?: boolean
  ruleId?: string
}

/** Which chats Claude may see and write to. Rules and the window are not limited by it. */
export interface Access {
  mode: 'all' | 'only' | 'except'
  /** The chosen chats for "only" and "except". */
  chats: { id: string; name: string }[]
}

export interface Settings {
  autoReply: boolean
  /** Hold everything Claude writes until the user approves it in the app. */
  approveClaude: boolean
  access: Access
  /** What Claude is called in chats. Its queued answers start with this. Empty means no name. */
  assistantName: string
  /** Let the assistant search the web and open links. Rules never get this. */
  assistantWeb: boolean
  /** Let the assistant keep notes about its chats. */
  assistantMemory: boolean
  /** Let the assistant start a conversation itself, at most once a day in a chat. */
  assistantFirst: boolean
  /** Which of the voices it speaks with. */
  assistantVoice: number
  /** Run Claude Code in the background for messages that wait for Claude. */
  autoClaude: boolean
  /** Where Claude Code is. Empty means look in the usual places. */
  claudePath: string
}

/** Something the user asked the assistant to do later in a chat. */
export interface Schedule {
  id: string
  chatId: string
  chatTitle: string
  /** The next time. */
  at: number
  repeat: Repeat
  task: string
}

/** What the assistant remembers about a chat, and the last message it has read for that. */
export interface ChatMemory {
  notes: string
  id: string
  at: number
}

/** How the assistant talks in one chat. */
export interface Talk {
  /** What the user wants it to talk about there. */
  about?: string
  /** Its messages have no name in front, so they look like the user's own. */
  noName?: boolean
}

export interface State {
  talks: Record<string, Talk>
  memories: Record<string, ChatMemory>
  /** The assistant's mood, the same in all chats. */
  mood?: Mood
  schedules: Schedule[]
  /** What Chatex sent, as "chat:message", so it knows its own messages when they have no name in front. */
  sentIds: string[]
  /** When the assistant last had the chance to start a conversation, per chat. */
  wroteFirst: Record<string, number>
  settings: Settings
  rules: Rule[]
  waiting: Waiting[]
  activity: Activity[]
}
