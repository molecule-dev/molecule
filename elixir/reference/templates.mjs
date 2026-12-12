import * as api from '@molecule/api-email-templates'
import { setTransport } from '@molecule/api-emails'
const defaults = api.listTemplates()
const variables = {
  appName: '<app>',
  planName: '{{appName}}',
  userName: 'Tom & "Jerry"',
  amount: 10.2,
  period: 'month',
  manageUrl: 'javascript:alert(1)',
  extra: true,
}
const cases = defaults.map((template) => ({ template, variables }))
const custom = {
  key: 'custom',
  subjectKey: 's',
  textKey: 't',
  defaultSubject: 'Hello {{ user }}!',
  defaultText: '{{ user }} {{ obj }} {{ unknown }} {{zero}} {{flag}} {{empty}}',
}
for (const user of [
  '<tag>\'&"\n',
  'javascript:alert(1)',
  'JaVa\nscript:test',
  'data:text/html,test',
  'tel:123',
  'mailto:a@example.com',
  'https://example.com/a?x=3&y=4',
  '/test',
  'a=b c',
  '{{obj}}',
  'xMoleculeValue0Endx',
]) {
  const vars = { user, obj: { count: 5 }, zero: 0, flag: false, empty: null }
  for (const html of [
    undefined,
    '<a href="{{user}}">{{user}}</a>',
    "<img src='{{user}}' title='{{user}}'>",
    '<a href=/prefixed/{{user}}>X</a>',
    '<img src={{user}}>',
    '<script>{{user}}</script><STYLE>{{user}}</STYLE>',
    '<div {{user}}>{{ user }}</div>',
    '<span title="a>b {{user}}">{{obj}}</span>',
  ]) {
    cases.push({
      template: { ...custom, ...(html ? { htmlKey: 'h', defaultHtml: html } : {}) },
      variables: vars,
    })
  }
}
for (const row of cases) row.expected = api.renderTemplate(row.template, row.variables)
api.registerTemplate(custom)
api.registerTemplates([
  { ...custom, key: defaults[1].key },
  { ...custom, defaultSubject: 'Hey {{user}}' },
])
const overrides = api.listTemplates()
const messages = []
setTransport({
  sendMail: async (m) => {
    messages.push(m)
    return { accepted: [m.to], rejected: [] }
  },
})
const options = {
  from: 'a@example.org',
  to: 'b@example.org',
  cc: ['copy@example.org'],
  bcc: 'bcc@example.org',
  replyTo: 'r@example.org',
  variables: { ...variables, user: 'Name' },
}
for (const key of ['custom', defaults[0].key]) await api.sendTemplate(key, options)
let missing
try {
  await api.sendTemplate('missing', options)
} catch (e) {
  missing = e.message
}
api.clearRegistry()
console.log(
  JSON.stringify({
    defaults,
    keys: api.TEMPLATE_KEYS,
    cases,
    custom,
    overrides,
    options,
    messages,
    missing,
    cleared: api.listTemplates(),
  }),
)
