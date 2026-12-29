import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { State } from './types'

/** Turns text into bytes on disk and back. The app passes the system keychain here. */
export interface Codec {
  encode(text: string): Buffer
  decode(data: Buffer): string
}

export const plainCodec: Codec = {
  encode: (t) => Buffer.from(t, 'utf8'),
  decode: (d) => d.toString('utf8'),
}

/** One private file holding one JSON value. Writes are atomic. */
export class SecretFile<T> {
  constructor(
    private path: string,
    private codec: Codec,
  ) {}

  read(): T | null {
    if (!existsSync(this.path)) return null
    try {
      return JSON.parse(this.codec.decode(readFileSync(this.path))) as T
    } catch {
      // Unreadable, e.g. the keychain entry is gone. Keep it aside rather than overwrite it.
      renameSync(this.path, `${this.path}.unreadable`)
      return null
    }
  }

  write(value: T): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, this.codec.encode(JSON.stringify(value)), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.path)
  }
}

export const emptyState = (): State => ({
  settings: { autoReply: true, approveClaude: false, access: { mode: 'all', chats: [] }, assistantName: '', assistantWeb: true, assistantMemory: true, assistantFirst: false, assistantVoice: 6, autoClaude: false, claudePath: '' },
  rules: [],
  waiting: [],
  activity: [],
  schedules: [],
  memories: {},
  talks: {},
  sentIds: [],
  wroteFirst: {},
})

/** Fills in whatever a file from an older version does not have yet. */
export function upgradeState(saved: Partial<State> | null): State {
  const fresh = emptyState()
  return { ...fresh, ...saved, settings: { ...fresh.settings, ...saved?.settings } }
}
