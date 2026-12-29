import { MemoryStorage, TelegramClient, Thumbnail, tl, type Dialog, type FileLocation, type Message as TgMessage, type Peer, type Photo as TgPhoto } from '@mtcute/node'
import { Long } from '@mtcute/core'
import { randomBytes } from 'node:crypto'
import { canRead } from './documents'
import type { Account, Chat, ChatKind, ListOptions, LinkPreview, Message, Messenger, Outgoing, Photo, ReadOptions } from './types'

export interface Credentials {
  apiId: number
  apiHash: string
  session?: string
}

export type TelegramStatus =
  | { step: 'keys'; error?: string }
  | { step: 'signed_out'; error?: string }
  | { step: 'qr'; url: string }
  | { step: 'password'; wrong: boolean }
  | { step: 'connecting' }
  | { step: 'online'; account: Account }

const kindOf = (p: Peer): ChatKind => {
  if (p.type === 'user') return p.isBot ? 'bot' : 'person'
  return p.chatType === 'channel' ? 'channel' : 'group'
}

const isSelf = (p: Peer) => p.type === 'user' && p.isSelf
const titleOf = (p: Peer) => (isSelf(p) ? 'Saved Messages' : p.displayName)

const describe = (m: TgMessage): string => {
  if (m.isService) return '[service message]'
  const type = m.media?.type === 'video' && m.media.isAnimation ? 'gif' : m.media?.type
  const media = type && type !== 'webpage' ? `[${type.replaceAll('_', ' ')}${m.media?.type === 'sticker' ? ` ${m.media.emoji}` : ''}]` : ''
  return [media, m.text].filter(Boolean).join(' ')
}

type Media = TgMessage['media']
/** Long videos would take minutes to load and to listen to. */
const MAX_DOWNLOAD = 60_000_000

/** The best results come first. Not always the very first one, so it does not repeat itself. */
function any<T>(found: T[], what: string): T {
  if (!found.length) throw new Error(`No ${what} was found for that`)
  return found[Math.floor(Math.random() * found.length)]
}
/** Claude takes pictures up to 5 MB. */
const MAX_PICTURE = 4_000_000

/** The biggest still preview. The outline and the blurred strip have no width. */
const cover = (thumbnails: readonly Thumbnail[]) =>
  thumbnails.filter((t) => !t.isVideo && t.width > 0).sort((a, b) => b.width - a.width)[0] ?? null

// 1280 pixels is plenty for reading a photo. The original can be several times bigger.
const sized = (p: TgPhoto) => p.getThumbnail(Thumbnail.THUMB_1280x1280_BOX) ?? p.getThumbnail(Thumbnail.THUMB_800x800_BOX) ?? p

/** What shows a message as a picture. Media set to disappear is left alone: a copy must not go anywhere. */
export function pictureOf(media: Media): FileLocation | null {
  switch (media?.type) {
    case 'photo':
      return media.ttlSeconds ? null : sized(media)
    case 'video':
      if (media.ttlSeconds) return null
      return media.videoCover ? sized(media.videoCover) : cover(media.thumbnails)
    case 'sticker':
      return media.sourceType === 'static' ? media : cover(media.thumbnails)
    case 'document':
      return /^image\/(jpeg|png|webp|gif)$/.test(media.mimeType) && (media.fileSize ?? Infinity) <= MAX_PICTURE ? media : cover(media.thumbnails)
    case 'webpage': {
      const { photo, document } = media.preview
      return photo ? sized(photo) : document ? cover(document.thumbnails) : null
    }
    default:
      return null
  }
}

/** Sound that can be listened to. Media set to disappear is left alone. */
export function soundOf(media: Media) {
  if (media?.type === 'audio') return media
  if (media?.type === 'voice') return media.ttlSeconds ? null : media
  if (media?.type === 'video') return media.ttlSeconds || media.isAnimation ? null : media
  return null
}

