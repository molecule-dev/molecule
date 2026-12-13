import { text as readStdin } from 'node:stream/consumers'
import { detectFeedFormat, parseFeed, sanitizeHtml } from '@molecule/api-feed-rss-parser'
const input = JSON.parse(await readStdin(process.stdin))

const rss = parseFeed(input.rss)
const rssUnsanitized = parseFeed(input.rss, { sanitizeHtml: false })
const atom = parseFeed(input.atom)
const rdf = parseFeed(input.rdf)
const jsonFeed = parseFeed(input.jsonFeed, { contentType: 'application/feed+json' })

const helpers = {
  detectRss: detectFeedFormat(input.rss, undefined),
  detectAtom: detectFeedFormat(input.atom, undefined),
  detectRdf: detectFeedFormat(input.rdf, undefined),
  detectJson: detectFeedFormat(input.jsonFeed, undefined),
  sanitized: sanitizeHtml(input.dirtyHtml),
}

process.stdout.write(
  JSON.stringify({
    rss,
    rssUnsanitized,
    atom,
    rdf,
    jsonFeed,
    helpers,
  }),
)
