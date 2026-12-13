import { text as readStdin } from 'node:stream/consumers'
import {
  createFeedHandler,
  escapeUrl,
  escapeXml,
  serializeAtom1,
  serializeJsonFeed,
  serializeRss2,
  wrapCdata,
} from '@molecule/api-feed-rss'
const input = JSON.parse(await readStdin(process.stdin))
const feed = input.feed

const rssPretty = serializeRss2(feed, { pretty: true })
const rssCompact = serializeRss2(feed, { pretty: false })
const atomPretty = serializeAtom1(feed, { pretty: true })
const atomCompact = serializeAtom1(feed, { pretty: false })
const jsonCompact = serializeJsonFeed(feed, { pretty: false })
const jsonPretty = serializeJsonFeed(feed, { pretty: true })

const escapes = {
  xml: escapeXml(input.rawText),
  cdata: wrapCdata(input.cdataText),
  safeUrl: escapeUrl(input.safeUrl),
  evilUrl: escapeUrl(input.evilUrl),
}

let missingDescError = null
try {
  serializeRss2({ ...feed, description: '' })
} catch (err) {
  missingDescError = { name: err.name, message: err.message, format: err.format }
}

let loads = 0
const handle = createFeedHandler({
  loadFeed: () => {
    loads += 1
    return feed
  },
  cacheTtlMs: 60000,
})
const first = await handle({ extension: 'rss' })
const cached304 = await handle({ extension: 'rss', ifNoneMatch: first.headers.ETag })
const missing404 = await handle({ extension: 'yaml' })

const failingHandle = createFeedHandler({
  loadFeed: () => {
    throw new Error('db offline')
  },
})
const failed503 = await failingHandle({ extension: 'json' })

process.stdout.write(
  JSON.stringify({
    rssPretty,
    rssCompact,
    atomPretty,
    atomCompact,
    jsonCompact,
    jsonPretty,
    escapes,
    missingDescError,
    handler: {
      loads,
      first,
      cached304,
      missing404,
      failed503,
    },
  }),
)
