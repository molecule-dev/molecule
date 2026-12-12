import {
  createPodcastFeedHandler,
  formatItunesDuration,
  formatRfc822,
  escapeXml,
  wrapCdata,
} from '@molecule/api-feed-podcast'
const title = 'Music & "books" <authors> \'★\''
const link = 'https://example.test/?a=1&b=2'
const description = 'One ]]> two ]]> <br>'
const basic = {
  title,
  link,
  description,
  lastBuildDate: '2024-06-03T03:04:05.321-04:00',
  episodes: [],
}
const enclosure = { url: link, type: 'audio/mpeg', length: 4.7 }
const episode = { title, guid: '<x>', enclosure }
const full = {
  ...basic,
  author: title,
  language: 'de',
  copyright: title,
  feedUrl: link,
  imageUrl: link,
  categories: [{ text: title }, { text: 'News', subText: title }],
  owner: { name: title, email: 'abc@example.test' },
  type: 'serial',
  explicit: true,
  episodes: [
    episode,
    {
      ...episode,
      link,
      enclosure: { ...enclosure, length: -2 },
      description,
      contentEncoded: '<b>hi</b>',
      publishedAt: '2020-03-01',
      author: title,
      imageUrl: link,
      durationSeconds: 7321.1,
      episodeNumber: 0,
      seasonNumber: 3,
      episodeType: 'bonus',
      explicit: false,
      transcripts: [
        { url: link, type: 'text/plain' },
        { url: link, type: 'text/vtt', language: 'de', rel: 'captions' },
      ],
    },
  ],
}
const rows = []
for (const p of [null, basic, full])
  for (const options of [
    {},
    { includePodcastNamespace: false, buildDate: '2020-02-29T23:59:59Z' },
  ]) {
    const handler = createPodcastFeedHandler({
      load: (id) => (id === 'demo' ? p : null),
      serializerOptions: options,
    })
    rows.push({ p, options, result: await handler({ params: { id: 'demo' } }) })
  }
const attempt = (fn, v) => {
  try {
    return { v, result: fn(v) }
  } catch (e) {
    return { v, error: e.message }
  }
}
console.log(
  JSON.stringify({
    rows,
    durations: [-1, 0, 1.9, 59, 60, 3599, 3600, 360000].map((v) =>
      attempt(formatItunesDuration, v),
    ),
    dates: [
      '2024-01-01',
      '2024-02-29T00:00:00.000+01:00',
      'Sat, 01 Jan 2000 00:00:00 GMT',
      'not a date',
    ].map((v) => attempt(formatRfc822, v)),
    strings: [null, title, description, ''].map((v) => [v, escapeXml(v), wrapCdata(v)]),
  }),
)
