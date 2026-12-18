import * as t from '@molecule/api-email-templates'
import * as i from '@molecule/api-i18n'
import { setTransport } from '@molecule/api-emails'
import * as users from '@molecule/api-locales-user'
const trace = []
const sampleDate = new Date('2026-04-25T10:37:42.000Z')
trace.push(
  i.hasProvider(),
  i.t('missing', { x: 'one' }, { defaultValue: '{{ x }} {{ two }}' }),
  i.t('missing', undefined, { defaultValue: '' }),
  i.t(
    'rich',
    { s: 'ok', n: 42, f: 3.5, b: true, bf: false, d: sampleDate },
    { defaultValue: '{{s}}|{{n}}|{{f}}|{{b}}|{{bf}}|{{d}}' },
  ),
  i.hasProvider(),
)
const provider = i.getProvider()
trace.push(i.hasProvider(), i.getLocale())
i.addLocale({ code: 'ar-EG', name: 'Arabic' })
i.addTranslations('en', {
  hello: 'Hello {{name}}',
  nested: { item: 'first' },
  'nested.item': 'literal',
})
i.addTranslations('ar-EG', { greet: 'مرحبا {{ name }}', more: { a: 'first' } }, 'group')
i.addTranslations('ar-EG', { more: { b: 'second' } }, 'group')
// Prototype pollution filtering
i.addTranslations('en', { safe: { a: '1' } })
i.addTranslations(
  'en',
  JSON.parse(
    '{"__proto__":{"polluted":"yes"},"constructor":{"x":"y"},"prototype":{"z":"w"},"safe":{"ok":"fine","__proto__":{"bad":"no"}}}',
  ),
)
trace.push(
  {}.polluted ?? null,
  i.t('safe.ok'),
  provider.exists('__proto__.polluted'),
  provider.exists('constructor.x'),
  provider.exists('prototype.z'),
  provider.exists('safe.__proto__.bad'),
)
i.setLocale('ar-EG')
trace.push(
  provider.getLocales(),
  provider.getDirection(),
  provider.exists('hello'),
  provider.exists('group.greet'),
)
for (const key of [
  'hello',
  'nested.item',
  'group.greet',
  'group.more.a',
  'group.more.b',
  'missing',
])
  trace.push(i.t(key, { name: 'test' }))
trace.push(
  i.t('missing', undefined, { defaultValue: '' }),
  i.t(
    'rich',
    { s: 'ok', n: 42, f: 3.5, b: true, bf: false, d: sampleDate },
    { defaultValue: '{{s}}|{{n}}|{{f}}|{{b}}|{{bf}}|{{d}}' },
  ),
)
try {
  i.setLocale('unknown')
} catch (e) {
  trace.push(e.message)
}
i.registerLocaleModule(users)
for (const locale of ['en', 'es', 'ar', 'de', 'zh-TW'])
  trace.push(i.t('user.error.invalidToken', {}, { locale }))
i.setLocale('en')

