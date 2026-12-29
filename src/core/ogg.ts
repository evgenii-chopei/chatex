/** CRC-32 as Ogg uses it: polynomial 04c11db7, no reflection. */
const CRC = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24
  for (let b = 0; b < 8; b++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1
  return r >>> 0
})

function page(packets: Uint8Array[], granule: number, sequence: number, flags: number): Uint8Array {
  const lacing = packets.flatMap((p) => [...Array<number>(Math.floor(p.length / 255)).fill(255), p.length % 255])
  const out = new Uint8Array(27 + lacing.length + packets.reduce((n, p) => n + p.length, 0))
  const view = new DataView(out.buffer)
  out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]) // "OggS"
  view.setBigUint64(6, BigInt(granule), true)
  view.setUint32(14, 1, true) // stream number
  view.setUint32(18, sequence, true)
  out[26] = lacing.length
  out.set(lacing, 27)
  let at = 27 + lacing.length
  for (const p of packets) {
    out.set(p, at)
    at += p.length
  }
  let crc = 0
  for (const byte of out) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ byte) & 0xff]) >>> 0
  view.setUint32(22, crc, true)
  return out
}

/** Puts Opus packets of 20 ms into an Ogg file, the only thing Telegram shows as a voice message. */
export function oggOpus(packets: Uint8Array[], preSkip = 312): Uint8Array {
  const text = (s: string) => new TextEncoder().encode(s)
  const head = new Uint8Array(19)
  head.set(text('OpusHead'))
  head.set([1, 1], 8) // version, mono
  new DataView(head.buffer).setUint16(10, preSkip, true)
  new DataView(head.buffer).setUint32(12, 48_000, true)
  const tags = new Uint8Array(22)
  tags.set(text('OpusTags'))
  tags[8] = 6
  tags.set(text('chatex'), 12)

  const pages = [page([head], 0, 0, 2), page([tags], 0, 1, 0)]
  const PER_PAGE = 50
  for (let i = 0; i < packets.length; i += PER_PAGE) {
    const end = Math.min(i + PER_PAGE, packets.length)
    pages.push(page(packets.slice(i, end), end * 960, pages.length, end === packets.length ? 4 : 0))
  }
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of pages) {
    out.set(p, at)
    at += p.length
  }
  return out
}
