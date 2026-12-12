import * as mail from '@molecule/api-email-templates'
import * as i from '@molecule/api-i18n'
import { setTransport } from '@molecule/api-emails'
const variables = {
  appName: '<Ruby>',
  planName: '{{appName}}',
  userName: '"Sue" & Vera',
  amount: 42,
  period: 'month',
  manageUrl: 'https://example.test/a?b=1&c=2',
}
const defaults = mail.listTemplates()
const rendered = defaults.map((t) => mail.renderTemplate(t, variables))
const custom = {
  key: 'custom',
  subjectKey: 's',
  textKey: 't',
  defaultSubject: '{{ missing }}{{data}}',
  defaultText: '{{value}} / {{ other }} {{bool}}',
  htmlKey: 'h',
  defaultHtml:
    '<a href="{{value}}" title={{value}} {{value}}>{{value}}</a><script>{{value}}</script><img src={{value}}><style>{{value}}</style><a href="/path/{{value}}">x</a>',
}
const values = [
  ' <b> & " \' = ' + String.fromCharCode(96),
  'JaVa\nScript:alert(1)',
  'data:text/html,test',
  'tel:+1',
  'mailto:a@b',
  '/relative',
  'https://foo.test?q=x&y',
  '{{other}}',
  null,
]
const cases = values.map((value) => ({ value, data: { ok: 1 }, bool: false }))
const html = cases.map((vars) => mail.renderTemplate(custom, vars))
const plain = { ...custom, key: defaults[0].key }
delete plain.htmlKey
mail.registerTemplates([custom, plain])
const list = mail.listTemplates()
const fallback = [
  i.hasProvider(),
  i.t('x', { foo: 'Y' }, { defaultValue: '{{ foo }} {{ no }}' }),
  i.hasProvider(),
]
i.addTranslations('en', { nested: { child: 'en' }, s: 'Hello {{value}}' })
i.addTranslations('fr', { child: 'z' }, 'nested')
i.addTranslations('fr', { 'nested.child': 'flat', s: 'Salut {{value}}' })
i.registerLocaleModule({ zhTW: { hello: '您好' }, skip: {}, more: [1] })
i.setLocale('zh-TW')
const trace = [
  i.getLocale(),
  i.t('hello'),
  i.t('nested.child'),
  i.t('nested.child', {}, { locale: 'fr' }),
  i.getProvider().exists('s'),
  i.getProvider().getLocales(),
]
const options = {
  from: 'a@example.test',
  to: ['b@example.test'],
  variables: cases[1],
  locale: 'fr',
  cc: 'c@example.test',
  bcc: ['d@example.test'],
  replyTo: 'e@example.test',
}
setTransport({ sendMail: async (message) => ({ message }) })
const sent = await mail.sendTemplate('custom', options)
const simple = await mail.sendTemplate(plain.key, options)
mail.clearRegistry()
let unknown
try {
  await mail.sendTemplate('custom', options)
} catch (e) {
  unknown = e.message
}
console.log(
  JSON.stringify({
    variables,
    defaults,
    rendered,
    custom,
    cases,
    html,
    plain,
    list,
    fallback,
    trace,
    options,
    sent,
    simple,
    unknown,
    cleared: mail.listTemplates(),
  }),
)
