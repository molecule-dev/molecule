import { parseFeed, detectFeedFormat, sanitizeHtml } from '@molecule/api-feed-rss-parser'
import { serializeRss2, serializeAtom1, serializeJsonFeed } from '@molecule/api-feed-rss'
const html =
  '<style>p{color:red}</style><b onclick="run()">yes</b><script>drop()</script><a href="javascript:bad">link</a>'
const link = 'https://example.test/?x=1&y=2'
const authors = [{ name: 'Owner', email: 'a@example.test' }]
const itunes = { durationSeconds: 4560 }
const feed = {
  title: 'News & views',
  description: 'news',
  link,
  language: 'en',
  imageUrl: link,
  feedUrl: link,
  authors,
  itunes,
  updatedAt: '2024-01-02T03:04:05.000Z',
  items: [
    {
      id: 'one',
      title: 'A',
      link,
      authors,
      summary: html,
      content: html,
      categories: ['one', 'two'],
      itunes,
      enclosures: [
        { url: link, type: 'audio/mpeg', length: 300, durationSeconds: 4560, title: 'listen' },
      ],
      publishedAt: '2020-03-01',
    },
    { title: '', id: 'two' },
  ],
}
const cases = [
  serializeRss2(feed),
  serializeAtom1(feed),
  serializeJsonFeed(feed),
  '<rdf:RDF xmlns:rdf="urn:rdf"><channel><title>Channel</title><dc:language>fr</dc:language><dc:creator>A</dc:creator></channel><item><title>X</title><description><![CDATA[' +
    html +
    ']]></description><dc:date>2023-01-01</dc:date><dc:subject>tag</dc:subject><category>more</category></item></rdf:RDF>',
  '<rss><channel><item><title>Fallback</title><author>Author</author><dc:creator>Creator</dc:creator><itunes:category text="a"/><itunes:duration>2:03</itunes:duration><enclosure url="demo" length="-1"/></item></channel></rss>',
  '<feed><entry><link href="x"/><author><email>a@example.test</email></author><category label="foo"/></entry></feed>',
  JSON.stringify({
    title: 'No ids',
    items: [
      {},
      null,
      { external_url: link, content_text: html, tags: [1, 'a'], attachments: [{}, null] },
    ],
  }),
  '',
  'unknown',
]
const rows = []
for (const body of cases)
  for (const sanitizeHtml of [true, false]) {
    const row = { body, format: detectFeedFormat(body), sanitizeHtml }
    try {
      row.result = parseFeed(body, { sanitizeHtml })
    } catch (e) {
      row.error = e.message
    }
    rows.push(row)
  }
const strings = [
  null,
  html,
  '<style>x</style>',
  '<img onload=bad src=" javascript:test">',
  "<a href='JAVASCRIPT:run'>open</a>",
].map((s) => [s, sanitizeHtml(s)])
console.log(JSON.stringify({ rows, strings }))
