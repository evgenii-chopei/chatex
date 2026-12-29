import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { BrowserWindow, ipcMain, net, utilityProcess, type UtilityProcess } from 'electron'
import type { Speech } from '../core/speech'

const RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download'
/** NVIDIA Parakeet v3 listens in 25 languages and Supertonic 3 speaks 31. Both know Ukrainian. */
const MODELS = {
  stt: {
    folder: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    path: 'asr-models',
    size: 488_140_948,
    sha256: '45894326b0394a80b928be7f80dad937e94275acd0ebbd8de356c95f4d539f9d',
  },
  tts: {
    folder: 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11',
    path: 'tts-models',
    size: 128_774_318,
    sha256: '82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427',
  },
}
const TOTAL = MODELS.stt.size + MODELS.tts.size
/** After this long the models leave the memory. */
const IDLE_MS = 10 * 60_000
const JOB_MS = 120_000

export type SpeechStatus = { step: 'off' | 'ready' | 'unpacking' } | { step: 'downloading'; percent: number } | { step: 'failed'; error: string }

export class LocalSpeech implements Speech {
  status: SpeechStatus
  private worker: UtilityProcess | null = null
  private codec: Promise<BrowserWindow> | null = null
  private jobs = new Map<number, { resolve(v: any): void; reject(e: Error): void }>()
  private nextId = 1
  private idle: NodeJS.Timeout | null = null
  private abort: AbortController | null = null

  constructor(
    private folder: string,
    private changed: () => void,
  ) {
    this.status = { step: Object.values(MODELS).every((m) => existsSync(join(folder, m.folder))) ? 'ready' : 'off' }
    ipcMain.on('codec', (_e, id, result, error) => this.done(id, result, error))
  }

  get ready() {
    return this.status.step === 'ready'
  }

  private set(status: SpeechStatus) {
    this.status = status
    this.changed()
  }

  // ---- the models ----

  async download() {
    if (this.abort || this.ready) return
    const abort = new AbortController()
    this.abort = abort
    try {
      this.set({ step: 'downloading', percent: 0 })
      await mkdir(this.folder, { recursive: true })
      let loaded = 0
      for (const m of Object.values(MODELS)) {
        if (existsSync(join(this.folder, m.folder))) {
          loaded += m.size
          continue
        }
        await this.fetch(m, abort.signal, (bytes) => {
          loaded += bytes
          const percent = Math.floor((loaded / TOTAL) * 100)
          if (this.status.step !== 'downloading' || this.status.percent !== percent) this.set({ step: 'downloading', percent })
        })
      }
      this.set({ step: 'ready' })
    } catch (e) {
      if (abort.signal.aborted) this.set({ step: 'off' })
      else this.set({ step: 'failed', error: (e as Error).message })
    } finally {
      this.abort = null
    }
  }

  private async fetch(m: (typeof MODELS)['stt'], signal: AbortSignal, progress: (bytes: number) => void) {
    const file = join(this.folder, `${m.folder}.tar.bz2`)
    const temp = join(this.folder, `${m.folder}.new`)
    try {
      const res = await net.fetch(`${RELEASES}/${m.path}/${m.folder}.tar.bz2`, { signal })
      if (!res.ok || !res.body) throw new Error(`The download failed (${res.status}). Try again later.`)
      const hash = createHash('sha256')
      const watch = new Transform({
        transform(chunk, _enc, done) {
          hash.update(chunk)
          progress(chunk.length)
          done(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(res.body as any), watch, createWriteStream(file), { signal })
      if (hash.digest('hex') !== m.sha256) throw new Error('The downloaded file is damaged. Try again.')
      this.set({ step: 'unpacking' })
      await rm(temp, { recursive: true, force: true })
      await mkdir(temp)
      // tar comes with macOS, Windows and Linux.
      await promisify(execFile)('tar', ['-xjf', file, '-C', temp], { signal })
      // The final name appears only once everything is there.
      await rename(join(temp, m.folder), join(this.folder, m.folder))
    } finally {
      await rm(file, { force: true })
      await rm(temp, { recursive: true, force: true })
    }
  }

  cancel() {
    this.abort?.abort()
  }

  async remove() {
    this.cancel()
    this.stop()
    for (const m of Object.values(MODELS)) await rm(join(this.folder, m.folder), { recursive: true, force: true })
    this.set({ step: 'off' })
  }

  // ---- work ----

  async hear(data: Uint8Array, signal?: AbortSignal) {
    const sound = await this.convert('decode', data)
    if (signal?.aborted) throw new Error('Stopped')
    return (await this.run({ kind: 'hear', sound })) as string
  }

  async say(text: string, language: string, voice: number) {
    return this.convert('encode', await this.run({ kind: 'say', text, language, voice }))
  }

  private job(start: (id: number) => void): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A stuck model can only be stopped from outside.
        this.stop()
        this.done(id, null, 'It took too long')
      }, JOB_MS)
      const end = <T>(f: (v: T) => void) => (v: T) => {
        clearTimeout(timer)
        f(v)
      }
      this.jobs.set(id, { resolve: end(resolve), reject: end(reject) })
      start(id)
    })
  }

  private done(id: number, result: unknown, error?: string) {
    const job = this.jobs.get(id)
    this.jobs.delete(id)
    if (error) job?.reject(new Error(error))
    else job?.resolve(result)
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => this.jobs.size || this.stop(), IDLE_MS)
  }

  private run(message: object) {
    if (!this.ready) return Promise.reject(new Error('The voices are not downloaded'))
    if (!this.worker) {
      const worker = utilityProcess.fork(join(__dirname, 'speech-worker.cjs'), [join(this.folder, MODELS.stt.folder), join(this.folder, MODELS.tts.folder)], { serviceName: 'Chatex speech', stdio: 'ignore' })
      worker.on('message', (m) => this.done(m.id, m.result, m.error))
      worker.on('exit', () => {
        if (this.worker !== worker) return
        this.worker = null
        for (const id of [...this.jobs.keys()]) this.done(id, null, 'The speech program stopped')
      })
      this.worker = worker
    }
    return this.job((id) => this.worker!.postMessage({ id, ...message }))
  }

  private async convert(kind: 'decode' | 'encode', input: unknown) {
    this.codec ??= (async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: { preload: join(__dirname, 'codec-preload.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false },
      })
      w.on('closed', () => (this.codec = null))
      await w.loadFile(join(__dirname, 'renderer/codec.html'))
      return w
    })()
    const w = await this.codec
    return this.job((id) => w.webContents.send('codec', id, kind, input))
  }

  stop() {
    this.worker?.kill()
    this.worker = null
    void this.codec?.then((w) => w.isDestroyed() || w.destroy())
    this.codec = null
    for (const id of [...this.jobs.keys()]) {
      const job = this.jobs.get(id)
      this.jobs.delete(id)
      job?.reject(new Error('Stopped'))
    }
  }
}
