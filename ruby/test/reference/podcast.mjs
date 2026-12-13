import * as p from '@molecule/api-feed-podcast'
const title = 'Music 🎶 & <news> "live"'
const link = 'https://example.org/a?x=3&y=4'
const description = "one ]]> two ]]> three\n'quoted'"
const lastBuildDate = '2026-03-08T02:03:04-07:00'
const enclosure = { url: link, length: 3456.7, type: 'audio/mp3' }
const simple = { title, guid: "it's & me", enclosure }
const full = {
  ...simple,
  description,
  link,
  author: 'host & guest',
  publishedAt: lastBuildDate,
  imageUrl: link,
  contentEncoded: description,
  durationSeconds: 3601.5,
  episodeNumber: 0,
  seasonNumber: 3,
  episodeType: 'trailer',
  explicit: false,
  transcripts: [
    { url: link, type: 'text/plain', language: 'en', rel: 'captions' },
    { url: link, type: 'text/vtt' },
  ],
}
const base = { title, link, description, lastBuildDate, episodes: [] }
const show = {
  ...base,
  language: 'de',
  copyright: '©',
  feedUrl: link,
  author: 'artist',
  imageUrl: link,
  categories: [{ text: 'Music' }, { text: 'News', subText: 'World' }],
  explicit: true,
  type: 'serial',
  owner: { name: 'someone', email: 'host@example.org' },
  episodes: [
    simple,
    full,
    {
      ...full,
      description: '',
      explicit: true,
      durationSeconds: 0,
      enclosure: { ...enclosure, length: -2 },
    },
  ],
}
const rows = []
for (const data of [base, show])
  for (const options of [
    {},
    { includePodcastNamespace: false },
    { buildDate: '2025-01-02T03:04:05Z' },
  ]) {
    const handler = p.createPodcastFeedHandler({
      load: (id) => (id === 'ok' ? data : null),
      serializerOptions: options,
    })
    for (const id of ['ok', 'missing'])
      rows.push({ data, options, id, result: await handler({ params: { id } }) })
  }
const checks = []
for (const [method, values] of Object.entries({
  formatItunesDuration: [
    -1,
    0,
    1.5,
    59.9,
    60,
    3599,
    3600,
    600000,
    ...Array.from({ length: 64 }, (_, i) => 1234.5 * i),
  ],
  formatRfc822: [lastBuildDate, 'not a date'],
  escapeXml: [title, null, description],
  wrapCdata: [title, null, description],
})) {
  for (const value of values) {
    let result
    try {
      result = p[method](value)
    } catch (e) {
      result = e.message
    }
    checks.push({ method, value, result })
  }
}
console.log(JSON.stringify({ rows, checks }))
