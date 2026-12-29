import { ipcRenderer } from 'electron'
import { oggOpus } from '../core/ogg'
import { RATE } from '../core/speech'

/** Runs in a hidden window, because only the browser part of Electron can read and write sound formats. */
async function decode(data: Uint8Array): Promise<Float32Array> {
  // Decoding also brings the sound to the rate of this context.
  const context = new OfflineAudioContext(1, 1, RATE)
  const sound = await context.decodeAudioData(new Uint8Array(data).buffer)
  const mono = sound.getChannelData(0).slice()
  for (let c = 1; c < sound.numberOfChannels; c++) {
    const other = sound.getChannelData(c)
    for (let i = 0; i < mono.length; i++) mono[i] += other[i]
  }
  if (sound.numberOfChannels > 1) for (let i = 0; i < mono.length; i++) mono[i] /= sound.numberOfChannels
  return mono
}

async function encode({ samples, sampleRate }: { samples: Float32Array; sampleRate: number }) {
  const context = new OfflineAudioContext(1, Math.ceil((samples.length / sampleRate) * 48_000), 48_000)
  const source = context.createBufferSource()
  source.buffer = context.createBuffer(1, samples.length, sampleRate)
  source.buffer.copyToChannel(new Float32Array(samples), 0)
  source.connect(context.destination)
  source.start()
  const sound = (await context.startRendering()).getChannelData(0)

  const packets: Uint8Array[] = []
  let failed: Error | null = null
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const packet = new Uint8Array(chunk.byteLength)
      chunk.copyTo(packet)
      packets.push(packet)
    },
    error: (e) => (failed = e),
  })
  encoder.configure({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 1, bitrate: 32_000 })
  const FRAME = 960
  for (let i = 0; i < sound.length; i += FRAME) {
    const frame = new Float32Array(FRAME) // the last one is padded with silence
    frame.set(sound.subarray(i, i + FRAME))
    const data = new AudioData({ format: 'f32-planar', sampleRate: 48_000, numberOfFrames: FRAME, numberOfChannels: 1, timestamp: (i / 48_000) * 1e6, data: frame })
    encoder.encode(data)
    data.close()
  }
  await encoder.flush()
  encoder.close()
  if (failed) throw failed
  return { data: oggOpus(packets), seconds: Math.max(1, Math.round(sound.length / 48_000)) }
}

ipcRenderer.on('codec', async (_e, id: number, kind: 'decode' | 'encode', input: any) => {
  try {
    ipcRenderer.send('codec', id, await (kind === 'decode' ? decode(input) : encode(input)))
  } catch (e) {
    ipcRenderer.send('codec', id, null, (e as Error).message || 'This sound could not be read')
  }
})
