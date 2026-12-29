import { ClaudeError, askClaude, checkClaude, type Answer, type ClaudeStatus, type Question, type WebTool } from './claude-cli'
import { unsigned } from './name'
import { ASSISTANT } from './rules'
import type { ChatService } from './service'
import { getWeather } from './weather'
import type { Message, Photo, Waiting } from './types'

export const MAX_CLAUDE_ANSWERS_PER_HOUR = 30
/** Reading along in a group takes many short runs that end without an answer. */
export const MAX_CLAUDE_RUNS_PER_HOUR = 120
const STALE_MS = 5 * 60_000
const HISTORY = 20
const MAX_PHOTOS = 4
const PHOTO_TIMEOUT_MS = 15_000
const LINK = /https?:\/\/|\w\.\w{2,}\//i

/**
 * Answers what rules put in the queue for Claude, by running Claude Code in the background.
 * One run at a time. Sending goes through ChatService, so approval and chat access still apply.
 */
export class AutoClaude {
  status: ClaudeStatus | null = null
  /** The waiting item Claude is working on right now. */
  active: string | null = null
  /** Replaced in tests. */
  weather: (place: string, signal?: AbortSignal) => Promise<unknown> = getWeather
  /** Telegram needs a moment to make the preview of a new link. */
  previewWaitMs = 2500
  /** Waiting item to the message it failed on. A new message in the chat gets a new try. */
  private failed = new Map<string, string>()
  private forced = new Set<string>()
  private runs: number[] = []
  private answers: number[] = []
  private notBefore = Date.now() - STALE_MS
  private abort: AbortController | null = null
  private lastProblem = ''
  private readonly pump = () => void this.next()

  constructor(
    private service: ChatService,
    private hooks: { changed(): void; problem(title: string, text: string): void },
    private timeoutMs = 60_000,
  ) {
    service.on('change', this.pump)
    if (this.on) void this.check()
    this.pump()
  }

  private get on() {
    return this.service.state.settings.autoClaude
  }

  setOn(on: boolean) {
    // Switching it on must not send answers to messages from hours ago.
    this.notBefore = Date.now() - STALE_MS
    this.failed.clear()
    this.lastProblem = ''
    this.service.setAutoClaude(on)
    if (on) void this.check()
  }

  setPath(path: string) {
    this.service.setClaudePath(path.trim())
    return this.check()
  }

  async check() {
    this.status = await checkClaude(this.service.state.settings.claudePath)
    this.hooks.changed()
    return this.status
  }

  retry(id: string) {
    this.failed.delete(id)
    this.forced.add(id)
    this.pump()
    this.hooks.changed()
  }

  /** Waiting items that Claude will not pick up again without a retry. */
  stuck(): string[] {
    if (!this.on) return []
    return this.service.waitingForClaude().filter((w) => w.id !== this.active && !this.wants(w)).map((w) => w.id)
  }

  close() {
    this.service.off('change', this.pump)
    this.abort?.abort()
  }

  private allowed(w: Waiting) {
    return w.ruleId === ASSISTANT || this.service.state.settings.autoReply
  }

  private wants(w: Waiting) {
    if (!this.allowed(w)) return false
    if (!w.incoming || this.failed.get(w.id) === w.incoming.id) return false
    return this.forced.has(w.id) || (w.incoming.at ?? w.at) >= this.notBefore
  }

  private async next() {
    if (!this.on) {
      this.abort?.abort()
      return
    }
    if (this.active) {
      const item = this.service.state.waiting.find((w) => w.id === this.active)
      if (item && !this.allowed(item)) this.abort?.abort() // auto-replies were just switched off
      return
    }
    const item = this.service.waitingForClaude().find((w) => this.wants(w))
    if (!item) return
    this.active = item.id
    this.hooks.changed()
    try {
      await this.handle(item.id, item.incoming!.id)
    } finally {
      this.active = null
      this.abort = null
      this.hooks.changed()
    }
    this.pump()
  }

  /** The item as it was when the run started, or null if someone answered or wrote since. */
  private current(id: string, messageId: string) {
    const item = this.service.waitingForClaude().find((w) => w.id === id)
    return item?.incoming?.id === messageId ? item : null
  }

  private async handle(id: string, messageId: string) {
    try {
      const result = await this.ask(id, messageId)
      // A newer message leaves the item in the queue, and the next round starts over with it.
      const now = this.current(id, messageId)
      if (!result || !this.on || !now || !this.allowed(now)) return
      this.forced.delete(id)
      if (result.action === 'answer') {
        this.answers.push(Date.now())
        await this.service.answer(id, result.text, 'claude')
      } else if (result.action === 'weather') {
        throw new ClaudeError('Claude asked for the weather again instead of answering.')
      } else if (result.action === 'ignore' && this.current(id, messageId)?.unclear) {
        this.service.notForClaude(id, 'Claude saw that it was not meant for it')
      } else if (result.action === 'ignore') this.service.dismiss(id, 'claude', 'No answer needed')
      else this.service.dismiss(id, 'claude', result.reason)
      this.lastProblem = ''
      // Some chats allow no reactions or only certain ones. That is not worth an error.
      if (result.reaction && now.ruleId === ASSISTANT) await this.service.claudeReact(now, result.reaction).catch(() => {})
    } catch (e) {
      const item = this.current(id, messageId)
      if (!this.on || !item || !this.allowed(item)) return
      // Remember this first: writing to the history fires "change", which would start it again.
      this.failed.set(id, messageId)
      this.forced.delete(id)
      const text = (e as Error).message
      if (e instanceof ClaudeError && e.state) this.status = { path: this.status?.path ?? null, state: e.state }
      this.service.claudeFailed(item, text)
      if (text !== this.lastProblem) this.hooks.problem(`Claude could not answer ${item.chatTitle}`, text)
      this.lastProblem = text
    }
  }

