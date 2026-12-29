/** Listening and speaking. The app does both on this computer. */
export interface Speech {
  /** False until the voices are downloaded. */
  readonly ready: boolean
  /** The words in a sound or video file. Empty when nobody speaks. */
  hear(data: Uint8Array, signal?: AbortSignal): Promise<string>
  /** An Ogg file with Opus sound, as Telegram wants its voice messages. */
  say(text: string, language: string, voice: number): Promise<{ data: Uint8Array; seconds: number }>
}

export const RATE = 16_000
const PIECE = 28 * RATE

/** Cuts a long recording at its quietest moments, because the model handles only short pieces well. */
export function pieces(sound: Float32Array): Float32Array[] {
  const out: Float32Array[] = []
  let from = 0
  while (sound.length - from > PIECE) {
    let best = from + PIECE
    let least = Infinity
    const STEP = RATE / 10
    for (let at = from + PIECE - 6 * RATE; at + STEP <= from + PIECE; at += STEP) {
      let energy = 0
      for (let i = at; i < at + STEP; i++) energy += sound[i] ** 2
      if (energy < least) {
        least = energy
        best = at + STEP / 2
      }
    }
    out.push(sound.subarray(from, best))
    from = best
  }
  out.push(sound.subarray(from))
  return out
}

/** What can be said aloud. */
export const spoken = (text: string) =>
  text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\p{Extended_Pictographic}|[\u200d\ufe0f*_`#]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
