import * as p from '@molecule/api-feed-podcast'
const rows = []
const title = 'Music & "Drama" <楽> 🌎',
  description = "]]> <a>']]>&"
const lastBuildDate = '2026-03-04T19:21:02.321-05:00'
for (let n = 0; n < 64; n++) {
  const minimal = {
    title,
    guid: String(n),
    enclosure: { url: 'https://example.test/a?b=c&d=e', length: n - 0.5, type: 'audio/mp3' },
  }
  const full = {
    ...minimal,
    link: 'https://example.test',
    description: n % 2 ? description : '',
    author: title,
    contentEncoded: description,
    imageUrl: 'https://example.test/logo',
    durationSeconds: n * 119.5,
    episodeNumber: n,
    seasonNumber: 0,
    publishedAt: '2024-02-29',
    episodeType: 'trailer',
    explicit: n % 2 === 0,
    transcripts: [
      { url: 'captions?<&', type: 'text/vtt', language: 'en', rel: 'captions' },
      { url: 'full', type: 'text/plain' },
    ],
  }
  const data = {
    title,
    link: 'https://example.test',
    description,
    lastBuildDate,
    episodes: n % 2 ? [minimal, full] : [full],
    ...(n % 3
      ? {
          author: title,
          language: 'fr',
          imageUrl: 'logo&',
          categories: [{ text: 'Rock' }, { text: 'News', subText: '<world>' }],
          explicit: n % 5 !== 0,
          type: 'serial',
          owner: { name: title, email: 'test@example.test' },
          feedUrl: 'feed?x&y',
          copyright: '© 2026',
        }
      : {}),
  }
  const options = {
    includePodcastNamespace: n % 4 !== 0,
    buildDate: n % 5 ? undefined : new Date(1000000000),
  }
  const handler = p.createPodcastFeedHandler({
    load: async (id) => (id === 'ok' ? data : null),
    serializerOptions: options,
  })
  rows.push({
    data,
    options,
    ok: await handler({ params: { id: 'ok' } }),
    missing: await handler({ params: { id: 'no' } }),
  })
}
const durations = []
for (const n of [
  -1,
  0,
  0.2,
  59.92,
  60,
  3599,
  3600,
  360000,
  ...Array.from({ length: 500 }, (_, i) => i * 301.234),
]) {
  try {
    durations.push([n, p.formatItunesDuration(n)])
  } catch (e) {
    durations.push([n, null, e.message])
  }
}
const dates = [
  '2026-01-03T22:00:00Z',
  '2001-02-03',
  'bad date',
  'Wed, 24 Jun 2026 10:00:00 GMT',
].map((x) => {
  try {
    return [x, p.formatRfc822(x)]
  } catch (e) {
    return [x, null, e.message]
  }
})
console.log(JSON.stringify({ rows, durations, dates }))
