import * as meteo from '@molecule/api-weather-open-meteo'
import * as weather from '@molecule/api-weather-openweather'

const location = { lat: 48.2, lon: 16.3, timezone: 'UTC' }
const current = {
  dt: 1704067200,
  temp: 10,
  feels_like: 7,
  humidity: 43,
  wind_speed: 3,
  wind_deg: 80,
  wind_gust: 5,
  weather: [{ id: 500 }],
  rain: { '1h': 2 },
  snow: { '1h': 0.5 },
}
const observation = {
  time: '2024-01-01T00:00',
  temperature_2m: 10,
  apparent_temperature: 8,
  relative_humidity_2m: 30,
  precipitation: 0,
  wind_speed_10m: 14,
  wind_direction_10m: null,
  wind_gusts_10m: 17,
  weather_code: 3,
}
const series = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, [v, v]]))
const places = {
  openweather: [
    weather,
    {
      current,
      hourly: [current, current],
      daily: [
        {
          ...current,
          wind_gust: null,
          rain: 3,
          snow: 2,
          temp: { min: 0, max: 10 },
          feels_like: { morn: 1, day: 4, eve: 6, night: -5 },
        },
      ],
    },
  ],
  'open-meteo': [
    meteo,
    {
      current: observation,
      hourly: series(observation),
      daily: series({
        time: '2024-01-01',
        temperature_2m_min: 0,
        temperature_2m_max: 10,
        apparent_temperature_min: -3,
        apparent_temperature_max: 6,
        relative_humidity_2m_mean: 42,
        precipitation_sum: 5,
        wind_speed_10m_max: 18,
        wind_direction_10m_dominant: 80,
        wind_gusts_10m_max: null,
        weather_code: 95,
      }),
    },
  ],
}
const results = {}
for (const [name, [mod, data]] of Object.entries(places)) {
  const calls = []
  const provider = mod.createProvider({ apiKey: 'fixture', baseUrl: 'https://weather.invalid' })
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return Response.json(data)
  }
  const readings = [
    await provider.getCurrent(location),
    await provider.getForecast(location, 1),
    await provider.getHourly(location, 1),
  ]
  delete data.current
  const fallback = await provider.getCurrent(location)
  const codes = Array.from({ length: 101 }, (_, i) => mod.summarizeWmoCode(i))
  results[name] = {
    calls,
    location,
    readings,
    fallback,
    codes,
    data: places[name][1],
    current: name === 'openweather' ? current : observation,
  }
}
results.openweather.mapping = Array.from({ length: 901 }, (_, i) => weather.owmCodeToWmoCode(i))
process.stdout.write(JSON.stringify(results))
