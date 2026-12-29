import { RATE, pieces } from '../core/speech'

/**
 * Runs in its own process, because the models take a gigabyte of memory and work without a pause.
 * The process ends when nobody has spoken for a while.
 */
const sherpa = require('sherpa-onnx-node')
const [, , stt, tts] = process.argv
const provider = 'cpu'

let recognizer: any
let voice: any

function hear(sound: Float32Array): string {
  recognizer ??= new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: `${stt}/encoder.int8.onnx`, decoder: `${stt}/decoder.int8.onnx`, joiner: `${stt}/joiner.int8.onnx` },
      tokens: `${stt}/tokens.txt`,
      modelType: 'nemo_transducer',
      numThreads: 4,
      provider,
    },
  })
  return pieces(sound)
    .map((samples) => {
      const stream = recognizer.createStream()
      stream.acceptWaveform({ samples, sampleRate: RATE })
      recognizer.decode(stream)
      return recognizer.getResult(stream).text.trim()
    })
    .filter(Boolean)
    .join(' ')
}

function say(text: string, lang: string, sid: number) {
  voice ??= new sherpa.OfflineTts({
    model: {
      supertonic: {
        durationPredictor: `${tts}/duration_predictor.int8.onnx`,
        textEncoder: `${tts}/text_encoder.int8.onnx`,
        vectorEstimator: `${tts}/vector_estimator.int8.onnx`,
        vocoder: `${tts}/vocoder.int8.onnx`,
        ttsJson: `${tts}/tts.json`,
        unicodeIndexer: `${tts}/unicode_indexer.bin`,
        voiceStyle: `${tts}/voice.bin`,
      },
      numThreads: 4,
      provider,
    },
  })
  const generationConfig = new sherpa.GenerationConfig({ sid, numSteps: 8, speed: 1.05, extra: { lang } })
  const { samples, sampleRate } = voice.generate({ text, generationConfig, enableExternalBuffer: false })
  return { samples, sampleRate }
}

process.parentPort.on('message', ({ data: job }) => {
  try {
    const result = job.kind === 'hear' ? hear(job.sound) : say(job.text, job.language, job.voice)
    process.parentPort.postMessage({ id: job.id, result })
  } catch (e) {
    process.parentPort.postMessage({ id: job.id, error: (e as Error).message })
  }
})
