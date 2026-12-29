import QRCode from 'qrcode'
import type { MemoryStatus } from '../core/memory'
import { ASSISTANT } from '../core/rules'
import type { ClaudeStatus } from '../core/claude-cli'
import type { RuleInput } from '../core/service'
import type { SpeechStatus } from '../main/speech'
import type { TelegramStatus } from '../core/telegram'
import type { Access, Activity, Chat, ChatKind, Rule, Schedule, State, Waiting } from '../core/types'

interface Snapshot {
  telegram: TelegramStatus
  state: State
  claudeSeen: number | null
  quiet: Record<string, { at: number; chatTitle: string; reason: string }>
  auto: { status: ClaudeStatus | null; active: string | null; stuck: string[] }
  speech: SpeechStatus
  memory: MemoryStatus
  encrypted: boolean
  builtInKeys: boolean
  openAtLogin: boolean
  canOpenAtLogin: boolean
}

declare global {
  interface Window {
    chatex: {
      call(method: string, ...args: unknown[]): Promise<{ result?: any; error?: string }>
      onChange(fn: () => void): void
    }
  }
}

// ---- small helpers ----

type Child = Node | string | null | undefined | false
type Props = Record<string, any>

/** Builds an element. Text always goes in as text, because chat messages come from strangers. */
function h(tag: string, props: Props = {}, ...children: (Child | Child[])[]): HTMLElement {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k in el && k !== 'list') (el as any)[k] = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  el.append(...children.flat().filter((c): c is Node | string => c !== null && c !== undefined && c !== false && c !== ''))
  return el
}

const $ = (sel: string) => document.querySelector<HTMLElement>(sel)!

let toastTimer = 0
function toast(text: string) {
  const el = $('#toast')
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (el.hidden = true), 5000)
}

