import * as t from '@molecule/api-email-templates'
import { setTransport } from '@molecule/api-emails'
const samples = [
  {},
  {
    userName: 'Hi <script>& "World"',
    appName: 'App {{paid}}',
    amount: 23.5,
    planName: "O'Brien",
    manageUrl: 'https://example.test/a?b=1&c=2',
    period: 'month',
  },
]
const rows = [t.TEMPLATE_KEYS, t.defaultTemplates, t.listTemplates().map((v) => v.key)]
for (const template of t.listTemplates())
  for (const vars of samples) rows.push(t.renderTemplate(template, vars))
const custom = {
  key: 'custom',
  subjectKey: 's',
  defaultSubject: '{{ x }} {{missing}}',
  textKey: 't',
  defaultText: '{{x}} {{y}}',
  htmlKey: 'h',
  defaultHtml:
    '<p>{{x}}</p><a href="{{x}}" title="{{x}}">{{x}}</a><img src={{x}}><script>{{x}}</script><style>{{x}}</style><a href="/p/{{x}}"></a>',
  variables: ['x', 'y'],
}
t.registerTemplate(custom)
t.registerTemplates([
  { ...custom, key: 'subscription.started' },
  { ...custom, key: 'two' },
])
rows.push(
  t.listTemplates().map((v) => v.key),
  t.getTemplate('custom') === custom,
)
for (const x of [
  'Hello world=`',
  'java\nscript:bad',
  'mailto:hello@test.example',
  'tel:123',
  'data:text/plain,bad',
  '<>&"\\\'',
  '{{y}}',
  null,
  42,
  false,
  { a: 1 },
]) {
  rows.push(t.renderTemplate(custom, { x, y: 'next' }))
}
setTransport({
  sendMail: async (m) => {
    rows.push(m)
    return { accepted: ['x'], rejected: [], messageId: 'sent' }
  },
})
const envelope = {
  from: { address: 'from' },
  to: [{ address: 'to' }],
  cc: [{ address: 'cc' }],
  bcc: [{ address: 'bcc' }],
  replyTo: { address: 'reply' },
  variables: { x: 'ok' },
}
rows.push((await t.sendTemplate('custom', envelope)).messageId)
try {
  await t.sendTemplate('missing', envelope)
} catch (e) {
  rows.push(e.message)
}
t.clearRegistry()
rows.push(
  t.listTemplates().map((v) => v.key),
  t.getTemplate('custom') ?? null,
)
console.log(JSON.stringify(rows))
