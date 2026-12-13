import { parseFeed, detectFeedFormat, sanitizeHtml } from '@molecule/api-feed-rss-parser'
import { serializeFeed } from '@molecule/api-feed-rss'
const rows = [],
  errors = [],
  html = []
const samples = [
  'Text',
  '<b>ok</b>',
  '<script>skip()</script>yes',
  '<style>remove</style><p onclick="go()">text</p>',
  "<a href='javascript:x'>Hi</a>",
  'こんにちは 🌍',
]
for (const value of samples) html.push([value, sanitizeHtml(value)])
for (let i = 0; i < 42; i++) {
  const title = 'Item & 投稿 ' + i,
    content = samples[i % samples.length]
  const publishedAt = '2020-03-04T22:00:00Z'
  const authors = [{ name: 'Ada', email: 'user@example.test' }]
  const data = {
    title,
    description: 'Example',
    link: 'https://example.test/',
    feedUrl: 'https://example.test/news',
    language: 'en',
    authors,
    updatedAt: publishedAt,
    copyright: 'Example',
    imageUrl: 'https://example.test/image',
    itunes: { author: 'Test' },
    items: [
      {
        id: String(i),
        title,
        authors,
        content,
        summary: content,
        categories: ['A', 'B'],
        enclosures: [
          {
            url: 'https://example.test/item',
            length: i + 1,
            type: 'audio/mp3',
            durationSeconds: 46,
            title: 'recording',
          },
        ],
        publishedAt,
        itunes: { durationSeconds: i * 70 },
        link: 'https://example.test/recording',
      },
    ],
  }
  const xml = `<rdf:RDF xmlns:rdf="urn:rdf" xmlns:dc="urn:dc"><channel><title>Channel</title><dc:language>fr</dc:language></channel><item><title>Test ${i}</title><dc:date>${publishedAt}</dc:date><dc:subject>Food</dc:subject><description><![CDATA[${content}]]></description></item></rdf:RDF>`
  for (const body of [
    xml,
    ...['rss-2.0', 'atom-1.0', 'json-feed'].map((f) => serializeFeed(data, f)),
  ]) {
    const options = { sanitizeHtml: i % 5 !== 0 }
    rows.push({ body, options, format: detectFeedFormat(body), result: parseFeed(body, options) })
  }
}
for (const body of ['', '   ', 'plain text', 'unknown'])
  try {
    parseFeed(body)
  } catch (e) {
    errors.push([body, e.message])
  }
console.log(JSON.stringify({ rows, errors, html }))
