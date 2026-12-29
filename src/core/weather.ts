/** WMO weather codes, as Open-Meteo reports them. */
const SKY: Record<number, string> = {
  0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'light freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'light freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light showers', 81: 'showers', 82: 'violent showers', 85: 'light snow showers', 86: 'heavy snow showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
}
const sky = (code: number) => SKY[code] ?? 'unknown'

async function getJson(url: string, params: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(10_000)
  const res = await fetch(`${url}?${new URLSearchParams(params)}`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!res.ok) throw new Error(`The weather service answered ${res.status}`)
  return res.json()
}

/**
 * A 7-day forecast from Open-Meteo, which needs no key. Only the name of the place is sent.
 * Search results are a poor source for this: they often show the forecast of another day.
 */
export async function getWeather(place: string, signal?: AbortSignal) {
  const found = await getJson('https://geocoding-api.open-meteo.com/v1/search', { name: place, count: '1', language: 'en' }, signal)
  const spot = found.results?.[0]
  if (!spot) throw new Error(`No place called “${place}” was found`)
  const f = await getJson(
    'https://api.open-meteo.com/v1/forecast',
    {
      latitude: String(spot.latitude),
      longitude: String(spot.longitude),
      timezone: 'auto',
      forecast_days: '7',
      wind_speed_unit: 'ms',
      current: 'temperature_2m,weather_code,wind_speed_10m',
      hourly: 'temperature_2m,precipitation_probability,weather_code',
      daily: 'temperature_2m_min,temperature_2m_max,precipitation_probability_max,weather_code,wind_speed_10m_max',
    },
    signal,
  )
  return {
    place: [spot.name, spot.admin1, spot.country].filter(Boolean).join(', '),
    units: { temperature: '°C', wind: 'm/s', rain: '% chance' },
    now: { time: f.current.time, temperature: f.current.temperature_2m, sky: sky(f.current.weather_code), wind: f.current.wind_speed_10m },
    days: f.daily.time.map((date: string, i: number) => ({
      date,
      min: f.daily.temperature_2m_min[i],
      max: f.daily.temperature_2m_max[i],
      rain: f.daily.precipitation_probability_max[i],
      sky: sky(f.daily.weather_code[i]),
      wind: f.daily.wind_speed_10m_max[i],
    })),
    // Every third hour of the next two days is enough for "will it rain in the evening".
    hours: f.hourly.time
      .map((time: string, i: number) => ({
        time,
        temperature: f.hourly.temperature_2m[i],
        rain: f.hourly.precipitation_probability[i],
        sky: sky(f.hourly.weather_code[i]),
      }))
      .slice(0, 48)
      .filter((_: unknown, i: number) => i % 3 === 0),
  }
}