async function call<T = any>(method: string, ...args: unknown[]): Promise<T | undefined> {
  const { result, error } = await window.chatex.call(method, ...args)
  if (error) {
    toast(error)
    return undefined
  }
  return (result ?? true) as T
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const dayName = (at: number) => {
  const d = new Date(at)
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
}

const toggle = (label: string, on: boolean, change: (on: boolean) => void) =>
  h('input', { type: 'checkbox', className: 'switch', role: 'switch', checked: on, 'aria-label': label, onchange: (e: Event) => change((e.target as HTMLInputElement).checked) })

// ---- state ----

type Page = 'activity' | 'assistant' | 'rules' | 'claude'
let page: Page = 'activity'
let snap: Snapshot
let editing: Partial<Rule> | null = null
let drawnStep = ''
/** The assistant form has changes that are not saved yet. */
let dirty = false

async function refresh() {
  snap = (await call<Snapshot>('snapshot'))!
  draw()
}

function draw() {
  const root = $('#app')
  const step = snap.telegram.step
  // Redrawing would wipe what the user is typing, so leave open forms alone.
  if (step === 'online' && editing && root.querySelector('.editor')) return
  if (page === 'assistant' && dirty && root.querySelector('.editor-form')) return
  const typing = document.activeElement?.matches('[data-keep] :is(input, textarea)')
  if (typing && step === drawnStep && !(snap.telegram.step === 'password' && snap.telegram.wrong)) return
  drawnStep = step
  const top = root.querySelector('main')?.scrollTop ?? 0
  root.replaceChildren(step === 'online' ? shell() : signIn())
  const main = root.querySelector('main')
  if (main) main.scrollTop = top
}

// ---- sign in ----

function signIn(): HTMLElement {
  const t = snap.telegram
  const error = 'error' in t && t.error ? h('p', { className: 'error', role: 'alert' }, t.error) : null
  const cancel = h('button', { onclick: () => call('cancelSignIn') }, 'Cancel')
  let body: Child[]

  if (t.step === 'keys') {
    const id = h('input', { inputMode: 'numeric', autocomplete: 'off', placeholder: '12345678' }) as HTMLInputElement
    const hash = h('input', { autocomplete: 'off', spellcheck: false, placeholder: '32 letters and digits' }) as HTMLInputElement
    body = [
      h('h1', {}, 'First, your Telegram app keys'),
      h('p', {}, 'Telegram gives every app its own pair of keys. You do this once.'),
      h('ol', {},
        h('li', {}, 'Open ', h('button', { className: 'link', type: 'button', onclick: () => call('openKeysPage') }, 'my.telegram.org'), ' and sign in with your phone number.'),
        h('li', {}, 'Create an app. Any name works, and the platform can be Desktop.'),
        h('li', {}, 'Copy the two values here.')),
      h('form', { 'data-keep': true, onsubmit: (e: Event) => { e.preventDefault(); (document.activeElement as HTMLElement)?.blur(); void call('setKeys', id.value.trim(), hash.value).then((ok) => ok && call('signIn')) } },
        h('label', {}, 'API ID', id),
        h('label', {}, 'API hash', hash),
        error,
        h('button', { className: 'primary' }, 'Continue')),
    ]
  } else if (t.step === 'password') {
    const pw = h('input', { type: 'password', autocomplete: 'off', autofocus: true }) as HTMLInputElement
    body = [
      h('h1', {}, 'Enter your Telegram password'),
      h('p', {}, 'Your account has two-step verification. Chatex passes the password to Telegram and does not keep it.'),
      h('form', { 'data-keep': true, onsubmit: (e: Event) => { e.preventDefault(); void call('password', pw.value); pw.value = '' } },
        h('label', {}, 'Password', pw),
        t.wrong && h('p', { className: 'error', role: 'alert' }, 'That password is not right. Try again.'),
        h('button', { className: 'primary' }, 'Sign in')),
    ]
    queueMicrotask(() => pw.focus())
  } else if (t.step === 'qr') {
    const canvas = h('canvas', { className: 'qr', role: 'img', 'aria-label': 'Sign-in QR code' }) as HTMLCanvasElement
    void QRCode.toCanvas(canvas, t.url, { width: 264, margin: 2, color: { dark: '#10241f', light: '#ffffff' } })
    body = [
      h('h1', {}, 'Scan with your phone'),
      canvas,
      h('ol', {},
        h('li', {}, 'Open Telegram on your phone.'),
        h('li', {}, 'Go to Settings, then Devices, then Link Desktop Device.'),
        h('li', {}, 'Point the camera at this code.')),
      cancel,
    ]
  } else if (t.step === 'connecting') {
    body = [h('h1', {}, 'Connecting to Telegram…'), cancel]
  } else {
    body = [
      h('h1', {}, 'Your chats, answered while you’re busy'),
      h('p', {}, 'Sign in with your own Telegram account. Scan a code, and that’s it.'),
      error,
      h('button', { className: 'primary', onclick: () => call('signIn') }, 'Show QR code'),
      !snap.builtInKeys && h('button', { className: 'link', onclick: () => call('clearKeys') }, 'Change app keys'),
    ]
  }

  return h('div', { className: 'welcome' },
    h('div', { className: 'drag' }),
    h('section', {}, body),
    h('footer', {}, snap.encrypted
      ? 'Your login is encrypted with your system keychain and stays on this computer.'
      : 'This system has no keychain, so your login is saved in a private file without encryption.'))
}

// ---- main window ----

function shell(): HTMLElement {
  const { state } = snap
  const forYou = state.waiting.filter((w) => w.kind === 'for_you').length
  const tab = (id: Page, label: string, badge = 0) =>
    h('button', { className: 'tab', 'aria-current': page === id ? 'page' : undefined, onclick: () => { page = id; editing = null; dirty = false; draw(); if (id === 'claude' || id === 'assistant') void call('checkClaude') } },
      label, badge > 0 && h('span', { className: 'badge' }, String(badge)))
  const account = snap.telegram.step === 'online' ? snap.telegram.account : null

  return h('div', { className: 'shell' },
    h('nav', {},
      h('div', { className: 'drag' }),
      tab('activity', 'Activity', forYou),
      tab('assistant', 'Assistant'),
      tab('rules', 'Auto-replies'),
      tab('claude', 'Claude'),
      h('div', { className: 'account' },
        h('strong', {}, account?.name),
        h('span', {}, account?.username ? `@${account.username}` : 'Telegram'),
        h('button', { className: 'link', onclick: () => confirmButton('Sign out of Telegram? Auto-replies will stop.', 'Sign out', () => call('signOut')) }, 'Sign out'))),
    h('main', {}, page === 'activity' ? activityPage() : page === 'assistant' ? assistantPage() : page === 'rules' ? rulesPage() : claudePage()))
}

function confirmButton(question: string, yes: string, action: () => void) {
  const dialog = h('dialog', {},
    h('p', {}, question),
    h('div', { className: 'row end' },
      h('button', { onclick: () => dialog.close() }, 'Cancel'),
      h('button', { className: 'danger', onclick: () => { dialog.close(); action() } }, yes))) as HTMLDialogElement
  dialog.addEventListener('close', () => dialog.remove())
  document.body.append(dialog)
  dialog.showModal()
}

// ---- activity ----

function activityPage(): Child[] {
  const { waiting, activity, rules } = snap.state
  const forYou = waiting.filter((w) => w.kind === 'for_you')
  const forClaude = waiting.filter((w) => w.kind === 'for_claude' && (!w.unclear || snap.auto.stuck.includes(w.id)))
  const out: Child[] = []

  if (forYou.length) out.push(h('h2', {}, 'Needs your OK'), ...forYou.map(draftCard))
  if (forClaude.length) {
    out.push(h('h2', {}, 'Waiting for Claude'), ...forClaude.map((w) =>
      h('article', { className: 'card' },
        h('header', {}, h('strong', {}, w.chatTitle), h('time', {}, clock(w.at))),
        h('p', { className: 'bubble in' }, w.incoming?.text),
        snap.auto.active === w.id && h('p', { className: 'meta' }, 'Claude is writing…'),
        h('div', { className: 'row' },
          snap.auto.stuck.includes(w.id) && h('button', { onclick: () => call('retryClaude', w.id) }, 'Let Claude try again'),
          h('button', { onclick: () => call('dismiss', w.id) }, 'I’ll answer myself')))))
  }

  let day = ''
  for (const a of [...activity].reverse()) {
    const d = dayName(a.at)
    if (d !== day) out.push(h('h2', {}, (day = d)))
    out.push(entry(a))
  }
  if (!activity.length) {
    out.push(h('div', { className: 'empty' },
      h('h1', {}, 'Nothing has happened yet'),
      h('p', {}, 'Replies, updates from Claude and rule changes will show up here.'),
      !rules.length && h('button', { className: 'primary', onclick: () => { page = 'rules'; editing = {}; draw() } }, 'Add your first auto-reply')))
  }
  return out
}

function draftCard(w: Waiting): HTMLElement {
  const box = h('textarea', { rows: 2, value: w.draft ?? '', 'aria-label': `Reply to ${w.chatTitle}` }) as HTMLTextAreaElement
  return h('article', { className: 'card needs', 'data-keep': true },
    h('header', {}, h('strong', {}, w.chatTitle), h('time', {}, clock(w.at))),
    w.incoming && h('p', { className: 'bubble in' }, w.incoming.text),
    box,
    h('div', { className: 'row' },
      h('button', { className: 'primary', onclick: (e: Event) => { (e.target as HTMLElement).blur(); void call('approve', w.id, box.value.trim()) } }, 'Send'),
      h('button', { onclick: (e: Event) => { (e.target as HTMLElement).blur(); void call('dismiss', w.id) } }, 'Don’t send')))
}

function entry(a: Activity): HTMLElement {
  if (a.kind === 'update') {
    return h('article', { className: 'entry update' }, h('header', {}, h('strong', {}, 'Update from Claude'), h('time', {}, clock(a.at))), h('p', {}, a.summary))
  }
  return h('article', { className: `entry ${a.kind}` },
    h('header', {}, h('span', {}, a.summary), h('time', {}, clock(a.at))),
    a.incoming && a.kind !== 'queued' && h('p', { className: 'bubble in' }, a.incoming),
    a.outgoing && h('p', { className: 'bubble out' }, a.outgoing))
}

// ---- rules ----

const describeRule = (r: Rule) => {
  const parts = [r.people.length ? r.people.map((p) => p.name).join(', ') : 'Everyone']
  if (r.groups) parts.push(r.people.length ? 'also when they mention me in groups' : 'groups when mentioned')
  if (r.keywords.length) parts.push(`“${r.keywords.join('”, “')}”`)
  parts.push(r.hours ? `${r.hours.from} to ${r.hours.to}` : 'any time')
  return parts.join(' · ')
}

function rulesPage(): Child[] {
  if (editing) return [editor(editing)]
  const { settings } = snap.state
  const rules = snap.state.rules.filter((r) => r.id !== ASSISTANT)
  return [
    h('div', { className: 'row between head' },
      h('h1', {}, 'Auto-replies'),
      h('label', { className: 'inline' }, settings.autoReply ? 'On' : 'Off', toggle('Auto-replies', settings.autoReply, (on) => call('setAutoReply', on)))),
    ...rules.map((r) =>
      h('article', { className: `card rule${r.enabled && settings.autoReply ? '' : ' off'}` },
        h('header', {},
          h('button', { className: 'name', onclick: () => { editing = structuredClone(r); draw() } }, r.name),
          toggle(`Rule ${r.name}`, r.enabled, (enabled) => call('saveRule', { id: r.id, enabled }))),
        h('p', { className: 'meta' }, describeRule(r)),
        r.action.type === 'text'
          ? h('p', { className: 'bubble out' }, r.action.text)
          : h('p', { className: 'bubble out claude' }, h('strong', {}, 'Claude answers'), r.action.instructions && `: ${r.action.instructions}`),
        r.enabled && r.action.type === 'claude' && !settings.autoClaude && h('p', { className: 'note' },
          'Background answers are off, so messages wait until you ask Claude. ',
          h('button', { className: 'link', onclick: () => { page = 'claude'; draw(); void call('checkClaude') } }, 'Turn them on')),
        r.enabled && snap.quiet[r.id] && h('p', { className: 'meta' },
          `No reply to the last message in ${snap.quiet[r.id].chatTitle} (${clock(snap.quiet[r.id].at)}), because ${snap.quiet[r.id].reason}.`))),
    !rules.length && h('p', { className: 'meta' }, 'No rules yet. A rule can cover everyone or only certain people.'),
    h('button', { className: 'primary', onclick: () => { editing = {}; draw() } }, 'Add auto-reply'),
  ]
}

type Picked = { id: string; name: string }

/** Chosen chats as chips, with a search box that adds more. */
function chatPicker(initial: Picked[], opts: { kinds?: ChatKind[]; empty: string; onPick?: (c: Chat) => void; onChange?: (p: Picked[]) => void }) {
  let chosen = [...initial]
  let run = 0
  let timer = 0
  const chips = h('div', { className: 'chips' })
  const results = h('div', { className: 'results' })
  const search = h('input', { type: 'search', placeholder: 'Search your chats', 'aria-label': 'Search your chats', oninput: () => find(300), onfocus: () => find(0) }) as HTMLInputElement

  const drawChips = () =>
    chips.replaceChildren(
      ...chosen.map((p) =>
        h('button', { type: 'button', className: 'chip', 'aria-label': `Remove ${p.name}`, onclick: () => { chosen = chosen.filter((x) => x.id !== p.id); update() } }, p.name, ' ×')),
      ...(chosen.length ? [] : [h('span', { className: 'meta' }, opts.empty)]))
  const update = () => { drawChips(); search.focus(); opts.onChange?.(chosen) }

  function find(wait: number) {
    clearTimeout(timer)
    const mine = ++run
    timer = window.setTimeout(async () => {
      const found = (await call<Chat[]>('listChats', search.value.trim())) ?? []
      if (mine !== run) return
      const usable = found.filter((c) => (!opts.kinds || opts.kinds.includes(c.kind)) && !chosen.some((p) => p.id === c.id))
      results.replaceChildren(...usable.map((c) =>
        h('button', { type: 'button', onclick: () => {
          chosen.push({ id: c.id, name: c.title })
          opts.onPick?.(c)
          search.value = ''
          results.replaceChildren()
          update()
        } }, c.title, c.kind !== 'person' && h('span', { className: 'meta' }, ` ${c.kind}`))),
        ...(usable.length ? [] : [h('span', { className: 'meta' }, 'No more chats found')]))
    }, wait)
  }
  drawChips()
  return { el: h('div', { className: 'picker' }, chips, search, results), chosen: () => chosen }
}

function editor(r: Partial<Rule>): HTMLElement {
  const val = (el: HTMLElement) => (el as HTMLInputElement).value.trim()
  const checked = (el: HTMLElement) => (el as HTMLInputElement).checked

  const name = h('input', { value: r.name ?? '', placeholder: 'Asleep', maxLength: 80, required: true })

  // Who
  const picker = chatPicker(r.people ?? [], {
    kinds: ['person', 'group'],
    empty: 'Everyone. Search to limit it to certain people.',
  })
  const groups = h('input', { type: 'checkbox', checked: r.groups ?? false })


  // When
  const keywords = h('input', { value: (r.keywords ?? []).join(', '), placeholder: 'Any message' })
  const limited = h('input', { type: 'checkbox', checked: Boolean(r.hours), onchange: () => (hours.hidden = !checked(limited)) })
  const from = h('input', { type: 'time', value: r.hours?.from ?? '23:00', 'aria-label': 'From' })
  const to = h('input', { type: 'time', value: r.hours?.to ?? '07:30', 'aria-label': 'To' })
  const hours = h('div', { className: 'row', hidden: !r.hours }, from, 'to', to)

  // What
  const isClaude = r.action?.type === 'claude'
  const asText = h('input', { type: 'radio', name: 'type', checked: !isClaude, onchange: () => sync() })
  const asClaude = h('input', { type: 'radio', name: 'type', checked: isClaude, onchange: () => sync() })
  const reply = h('textarea', { rows: 3, value: r.action?.type === 'text' ? r.action.text : '', placeholder: 'Hi {first_name}, I’ll write back in the morning.' })
  const instructions = h('textarea', { rows: 3, value: r.action?.type === 'claude' ? r.action.instructions : '', placeholder: 'Warm and short. Never promise a time I have not confirmed.' })
  const replyField = h('label', {}, 'Message', reply, h('small', {}, '{first_name} and {name} are filled in for you.'))
  const claudeField = h('label', {}, 'How should Claude answer?', instructions, h('small', {}, snap.state.settings.autoClaude ? 'Chatex asks Claude in the background.' : 'The message waits until you ask Claude to answer it. To have Chatex do that by itself, turn on background answers in the Claude tab.'))

  const delay = h('input', { type: 'number', min: 0, max: 3600, value: String(r.delaySeconds ?? 20) })
  const cooldown = h('input', { type: 'number', min: 0, max: 10080, value: String(r.cooldownMinutes ?? (isClaude ? 0 : 60)) })
  let cooldownTouched = r.cooldownMinutes !== undefined
  cooldown.addEventListener('input', () => (cooldownTouched = true))
  function sync() {
    replyField.hidden = checked(asClaude)
    claudeField.hidden = !checked(asClaude)
    if (!cooldownTouched) (cooldown as HTMLInputElement).value = checked(asClaude) ? '0' : '60'
  }
  sync()

  const close = () => { editing = null; ($('.editor') as HTMLElement | null)?.remove(); void refresh() }
  const save = async (e: Event) => {
    e.preventDefault()
    const rule: Partial<RuleInput> = {
      id: r.id,
      name: val(name),
      enabled: r.enabled ?? true,
      people: picker.chosen(),
      groups: checked(groups),
      ownMessages: false, // these two belong to the Assistant tab
      context: false,
      keywords: val(keywords).split(',').map((k) => k.trim()).filter(Boolean),
      hours: checked(limited) ? { from: val(from), to: val(to) } : null,
      delaySeconds: Number(val(delay)),
      cooldownMinutes: Number(val(cooldown)),
      action: checked(asClaude) ? { type: 'claude', instructions: val(instructions) } : { type: 'text', text: val(reply) },
    }
    if (!checked(asClaude) && !val(reply)) return toast('Write the message to send.')
    if (await call('saveRule', rule)) close()
  }

  return h('form', { className: 'editor', onsubmit: save },
    h('h1', {}, r.id ? 'Edit auto-reply' : 'New auto-reply'),
    h('label', {}, 'Name', name),
    h('fieldset', {}, h('legend', {}, 'Who'), picker.el,
      h('small', {}, 'In a group, Chatex answers only when someone mentions you, replies to you or calls Claude by name.'),
      h('label', { className: 'inline' }, groups, 'Also in all other groups, when someone mentions me')),
    h('fieldset', {}, h('legend', {}, 'When'),
      h('label', {}, 'Only if the message has any of these words', keywords, h('small', {}, 'Separate words with commas.')),
      h('label', { className: 'inline' }, limited, 'Only at certain hours'), hours),
    h('fieldset', {}, h('legend', {}, 'Reply'),
      h('div', { className: 'row' },
        h('label', { className: 'inline' }, asText, 'Send this message'),
        h('label', { className: 'inline' }, asClaude, 'Let Claude answer')),
      replyField, claudeField,
      h('div', { className: 'row numbers' },
        h('label', {}, 'Wait first, seconds', delay),
        h('label', {}, 'At most once per chat every, minutes', cooldown)),
      h('small', {}, 'If you answer while Chatex waits, nothing is sent.')),
    h('div', { className: 'row' },
      h('button', { className: 'primary' }, 'Save'),
      h('button', { type: 'button', onclick: close }, 'Cancel'),
      r.id && h('button', { type: 'button', className: 'danger right', onclick: () => confirmButton(`Delete “${r.name}”?`, 'Delete', async () => { if (await call('deleteRule', r.id)) close() }) }, 'Delete')))
}

// ---- Claude ----

function autoCard(): HTMLElement {
  const { settings } = snap.state
  const { status } = snap.auto
  const text = status ? claudeProblem(status) || 'Claude Code is ready.' : 'Checking for Claude Code…'
  const path = h('input', { value: settings.claudePath, spellcheck: false, placeholder: status?.path ?? '/path/to/claude' }) as HTMLInputElement
  return h('article', { className: 'card' },
    h('label', { className: 'setting' },
      h('span', {}, h('strong', {}, 'Answer in the background'),
        h('small', {}, 'Chatex runs Claude Code for each message a rule hands to Claude. Claude sees only that chat and has no tools, except the web for the assistant if you allow it. This uses your Claude plan. At most 30 answers an hour.')),
      toggle('Answer in the background', settings.autoClaude, (on) => call('setAutoClaude', on))),
    settings.autoClaude && !settings.autoReply && h('p', { className: 'error' }, 'Auto-replies are off, so only the assistant answers.'),
    h('p', { className: `seen${status?.state === 'ready' ? ' yes' : ''}` }, text),
    h('form', { className: 'row path', 'data-keep': true, onsubmit: (e: Event) => { e.preventDefault(); path.blur(); void call('setClaudePath', path.value) } },
      h('label', {}, 'Location of Claude Code', path),
      h('button', {}, 'Check again')))
}

const claudeProblem = (status: ClaudeStatus | null) =>
  status && {
    ready: '',
    missing: 'Claude Code was not found. Install it, or enter where it is.',
    signed_out: 'Claude Code is not signed in. Run “claude auth login” in a terminal, then check again.',
    unknown: 'Claude Code was found, but Chatex could not tell if it is signed in.',
  }[status.state]

function assistantPage(): Child[] {
  const { settings, rules } = snap.state
  const rule = rules.find((r) => r.id === ASSISTANT)
  const who = settings.assistantName || 'Claude'
  const quiet = snap.quiet[ASSISTANT]
  const problem = claudeProblem(snap.auto.status)

  const name = h('input', { value: settings.assistantName, maxLength: 40, placeholder: 'АІ Жендос' }) as HTMLInputElement
  const picker = chatPicker(rule?.people ?? [], { empty: 'No chats yet. Pick a group, or Saved Messages to talk in private.', onChange: () => (dirty = true) })
  const character = h('textarea', { rows: 4, value: rule?.action.type === 'claude' ? rule.action.instructions : '', placeholder: 'Friendly, short, a bit ironic. Knows a lot about programming.' }) as HTMLTextAreaElement
  const web = h('input', { type: 'checkbox', checked: settings.assistantWeb }) as HTMLInputElement
  const first = h('input', { type: 'checkbox', checked: settings.assistantFirst }) as HTMLInputElement
  const memory = h('input', { type: 'checkbox', checked: settings.assistantMemory }) as HTMLInputElement
  const voice = h('select', {}, VOICES.map((label, i) => h('option', { value: String(i), selected: i === settings.assistantVoice }, label))) as HTMLSelectElement
  const save = async (e: Event) => {
    e.preventDefault()
    ;(document.activeElement as HTMLElement | null)?.blur()
    const chats = picker.chosen()
    if (await call('saveAssistant', { name: name.value, chats, character: character.value, web: web.checked, memory: memory.checked, first: first.checked, voice: Number(voice.value) })) {
      dirty = false
      void refresh()
      toast(chats.length ? 'Saved. Write something in the chat.' : 'Saved. The assistant is off until you choose a chat.')
    }
  }

  return [
    h('h1', {}, rule ? `Talk with ${who}` : 'Talk with your alter ego'),
    h('p', { className: 'meta' }, 'Write in Telegram from your own account, and your alter ego writes back in the same chat. Everyone there can talk with it, it sees photos and link previews, and it reacts with emoji. It works out from the conversation when someone is talking to it, and it never answers itself.'),
    rule && !settings.autoClaude && h('p', { className: 'note' }, 'Background answers are off, so it stays silent. ',
      h('button', { className: 'link', onclick: () => call('setAutoClaude', true) }, 'Turn them on')),
    rule && settings.approveClaude && h('p', { className: 'note' }, 'Each answer waits for your OK in Activity. ',
      h('button', { className: 'link', onclick: () => call('setApproveClaude', false) }, 'Let Claude send by itself')),
    problem && h('p', { className: 'note' }, problem, ' ', h('button', { className: 'link', onclick: () => { page = 'claude'; draw() } }, 'Open Claude settings')),
    rule && snap.state.mood && h('p', { className: 'meta' }, `Mood right now: ${snap.state.mood.name}.`),
    quiet && h('p', { className: 'meta' }, `Silent after the last message in ${quiet.chatTitle} (${clock(quiet.at)}), because ${quiet.reason}.`),
    h('form', { className: 'editor-form', 'data-keep': true, oninput: () => (dirty = true), onsubmit: save },
      h('label', {}, 'Name', name, h('small', {}, 'Its messages start with this name, because they come from your account. You can turn that off for each chat below.')),
      h('div', { className: 'field' }, h('strong', {}, 'Chats'), picker.el),
      h('label', {}, 'Character', character, h('small', {}, 'Optional. It already picks up your manner from the chat.')),
      h('div', {},
        h('label', { className: 'inline' }, web, 'Can use the web'),
        h('small', {}, 'It searches for current facts, checks the weather and opens web pages you ask about. It has no access to your other chats, MCP servers or your files.')),
      h('div', {},
        h('label', { className: 'inline' }, memory, 'Remembers the chats'),
        h('small', {}, 'It keeps notes about the people, plans and jokes in each chat. The first time it reads up to 3000 past messages. It can look up older ones when someone asks.')),
      h('div', {},
        h('label', { className: 'inline' }, first, 'Can start a conversation'),
        h('small', {}, 'At most once a day in each chat, between 10:00 and 21:00, when the chat has been quiet for a few hours.')),
      snap.speech.step === 'ready' && h('div', { className: 'row path' },
        h('label', {}, 'Voice', voice),
        h('button', { type: 'button', onclick: async (e: Event) => {
          const button = e.target as HTMLButtonElement
          button.disabled = true
          const sound = await call<string>('tryVoice', Number(voice.value))
          button.disabled = false
          if (sound) void new Audio(sound).play()
        } }, 'Listen')),
      h('div', { className: 'row' }, h('button', { className: 'primary' }, 'Save'))),
    writeCard(who),
    ...chatCards(rule?.people ?? [], who),
    voiceCard(),
    ...plans(),
    h('small', {}, 'Claude reads every new message in these chats, which uses your Claude plan. At most 30 answers an hour.'),
  ]
}

const VOICES = [1, 2, 3, 4, 5].map((n) => `Woman ${n}`).concat([1, 2, 3, 4, 5].map((n) => `Man ${n}`))

function voiceCard(): HTMLElement {
  const s = snap.speech
  const card = (text: string, ...buttons: Child[]) =>
    h('article', { className: 'card' }, h('strong', {}, 'Voice messages'), h('p', {}, text), buttons.length > 0 && h('div', { className: 'row' }, buttons))
  const start = (label: string) => h('button', { onclick: () => call('downloadVoices') }, label)
  const cancel = h('button', { onclick: () => call('cancelVoices') }, 'Cancel')
  switch (s.step) {
    case 'ready':
      return card('On. It listens to voice messages and videos, and can answer by voice. The sound never leaves this computer. Claude gets only the words.',
        h('button', { onclick: () => confirmButton('Delete the voices from this computer? It frees about 800 MB.', 'Delete', () => call('removeVoices')) }, 'Turn off'))
    case 'downloading':
      return card(`Downloading, ${s.percent}%…`, cancel)
    case 'unpacking':
      return card('Unpacking…', cancel)
    case 'failed':
      return card(s.error, start('Try again'))
    default:
      return card('Lets it listen to voice messages and videos, and answer by voice. This works on your computer, for free. It needs one download of about 620 MB.', start('Turn on'))
  }
}

/** Changes to the notes that are not saved yet, and which notes are open. They survive a redraw. */
const drafts = new Map<string, string>()
const opened = new Set<string>()

/** What is being typed in "Write to someone". It survives a redraw too. */
const letter: { chat: Picked[]; about: string; named: boolean } = { chat: [], about: '', named: true }

/** Saving the form above would undo what these cards change, and the other way round. */
const formSaved = () => {
  if (dirty) toast('Save your changes in the form above first.')
  return !dirty
}

function writeCard(who: string): HTMLElement {
  const picker = chatPicker(letter.chat, { kinds: ['person', 'group'], empty: 'Nobody chosen yet.', onChange: (p) => {
    letter.chat = p.slice(-1) // one at a time
    if (p.length > 1) { (document.activeElement as HTMLElement | null)?.blur(); draw() }
  } })
  const about = h('textarea', { rows: 3, maxLength: 2000, value: letter.about, placeholder: 'Ask how the move went, and invite her for Saturday.', oninput: () => (letter.about = about.value) }) as HTMLTextAreaElement
  return h('article', { className: 'card', 'data-keep': true },
    h('strong', {}, 'Write to someone'),
    h('p', {}, `${who} writes first and goes on talking with them. What you write to them yourself stays between you two.`),
    picker.el,
    h('label', {}, 'What about', about, h('small', {}, 'Optional.')),
    h('label', { className: 'inline' }, h('input', { type: 'checkbox', checked: letter.named, onchange: (e: Event) => (letter.named = (e.target as HTMLInputElement).checked) }), `Start messages with “${who}:”`),
    h('small', {}, 'Without the name, messages look like you wrote them. It still says that it is an AI when someone sincerely asks.'),
    h('div', { className: 'row' }, h('button', { className: 'primary', onclick: async (e: Event) => {
      const [chat] = letter.chat
      if (!chat) return toast('Choose someone first.')
      if (!formSaved()) return
      const button = e.target as HTMLButtonElement
      button.disabled = true
      const ok = await call('startTalk', chat, { about: letter.about, noName: !letter.named })
      button.disabled = false
      if (!ok) return
      Object.assign(letter, { chat: [], about: '', named: true })
      button.blur()
      toast(snap.state.settings.approveClaude ? 'It writes a draft now. You find it in Activity.' : `It is writing to ${chat.name} now.`)
      void refresh()
    } }, 'Write now')))
}

function chatCards(chats: { id: string; name: string }[], who: string): Child[] {
  if (!chats.length) return []
  const { chatId, done, total, error } = snap.memory
  const remembers = snap.state.settings.assistantMemory
  return [
    h('h2', {}, 'In each chat'),
    remembers && error && h('p', { className: 'note' }, `Reading stopped: ${error}`),
    ...chats.map(({ id, name }) => {
      const notes = snap.state.memories[id]?.notes ?? ''
      const talk = snap.state.talks[id] ?? {}
      const about = h('textarea', { rows: 2, maxLength: 2000, value: talk.about ?? '', placeholder: 'Anything', onchange: () => call('setTalk', id, { about: about.value }) }) as HTMLTextAreaElement
      const text = h('textarea', { rows: 14, value: drafts.get(id) ?? notes, oninput: () => drafts.set(id, text.value) }) as HTMLTextAreaElement
      const state = [talk.noName && 'no name in front', remembers && (chatId === id ? `reading, ${done} of ${total} messages…` : notes ? `${notes.length} characters of notes` : 'no notes yet')].filter(Boolean).join(', ')
      return h('details', { className: 'card', open: opened.has(id), 'data-keep': true, ontoggle: (e: Event) => ((e.target as HTMLDetailsElement).open ? opened.add(id) : opened.delete(id)) },
        h('summary', {}, h('strong', {}, name), ' ', h('small', {}, state)),
        h('label', { className: 'setting' }, h('span', {}, `Start messages with “${who}:”`), toggle(`Start messages with the name in ${name}`, !talk.noName, (on) => { (document.activeElement as HTMLElement | null)?.blur(); void call('setTalk', id, { noName: !on }) })),
        h('label', {}, 'What to talk about', about),
        remembers && h('label', {}, 'What it remembers', text),
        h('div', { className: 'row' },
          remembers && h('button', { onclick: async () => { if (await call('editMemory', id, text.value)) { drafts.delete(id); toast('Saved'); void refresh() } } }, 'Save notes'),
          remembers && h('button', { onclick: () => confirmButton(`Delete everything it noted about ${name}? Messages stay in Telegram.`, 'Delete', () => { drafts.delete(id); return call('forgetMemory', id) }) }, 'Forget'),
          h('button', { onclick: () => formSaved() && call('stopTalk', id) }, 'Stop talking here')))
    }),
  ]
}

const REPEAT: Record<Schedule['repeat'], string> = { once: '', daily: 'every day', weekdays: 'every weekday', weekly: 'every week', monthly: 'every month' }

function plans(): Child[] {
  const { schedules } = snap.state
  if (!schedules.length) return []
  return [
    h('h2', {}, 'Planned'),
    ...[...schedules].sort((a, b) => a.at - b.at).map((s) =>
      h('article', { className: 'card' },
        h('header', {}, h('strong', {}, s.chatTitle),
          h('time', {}, [new Date(s.at).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), REPEAT[s.repeat]].filter(Boolean).join(', '))),
        h('p', {}, s.task),
        h('div', { className: 'row' }, h('button', { onclick: () => call('deleteSchedule', s.id) }, 'Delete')))),
  ]
}

