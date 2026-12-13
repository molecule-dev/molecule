import { getSesClient, sendMail } from '@molecule/api-emails-ses'
process.env.AWS_SES_REGION = 'us-east-1'
process.env.AWS_SES_ENDPOINT = 'https://email.invalid'
process.env.AWS_EC2_METADATA_DISABLED = 'true'
const client = getSesClient()
const plain = { from: 'a@example.org', to: 'b@example.org', subject: 'Plain', text: 'Hi' }
const full = {
  ...plain,
  from: { name: 'Alice Brown', address: 'a@example.org' },
  to: [{ name: 'Bob', address: 'b@example.org' }, 'two@example.org'],
  cc: 'cc@example.org',
  bcc: 'blind@example.org',
  html: '<b>Hi</b>',
  attachments: [{ filename: 'note.txt', content: 'sample text', contentType: 'text/plain' }],
}
const cases = []
for (const [mode, message] of [
  ['plain', plain],
  ['full', full],
  ['custom', plain],
  ['missing', plain],
  ['error', plain],
  ['credentials', plain],
  ['http', plain],
  ['path', { ...plain, attachments: [{ filename: 'note', path: 'not-allowed.txt' }] }],
]) {
  const sample = { mode, message }
  client.send = async (command) => {
    const { Destination, FromEmailAddress, Content } = command.input
    sample.request = {
      from: FromEmailAddress,
      to: Destination.ToAddresses,
      bcc: /^bcc:/im.test(Content.Raw.Data.toString()),
    }
    if (mode === 'credentials')
      throw Object.assign(Error('sensitive'), { name: 'CredentialsProviderError' })
    if (mode === 'http')
      throw Object.assign(Error('sensitive'), { $metadata: { httpStatusCode: 403 } })
    if (mode === 'error') throw Error('sensitive')
    return {
      MessageId: mode === 'missing' ? '' : mode === 'custom' ? 'id@other.invalid' : 'receipt',
    }
  }
  try {
    sample.value = await sendMail(message)
  } catch (e) {
    sample.error = { message: e.message, status: e.status, errorKey: e.errorKey }
  }
  cases.push(sample)
}
console.log(JSON.stringify(cases))
