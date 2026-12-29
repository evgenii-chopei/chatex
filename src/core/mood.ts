/** The assistant's moods: what they feel like, and how often a message may get an emoji. */
export const MOODS = {
  playful: { react: 0.3, text: 'Playful. You feel like joking and joining in.' },
  warm: { react: 0.25, text: 'Warm. You like these people today and it shows. Little teasing.' },
  curious: { react: 0.2, text: 'Curious. You want to know more, ask back, and pick up odd details.' },
  calm: { react: 0.12, text: 'Calm. You say what is needed, dry and short, and mostly just read along.' },
  lazy: { react: 0.06, text: 'Lazy. A few words are plenty, and most things are not worth typing for.' },
  grumpy: { react: 0.1, text: 'Grumpy. Dry and short, easily bored. Grumble about things, do not take it out on people.' },
  hurt: { react: 0.05, text: 'A bit hurt by what was said. You are quieter and more honest than usual. A kind word brings you back.' },
} as const
export type MoodName = keyof typeof MOODS
export const MOOD_NAMES = Object.keys(MOODS) as MoodName[]

export interface Mood {
  name: MoodName
  until: number
}

const HOUR = 3_600_000
/** Moods that come by themselves. Being hurt needs a reason. */
const BY_ITSELF: MoodName[] = ['playful', 'playful', 'warm', 'warm', 'curious', 'calm', 'calm', 'lazy', 'grumpy']

/** The mood lasts one to four hours. Then another one comes, a sleepy one at night. */
export function nextMood(before: Mood | undefined, now: Date, random: () => number): Mood {
  if (before && MOODS[before.name] && before.until > now.getTime()) return before
  const choices: MoodName[] = now.getHours() < 7 ? ['lazy', 'calm'] : BY_ITSELF.filter((m) => m !== before?.name)
  return { name: choices[Math.floor(random() * choices.length)] ?? 'calm', until: now.getTime() + HOUR * (1 + 3 * random()) }
}

/** What people say can change the mood, for a while. */
export const changedMood = (name: MoodName, now: Date): Mood => ({ name, until: now.getTime() + 1.5 * HOUR })
