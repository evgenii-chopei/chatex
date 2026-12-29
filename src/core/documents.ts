import { unzipSync, strFromU8 } from 'fflate'

/** A file from a chat, in a form Claude can read. */
export type ReadableFile = { name: string; pdf: Uint8Array } | { name: string; text: string }

export const MAX_FILE = 8_000_000
const MAX_TEXT = 30_000
const MAX_UNPACKED = 40_000_000

const TEXT = /\.(txt|md|csv|tsv|json|jsonl|xml|ya?ml|html?|css|js|mjs|ts|tsx|jsx|py|java|kt|swift|c|h|cpp|cs|go|rs|rb|php|sh|sql|log|ini|toml|srt|vtt|tex)$/i
const OFFICE = /\.(docx|pptx|xlsx|odt)$/i

export const canRead = (name: string, mime: string) =>
  mime === 'application/pdf' || /\.pdf$/i.test(name) || TEXT.test(name) || OFFICE.test(name) || /^text\//.test(mime)

const cut = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n[the rest is cut off]` : s)

const plain = (xml: string) =>
  xml
    .replace(/<\/(w:p|a:p|text:p|text:h)>|<(w:br|text:line-break)\b[^>]*>/g, '\n')
    .replace(/<(w:tab|text:tab)\b[^>]*>/g, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&(lt|gt|quot|apos|amp);|&#(x?)([0-9a-f]+);/gi, (all, name, hex, code) => {
      if (name) return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[name.toLowerCase() as 'lt']
      const n = parseInt(code, hex ? 16 : 10)
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all
    })

/** The words of an Office file. Layout, pictures and formulas are left out. */
function office(data: Uint8Array): string {
  let total = 0
  const wanted = /^(word\/document|ppt\/slides\/slide\d+|xl\/sharedStrings|xl\/worksheets\/sheet\d+|content)\.xml$/
  const parts = unzipSync(data, {
    filter: (f) => {
      if (!wanted.test(f.name)) return false
      total += f.originalSize
      if (total > MAX_UNPACKED) throw new Error('The file is too big when unpacked')
      return true
    },
  })
  const names = Object.keys(parts).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  const xml = (name: string) => strFromU8(parts[name])
  const sheets = names.filter((n) => n.startsWith('xl/worksheets/'))
  if (!sheets.length) return names.map((n) => (n.startsWith('ppt/') ? `--- ${n.match(/\d+/)} ---\n` : '') + plain(xml(n)).trim()).join('\n\n')

  const strings = parts['xl/sharedStrings.xml'] ? [...xml('xl/sharedStrings.xml').matchAll(/<si>(.*?)<\/si>/gs)].map((m) => plain(m[1])) : []
  return sheets
    .map((name, i) => {
      const rows = [...xml(name).matchAll(/<row\b[^>]*>(.*?)<\/row>/gs)].map((row) =>
        [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)]
          .map(([, attrs, body = '']) => {
            const value = body.match(/<v>(.*?)<\/v>/s)?.[1] ?? body.match(/<is>(.*?)<\/is>/s)?.[1] ?? ''
            return /\bt="s"/.test(attrs) ? (strings[Number(value)] ?? '') : plain(value)
          })
          .join('\t'),
      )
      return `--- ${i + 1} ---\n${rows.join('\n')}`
    })
    .join('\n\n')
}

/** Null when it is not a kind of file Claude can read. */
export function readDocument(name: string, mime: string, data: Uint8Array): ReadableFile | null {
  if (data.length > MAX_FILE || !canRead(name, mime)) return null
  if (Buffer.from(data.subarray(0, 5)).toString('latin1') === '%PDF-') return { name, pdf: data }
  if (OFFICE.test(name)) return { name, text: cut(office(data)) }
  if (/\.pdf$/i.test(name) || mime === 'application/pdf') return null // broken
  return { name, text: cut(new TextDecoder().decode(data)) }
}
