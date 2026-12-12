import * as t from '@molecule/api-email-templates'
import * as i from '@molecule/api-i18n'
import { setTransport } from '@molecule/api-emails'
import * as users from '@molecule/api-locales-user'
const trace = []
trace.push(
  i.hasProvider(),
  i.t('missing', { x: 'one' }, { defaultValue: '{{ x }} {{ two }}' }),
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
try {
  i.setLocale('unknown')
} catch (e) {
  trace.push(e.message)
}
i.registerLocaleModule(users)
for (const locale of ['en', 'es', 'ar', 'de', 'zh-TW'])
  trace.push(i.t('user.error.invalidToken', {}, { locale }))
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