const nameOf = (d: { fileName: string | null }) => d.fileName ?? 'file'
const documentOf = (media: Media) => (media?.type === 'document' && canRead(nameOf(media), media.mimeType) ? media : null)

function details(m: TgMessage): Partial<Message> {
  const sound = soundOf(m.media)
  const document = documentOf(m.media)
  const link = linkOf(m.media)
  const replyToId = m.replyToMessage?.id
  return {
    ...(pictureOf(m.media) ? { hasPhoto: true } : {}),
    ...(link ? { link } : {}),
    ...(replyToId ? { replyToId: String(replyToId) } : {}),
    ...(sound ? { audio: { seconds: sound.duration } } : {}),
    ...(document ? { file: { name: nameOf(document), mime: document.mimeType, size: document.fileSize ?? 0 } } : {}),
    ...(m.media?.type === 'poll'
      ? {
          poll: {
            question: m.media.question,
            options: m.media.answers.map((a) => ({ text: a.text, votes: a.voters, chosen: a.chosen })),
            multiple: m.media.isMultiple,
            closed: m.media.isClosed,
          },
        }
      : {}),
  }
}

/** Telegram has already read the page, so this works for sites that turn other readers away. */
export function linkOf(media: Media): LinkPreview | undefined {
  if (media?.type !== 'webpage') return undefined
  const { url, siteName, title, author, description } = media.preview
  return {
    url,
    ...(siteName ? { site: siteName } : {}),
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(description ? { description: description.slice(0, 1000) } : {}),
  }
}

/** Telegram does not say what format a preview has, and Claude refuses a picture with the wrong label. */
export function pictureType(data: Uint8Array): Photo['type'] | null {
  const head = Buffer.from(data.subarray(0, 12)).toString('latin1')
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (head.startsWith('\x89PNG')) return 'image/png'
  if (head.startsWith('GIF8')) return 'image/gif'
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp'
  return null
}

const toMessage = (m: TgMessage): Message => ({
  id: String(m.id),
  chatId: String(m.chat.id),
  chatTitle: titleOf(m.chat),
  chatKind: kindOf(m.chat),
  senderId: String(m.sender.id),
  senderName: m.sender.displayName,
  senderIsBot: m.sender.type === 'user' && m.sender.isBot,
  // Saved Messages holds only the user's own messages, whatever Telegram's flag says.
  outgoing: m.isOutgoing || isSelf(m.chat),
  mentioned: m.isMention,
  text: describe(m),
  at: m.date.getTime(),
  ...details(m),
})

const toChat = (d: Dialog): Chat => ({
  id: String(d.peer.id),
  title: titleOf(d.peer),
  kind: kindOf(d.peer),
  username: d.peer.username ?? undefined,
  unread: d.unreadCount,
  lastMessage: d.lastMessage
    ? { text: describe(d.lastMessage), at: d.lastMessage.date.getTime(), outgoing: d.lastMessage.isOutgoing }
    : undefined,
})

/** How many recent chats a search by name looks through. */
const MAX_SCAN = 500

class TelegramMessenger implements Messenger {
  readonly name = 'Telegram'
  constructor(private tg: TelegramClient) {}

  async listChats(opts: ListOptions) {
    const query = opts.query?.toLowerCase().replace(/^@/, '')
    const found: Chat[] = []
    for await (const d of this.tg.iterDialogs({ limit: MAX_SCAN })) {
      const chat = toChat(d)
      if (opts.allow && !opts.allow(chat.id)) continue
      if (opts.unreadOnly && !d.isUnread) continue
      if (query && !`${chat.title} ${chat.username ?? ''}`.toLowerCase().includes(query)) continue
      found.push(chat)
      if (found.length >= opts.limit) break
    }
    return found
  }

