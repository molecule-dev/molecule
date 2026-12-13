import { text as readStdin } from 'node:stream/consumers'
import * as openMeteo from '@molecule/api-weather-open-meteo'
import * as openWeather from '@molecule/api-weather-openweather'

const { baseUrl } = JSON.parse(await readStdin(process.stdin))

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

const wmoCodes = [
  0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86,
  95, 96, 99, 999,
]
const owmCodes = [
  200, 201, 202, 211, 212, 221, 230, 231, 232, 250, 300, 301, 302, 310, 311, 312, 313, 314, 321,
  350, 500, 501, 502, 503, 504, 511, 520, 521, 522, 531, 550, 600, 601, 602, 611, 612, 613, 615,
  616, 620, 621, 622, 650, 701, 741, 781, 800, 801, 802, 803, 804, 999,
]

// ---------- 1. Open-Meteo ----------
const om = openMeteo.createProvider({
  baseUrl: `${baseUrl}/open-meteo`,
  apiKey: 'om-customer-key',
  defaultTimezone: 'America/New_York',
})
const omFallback = openMeteo.createProvider({ baseUrl: `${baseUrl}/open-meteo-fallback` })
const omEmptyHourly = openMeteo.createProvider({ baseUrl: `${baseUrl}/open-meteo-empty-hourly` })
const omNoBlocks = openMeteo.createProvider({ baseUrl: `${baseUrl}/open-meteo-noblocks` })
const omError = openMeteo.createProvider({ baseUrl: `${baseUrl}/open-meteo-502` })

const loc = { lat: 40.7128, lon: -74.006 }
const locTz = { lat: 48.8566, lon: 2.3522, timezone: 'Europe/Paris' }

const openMeteoResult = {
  wmoSummaries: wmoCodes.map((c) => [c, openMeteo.summarizeWmoCode(c)]),
  current: await capture(() => om.getCurrent(loc)),
  currentWithTz: await capture(() => om.getCurrent(locTz)),
  currentFallback: await capture(() => omFallback.getCurrent(loc)),
  currentEmptyHourly: await capture(() => omEmptyHourly.getCurrent(loc)),
  currentNoBlocks: await capture(() => omNoBlocks.getCurrent(loc)),
  forecastDefault: await capture(() => om.getForecast(loc)),
  forecastSlice: await capture(() => om.getForecast(loc, 2)),
  forecastMissing: await capture(() => omNoBlocks.getForecast(loc, 3)),
  hourlyDefault: await capture(() => om.getHourly(loc)),
  hourly30: await capture(() => om.getHourly(loc, 30)),
  hourlyMissing: await capture(() => omNoBlocks.getHourly(loc, 6)),
  http502: await capture(() => omError.getCurrent(loc)),
}

// ---------- 2. OpenWeather ----------
delete process.env.OPENWEATHER_API_KEY
const ow = openWeather.createProvider({
  baseUrl: `${baseUrl}/openweather`,
  apiKey: 'owm-secret-key-xyz',
})
const owNoKey = openWeather.createProvider({
  baseUrl: `${baseUrl}/openweather`,
  apiKey: '',
})
const owFallback = openWeather.createProvider({
  baseUrl: `${baseUrl}/openweather-fallback`,
  apiKey: 'owm-secret-key-xyz',
})
const owNoBlocks = openWeather.createProvider({
  baseUrl: `${baseUrl}/openweather-noblocks`,
  apiKey: 'owm-secret-key-xyz',
})
const owError = openWeather.createProvider({
  baseUrl: `${baseUrl}/openweather-401`,
  apiKey: 'owm-secret-key-xyz',
})

const openWeatherResult = {
  owmToWmo: owmCodes.map((c) => [c, openWeather.owmCodeToWmoCode(c)]),
  wmoSummaries: wmoCodes.map((c) => [c, openWeather.summarizeWmoCode(c)]),
  missingKey: await capture(() => owNoKey.getCurrent(loc)),
  current: await capture(() => ow.getCurrent(loc)),
  currentFallback: await capture(() => owFallback.getCurrent(loc)),
  currentNoBlocks: await capture(() => owNoBlocks.getCurrent(loc)),
  forecastSlice: await capture(() => ow.getForecast(loc, 2)),
  forecastMissing: await capture(() => owNoBlocks.getForecast(loc, 3)),
  hourlySlice: await capture(() => ow.getHourly(loc, 2)),
  hourlyMissing: await capture(() => owNoBlocks.getHourly(loc, 6)),
  http401: await capture(() => owError.getCurrent(loc)),
  secrets: openWeather.weatherOpenweatherSecretDefinitions,
}

console.log(JSON.stringify({ openMeteo: openMeteoResult, openWeather: openWeatherResult }))
