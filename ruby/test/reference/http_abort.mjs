import * as api from '@molecule/api-http'
import { fetchClient } from '@molecule/api-http-fetch'
const url = process.argv[2] + '/slow'
const results = []
for (const client of [null, fetchClient]) {
  if (client) api.setClient(client)
  for (const mode of ['timeout', 'abort', 'both']) {
    const controller = new AbortController()
    const options = {}
    if (mode !== 'abort') options.timeout = 60
    if (mode !== 'timeout') {
      options.signal = controller.signal
      setTimeout(() => controller.abort(), 20)
    }
    try {
      await api.get(url, options)
      throw new Error('expected cancellation')
    } catch (e) {
      if (e.name !== 'AbortError' && !e.isTimeout) throw e
      results.push([e.name, e.message, Boolean(e.isTimeout), e.request ?? null])
    }
  }
}
console.log(JSON.stringify(results))
