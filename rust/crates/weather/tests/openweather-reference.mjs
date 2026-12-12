import assert from 'node:assert/strict'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [module, baseUrl] = process.argv.slice(2)
const { createProvider, owmCodeToWmoCode, summarizeWmoCode, weatherOpenweatherSecretDefinitions } =
  await import(pathToFileURL(module))
const provider = createProvider({ baseUrl, apiKey: 'rust-openweather-fixture' })
const at = (lat) => ({ lat, lon: 13.405 })
const observations = {
  current: await provider.getCurrent(at(52.52)),
  fallback: await provider.getCurrent(at(45)),
  daily: await provider.getForecast(at(52.52)),
  hourly: await provider.getHourly(at(52.52), 1),
  sparse: await provider.getHourly(at(48), 2),
  absent: await provider.getForecast(at(49)),
  zero: await provider.getHourly(at(52.52), 0),
  exactCoordinates: await provider.getCurrent({ lat: -0, lon: 1e-7 }),
}
await assert.rejects(provider.getCurrent(at(46)), /did not include a current weather block/)
await assert.rejects(provider.getCurrent(at(47)), (error) => {
  assert.match(error.message, /status 401/)
  assert.ok(!error.message.includes('rust-openweather-fixture'))
  return true
})
await assert.rejects(createProvider({ baseUrl }).getCurrent(at(52.52)), /OPENWEATHER_API_KEY/)

const codes = Array.from({ length: 1_001 }, (_, input) => {
  const code = owmCodeToWmoCode(input)
  return [code, summarizeWmoCode(code)]
})
const native = JSON.parse(await text(process.stdin))
const reference = JSON.parse(
  JSON.stringify({ observations, codes, definitions: weatherOpenweatherSecretDefinitions }),
)
assert.deepEqual(native, reference)
