import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
rmSync('dist', { recursive: true, force: true })
mkdirSync('dist/mcpb/server', { recursive: true })

const common = { bundle: true, minify: false, logLevel: 'warning', sourcemap: false }
const node = { ...common, platform: 'node', format: 'cjs' }

// Chatex keeps the Telegram session in memory and the keychain, so mtcute's SQLite storage is
// never used. Leaving the native module out keeps one build working on every system.
const noSqlite = {
  name: 'no-sqlite',
  setup(b) {
    b.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: 'better-sqlite3', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'module.exports = () => { throw new Error("SQLite storage is not included in Chatex") }',
    }))
  },
}

// mtcute looks its crypto module up in node_modules, which the built app does not have.
const localWasm = {
  name: 'local-wasm',
  setup(b) {
    b.onLoad({ filter: /@mtcute[\\/]node[\\/]utils[\\/]crypto\.js$/ }, ({ path }) => {
      const source = readFileSync(path, 'utf8')
      const lookup = 'require2.resolve(`@mtcute/wasm/${file}`)'
      if (!source.includes(lookup)) throw new Error('mtcute changed how it loads its wasm. Update scripts/build.mjs.')
      return { contents: source.replace(lookup, 'require("node:path").join(__dirname, file)'), loader: 'js' }
    })
  },
}

await Promise.all([
  build({
    ...node,
    entryPoints: { main: 'src/main/main.ts' },
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    external: ['electron'],
    plugins: [noSqlite, localWasm],
    define: {
      // Set both when building to ship an app that opens straight on the QR code.
      __API_ID__: JSON.stringify(process.env.CHATEX_API_ID ?? ''),
      __API_HASH__: JSON.stringify(process.env.CHATEX_API_HASH ?? ''),
      'import.meta.url': '__mtcuteUrl',
    },
    banner: { js: 'const __mtcuteUrl = require("node:url").pathToFileURL(__filename).href;' },
  }),
  build({ ...node, entryPoints: { 'speech-worker': 'src/main/speech-worker.ts' }, outdir: 'dist', outExtension: { '.js': '.cjs' }, external: ['sherpa-onnx-node'] }),
  build({ ...node, entryPoints: { preload: 'src/main/preload.ts', 'codec-preload': 'src/main/codec-preload.ts' }, outdir: 'dist', outExtension: { '.js': '.cjs' }, external: ['electron'] }),
  build({ ...common, platform: 'browser', format: 'iife', entryPoints: { app: 'src/renderer/app.ts' }, outdir: 'dist/renderer' }),
  build({ ...node, entryPoints: { index: 'src/mcp/index.ts' }, outdir: 'dist/mcpb/server' }),
])

cpSync('src/renderer/index.html', 'dist/renderer/index.html')
cpSync('src/renderer/codec.html', 'dist/renderer/codec.html')
cpSync('src/renderer/style.css', 'dist/renderer/style.css')
cpSync('assets', 'dist/assets', { recursive: true })
for (const f of ['mtcute.wasm', 'mtcute-simd.wasm']) cpSync(`node_modules/@mtcute/wasm/${f}`, `dist/${f}`)

const manifest = JSON.parse(readFileSync('mcpb/manifest.json', 'utf8'))
writeFileSync('dist/mcpb/manifest.json', JSON.stringify({ ...manifest, version }, null, 2))
writeFileSync('dist/mcpb/package.json', '{"type":"commonjs"}')
cpSync('assets/icon.png', 'dist/mcpb/icon.png')
execFileSync(process.execPath, ['node_modules/@anthropic-ai/mcpb/dist/cli/cli.js', 'pack', 'dist/mcpb', 'dist/chatex.mcpb'], { stdio: ['ignore', 'ignore', 'inherit'] })
