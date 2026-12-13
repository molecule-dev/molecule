import { text as readStdin } from 'node:stream/consumers'
import {
  buildProviderEndpoint,
  discoverOembedUrl,
  findProvider,
  oembed,
  OEmbedError,
  sanitizeHtml,
} from '@molecule/api-oembed'
const input = JSON.parse(await readStdin(process.stdin))

const ytProvider = findProvider(input.ytUrl)
const ytEndpoint = ytProvider ? buildProviderEndpoint(ytProvider, input.ytUrl, 640, 360) : null
const discovered = discoverOembedUrl(input.pageHtml, input.pageUrl)
const sanitized = sanitizeHtml(input.dirtyHtml)

let privateErr = null
try {
  await oembed('http://127.0.0.1/video')
} catch (err) {
  if (err instanceof OEmbedError) privateErr = { code: err.code, message: err.message }
}

const viaDiscovery = await oembed(input.localPageUrl, { allowPrivateNetworks: true, maxWidth: 500 })

process.stdout.write(
  JSON.stringify({
    ytProviderName: ytProvider?.name ?? null,
    ytEndpoint,
    discovered,
    sanitized,
    privateErr,
    viaDiscovery,
  }),
)
