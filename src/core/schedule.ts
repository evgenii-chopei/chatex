import type { Schedule } from './types'

export const REPEATS = ['once', 'daily', 'weekdays', 'weekly', 'monthly'] as const
export type Repeat = (typeof REPEATS)[number]

const HOUR = 3_600_000

/** The next time after `now`, at the same local hour also when the clocks change. Null when it is over. */
export function nextTime(at: number, repeat: Repeat, now: number): number | null {
  if (repeat === 'once') return at > now ? at : null
  const first = new Date(at)
  for (let i = 1; ; i++) {
    const d = new Date(at)
    if (repeat === 'monthly') {
      d.setDate(1)
      d.setMonth(first.getMonth() + i)
      // The 31st falls on the last day of a shorter month.
      d.setDate(Math.min(first.getDate(), new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()))
    } else d.setDate(first.getDate() + i * (repeat === 'weekly' ? 7 : 1))
    if (d.getTime() <= now) continue
    if (repeat === 'weekdays' && [0, 6].includes(d.getDay())) continue
    return d.getTime()
  }
}

/** After the computer was off: a one-time task still counts for a day, a repeated one for an hour. */
export const stillWorthIt = (s: Schedule, now: number) => now - s.at < (s.repeat === 'once' ? 24 : 1) * HOUR

/** "2027-01-02T09:30" in the user's own time zone. */
export function localTime(text: string): number {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(text)) return NaN
  return new Date(text).getTime()
}
