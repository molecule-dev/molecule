import * as templates from '@molecule/api-email-templates'
import * as mail from '@molecule/api-emails'
import { addTranslations } from '@molecule/api-i18n'

const transport = { before: mail.hasTransport() }
try {
  mail.getTransport()
} catch (error) {
  transport.error = error.message
}
const sent = []
mail.setTransport({
  async sendMail(message) {
    sent.push(message)
    return { accepted: [message.to], rejected: [], messageId: String(sent.length) }
  },
})
transport.after = mail.hasTransport()
transport.receipt = await mail.sendMail({ to: 'recipient@example.test', subject: 'notice' })

const defaults = templates.listTemplates()
const variables = {
  userName: 'Ada <b> & "quotes" \' {{amount}} xMoleculeValue1Endx',
  planName: 'Developer',
  amount: 25,
  period: 'month',
  appName: 'App',
  manageUrl: 'https://example.test/a?x=3&y=4',
}
const custom = {
  key: 'custom',
  subjectKey: 'example.subject',
  defaultSubject: 'Hello {{ userName }}',
  textKey: 'example.text',
  defaultText: '{{note}} {{amount}} {{missing}}',
  htmlKey: 'example.html',
  defaultHtml:
    '<p>{{userName}}</p><a title="> test" href="{{manageUrl}}">{{note}}</a><img src={{manageUrl}} alt={{userName}}><style>{{userName}}</style>',
}
const override = { ...custom, key: defaults[0].key, htmlKey: undefined }
templates.registerTemplates([custom, override])
const registered = templates.listTemplates()
const rendering = [...defaults, custom, override, { ...custom, defaultHtml: undefined }].flatMap(
  (template) =>
    [
      {},
      variables,
      { ...variables, manageUrl: 'java\nscript:blocked', note: { message: 'A & B <C>' } },
      { ...variables, manageUrl: '/path', amount: false, note: [1, 2] },
    ].map((values) => ({ template, values, expected: templates.renderTemplate(template, values) })),
)
const options = {
  from: 'sender@example.test',
  to: 'recipient@example.test',
  cc: ['copy@example.test'],
  bcc: 'hidden@example.test',
  replyTo: 'support@example.test',
  variables,
}
const receipts = []
for (const key of [custom.key, override.key, defaults[1].key]) {
  receipts.push({ key, result: await templates.sendTemplate(key, options) })
}
let missing
try {
  await templates.sendTemplate('missing', options)
} catch (error) {
  missing = error.message
}
templates.clearRegistry()
const cleared = templates.listTemplates()
const translations = {
  'example.subject': 'Bonjour {{userName}}',
  'example.html': '<p>{{ userName }}</p>',
}
addTranslations('fr', translations)
const localized = templates.renderTemplate(custom, variables, 'fr')
process.stdout.write(
  JSON.stringify({
    transport,
    sent,
    receipts,
    options,
    missing,
    defaults,
    keys: templates.TEMPLATE_KEYS,
    registered,
    cleared,
    rendering,
    custom,
    override,
    localized,
    translations,
  }),
)
