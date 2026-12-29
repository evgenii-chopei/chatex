import { expect, it } from 'vitest'
import { linkOf, pictureOf, pictureType } from '../src/core/telegram'

const thumb = (type: string, width: number, isVideo = false) => ({ type, width, isVideo })
const photo = (over = {}) => {
  const thumbnails = [thumb('i', NaN), thumb('m', 320), thumb('x', 800), thumb('y', 1280), thumb('w', 2560)]
  return { type: 'photo', ttlSeconds: null, thumbnails, getThumbnail: (t: string) => thumbnails.find((x) => x.type === t) ?? null, ...over }
}
const picture = (media: unknown) => pictureOf(media as never) as any

it('takes a photo at a readable size, and never a disappearing one', () => {
  expect(picture(photo()).width).toBe(1280)
  expect(picture(photo({ ttlSeconds: 10 }))).toBeNull()
  expect(picture({ type: 'video', ttlSeconds: 10, thumbnails: [thumb('m', 320)] })).toBeNull()
})

it('shows a video, a sticker and a file by a still picture', () => {
  const thumbnails = [thumb('j', NaN), thumb('m', 320), thumb('v', 480, true)]
  expect(picture({ type: 'video', ttlSeconds: null, videoCover: null, thumbnails }).type).toBe('m')
  expect(picture({ type: 'video', ttlSeconds: null, videoCover: photo(), thumbnails }).type).toBe('y')
  expect(picture({ type: 'sticker', sourceType: 'static', thumbnails }).type).toBe('sticker')
  expect(picture({ type: 'sticker', sourceType: 'animated', thumbnails }).type).toBe('m')
  expect(picture({ type: 'document', mimeType: 'image/png', fileSize: 1000, thumbnails }).type).toBe('document')
  expect(picture({ type: 'document', mimeType: 'image/png', fileSize: 9e6, thumbnails }).type).toBe('m')
  expect(picture({ type: 'voice' })).toBeNull()
  expect(picture(null)).toBeNull()
})

it('reads the preview of a link', () => {
  const preview = { url: 'https://www.instagram.com/reel/x/', siteName: 'Instagram', title: 'Olena', author: null, description: 'д'.repeat(2000), photo: photo(), document: null }
  expect(picture({ type: 'webpage', preview }).type).toBe('y')
  const link = linkOf({ type: 'webpage', preview } as never)!
  expect(link).toMatchObject({ url: preview.url, site: 'Instagram', title: 'Olena' })
  expect(link.description).toHaveLength(1000)
  expect('author' in link).toBe(false)
})

it('recognises the format from the bytes', () => {
  expect(pictureType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
  expect(pictureType(Buffer.from('RIFF1234WEBPVP8 '))).toBe('image/webp')
  expect(pictureType(Buffer.from('\x89PNG\r\n', 'latin1'))).toBe('image/png')
  expect(pictureType(Buffer.from('<svg>'))).toBeNull()
})
