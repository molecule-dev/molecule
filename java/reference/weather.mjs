import * as meteo from '@molecule/api-weather-open-meteo'
import * as weather from '@molecule/api-weather-openweather'
const m = process.argv[2] === 'OPEN_METEO'
const pkg = m ? meteo : weather
const codes = Array.from({ length: 1100 }, (_, i) => i - 50)
const summary = codes.map((c) => pkg.summarizeWmoCode(c))
const wmo = codes.map((c) => weather.owmCodeToWmoCode(c))
const cases = []
let row
globalThis.fetch = async (url, options) => {
  row.url = String(url)
  row.accept = options.headers.Accept
  return new Response(JSON.stringify(row.body), {
    status: row.status,
    headers: { 'content-type': 'application/json' },
  })
}
const provider = pkg.createProvider({ apiKey: 'fixture /+', defaultTimezone: 'America/New_York' })
const mCurrent = {
  time: '2026-03-05T00:00',
  temperature_2m: 23,
  apparent_temperature: 20,
  relative_humidity_2m: 67,
  precipitation: 0.23,
  wind_speed_10m: 7,
  wind_direction_10m: 350,
  wind_gusts_10m: 28,
  weather_code: 82,
}
const owCurrent = {
  dt: 1763942400,
  temp: 23.1,
  feels_like: 21.7,
  humidity: 82,
  wind_speed: 3.98,
  wind_deg: 25,
  wind_gust: 5.72,
  rain: { '1h': 0.9 },
  snow: { '1h': 0.03 },
  weather: [{ id: 511 }],
}
const series = (r) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [v, v, k.includes('gust') ? null : v]]))
const daily = m
  ? series({
      time: '2026-03-06',
      temperature_2m_min: -2.3,
      temperature_2m_max: 4.7,
      apparent_temperature_min: -8.5,
      apparent_temperature_max: 1.9,
      relative_humidity_2m_mean: 80,
      precipitation_sum: 32.1,
      wind_speed_10m_max: 31.21,
      wind_direction_10m_dominant: 30,
      wind_gusts_10m_max: 90.1,
      weather_code: 99,
    })
  : [601, 321, 800].map((id, i) => ({
      ...owCurrent,
      temp: { min: 0, max: 10 },
      feels_like: { morn: 1, day: 4, eve: 8, night: -5 },
      wind_gust: i ? undefined : 2,
      rain: 3,
      snow: 1,
      weather: [{ id }],
    }))
const hourly = m
  ? series(mCurrent)
  : [
      owCurrent,
      { ...owCurrent, wind_gust: undefined, wind_deg: undefined, weather: [] },
      { ...owCurrent, snow: undefined, rain: undefined },
    ]
const current = m ? mCurrent : owCurrent
async function check(location, op, body, count, status = 200) {
  row = { location, op, body, count, status }
  try {
    row.value = await provider[op](location, count)
  } catch (err) {
    row.error = err.message
  }
  cases.push(row)
}
for (const location of [
  { lat: 38.2, lon: -82 },
  { lat: 0, lon: 0, timezone: 'UTC' },
  { lat: -45.9, lon: 156.1, timezone: 'Asia/Kolkata' },
]) {
  for (const data of [{ current }, { hourly }, {}, { hourly: m ? { time: [] } : [] }])
    await check(location, 'getCurrent', data)
  for (const op of ['getHourly', 'getForecast']) {
    for (const amount of [undefined, 0, 1, 1.5, -1, 24, 49])
      await check(location, op, { hourly, daily }, amount)
    await check(location, op, {})
    await check(location, op, {}, 1, 429)
  }
}
console.log(JSON.stringify({ summary, wmo, cases }))
