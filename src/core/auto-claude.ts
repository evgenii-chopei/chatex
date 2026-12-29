import type { Actions, Powers } from './actions'
import { ClaudeError, MAX_RECALLS, askClaude, checkClaude, type Answer, type ClaudeStatus, type Question, type WebTool } from './claude-cli'
import { MAX_FILE, readDocument, type ReadableFile } from './documents'
import { Memory, recall } from './memory'
import { MOODS } from './mood'
import { unsigned } from './name'
import { ASSISTANT, isPrivate } from './rules'
import { localTime } from './schedule'
import type { ChatService } from './service'
import { spoken, type Speech } from './speech'
import { getWeather } from './weather'
import type { Message, Photo, Waiting } from './types'

export const MAX_CLAUDE_ANSWERS_PER_HOUR = 30
/** Reading along in a group takes many short runs that end without an answer. */
export const MAX_CLAUDE_RUNS_PER_HOUR = 120
const STALE_MS = 5 * 60_000
const HISTORY = 20
/** The assistant lives in its chats, so it gets more of the conversation. */
const ASSISTANT_HISTORY = 100
/** It is part of the conversation if it wrote one of this many last messages. */
const TAKES_PART = 30
/** At least this long between two emoji on what others write. */
const REACTION_GAP_MS = 3 * 60_000
const MAX_PHOTOS = 4
const PHOTO_TIMEOUT_MS = 15_000
const MAX_FILES = 2
const MAX_SOUNDS = 4
const MAX_SOUND_SECONDS = 15 * 60
const SOUND_TIMEOUT_MS = 120_000
const TICK_MS = 30_000

type Entry = Question['history'][number]
const LINK = /https?:\/\/|\w\.\w{2,}\//i