function accessCard(access: Access): HTMLElement {
  const modes: [Access['mode'], string][] = [
    ['all', 'All chats'],
    ['only', 'Only the chats I choose'],
    ['except', 'All chats except the ones I choose'],
  ]
  let { mode, chats } = access
  const save = () => call('setAccess', { mode, chats })
  const slot = h('div', {})
  const drawPicker = () =>
    slot.replaceChildren(...(mode === 'all' ? [] : [chatPicker(chats, {
      empty: mode === 'only' ? 'None chosen yet, so Claude sees no chats.' : 'None chosen yet, so Claude sees every chat.',
      onChange: (p) => { chats = p; void save() },
    }).el]))
  drawPicker()
  return h('article', { className: 'card', 'data-keep': true },
    h('strong', {}, 'Which chats can Claude use?'),
    h('div', { className: 'choices', role: 'radiogroup', 'aria-label': 'Which chats can Claude use?' }, modes.map(([m, label]) =>
      h('label', { className: 'inline' },
        h('input', { type: 'radio', name: 'access', checked: m === mode, onchange: () => {
          // "Only these" and "all except these" mean opposite things, so never carry the list over.
          mode = m
          chats = []
          drawPicker()
          void save()
        } }), label))),
    slot,
    h('small', {}, 'Claude can’t see, search or write to other chats. Your own auto-replies with a fixed message still work there.'))
}

