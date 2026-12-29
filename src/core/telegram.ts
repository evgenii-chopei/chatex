import { MemoryStorage, TelegramClient, Thumbnail, tl, type Dialog, type FileLocation, type Message as TgMessage, type Peer, type Photo as TgPhoto } from '@mtcute/node'
import type { Account, Chat, ChatKind, ListOptions, LinkPreview, Message, Messenger, Photo } from './types'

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
  ...(pictureOf(m.media) ? { hasPhoto: true } : {}),
  ...(m.media?.type === 'webpage' ? { link: linkOf(m.media) } : {}),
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

  async readChat(chatId: string, opts: { limit: number; beforeId?: string }) {
    const page = await this.tg.getHistory(Number(chatId), {
      limit: opts.limit,
      ...(opts.beforeId ? { maxId: Number(opts.beforeId) } : {}),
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

  async title(chatId: string) {
    return titleOf(await this.tg.getPeer(Number(chatId)))
  }

  async send(chatId: string, text: string, opts: { replyToId?: string } = {}) {
    const to = chatId === 'me' ? 'me' : Number(chatId)
    return toMessage(await this.tg.sendText(to, text, opts.replyToId ? { replyTo: Number(opts.replyToId) } : {}))
  }

  onMessage(handler: (m: Message) => void) {
    this.tg.onNewMessage.add((m) => handler(toMessage(m)))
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