interface Asked {
  result: Answer
  /** The history Claude saw, in the order of its numbers. */
  messages: Message[]
  /** Asks once more for a text only, after something did not work. */
  again(problem: string): Promise<Answer>
}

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
  /** Replaced in tests. */
  random = Math.random
  /** Telegram needs a moment to make the preview of a new link. */
  previewWaitMs = 2500
  /** What was said in a message, so nothing is listened to twice. */
  private heard = new Map<string, string>()
  readonly memory: Memory
  private readonly clock = setInterval(() => {
    void this.service.tick().catch((e) => console.error('[plans]', e.message))
    void this.memory.tick()
  }, TICK_MS)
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
    private speech: Speech | null = null,
  ) {
    this.memory = new Memory(service, (m) => this.heard.get(`${m.chatId}:${m.id}`), hooks.changed)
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
    clearInterval(this.clock)
    this.service.off('change', this.pump)
    this.memory.stop()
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
      const asked = await this.ask(id, messageId)
      // A newer message leaves the item in the queue, and the next round starts over with it.
      const now = this.current(id, messageId)
      if (!asked || !this.on || !now || !this.allowed(now)) return
      this.forced.delete(id)
      const { result } = asked
      const target = asked.messages[(result.actions.replyTo ?? 0) - 1]
      if (target) now.target = target.id
      // People quote a message only when something else was written after it.
      now.plain = asked.messages.at(-1)?.id === (now.target ?? messageId)
      if (result.mood && now.ruleId === ASSISTANT) this.service.setMood(result.mood)
      if (result.action === 'answer') {
        this.answers.push(Date.now())
        const text = await this.act(now, asked)
        const left = this.current(id, messageId)
        if (left && text) await this.service.answer(id, text, 'claude')
        else if (left) this.service.finish(id)
      } else if (result.action === 'weather' || result.action === 'recall') {
        throw new ClaudeError('Claude kept looking things up instead of answering.')
      } else if (result.action === 'ignore' && this.current(id, messageId)?.unclear) {
        this.service.notForClaude(id, 'Claude saw that it was not meant for it')
      } else if (result.action === 'ignore') this.service.dismiss(id, 'claude', 'No answer needed')
      else this.service.dismiss(id, 'claude', result.reason)
      this.lastProblem = ''
      if (result.actions.remember) this.memory.soon(now.chatId)
      // Some chats allow no reactions or only certain ones. That is not worth an error.
      if (result.reaction && now.ruleId === ASSISTANT && !now.task) await this.service.claudeReact(now, result.reaction).catch(() => {})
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

  /** Does what Claude asked for besides writing. Returns the text that still has to be sent. */
  private async act(item: Waiting, { result, messages, again }: Asked): Promise<string> {
    if (result.action !== 'answer') return ''
    const { actions, text } = result
    const at = (n: number) => {
      const m = messages[n - 1]
      if (!m) throw new Error(`there is no message ${n}`)
      return m
    }
    let rest = text
    const steps: [keyof Actions, () => unknown][] = [
      ['vote', () => this.service.claudeVote(item, at(actions.vote!.message), actions.vote!.options.map((o) => o - 1))],
      ['edit', () => this.service.claudeEdit(item, at(actions.edit!.message), actions.edit!.text)],
      ['forward', () => this.service.claudeForward(item, actions.forward!.messages.map(at), actions.forward!.to)],
      ['pin', () => this.service.claudePin(item, at(actions.pin!.message), actions.pin!.on)],
      ['delete', () => this.service.claudeRemove(item, [...new Set(actions.delete!)].map(at))],
      ['unschedule', () => this.service.claudeUnschedule(item, actions.unschedule!)],
      ['schedule', () => this.service.claudeSchedule(item, { ...actions.schedule!, at: localTime(actions.schedule!.at) })],
      ['voice', async () => {
        const words = spoken(text)
        if (!this.speech?.ready || !words) return
        const voice = await this.speech.say(words, actions.voice!, this.service.state.settings.assistantVoice)
        if (!this.current(item.id, item.incoming!.id)) return
        const sent = await this.service.claudeMedia(item, { type: 'voice', ...voice }, text)
        this.keepHeard(sent, text)
        rest = ''
      }],
      ['send', async () => {
        const send = actions.send!
        if (send.type !== 'file') return this.service.claudeMedia(item, send)
        // A caption holds only 1024 characters. A longer text goes on its own.
        const caption = rest.length <= 900 ? rest : ''
        await this.service.claudeMedia(item, { type: 'file', name: send.name, data: new TextEncoder().encode(send.content) }, caption)
        if (caption) rest = ''
      }],
    ]
    const done: string[] = []
    const wanted = steps.filter(([name]) => actions[name] !== undefined)
    for (const [name, work] of wanted) {
      if (!this.current(item.id, item.incoming!.id)) return ''
      try {
        await work()
        done.push(name)
      } catch (e) {
        const skipped = wanted.map(([n]) => n).slice(done.length + 1)
        const why = (e as Error).message
        this.service.claudeFailed(item, `${name}: ${why}`)
        // What Claude wrote assumed that everything works, so it writes again.
        const second = await again(`Worked: ${done.join(', ') || 'nothing'}. Did not work: ${name} (${why}). Not tried: ${skipped.join(', ') || 'nothing'}.`)
        return second.action === 'answer' ? second.text : ''
      }
    }
    return rest
  }

  private keepHeard(m: { chatId: string; id: string }, text: string) {
    this.heard.set(`${m.chatId}:${m.id}`, text)
    if (this.heard.size > 300) this.heard.delete(this.heard.keys().next().value!)
  }

  /** Listens to the latest recordings, the newest first, so the one that matters is never left out. */
  private async listen(history: Message[], signal: AbortSignal) {
    if (!this.speech?.ready) return
    const stop = AbortSignal.any([signal, AbortSignal.timeout(SOUND_TIMEOUT_MS)])
    const sounds = history.filter((m) => m.audio && m.audio.seconds <= MAX_SOUND_SECONDS).slice(-MAX_SOUNDS).reverse()
    for (const m of sounds) {
      if (stop.aborted) return
      if (this.heard.has(`${m.chatId}:${m.id}`)) continue
      try {
        const data = await this.service.claudeFile(m.chatId, m.id)
        if (data) this.keepHeard(m, await this.speech.hear(data, stop))
      } catch (e) {
        console.error('[speech]', (e as Error).message)
        // A video without sound stays one. Anything else may work next time.
        if (/decode/i.test((e as Error).message)) this.keepHeard(m, '')
      }
    }
  }

  private async files(history: Message[]) {
    const found = new Map<string, ReadableFile>()
    for (const m of history.filter((m) => m.file && m.file.size <= MAX_FILE).slice(-MAX_FILES)) {
      try {
        const data = await this.service.claudeFile(m.chatId, m.id)
        const file = data && readDocument(m.file!.name, m.file!.mime, data)
        if (file) found.set(m.id, file)
      } catch (e) {
        console.error('[files]', (e as Error).message)
      }
    }
    return found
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

  /** The message that the new one replies to, when it is too old to be in the history. */
  private async answered(item: Waiting, history: Message[]) {
    // The newest answer to something old. Older ones are rare enough to go without.
    const id = history.findLast((m) => m.replyToId && (item.parts ?? []).some((p) => p.id === m.id))?.replyToId
    if (!id || history.some((m) => m.id === id)) return null
    return this.service.claudeMessage(item.chatId, id).catch(() => null)
  }

  private async ask(id: string, messageId: string): Promise<Asked | null> {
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
    const limit = start.ruleId === ASSISTANT ? ASSISTANT_HISTORY : HISTORY
    let history = await this.service.claudeReadChat(start.chatId, { limit })
    if (start.ruleId === ASSISTANT && history.some((m) => m.id === messageId && LINK.test(m.text) && !m.link)) {
      await new Promise((r) => setTimeout(r, this.previewWaitMs))
      if (signal.aborted || !this.current(id, messageId)) return null
      history = await this.service.claudeReadChat(start.chatId, { limit })
    }
    const { settings } = this.service.state
    const name = settings.assistantName
    const assistant = start.ruleId === ASSISTANT
    const [photos, files] = assistant
      ? await Promise.all([this.photos(history, signal), this.files(history), this.listen(history, signal)])
      : [new Map<string, Photo>(), new Map<string, ReadableFile>()]
    const answered = await this.answered(start, history)
    const item = this.current(id, messageId)
    if (!item || signal.aborted) return null

    const powers: Powers = !assistant || !name || settings.approveClaude ? 'none' : item.incoming!.own && !item.task ? 'all' : 'chat'
    const canSpeak = powers !== 'none' && Boolean(this.speech?.ready)
    const photoIds = [...photos.keys()]
    const fileIds = [...files.keys()]
    const from = (m: Message): Pick<Entry, 'by' | 'name' | 'text'> => {
      if (!m.outgoing) return { by: 'other', name: m.senderName, text: m.text }
      return this.service.isMine(m) ? { by: 'assistant', text: unsigned(m.text, name) ?? m.text } : { by: 'user', text: m.text }
    }
    /** The number of the message that was answered, or the message itself if it is not in the history. */
    const answers = (replyToId?: string) => {
      const n = history.findIndex((m) => m.id === replyToId) + 1
      return n ? { answers: n } : answered && answered.id === replyToId ? { answers: from(answered) } : {}
    }
    const { incoming } = item
    const parts = item.parts?.length ? item.parts : [{ id: messageId, sender: incoming!.sender, text: incoming!.text, own: Boolean(incoming!.own) }]
    const mood = this.service.mood(this.random)
    const latest = history.slice(-20)
    // Asked nicely, Claude still puts an emoji on nearly everything. So chance and mood decide when it can.
    const { own } = item.incoming!
    const canReact = assistant && !item.task && (own && !item.unclear
      ? true
      : (own || Date.now() - this.service.lastReaction(item.chatId) > REACTION_GAP_MS) && this.random() < MOODS[mood].react * (own || !item.unclear ? 2 : 1))
    const talk = assistant ? this.service.state.talks[item.chatId] : undefined
    const question: Question = {
      instructions: item.instructions ?? '',
      ...(name ? { assistant: name } : {}),
      ...(talk?.about ? { topic: talk.about } : {}),
      ...(talk?.noName ? { noName: true } : {}),
      ...(assistant && history.some((m) => m.outgoing ? isPrivate(m) : m.chatKind === 'person') ? { alone: true } : {}),
      ...(assistant ? { recentReactions: this.service.recentReactions(item.chatId), mood: MOODS[mood].text, yourShare: `${latest.filter((m) => m.outgoing && this.service.isMine(m)).length} of the last ${latest.length} messages` } : {}),
      ...(assistant && settings.assistantMemory ? { memory: this.service.state.memories[item.chatId]?.notes ?? '' } : {}),
      history: history.map((m, i) => ({
        ...(powers === 'none' ? {} : { n: i + 1 }),
        ...from(m),
        at: new Date(m.at).toISOString(),
        ...(photos.has(m.id) ? { photo: photoIds.indexOf(m.id) + 1 } : {}),
        ...(files.has(m.id) ? { file: fileIds.indexOf(m.id) + 1 } : {}),
        ...(this.heard.get(`${m.chatId}:${m.id}`) ? { heard: this.heard.get(`${m.chatId}:${m.id}`) } : {}),
        ...(m.link ? { link: m.link } : {}),
        ...(m.poll ? { poll: m.poll } : {}),
        ...answers(m.replyToId),
      })),
      incoming: parts.map((p) => {
        const n = history.findIndex((m) => m.id === p.id) + 1
        return {
          ...(n && powers !== 'none' ? { n } : {}),
          ...(item.task ? { by: 'plan' } : p.own ? { by: 'user' } : { by: 'other', name: p.sender }),
          text: [p.text, this.heard.get(`${item.chatId}:${p.id}`)].filter(Boolean).join(' '),
          ...answers(history[n - 1]?.replyToId),
        }
      }),
      ...(powers === 'all'
        ? {
            forwardTo: this.service.forwardTargets().map((c) => c.name),
            plans: this.service.schedulesIn(item.chatId).map((s) => ({ id: s.id, at: new Date(s.at).toString(), repeat: s.repeat, task: s.task })),
          }
        : {}),
      now: new Date().toString(),
      addressed: item.unclear ? 'unclear' : 'yes',
    }
    // Hints and nicknames are easy to miss. While it takes part in the talk, the better model listens itself.
    const takesPart = history.slice(-TAKES_PART).some((m) => m.outgoing && this.service.isMine(m))
    if (assistant && item.unclear && !item.incoming!.own && !takesPart) question.sorting = true
    this.runs.push(Date.now())
    // Others in the chat can make it search, but only the user can make it open an address.
    const allowed = assistant && settings.assistantWeb
    const web: WebTool[] = !allowed ? [] : item.incoming!.own && !item.task ? ['WebSearch', 'WebFetch'] : ['WebSearch']
    const options: Parameters<typeof askClaude>[2] & object = {
      // Talking with the user deserves the better model. Reading along does not.
      model: assistant && !question.sorting ? 'sonnet' : 'haiku',
      timeoutMs: allowed ? this.timeoutMs * 2 : this.timeoutMs, // a search takes longer
      signal,
      web,
      photos: [...photos.values()],
      files: [...files.values()],
      powers,
      canSpeak,
      canRecall: assistant,
      canReact,
    }
    const path = settings.claudePath
    let result = await askClaude(path, question, options).catch((e: Error) => {
      // A locked or huge PDF makes the whole request fail. The words around it may be enough.
      if (!files.size || signal.aborted || (e instanceof ClaudeError && e.state)) throw e
      options.files = []
      this.runs.push(Date.now())
      return askClaude(path, question, options)
    })
    if (question.sorting && (result.action !== 'ignore' || result.reaction || result.mood)) {
      // Haiku found something worth a reply or a feeling. The better model understands people and jokes better.
      if (!this.current(id, messageId)) return null
      options.model = 'sonnet'
      // Haiku may be wrong, so "addressed" stays unclear and the better model decides again.
      delete question.sorting
      this.runs.push(Date.now())
      result = await askClaude(path, question, options)
    }
    while ((result.action === 'weather' && allowed && !question.weather) || (result.action === 'recall' && assistant && (question.recalled?.length ?? 0) < MAX_RECALLS)) {
      if (result.action === 'weather') question.weather = await this.weather(result.place, signal).catch((e: Error) => ({ error: e.message }))
      else {
        const { search, date } = result
        const messages = await recall(this.service, item.chatId, { search, date }, new Set(history.map((m) => m.id))).then(
          (found) => found.map((r) => ({ ...from(r.m), at: new Date(r.m.at).toISOString(), ...(r.found ? { found: true } : {}) })),
          (e: Error) => ({ error: e.message }),
        )
        question.recalled = [...(question.recalled ?? []), { search, date, messages }]
      }
      if (signal.aborted || !this.current(id, messageId)) return null
      this.runs.push(Date.now())
      result = await askClaude(path, question, options)
    }
    if (this.status?.state !== 'ready') void this.check()
    const again = (problem: string) => {
      this.runs.push(Date.now())
      return askClaude(path, { ...question, addressed: 'yes', problem }, { ...options, powers: 'none', canSpeak: false, canRecall: false })
    }
    return { result, messages: history, again }
  }
}
