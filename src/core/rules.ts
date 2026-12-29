import { callsName } from './name'
import type { Message, Rule } from './types'

/** Telegram's own service account. It delivers login codes, so nothing here may touch it. */
export const PROTECTED_CHATS = new Set(['777000'])

/** The rule behind the Assistant tab: chats where the user talks with Claude. */
export const ASSISTANT = 'assistant'

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

export function withinHours(hours: Rule['hours'], now: Date): boolean {
  if (!hours) return true
  const from = minutes(hours.from)
  const to = minutes(hours.to)
  const t = now.getHours() * 60 + now.getMinutes()
  if (from === to) return true
  return from < to ? t >= from && t < to : t >= from || t < to
}

/** Whether the rule is meant for this chat at all. */
function covers(rule: Rule, m: Message): boolean {
  if (PROTECTED_CHATS.has(m.chatId) || PROTECTED_CHATS.has(m.senderId)) return false
  if (m.chatKind !== 'person' && m.chatKind !== 'group') return false
  // In a rule for everyone, answering the user would mean answering in every chat they write in.
  if (m.outgoing) return rule.people.some((p) => p.id === m.chatId)
  if (m.chatKind === 'group' && rule.people.some((p) => p.id === m.chatId)) return true // a group picked by name
  if (m.chatKind === 'group' && !rule.groups) return false
  return !rule.people.length || rule.people.some((p) => p.id === m.senderId || p.id === m.chatId)
}

/** True when only the conversation can tell if the message is meant for the assistant. */
export function isUnclear(rule: Rule, m: Message, name = ''): boolean {
  if (!rule.context || !rule.people.some((p) => p.id === m.chatId)) return false
  return !m.mentioned && !callsName(m.text, name)
}

/** The user writes to someone else in private. In Saved Messages the user is alone, and there the two ids are the same. */
export const isPrivate = (m: Message) => m.chatKind === 'person' && m.senderId !== m.chatId

/** Why a rule stays quiet: a reason to show the user, or null when it applies. */
export function whyQuiet(rule: Rule, m: Message, now: Date, name = ''): string | null {
  if (m.outgoing && !rule.ownMessages) return 'you sent it yourself, and this rule does not answer your own messages'
  if (m.senderIsBot) return 'it came from a bot'
  if (m.chatKind === 'group' && !m.outgoing && !m.mentioned && !callsName(m.text, name) && !isUnclear(rule, m, name)) {
    return `nobody mentioned you or replied to you${name ? `, or called ${name}` : ''}`
  }
  if (rule.keywords.length) {
    const text = m.text.toLowerCase()
    if (!rule.keywords.some((k) => text.includes(k.toLowerCase()))) return 'it has none of the words in this rule'
  }
  return withinHours(rule.hours, now) ? null : 'it came outside the hours of this rule'
}

export function ruleMatches(rule: Rule, m: Message, now: Date, name = ''): boolean {
  return rule.enabled && covers(rule, m) && whyQuiet(rule, m, now, name) === null
}

/** Enabled rules meant for this chat that will not answer the message, with the reason. */
export function quietRules(rules: Rule[], m: Message, now: Date, name = ''): { rule: Rule; reason: string }[] {
  return rules.flatMap((rule) => {
    if (!rule.enabled || !covers(rule, m)) return []
    const reason = whyQuiet(rule, m, now, name)
    return reason ? [{ rule, reason }] : []
  })
}

/** Rules about certain people win over rules for everyone. Otherwise the first one wins. */
export function pickRule(rules: Rule[], m: Message, now: Date, name = ''): Rule | undefined {
  const hits = rules.filter((r) => ruleMatches(r, m, now, name))
  return hits.find((r) => r.id === ASSISTANT) ?? hits.find((r) => r.people.length > 0) ?? hits[0]
}

export function fillTemplate(text: string, m: Message): string {
  const first = m.senderName.split(' ')[0]
  return text.replaceAll('{first_name}', () => first).replaceAll('{name}', () => m.senderName)
}
