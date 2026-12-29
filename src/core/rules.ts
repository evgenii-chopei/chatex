import type { Message, Rule } from './types'

/** Telegram's own service account. It delivers login codes, so nothing here may touch it. */
export const PROTECTED_CHATS = new Set(['777000'])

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
  if (m.chatKind === 'group' && rule.people.some((p) => p.id === m.chatId)) return true // a group picked by name
  if (m.chatKind === 'group' && !rule.groups) return false
  return !rule.people.length || rule.people.some((p) => p.id === m.senderId || p.id === m.chatId)
}

/** Why a rule stays quiet: a reason to show the user, or null when it applies. */
export function whyQuiet(rule: Rule, m: Message, now: Date): string | null {
  if (m.outgoing) return 'you sent it yourself'
  if (m.senderIsBot) return 'it came from a bot'
  if (m.chatKind === 'group' && !m.mentioned) return 'nobody mentioned you or replied to you'
  if (rule.keywords.length) {
    const text = m.text.toLowerCase()
    if (!rule.keywords.some((k) => text.includes(k.toLowerCase()))) return 'it has none of the words in this rule'
  }
  return withinHours(rule.hours, now) ? null : 'it came outside the hours of this rule'
}

export function ruleMatches(rule: Rule, m: Message, now: Date): boolean {
  return rule.enabled && covers(rule, m) && whyQuiet(rule, m, now) === null
}

/** Enabled rules meant for this chat that will not answer the message, with the reason. */
export function quietRules(rules: Rule[], m: Message, now: Date): { rule: Rule; reason: string }[] {
  return rules.flatMap((rule) => {
    // The user's own messages only matter for chats picked by name, where they may be testing.
    if (!rule.enabled || !covers(rule, m) || (m.outgoing && !rule.people.some((p) => p.id === m.chatId))) return []
    const reason = whyQuiet(rule, m, now)
    return reason ? [{ rule, reason }] : []
  })
}

/** Rules about certain people win over rules for everyone. Otherwise the first one wins. */
export function pickRule(rules: Rule[], m: Message, now: Date): Rule | undefined {
  const hits = rules.filter((r) => ruleMatches(r, m, now))
  return hits.find((r) => r.people.length > 0) ?? hits[0]
}

export function fillTemplate(text: string, m: Message): string {
  const first = m.senderName.split(' ')[0]
  return text.replaceAll('{first_name}', () => first).replaceAll('{name}', () => m.senderName)
}
