import { text as readStdin } from 'node:stream/consumers'
import {
  createPodcastFeedHandler,
  escapeXml,
  formatItunesDuration,
  formatRfc822,
  serializePodcastRss,
  wrapCdata,
} from '@molecule/api-feed-podcast'
const input = JSON.parse(await readStdin(process.stdin))
const podcast = input.podcast
const buildDate = new Date(input.buildDate)

const withPodcastNs = serializePodcastRss(podcast, { includePodcastNamespace: true, buildDate })
const withoutPodcastNs = serializePodcastRss(podcast, { includePodcastNamespace: false, buildDate })

const helpers = {
  xml: escapeXml(input.rawText),
  cdata: wrapCdata(input.cdataText),
  shortDuration: formatItunesDuration(125.9),
  longDuration: formatItunesDuration(3661),
  rfc822: formatRfc822(input.buildDate),
}

const handler = createPodcastFeedHandler({
  load: async (id) => (id === 'show-1' ? podcast : null),
  serializerOptions: { buildDate },
})
const ok = await handler({ params: { id: 'show-1' } })
const missing = await handler({ params: { id: 'missing' } })

process.stdout.write(
  JSON.stringify({
    withPodcastNs,
    withoutPodcastNs,
    helpers,
    ok,
    missing,
  }),
)
