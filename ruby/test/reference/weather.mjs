const config = { apiKey: 'sample', timeout: 1450, defaultTimezone: 'Europe/London' }
const location = { lat: 50.5, lon: 1.75, timezone: 'Europe/Paris' }
const second = { lat: 0, lon: 90 }
const point = {
  time: '2026-03-04T14:00:00Z',
  temperature_2m: 5,
  apparent_temperature: 4,
  relative_humidity_2m: 78,
  precipitation: 1,
  wind_speed_10m: 10,
  wind_direction_10m: null,
  wind_gusts_10m: 0,
  weather_code: 56,
}
const daily = {
  time: '2026-03-04',
  temperature_2m_min: 3,
  temperature_2m_max: 13,
  apparent_temperature_min: 0,
  apparent_temperature_max: 10,
  relative_humidity_2m_mean: 80,
  precipitation_sum: 4,
  wind_speed_10m_max: 12,
  wind_direction_10m_dominant: 43,
  wind_gusts_10m_max: null,
  weather_code: 66,
}
const columns = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, [v, v]]))
const current = {
  dt: 1700000000,
  temp: 14,
  feels_like: 7,
  humidity: 43,
  weather: [{ id: 511 }],
  wind_speed: 3,
  wind_gust: 5,
  rain: { '1h': 3 },
  snow: { '1h': 2 },
}
const day = {
  ...current,
  temp: { min: 1, max: 11 },
  feels_like: { morn: 5, day: 10, eve: 8, night: -2 },
  rain: 3,
  snow: 1,
  wind_deg: 42,
  wind_gust: null,
}
const reference = {}
for (const id of ['open-meteo', 'openweather']) {
  const pkg = await import('@molecule/api-weather-' + id)
  const p = pkg.createProvider(config)
  const cases = []
  const body =
    id === 'open-meteo'
      ? { current: point, hourly: columns(point), daily: columns(daily) }
      : {
          current,
          hourly: [current, { ...current, weather: [], rain: null, snow: null }],
          daily: [day, day],
        }
  async function run(op, args, data = body, status = 200) {
    const calls = []
    globalThis.fetch = async (url, opts) => {
      calls.push([url, opts.headers])
      if (status === 0) throw new Error('test sample redaction')
      return Response.json(data, { status })
    }
    let result
    try {
      result = await p[op](...args)
    } catch (e) {
      result = { error: e.message }
    }
    cases.push({ op, args, data, status, calls, result })
  }
  await run('getCurrent', [location])
  await run('getCurrent', [second], { hourly: body.hourly })
  await run('getCurrent', [second], { hourly: id === 'open-meteo' ? { time: [] } : [] })
  for (const op of ['getCurrent', 'getForecast', 'getHourly']) {
    await run(op, [second], {})
    await run(op, [second], {}, 429)
    if (op !== 'getCurrent')
      for (const limit of [undefined, 0, 1, 25])
        await run(op, limit == null ? [second] : [second, limit])
  }
  if (id === 'openweather') await run('getCurrent', [location], {}, 0)
  reference[id] = {
    cases,
    codes: Array.from({ length: 101 }, (_, i) => pkg.summarizeWmoCode(i)),
    owm: pkg.owmCodeToWmoCode ? Array.from({ length: 901 }, (_, i) => pkg.owmCodeToWmoCode(i)) : [],
  }
}
console.log(JSON.stringify({ config, reference }))
