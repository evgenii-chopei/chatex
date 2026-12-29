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

export function ruleMatches(rule: Rule, m: Message, now: Date): boolean {
  if (!rule.enabled || m.outgoing || m.senderIsBot) return false
  if (PROTECTED_CHATS.has(m.chatId) || PROTECTED_CHATS.has(m.senderId)) return false
  if (m.chatKind === 'group') {
    if (!rule.groups || !m.mentioned) return false
  } else if (m.chatKind !== 'person') {
    return false
  }
  if (rule.people.length && !rule.people.some((p) => p.id === m.senderId || p.id === m.chatId)) return false
  if (rule.keywords.length) {
    const text = m.text.toLowerCase()
    if (!rule.keywords.some((k) => text.includes(k.toLowerCase()))) return false
  }
  return withinHours(rule.hours, now)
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