  async readChat(chatId: string, opts: ReadOptions) {
    const page = await this.tg.getHistory(Number(chatId), {
      limit: opts.limit,
      ...(opts.beforeId ? { maxId: Number(opts.beforeId) } : {}),
      ...(opts.beforeAt ? { offset: { id: 0, date: Math.floor(opts.beforeAt / 1000) } } : {}),
      ...(opts.aroundId ? { offset: { id: Number(opts.aroundId), date: 0 }, addOffset: -Math.floor(opts.limit / 2) } : {}),
    })
    return page.map(toMessage).reverse()
  }

  async search(query: string, opts: { chatId?: string; limit: number }) {
    const found = opts.chatId
      ? await this.tg.searchMessages({ query, chatId: Number(opts.chatId), limit: opts.limit })
      : await this.tg.searchGlobal({ query, limit: opts.limit })
    return found.map(toMessage)
  }

  async photo(chatId: string, messageId: string): Promise<Photo | null> {
    const [m] = await this.tg.getMessages(Number(chatId), Number(messageId))
    const picture = m && pictureOf(m.media)
    if (!picture) return null
    const data = await this.tg.downloadAsBuffer(picture)
    const type = pictureType(data)
    return type && { type, data }
  }

  async react(chatId: string, messageId: string, emoji: string) {
    const [m] = await this.tg.getMessages(Number(chatId), Number(messageId))
    // A new reaction would replace the one the user chose.
    if (!m || m.reactions?.reactions.some((r) => r.order !== null)) return false
    await this.tg.sendReaction({ chatId: Number(chatId), message: Number(messageId), emoji })
    return true
  }

  async file(chatId: string, messageId: string) {
    const [m] = await this.tg.getMessages(Number(chatId), Number(messageId))
    const file = m && (soundOf(m.media) ?? documentOf(m.media))
    return file && (file.fileSize ?? Infinity) <= MAX_DOWNLOAD ? this.tg.downloadAsBuffer(file) : null
  }

  async message(chatId: string, messageId: string) {
    const [m] = await this.tg.getMessages(Number(chatId), Number(messageId))
    return m && toMessage(m)
  }

  async sendMedia(chatId: string, media: Outgoing, opts: { replyToId?: string; caption?: string } = {}) {
    const to = Number(chatId)
    const params = { ...(opts.replyToId ? { replyTo: Number(opts.replyToId) } : {}), ...(opts.caption ? { caption: opts.caption } : {}) }
    switch (media.type) {
      case 'voice':
        return toMessage(await this.tg.sendMedia(to, { type: 'voice', file: media.data, fileName: 'voice.ogg', fileMime: 'audio/ogg', duration: media.seconds }, params))
      case 'file':
        return toMessage(await this.tg.sendMedia(to, { type: 'document', file: media.data, fileName: media.name, fileMime: 'text/plain' }, params))
      case 'poll':
        return toMessage(await this.tg.sendMedia(to, { type: 'poll', question: media.question, answers: media.options, multiple: media.multiple, public: true }, params))
      case 'sticker': {
        const found = await this.tg.call({ _: 'messages.getStickers', emoticon: media.emoji, hash: Long.ZERO })
        const stickers = found._ === 'messages.stickers' ? found.stickers.filter((d) => d._ === 'document') : []
        const pick = any(stickers.slice(0, 15), 'sticker')
        return toMessage(await this.tg.sendMedia(to, { _: 'inputMediaDocument', id: { _: 'inputDocument', id: pick.id, accessHash: pick.accessHash, fileReference: pick.fileReference } }, params))
      }
      default:
        return this.sendFound(to, media.type === 'gif' ? 'gif' : 'pic', media.query, opts.replyToId)
    }
  }