  /** The latest pictures in the chat, oldest first. One that can't be loaded is left out. */
  private async photos(history: Message[], signal: AbortSignal) {
    const latest = history.filter((m) => m.hasPhoto).slice(-MAX_PHOTOS)
    const loaded = await Promise.all(
      latest.map((m) => {
        let timer: NodeJS.Timeout
        const late = new Promise<null>((resolve) => {
          timer = setTimeout(resolve, PHOTO_TIMEOUT_MS, null)
          signal.addEventListener('abort', () => resolve(null), { once: true })
        })
        return Promise.race([this.service.claudePhoto(m.chatId, m.id).catch(() => null), late]).finally(() => clearTimeout(timer))
      }),
    )
    return new Map(latest.flatMap((m, i) => (loaded[i] ? [[m.id, loaded[i]] as const] : [])))
  }

  private async ask(id: string, messageId: string): Promise<Answer | null> {
    const hourAgo = Date.now() - 3_600_000
    this.runs = this.runs.filter((t) => t > hourAgo)
    this.answers = this.answers.filter((t) => t > hourAgo)
    if (this.runs.length >= MAX_CLAUDE_RUNS_PER_HOUR || this.answers.length >= MAX_CLAUDE_ANSWERS_PER_HOUR) {
      const limit = 'Hourly limit for Claude reached.'
      if (!this.current(id, messageId)?.unclear) throw new ClaudeError(limit)
      this.service.notForClaude(id, 'the hourly limit for Claude was reached')
      return null
    }

    this.abort = new AbortController()
    const { signal } = this.abort
    const start = this.current(id, messageId)
    if (!start) return null
    let history = await this.service.claudeReadChat(start.chatId, { limit: HISTORY })
    if (start.ruleId === ASSISTANT && history.some((m) => m.id === messageId && LINK.test(m.text) && !m.link)) {
      await new Promise((r) => setTimeout(r, this.previewWaitMs))
      if (signal.aborted || !this.current(id, messageId)) return null
      history = await this.service.claudeReadChat(start.chatId, { limit: HISTORY })
    }
    const photos = start.ruleId === ASSISTANT ? await this.photos(history, signal) : new Map<string, Photo>()
    const item = this.current(id, messageId)
    if (!item || signal.aborted) return null
    const numbers = [...photos.keys()]
    const name = this.service.state.settings.assistantName
    const question: Question = {
      instructions: item.instructions ?? '',
      ...(name ? { assistant: name } : {}),
      ...(item.ruleId === ASSISTANT ? { recentReactions: this.service.recentReactions(item.chatId) } : {}),
      history: history.map((m) => {
        const at = new Date(m.at).toISOString()
        const extra = { ...(photos.has(m.id) ? { photo: numbers.indexOf(m.id) + 1 } : {}), ...(m.link ? { link: m.link } : {}) }
        if (!m.outgoing) return { by: 'other', name: m.senderName, text: m.text, at, ...extra }
        const mine = unsigned(m.text, name)
        return mine === null ? { by: 'user', text: m.text, at, ...extra } : { by: 'assistant', text: mine, at, ...extra }
      }),
      incoming: { ...(item.incoming!.own ? { by: 'user' } : { by: 'other', name: item.incoming!.sender }), text: item.incoming!.text },
      now: new Date().toString(),
      addressed: item.unclear ? 'unclear' : 'yes',
    }
    this.runs.push(Date.now())
    // Others in the chat can make it search, but only the user can make it open an address.
    const allowed = item.ruleId === ASSISTANT && this.service.state.settings.assistantWeb
    const web: WebTool[] = !allowed ? [] : item.incoming!.own ? ['WebSearch', 'WebFetch'] : ['WebSearch']
    const options: Parameters<typeof askClaude>[2] & object = {
      // Talking with the user deserves the better model. Reading along does not.
      model: item.ruleId === ASSISTANT && (item.incoming!.own || !item.unclear) ? 'sonnet' : 'haiku',
      timeoutMs: allowed ? this.timeoutMs * 2 : this.timeoutMs, // a search takes longer
      signal,
      web,
      photos: [...photos.values()],
    }
    const path = this.service.state.settings.claudePath
    let result = await askClaude(path, question, options)
    if (item.ruleId === ASSISTANT && options.model === 'haiku' && result.action !== 'ignore') {
      // Haiku found that someone talks to the assistant. The answer itself is for the better model.
      if (!this.current(id, messageId)) return null
      options.model = 'sonnet'
      question.addressed = 'yes'
      this.runs.push(Date.now())
      result = await askClaude(path, question, options)
    }
    if (result.action === 'weather' && allowed) {
      question.weather = await this.weather(result.place, signal).catch((e: Error) => ({ error: e.message }))
      if (signal.aborted || !this.current(id, messageId)) return null
      this.runs.push(Date.now())
      result = await askClaude(path, question, options)
    }
    if (this.status?.state !== 'ready') void this.check()
    return result
  }
}
