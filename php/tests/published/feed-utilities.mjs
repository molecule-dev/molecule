import {
  createPodcastFeedHandler,
  escapeXml as podcastEscapeXml,
  formatItunesDuration,
  formatRfc822,
  serializePodcastRss,
  wrapCdata as podcastWrapCdata,
} from '@molecule/api-feed-podcast'
import {
  FEED_CONTENT_TYPES,
  FeedSerializeError,
  assertFeedShape,
  createFeedHandler,
  escapeAttr,
  escapeUrl,
  escapeXml as rssEscapeXml,
  indent,
  looksLikeHttpUrl,
  serializeAtom1,
  serializeFeed,
  serializeJsonFeed,
  serializeRss2,
  toHhMmSs,
  toIso,
  toRfc822,
  wrapCdata as rssWrapCdata,
} from '@molecule/api-feed-rss'
import {
  FeedParseError,
  detectFeedFormat,
  parseFeed,
  sanitizeHtml,
} from '@molecule/api-feed-rss-parser'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

if (kind === 'feed-podcast') {
  const podcast = {
    title: 'Dev & Craft <Show>',
    link: 'https://example.com/show?a=1&b=2',
    description: 'Deep dives into <b>APIs</b> & tooling ]]> safe.',
    language: 'en-us',
    copyright: '© 2026 Molecule Dev, Inc.',
    author: 'Jane "Host" Smith',
    imageUrl: 'https://example.com/cover.jpg?size=1400&fmt=jpg',
    categories: [{ text: 'Technology', subText: 'Tech News' }, { text: 'Business' }],
    explicit: true,
    type: 'serial',
    owner: { name: "Jane O'Connor", email: 'jane@example.com' },
    feedUrl: 'https://example.com/podcasts/1/feed.xml',
    lastBuildDate: '2026-05-01T12:00:00Z',
    episodes: [
      {
        guid: 'ep-001',
        title: 'Episode 1: Pilot & Launch',
        link: 'https://example.com/ep/1',
        description: 'Welcome! <script>alert(1)</script> ]]> end',
        contentEncoded: '<p>Full <strong>notes</strong> ]]> here</p>',
        author: 'Jane Smith',
        imageUrl: 'https://example.com/ep1.jpg',
        publishedAt: '2026-05-01T08:30:00Z',
        durationSeconds: 3725.9,
        episodeNumber: 1,
        seasonNumber: 2,
        episodeType: 'trailer',
        explicit: false,
        enclosure: {
          url: 'https://cdn.example.com/ep-001.mp3?token=a&b=1',
          length: 12345678.7,
          type: 'audio/mpeg',
        },
        transcripts: [
          {
            url: 'https://cdn.example.com/ep-001.vtt',
            type: 'text/vtt',
            language: 'en-US',
            rel: 'captions',
          },
        ],
      },
      {
        guid: 'ep-002',
        title: 'Episode 2',
        durationSeconds: 185,
        enclosure: {
          url: 'https://cdn.example.com/ep-002.mp3',
          length: -10,
          type: 'audio/mpeg',
        },
      },
    ],
  }

  const xmlFull = serializePodcastRss(podcast, {
    buildDate: new Date('2026-05-02T00:00:00Z'),
  })
  const xmlItunesOnly = serializePodcastRss(podcast, {
    includePodcastNamespace: false,
    buildDate: new Date('2026-05-02T00:00:00Z'),
  })

  const handler = createPodcastFeedHandler({
    load: (id) => (id === 'show-1' ? podcast : null),
    serializerOptions: { buildDate: new Date('2026-05-02T00:00:00Z') },
  })
  const okResp = await handler({ params: { id: 'show-1' } })
  const missingResp = await handler({ params: { id: 'missing' } })

  const errs = {}
  try {
    formatItunesDuration(-1)
  } catch (e) {
    errs.negDuration = e.message
  }
  try {
    formatItunesDuration(Number.NaN)
  } catch (e) {
    errs.nanDuration = e.message
  }
  try {
    formatRfc822('not-a-date')
  } catch (e) {
    errs.badDate = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        escaped: podcastEscapeXml(`a & <b> "c" 'd'`),
        escapedNull: podcastEscapeXml(null),
        cdata: podcastWrapCdata('hello ]]> world'),
        cdataNull: podcastWrapCdata(null),
        durations: [
          formatItunesDuration(0),
          formatItunesDuration(65.9),
          formatItunesDuration(3661),
        ],
        rfc822: formatRfc822('2026-05-01T12:34:56Z'),
        xmlFull,
        xmlItunesOnly,
        okResp,
        missingResp,
        errs,
      }),
    ),
  )
} else if (kind === 'feed-rss') {
  const feed = {
    title: 'Tech & Notes',
    link: 'https://example.com',
    description: 'Articles on systems & <APIs>',
    feedUrl: 'https://example.com/feed.xml',
    language: 'en-US',
    updatedAt: '2026-04-28T15:00:00.000Z',
    authors: [
      {
        name: 'Alice',
        email: 'alice@example.com',
        url: 'https://example.com/alice',
        avatarUrl: 'https://example.com/a.png',
      },
    ],
    copyright: '2026 Example Corp',
    imageUrl: 'https://example.com/logo.png',
    categories: ['Tech', 'News'],
    itunes: {
      author: 'Alice',
      summary: 'Podcast summary ]]> safe',
      explicit: false,
      imageUrl: 'https://example.com/podcast.jpg',
      type: 'episodic',
      owner: { name: 'Alice', email: 'alice@example.com' },
      categories: ['Technology'],
    },
    items: [
      {
        id: 'https://example.com/posts/1',
        title: 'First <Post>',
        link: 'https://example.com/posts/1?x=1&y=2',
        summary: '<p>Short summary ]]> here</p>',
        content: '<p>Full <b>HTML</b></p>',
        contentIsHtml: true,
        authors: [{ name: 'Alice', email: 'alice@example.com' }],
        publishedAt: '2026-04-28T10:00:00.000Z',
        updatedAt: '2026-04-28T12:00:00.000Z',
        categories: ['Release', 'PHP'],
        enclosures: [
          {
            url: 'https://cdn.example.com/a.mp3',
            type: 'audio/mpeg',
            length: 4096,
            title: 'Episode audio',
            durationSeconds: 95,
          },
        ],
        itunes: {
          author: 'Alice',
          durationSeconds: 3665,
          explicit: true,
          imageUrl: 'https://example.com/ep1.jpg',
          episode: 1,
          season: 1,
          summary: 'Episode 1 summary',
        },
      },
      {
        id: 'urn:post:2',
        title: 'Second Post',
        link: 'javascript:alert(1)',
        content: 'Plain text & <escaped>',
        contentIsHtml: false,
        authors: [{ name: 'Bob' }],
        publishedAt: '2026-04-27T09:00:00.000Z',
      },
    ],
  }

  const rssPretty = serializeRss2(feed)
  const rssCompact = serializeRss2(feed, { pretty: false })
  const atomPretty = serializeAtom1(feed)
  const atomCompact = serializeAtom1(feed, { pretty: false })
  const jsonCompact = serializeJsonFeed(feed)
  const jsonPretty = serializeJsonFeed(feed, { pretty: true })
  const dispatchAtom = serializeFeed(feed, 'atom-1.0')

  let loadCalls = 0
  const handler = createFeedHandler({
    loadFeed: () => {
      loadCalls++
      return feed
    },
    cacheTtlMs: 60000,
    extensions: { xml: 'rss-2.0' },
  })
  const hRss1 = await handler({ extension: 'rss' })
  const hRss2 = await handler({ extension: 'xml' })
  const hNotModified = await handler({ extension: 'rss', ifNoneMatch: hRss1.headers.ETag })
  const h404 = await handler({ extension: 'nope' })
  const hJson = await handler({ extension: 'json' })

  const errorsCaptured = []
  const failingHandler = createFeedHandler({
    loadFeed: () => {
      throw new Error('db down')
    },
    onError: (e) => errorsCaptured.push(e.message),
  })
  const h503 = await failingHandler({ extension: 'rss' })

  const shapeErrs = {}
  const tryShape = (k, fn) => {
    try {
      fn()
    } catch (e) {
      shapeErrs[k] = { name: e.name, message: e.message, format: e.format }
    }
  }
  tryShape('missingTitle', () =>
    assertFeedShape({ link: 'https://a.com', description: 'd', items: [] }, 'rss-2.0'),
  )
  tryShape('missingDescRss', () =>
    assertFeedShape({ title: 'T', link: 'https://a.com', items: [] }, 'rss-2.0'),
  )
  tryShape('missingItemId', () =>
    assertFeedShape(
      { title: 'T', link: 'https://a.com', description: 'd', items: [{ id: '', title: 'x' }] },
      'atom-1.0',
    ),
  )

  console.log(
    JSON.stringify(
      normalize({
        contentTypes: FEED_CONTENT_TYPES,
        escapeXml: rssEscapeXml('a\x00\x07\t\n<>&"\''),
        escapeAttr: escapeAttr('x="1"'),
        wrapCdata: rssWrapCdata('hi\x01]]>there'),
        urls: [
          escapeUrl('https://example.com/?a=1&b=2'),
          escapeUrl('javascript:alert(1)'),
          escapeUrl('data:text/html,hi'),
          escapeUrl('/relative/path?x=1'),
          escapeUrl('mailto:a@b.com'),
        ],
        toIso: [toIso('2026-04-28T15:00:00Z'), toIso('bad') ?? null],
        toRfc822: [toRfc822('2026-04-28T15:00:00Z'), toRfc822('bad') ?? null],
        toHhMmSs: [toHhMmSs(0), toHhMmSs(3665.8), toHhMmSs(-5) ?? null],
        indent: indent('a\n\nb', 2),
        looksHttp: [looksLikeHttpUrl('https://a.com'), looksLikeHttpUrl('urn:uuid:1')],
        rssPretty,
        rssCompact,
        atomPretty,
        atomCompact,
        jsonCompact,
        jsonPretty,
        dispatchAtom,
        loadCalls,
        hRss1,
        hRss2,
        hNotModified,
        h404,
        hJson,
        h503,
        errorsCaptured,
        shapeErrs,
      }),
    ),
  )
} else if (kind === 'feed-rss-parser') {
  const rssDoc = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Podcast Feed</title>
    <link>https://example.com</link>
    <description>Show description</description>
    <language>en-us</language>
    <lastBuildDate>Fri, 01 May 2026 12:00:00 GMT</lastBuildDate>
    <atom:link href="https://example.com/feed.xml" rel="self"/>
    <itunes:author>Host Name</itunes:author>
    <itunes:image href="https://example.com/cover.png"/>
    <item>
      <title>Episode One</title>
      <link>https://example.com/ep1</link>
      <guid isPermaLink="false">ep-1</guid>
      <pubDate>Thu, 30 Apr 2026 10:00:00 GMT</pubDate>
      <dc:creator>Alice</dc:creator>
      <description><![CDATA[<p onclick="evil()">Intro</p><script>alert(1)</script><a href="javascript:evil()">bad</a>]]></description>
      <content:encoded><![CDATA[<style>body{}</style><p>Body</p>]]></content:encoded>
      <category>Tech</category>
      <itunes:category text="News"/>
      <itunes:duration>01:02:03</itunes:duration>
      <enclosure url="https://cdn.example.com/ep1.mp3" length="98765" type="audio/mpeg"/>
    </item>
    <item>
      <title>Hash Id Item</title>
      <pubDate>Wed, 29 Apr 2026 08:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`

  const atomDoc = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">
  <id>https://example.com/atom.xml</id>
  <title>Releases</title>
  <subtitle>Latest releases</subtitle>
  <updated>2026-05-01T10:00:00Z</updated>
  <link rel="alternate" href="https://example.com"/>
  <link rel="self" href="https://example.com/atom.xml"/>
  <author><name>Maintainer</name></author>
  <rights>MIT</rights>
  <logo>https://example.com/logo.png</logo>
  <entry>
    <id>tag:example.com,2026:v1</id>
    <title>v1.0.0</title>
    <link rel="alternate" href="https://example.com/releases/v1"/>
    <link rel="enclosure" href="https://example.com/v1.tgz" type="application/gzip" length="512" title="tarball"/>
    <published>2026-05-01T09:00:00Z</published>
    <updated>2026-05-01T10:00:00Z</updated>
    <author><name>Dev</name></author>
    <category term="release"/>
    <summary>Summary text</summary>
    <content type="html"><![CDATA[<p>Notes</p><script>bad()</script>]]></content>
  </entry>
</feed>`

  const rdfDoc = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel rdf:about="https://example.com/">
    <title>RDF Feed</title>
    <link>https://example.com/</link>
    <description>Classic RDF</description>
    <dc:language>en</dc:language>
    <dc:date>2026-05-01T00:00:00Z</dc:date>
    <dc:creator>Editor</dc:creator>
    <dc:rights>CC-BY</dc:rights>
  </channel>
  <item rdf:about="https://example.com/1">
    <title>RDF Entry</title>
    <link>https://example.com/1</link>
    <description>Summary</description>
    <dc:creator>Writer</dc:creator>
    <dc:date>2026-05-01T01:00:00Z</dc:date>
    <dc:subject>Science</dc:subject>
  </item>
</rdf:RDF>`

  const jsonDoc = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'JSON Blog',
    home_page_url: 'https://example.com',
    feed_url: 'https://example.com/feed.json',
    description: 'JSON Feed',
    language: 'en',
    authors: [{ name: 'Sam' }],
    icon: 'https://example.com/icon.png',
    items: [
      {
        id: 'j-1',
        title: 'JSON Item',
        url: 'https://example.com/j-1',
        summary: 'Short',
        content_html: '<p onmouseover="x()">Hi</p><a href="javascript:void(0)">Link</a>',
        date_published: '2026-05-01T12:00:00Z',
        date_modified: '2026-05-01T13:00:00Z',
        authors: [{ name: 'Sam' }],
        tags: ['json', 'feed'],
        attachments: [
          {
            url: 'https://cdn.example.com/f.mp3',
            mime_type: 'audio/mpeg',
            size_in_bytes: 2048,
            title: 'Audio',
            duration_in_seconds: 120,
          },
        ],
      },
    ],
  })

  const errs = {}
  const tryErr = (k, fn) => {
    try {
      fn()
    } catch (e) {
      errs[k] = {
        isFeedParseError: e instanceof FeedParseError,
        message: e.message,
        format: e.format ?? null,
      }
    }
  }
  tryErr('empty', () => parseFeed('   '))
  tryErr('unknown', () => parseFeed('hello plain text'))
  tryErr('badJson', () => parseFeed('{not json', { format: 'json-feed' }))

  console.log(
    JSON.stringify(
      normalize({
        detected: [
          detectFeedFormat(rssDoc, undefined),
          detectFeedFormat(atomDoc, 'application/atom+xml'),
          detectFeedFormat(rdfDoc, undefined),
          detectFeedFormat(jsonDoc, 'application/feed+json'),
          detectFeedFormat('plain', undefined) ?? null,
        ],
        sanitized: sanitizeHtml(
          '<p onclick="a()" onerror=bad>ok</p><script>x</script><style>y</style><a href="javascript:alert(1)">z</a>',
        ),
        parsedRss: parseFeed(rssDoc),
        parsedRssUnsanitized: parseFeed(rssDoc, { sanitizeHtml: false }),
        parsedAtom: parseFeed(atomDoc),
        parsedRdf: parseFeed(rdfDoc),
        parsedJson: parseFeed(jsonDoc),
        errs,
      }),
    ),
  )
}