function claudePage(): Child[] {
  const { claudeSeen, state } = snap
  return [
    h('h1', {}, 'Claude'),
    h('p', { className: `seen${claudeSeen ? ' yes' : ''}` }, claudeSeen
      ? `Connected. Last used Chatex at ${clock(claudeSeen)}.`
      : 'Claude has not used Chatex since the app started.'),
    h('article', { className: 'card' },
      h('strong', {}, 'Claude Desktop'),
      h('p', {}, 'Opens the Chatex extension in Claude. Press Install there, and you’re connected.'),
      h('div', { className: 'row' }, h('button', { className: 'primary', onclick: () => call('connectClaude') }, 'Connect to Claude'))),
    h('article', { className: 'card' },
      h('strong', {}, 'Claude Code'),
      h('p', {}, 'Copies one command. Paste it in your terminal.'),
      h('div', { className: 'row' }, h('button', { onclick: async () => { if (await call('copyClaudeCode')) toast('Command copied') } }, 'Copy command'))),
    autoCard(),
    accessCard(state.settings.access),
    h('h2', {}, 'Things to ask'),
    h('ul', { className: 'asks' },
      ['Catch me up on Telegram.', 'Keep watch over Chatex and answer what’s waiting.', 'Look at last week and suggest better auto-replies.', 'If my sister writes tonight, answer for me and tell me.'].map((t) => h('li', { className: 'bubble out' }, t))),
    h('h2', {}, 'Limits'),
    h('label', { className: 'setting' },
      h('span', {}, h('strong', {}, 'Ask me before Claude sends anything'), h('small', {}, 'Claude’s messages wait in Activity. Rules it adds or changes start switched off.')),
      toggle('Ask me before Claude sends anything', state.settings.approveClaude, (on) => call('setApproveClaude', on))),
    snap.canOpenAtLogin && h('label', { className: 'setting' },
      h('span', {}, h('strong', {}, 'Open Chatex when I log in'), h('small', {}, 'Auto-replies only run while Chatex is open. Closing the window keeps it running in the menu bar.')),
      toggle('Open Chatex when I log in', snap.openAtLogin, (on) => call('setOpenAtLogin', on))),
    h('p', { className: 'meta' }, 'Claude can never see the Telegram service chat, where login codes arrive.'),
  ]
}

window.chatex.onChange(() => void refresh())
void refresh()
