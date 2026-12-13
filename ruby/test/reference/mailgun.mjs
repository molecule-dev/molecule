import nodemailer from 'nodemailer'
import { sendMail } from '@molecule/api-emails-mailgun'
const domain = 'example.test'
const plain = { from: 'a@example.org', to: 'b@example.org', subject: 'Plain', text: 'Hi' }
const full = {
  ...plain,
  from: { name: 'Alice Brown', address: 'a@example.org' },
  to: [{ name: 'Bob, Jr.', address: 'b@example.org' }, 'two@example.org'],
  cc: 'cc@example.org',
  bcc: 'blind@example.org',
  replyTo: 'reply@example.org',
  html: '<b>Hi</b>',
  attachments: [{ filename: 'note.txt', content: 'sample text', contentType: 'text/plain' }],
}
let sample
nodemailer.createTransport = () => ({
  sendMail: async (payload) => {
    sample.payload = payload
    if (['refused', 'sandbox', 'production'].includes(sample.mode))
      throw Object.assign(Error('forbidden'), {
        status: 403,
        details: sample.mode === 'refused' ? 'denied' : 'sandbox denied',
      })
    return { messageId: 'receipt', message: 'Queued. Thank you.' }
  },
})
const samples = []
for (const [mode, message] of [
  ['no-key', plain],
  ['no-domain', plain],
  ['plain', plain],
  ['full', full],
  ['test', full],
  ['domain', plain],
  ['bad-address', { ...plain, to: 'x\ny' }],
  ['bad-subject', { ...plain, subject: 'a\rb' }],
  ['named', { ...plain, to: { name: 'Renée', address: 'r@example.org' } }],
  ['sandbox', plain],
  ['refused', plain],
  ['production', plain],
]) {
  process.env.MAILGUN_API_KEY = mode === 'no-key' ? '' : 'sample'
  process.env.MAILGUN_DOMAIN =
    mode === 'no-domain' ? '' : mode === 'domain' ? 'sandbox1.mailgun.org' : domain
  process.env.MAILGUN_TEST_MODE = String(['test', 'sandbox', 'refused'].includes(mode))
  sample = { mode, message }
  try {
    sample.value = await sendMail(message)
  } catch (error) {
    sample.error = { message: error.message, errorKey: error.errorKey }
  }
  samples.push(sample)
}
console.log(JSON.stringify(samples))