  /** @gif and @pic are Telegram's own search bots, the ones its apps use too. */
  private async sendFound(to: number, bot: string, query: string, replyToId?: string) {
    const peer = await this.tg.resolvePeer(to)
    const found = await this.tg.call({ _: 'messages.getInlineBotResults', bot: await this.tg.resolveUser(bot), peer, query, offset: '' })
    const pick = any(found.results.slice(0, 6), bot === 'gif' ? 'GIF' : 'picture')
    const res = await this.tg.call({
      _: 'messages.sendInlineBotResult',
      peer,
      hideVia: true,
      ...(replyToId ? { replyTo: { _: 'inputReplyToMessage' as const, replyToMsgId: Number(replyToId) } } : {}),
      randomId: Long.fromBytes([...randomBytes(8)]),
      queryId: found.queryId,
      id: pick.id,
    })
    const updates = 'updates' in res ? res.updates : []
    const sent = updates.find((u) => u._ === 'updateNewMessage' || u._ === 'updateNewChannelMessage')
    const [m] = sent ? await this.tg.getMessages(to, sent.message.id) : []
    if (!m) throw new Error('Telegram did not confirm that it was sent')
    return toMessage(m)
  }

  async edit(chatId: string, messageId: string, text: string) {
    await this.tg.editMessage({ chatId: Number(chatId), message: Number(messageId), text })
  }

  async remove(chatId: string, messageIds: string[]) {
    await this.tg.deleteMessagesById(Number(chatId), messageIds.map(Number), { revoke: true })
  }

  async forward(chatId: string, messageIds: string[], toChatId: string) {
    const sent = await this.tg.forwardMessagesById({ fromChatId: Number(chatId), messages: messageIds.map(Number), toChatId: toChatId === 'me' ? 'me' : Number(toChatId) })
    return sent.map(toMessage)
  }

  async pin(chatId: string, messageId: string, on: boolean) {
    const target = { chatId: Number(chatId), message: Number(messageId) }
    if (on) await this.tg.pinMessage({ ...target, notify: false, bothSides: true })
    else await this.tg.unpinMessage(target)
  }

  async vote(chatId: string, messageId: string, options: number[]) {
    await this.tg.sendVote({ chatId: Number(chatId), message: Number(messageId), options })
  }

  async title(chatId: string) {
    return titleOf(await this.tg.getPeer(Number(chatId)))
  }

  async send(chatId: string, text: string, opts: { replyToId?: string } = {}) {
    const to = chatId === 'me' ? 'me' : Number(chatId)
    return toMessage(await this.tg.sendText(to, text, opts.replyToId ? { replyTo: Number(opts.replyToId) } : {}))
  }

  onMessage(handler: (m: Message) => void) {
    // "Someone pinned a message" and the like are not messages anyone wrote.
    this.tg.onNewMessage.add((m) => void (m.isService || handler(toMessage(m))))
  }
}

/**
 * Owns the Telegram login. The session lives only in memory and in `save`, which encrypts it.
 * No database file is ever written.
 */
export class TelegramAccount {
  status: TelegramStatus = { step: 'keys' }
  private tg: TelegramClient | null = null
  private abort: AbortController | null = null
  private givePassword: ((p: string) => void) | null = null

  constructor(
    private creds: Credentials | null,
    private hooks: {
      save(c: Credentials | null): void
      status(s: TelegramStatus): void
      online(m: Messenger): void
      offline(): void
    },
  ) {
    if (creds) this.status = { step: 'signed_out' }
  }

  private set(s: TelegramStatus) {
    this.status = s
    this.hooks.status(s)
  }

  private client() {
    if (!this.creds) throw new Error('Telegram app keys are missing')
    const tg = new TelegramClient({
      apiId: this.creds.apiId,
      apiHash: this.creds.apiHash,
      storage: new MemoryStorage(),
      initConnectionOptions: { deviceModel: 'Chatex', appVersion: '0.1' },
      logLevel: 1,
    })
    tg.onError.add((e) => console.error('[telegram]', e.message))
    this.tg = tg
    return tg
  }

