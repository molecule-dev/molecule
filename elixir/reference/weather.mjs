const name = process.argv[2]
const api = await import('@molecule/api-weather-' + name)
const client = api.createProvider({ apiKey: 'fixture', defaultTimezone: 'UTC' })
const loc = { lat: 45.1, lon: -1.5 }
const row = {
  dt: 1700000000,
  temp: 12,
  feels_like: 11,
  humidity: 77,
  wind_speed: 3,
  wind_gust: 5,
  weather: [{ id: 511 }],
  rain: { '1h': 3 },
  snow: { '1h': 1 },
}
const current = {
  time: '2026-01-02T10:00',
  temperature_2m: 14,
  apparent_temperature: 13,
  relative_humidity_2m: 60,
  precipitation: 1,
  wind_speed_10m: 5,
  wind_direction_10m: null,
  wind_gusts_10m: 9,
  weather_code: 61,
}
const columnar = (rows) =>
  Object.fromEntries(Object.keys(rows[0]).map((k) => [k, rows.map((r) => r[k])]))
const body =
  name === 'open-meteo'
    ? {
        current,
        hourly: columnar([current, { ...current, time: '2026-01-02T11:00', wind_gusts_10m: null }]),
        daily: columnar([
          {
            time: '2026-01-02',
            temperature_2m_min: 8,
            temperature_2m_max: 16,
            apparent_temperature_min: 6,
            apparent_temperature_max: 15,
            relative_humidity_2m_mean: 65,
            precipitation_sum: 5,
            wind_speed_10m_max: 10,
            wind_direction_10m_dominant: 210,
            wind_gusts_10m_max: null,
            weather_code: 71,
          },
        ]),
      }
    : {
        current: row,
        hourly: [row, { ...row, weather: [], wind_gust: null }],
        daily: [
          {
            ...row,
            temp: { min: 4, max: 16 },
            feels_like: { morn: 6, day: 16, eve: 8, night: 3 },
            rain: 6,
            snow: 2,
          },
        ],
      }
const cases = []
for (const [op, count, payload, status] of [
  ['getCurrent', null, body],
  ['getForecast', null, body],
  ['getHourly', 25, body],
  ['getHourly', 1, body],
  ['getCurrent', null, { hourly: body.hourly }],
  ['getForecast', 2, {}],
  ['getHourly', 0, {}],
  ['getCurrent', null, {}],
  ['getCurrent', null, {}, 429],
]) {
  const test = { op, count, payload, status: status ?? 200 }
  globalThis.fetch = async (url, options) => {
    const u = new URL(url)
    test.path = u.pathname
    test.params = Object.fromEntries(u.searchParams)
    test.accept = options.headers.Accept
    return Response.json(payload, { status: test.status })
  }
  try {
    test.result = await client[op](loc, count ?? undefined)
  } catch (e) {
    test.error = e.message
  }
  cases.push(test)
}
const labels = Array.from({ length: 110 }, (_, i) => api.summarizeWmoCode(i))
const codes =
  name === 'openweather' ? Array.from({ length: 910 }, (_, i) => api.owmCodeToWmoCode(i)) : []
console.log(JSON.stringify({ loc, cases, labels, codes }))
