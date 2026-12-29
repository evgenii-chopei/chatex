import { afterEach, expect, it, vi } from 'vitest'
import { getWeather } from '../src/core/weather'

afterEach(() => vi.unstubAllGlobals())
const json = (v: unknown) => new Response(JSON.stringify(v))

it('turns the forecast into something Claude can read', async () => {
  const urls: URL[] = []
  const hours = Array.from({ length: 168 }, (_, i) => i)
  vi.stubGlobal('fetch', async (u: string) => {
    urls.push(new URL(u))
    if (u.includes('geocoding')) return json({ results: [{ name: 'Uzhhorod', admin1: 'Zakarpattia', country: 'Ukraine', latitude: 48.62, longitude: 22.29 }] })
    return json({
      current: { time: '2026-12-29T20:00', temperature_2m: 1, weather_code: 3, wind_speed_10m: 2 },
      hourly: { time: hours.map((i) => `h${i}`), temperature_2m: hours, precipitation_probability: hours, weather_code: hours.map(() => 61) },
      daily: {
        time: ['2026-12-29', '2026-12-30'], temperature_2m_min: [-1, 0], temperature_2m_max: [2, 4],
        precipitation_probability_max: [10, 80], weather_code: [3, 63], wind_speed_10m_max: [3, 5],
      },
    })
  })
  const w = await getWeather('Ужгород')
  expect(urls[0].searchParams.get('name')).toBe('Ужгород')
  expect(urls[1].searchParams.get('latitude')).toBe('48.62')
  expect(w.place).toBe('Uzhhorod, Zakarpattia, Ukraine')
  expect(w.days[1]).toEqual({ date: '2026-12-30', min: 0, max: 4, rain: 80, sky: 'rain', wind: 5 })
  expect(w.hours).toHaveLength(16)
})

it('fails clearly for an unknown place or a broken service', async () => {
  vi.stubGlobal('fetch', async () => json({}))
  await expect(getWeather('Xyz')).rejects.toThrow('No place')
  vi.stubGlobal('fetch', async () => new Response('', { status: 503 }))
  await expect(getWeather('Xyz')).rejects.toThrow('503')
})