  setKeys(apiId: number, apiHash: string) {
    if (!Number.isInteger(apiId) || apiId <= 0) throw new Error('The API ID is a number, like 12345678.')
    if (!/^[0-9a-f]{32}$/i.test(apiHash)) throw new Error('The API hash is 32 letters and digits.')
    this.creds = { apiId, apiHash }
    this.hooks.save(this.creds)
    this.set({ step: 'signed_out' })
  }

  async clearKeys() {
    await this.close()
    this.creds = null
    this.hooks.save(null)
    this.set({ step: 'keys' })
  }

  /** Continue the saved session, if there is one. */
  async resume() {
    if (!this.creds?.session) return
    this.set({ step: 'connecting' })
    const tg = this.client()
    try {
      await tg.importSession(this.creds.session)
      const me = await tg.getMe()
      await tg.notifyLoggedIn(me.raw)
      this.ready(tg, { id: String(me.id), name: me.displayName, username: me.username ?? undefined })
    } catch (e) {
      if (this.tg !== tg) return
      await this.close()
      const ended =
        tl.RpcError.is(e, 'AUTH_KEY_UNREGISTERED') || tl.RpcError.is(e, 'SESSION_REVOKED') || tl.RpcError.is(e, 'USER_DEACTIVATED')
      if (ended) this.forgetSession()
      this.set({
        step: 'signed_out',
        error: ended ? 'This login was ended from another device. Scan again to reconnect.' : (e as Error).message,
      })
    }
  }

  async signIn() {
    await this.close()
    this.set({ step: 'connecting' })
    const tg = this.client()
    const abort = new AbortController()
    this.abort = abort
    try {
      const me = await tg.signInQr({
        abortSignal: abort.signal,
        onUrlUpdated: (url) => this.set({ step: 'qr', url }),
        onQrScanned: () => this.set({ step: 'connecting' }),
        password: () =>
          new Promise<string>((resolve, reject) => {
            this.givePassword = resolve
            abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
            if (this.status.step !== 'password') this.set({ step: 'password', wrong: false })
          }),
        invalidPasswordCallback: () => this.set({ step: 'password', wrong: true }),
      })
      if (abort.signal.aborted) return
      this.creds = { ...this.creds!, session: await tg.exportSession() }
      this.hooks.save(this.creds)
      this.ready(tg, { id: String(me.id), name: me.displayName, username: me.username ?? undefined })
    } catch (e) {
      if (abort.signal.aborted) return
      await this.close()
      if (tl.RpcError.is(e, 'API_ID_INVALID')) {
        this.creds = null
        this.hooks.save(null)
        this.set({ step: 'keys', error: 'Telegram did not accept those keys. Check both values and try again.' })
      } else {
        this.set({ step: 'signed_out', error: (e as Error).message })
      }
    }
  }

  /** Leave a sign-in that is under way. The saved session, if any, stays. */
  async cancel() {
    await this.close()
    this.set({ step: 'signed_out' })
  }

  submitPassword(password: string) {
    this.givePassword?.(password)
    this.givePassword = null
  }

  async signOut() {
    const tg = this.tg
    // Ends the session on Telegram's side too, so the saved key becomes worthless.
    await tg?.logOut().catch((e) => console.error('[telegram] log out:', e.message))
    await this.close()
    this.forgetSession()
    this.set({ step: 'signed_out' })
  }

  async close() {
    this.abort?.abort(new Error('cancelled'))
    this.abort = null
    this.givePassword = null
    const tg = this.tg
    this.tg = null
    if (tg) {
      this.hooks.offline()
      await tg.destroy().catch(() => {})
    }
  }

  private forgetSession() {
    if (!this.creds) return
    this.creds = { apiId: this.creds.apiId, apiHash: this.creds.apiHash }
    this.hooks.save(this.creds)
  }

  private ready(tg: TelegramClient, account: Account) {
    this.hooks.online(new TelegramMessenger(tg))
    this.set({ step: 'online', account })
  }
}