// Format checks across locales using top-level facade + provider.formatList + getPluralForm
const formats = []
for (const loc of ['en', 'fr', 'de', 'es', 'ar', 'ja', 'zh-TW']) {
  i.addLocale({ code: loc, name: loc })
  i.setLocale(loc)
  const nowMs = Date.now()
  formats.push({
    locale: loc,
    numDef: i.formatNumber(1234.56),
    numCur: i.formatNumber(1234.5, { style: 'currency', currency: 'USD' }),
    numCurNeg: i.formatNumber(-1234.5, { style: 'currency', currency: 'USD' }),
    numJpy: i.formatNumber(1234.5, { style: 'currency', currency: 'JPY' }),
    numCurMax0: i.formatNumber(1234.5, {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0,
    }),
    numPct: i.formatNumber(0.256, { style: 'percent' }),
    numGrpTrue: i.formatNumber(1234, { useGrouping: true }),
    numGrpFalse: i.formatNumber(1234, { useGrouping: false }),
    numFrac: i.formatNumber(5.1, { minimumFractionDigits: 2, maximumFractionDigits: 4 }),
    numUnit: i.formatNumber(42.5, { style: 'unit', unit: 'kilometer' }),
    numNaN: i.formatNumber(Number.NaN),
    numInf: i.formatNumber(Number.POSITIVE_INFINITY),
    numNegInf: i.formatNumber(Number.NEGATIVE_INFINITY),
    dateDef: i.formatDate(sampleDate),
    dateIso: i.formatDate('2026-04-25T10:37:42.000Z'),
    dateMs: i.formatDate(sampleDate.getTime()),
    dateShort: i.formatDate(sampleDate, { dateStyle: 'short' }),
    dateMed: i.formatDate(sampleDate, { dateStyle: 'medium' }),
    dateLong: i.formatDate(sampleDate, { dateStyle: 'long' }),
    dateFull: i.formatDate(sampleDate, { dateStyle: 'full' }),
    timeShort: i.formatDate(sampleDate, { timeStyle: 'short' }),
    dateTime: i.formatDate(sampleDate, { dateStyle: 'medium', timeStyle: 'short' }),
    dateRel: i.formatDate(new Date(nowMs - 2 * 3_600_000), { relative: true }),
    dateBad: i.formatDate('not-a-date'),
    dateNaN: i.formatDate(Number.NaN),
    relAutoSec: i.formatRelativeTime(Date.now() - 25_000),
    relAutoMin: i.formatRelativeTime(nowMs + 3 * 60_000),
    relAutoHour: i.formatRelativeTime(nowMs - 2 * 3_600_000),
    relAutoDayPast: i.formatRelativeTime(nowMs - 86_430_000),
    relAutoDayFuture: i.formatRelativeTime(nowMs + 86_430_000),
    relAutoMonth: i.formatRelativeTime(nowMs - 3 * 2_592_000_000),
    relAutoYear: i.formatRelativeTime(nowMs + 2 * 31_536_000_000),
    relUnitDay0: i.formatRelativeTime(nowMs, { unit: 'day' }),
    relUnitHours: i.formatRelativeTime(nowMs - 2 * 3_600_000, { unit: 'hours' }),
    relUnitWeek: i.formatRelativeTime(nowMs - 2 * 604_800_000, { unit: 'week' }),
    relNaN: i.formatRelativeTime(Number.NaN),
    listConj: provider.formatList(['A', 'B', 'C'], { type: 'conjunction' }),
    listDisj: provider.formatList(['A', 'B', 'C'], { type: 'disjunction' }),
    listUnit: provider.formatList(['A', 'B', 'C'], { type: 'unit' }),
    listTwo: provider.formatList(['A', 'I']),
    listOne: provider.formatList(['A']),
    listEmpty: provider.formatList([]),
    plural: [0, 1, 2, 5, Number.NaN, Number.POSITIVE_INFINITY].map((n) => i.getPluralForm(n, loc)),
  })
}
i.setLocale('en')

const defaults = t.listTemplates()
const variables = Object.fromEntries(
  defaults.flatMap((d) => d.variables ?? []).map((k) => [k, '<' + k + ' & "x">']),
)
const examples = defaults.map((d) => t.renderTemplate(d, variables))
const custom = {
  key: 'special',
  subjectKey: 's',
  textKey: 't',
  htmlKey: 'h',
  defaultSubject: '{{ title }} {{missing}}',
  defaultText: '{{title}} {{data}} {{nil}}',
  defaultHtml: '<a href="{{url}}" title={{title}}>{{data}} {{title}}</a>',
}
const values = {
  title: '\'foo = <&>" {{nested}}',
  nil: null,
  data: { count: 5, x: true },
  url: 'https://example.org/?x=1&b=2',
}
const cases = []
for (const url of [
  'http://a',
  'HTTPS://a',
  '/local',
  'tel:123',
  'mailto:a',
  'bad:hello',
  'da ta:text/html',
  'java\nscript:bad',
  '//host',
]) {
  for (const html of [
    custom.defaultHtml,
    '<form action={{url}}><i {{title}}>{{title}}</i></form>',
    "<img src='{{url}}' alt='{{title}}'>",
    '<a href="https://base/{{url}}">{{title}}</a>',
    ...['script', 'style', 'iframe', 'plaintext', 'noframes', 'xmp', 'noembed'].map(
      (s) => '<' + s + '>{{title}}</' + s + '>{{title}}',
    ),
  ]) {
    const vars = { ...values, url }
    cases.push([html, url, t.renderTemplate({ ...custom, defaultHtml: html }, vars)])
  }
}
t.registerTemplates([custom, { ...custom, key: defaults[0].key }])
const registered = t.listTemplates()
i.addTranslations('fr', { s: 'Bonjour {{title}}' })
let message
setTransport({
  sendMail: async (m) => {
    message = m
    return { accepted: ['success'], rejected: [] }
  },
})
const options = {
  from: { address: 'a@example.org' },
  to: [{ address: 'b@example.org' }],
  cc: [{ address: 'c@example.org' }],
  bcc: [{ address: 'd@example.org' }],
  replyTo: { address: 'e@example.org' },
  variables: values,
  locale: 'fr',
}
const sent = await t.sendTemplate('special', options)
t.clearRegistry()
let error
try {
  await t.sendTemplate('special', options)
} catch (e) {
  error = e.message
}
process.stdout.write(
  JSON.stringify({
    trace,
    formats,
    defaults,
    keys: t.TEMPLATE_KEYS,
    variables,
    examples,
    custom,
    values,
    cases,
    registered,
    options,
    message,
    sent,
    error,
    reset: t.listTemplates(),
  }),
)
