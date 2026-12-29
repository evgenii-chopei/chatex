/** Letters that look the same in Cyrillic and Latin, so "АІ" and "AI" are one word. */
const LOOKALIKES: Record<string, string> = { а: 'a', е: 'e', і: 'i', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x' }

const fold = (s: string) => s.normalize('NFC').toLowerCase().replace(/[аеіорсух]/g, (c) => LOOKALIKES[c])

/** Ukrainian case endings, so "Жендосе" and "Жендосу" count too. */
const ENDINGS = ['е', 'у', 'а', 'і', 'ом', 'ові'].map(fold).join('|')

/** Whether the text calls the assistant. "АІ Жендос" also answers to plain "Жендос". */
export function callsName(text: string, name: string): boolean {
  const full = fold(name.trim()).replace(/\s+/g, ' ')
  if (!full) return false
  const short = full.replace(/^(ai|ші)\s+/, '')
  const word = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll(' ', '\\s+')
  const ending = /\p{Script=Cyrillic}/u.test(name) ? `(?:${ENDINGS})?` : ''
  return new RegExp(`(?<![\\p{L}\\p{N}])${word}${ending}(?![\\p{L}\\p{N}])`, 'u').test(fold(text))
}

/** Replies go out from the user's own account, so the name in front says who is talking. */
export function signed(text: string, name: string): string {
  return !name || text.startsWith(`${name}:`) ? text : `${name}: ${text}`
}

/** The text without the signature, or null if it has none. */
export function unsigned(text: string, name: string): string | null {
  return name && text.startsWith(`${name}:`) ? text.slice(name.length + 1).trim() : null
}
