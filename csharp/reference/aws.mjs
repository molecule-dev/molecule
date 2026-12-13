import { createProvider as amazon } from '@molecule/api-ai-translation-amazon'
import { createProvider as textract } from '@molecule/api-ocr-textract'
import { provider as mail, getSesClient } from '@molecule/api-emails-ses'
import { bond } from '@molecule/api-bond'
import { resetBondFailureThrottleForTests } from '@molecule/api-analytics'
import { TranslateClient } from '@aws-sdk/client-translate'
import { TextractClient } from '@aws-sdk/client-textract'
process.env.AWS_SES_REGION = 'us-east-1'
const tracked = []
bond('analytics', {
  async identify() {},
  async track(event) {
    tracked.push({
      name: event.name,
      bond: event.properties?.bond,
      operation: event.properties?.operation,
      errorName: event.properties?.errorName,
    })
  },
  async page() {},
})
function takeTelemetry() {
  resetBondFailureThrottleForTests()
  return tracked.splice(0, tracked.length)
}
const output = { translate: [], ocr: [], mail: [], sesRegions: [] }
const langs = [{ LanguageCode: 'en', LanguageName: 'English' }, { LanguageCode: 'es' }, {}]
for (const formality of [undefined, 'default', 'more', 'less', 'prefer_more', 'prefer_less'])
  for (const sourceLang of [undefined, 'it'])
    for (const text of [
      'hello 🐦 $thing',
      ['{{ 3 }} $thing', 'hey $thing X'],
      '',
      [],
      ['abc', ''],
      '猫'.repeat(3334),
      'x'.repeat(10000),
    ]) {
      const calls = []
      const provider = amazon({ region: 'us-east-1' })
      TranslateClient.prototype.send = async (command) => {
        if (command.constructor.name === 'ListLanguagesCommand') return { Languages: langs }
        const req = command.input
        calls.push(req)
        return {
          TranslatedText: req.Text.replace('{{4}}', '{{ 4 }}') + '!',
          SourceLanguageCode: sourceLang ? 'de' : undefined,
        }
      }
      const input = {
        text,
        sourceLang,
        targetLang: 'fr',
        protect: ['$thing', '$', 'X'],
        formality,
        ...(sourceLang ? { glossaryId: 'terms' } : {}),
      }
      const row = { input, calls }
      try {
        row.result = await provider.translate(input)
      } catch (e) {
        row.error = e.message
      }
      row.characters = (await provider.getUsage()).characterCount
      row.languages = await provider.getSupportedLanguages()
      output.translate.push(row)
    }
for (const mimeType of [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/bmp',
  'image/tiff',
  'application/pdf',
  'text/plain',
  '',
])
  for (const size of [0, 5, 5242880, 5242881])
    for (const Blocks of [
      undefined,
      [],
      [{ BlockType: 'LINE', Text: 'a' }],
      [
        { BlockType: 'WORD', Text: 'skip', Confidence: 100 },
        { BlockType: 'LINE', Text: 'one', Confidence: 94 },
        { BlockType: 'LINE', Confidence: 71 },
        { BlockType: 'LINE', Text: 'two' },
      ],
    ]) {
      const row = { mimeType, size, Blocks }
      TextractClient.prototype.send = async (command) => {
        row.bytes = command.input.Document.Bytes.length
        return { Blocks }
      }
      try {
        row.result = await textract({ region: 'us-east-1' }).recognize({
          data: Buffer.alloc(size),
          mimeType,
        })
      } catch (e) {
        row.error = e.message
      }
      output.ocr.push(row)
    }
takeTelemetry()
for (const code of [200, 201, 204, 400, 403, 429, 500, 503, 0, -1])
  for (const extra of [
    {},
    {
      from: { address: 'sender@example.invalid', name: 'Sender Name' },
      to: [{ address: 'one@example.invalid', name: 'One' }, 'two@example.invalid'],
      cc: ['cc@example.invalid'],
      bcc: ['hidden@example.invalid'],
      replyTo: { address: 'reply@example.invalid', name: 'Support' },
      html: '<strong>Hello</strong><img src="cid:badge1">',
      attachments: [
        {
          filename: 'raw.bin',
          contentKind: 'bytes',
          contentData: [1, 2, 255],
          contentType: 'application/octet-stream',
        },
        {
          filename: 'hex.txt',
          contentKind: 'hex',
          contentData: Buffer.from('ok').toString('hex'),
          encoding: 'hex',
          contentType: 'text/plain',
        },
        {
          filename: 'badge.png',
          contentKind: 'bytes',
          contentData: [7, 8],
          contentType: 'image/png',
          cid: 'badge1',
        },
      ],
    },
  ]) {
    const message = {
      from: 'sender@example.invalid',
      to: ['one@example.invalid', 'two@example.invalid'],
      subject: 'message',
      text: 'Hi',
      ...extra,
    }
    const wireMessage = {
      ...message,
      attachments: message.attachments?.map((a) =>
        a.contentKind === 'bytes'
          ? {
              filename: a.filename,
              content: Buffer.from(a.contentData),
              contentType: a.contentType,
              cid: a.cid,
            }
          : {
              filename: a.filename,
              content: a.contentData,
              encoding: a.encoding,
              contentType: a.contentType,
              cid: a.cid,
            },
      ),
    }
    const row = { message, code }
    getSesClient().send = async (command) => {
      row.from = command.input.FromEmailAddress
      row.to = command.input.Destination.ToAddresses
      row.mime = command.input.Content.Raw.Data.toString()
      if (code === 200) return { MessageId: 'event' }
      if (code === 201) return { MessageId: 'event@example.invalid' }
      if (code === 204) return {}
      throw Object.assign(new Error('private upstream text'), {
        name: code === -1 ? 'CredentialsProviderError' : 'Failure',
        $metadata: { httpStatusCode: code },
      })
    }
    try {
      row.result = await mail.sendMail(wireMessage)
    } catch (e) {
      row.error = e.message
      row.status = e.status
      row.errorKey = e.errorKey
    }
    row.telemetry = takeTelemetry()
    output.mail.push(row)
  }

// Blocked file-path attachment
{
  const row = {
    message: {
      from: 'sender@example.invalid',
      to: ['one@example.invalid'],
      subject: 'blocked',
      text: 'Hi',
      attachments: [{ filename: 'secret.txt', contentKind: 'path', path: '/etc/hosts' }],
    },
    code: 200,
    blockedFile: true,
  }
  getSesClient().send = async () => ({ MessageId: 'should-not-run' })
  try {
    await mail.sendMail({
      from: 'sender@example.invalid',
      to: ['one@example.invalid'],
      subject: 'blocked',
      text: 'Hi',
      attachments: [{ filename: 'secret.txt', path: '/etc/hosts' }],
    })
  } catch (e) {
    row.error = e.message
    row.status = e.status
    row.errorKey = e.errorKey
  }
  row.telemetry = takeTelemetry()
  output.mail.push(row)
}

// Non-us-east-1 region (eu-west-1 -> @eu-west-1.amazonses.com) + AWS_SES_ENDPOINT
{
  const sesProviderUrl = new URL('./provider.js', import.meta.resolve('@molecule/api-emails-ses'))
  process.env.AWS_SES_REGION = 'eu-west-1'
  process.env.AWS_SES_ENDPOINT = 'http://127.0.0.1:4566'
  const euMod = await import(sesProviderUrl.href + '?v=eu')
  const euClient = euMod.getSesClient()
  const resolvedRegion = await euClient.config.region()
  const resolvedEndpoint = euClient.config.endpoint ? await euClient.config.endpoint() : null
  let capturedFrom
  euClient.send = async (command) => {
    capturedFrom = command.input.FromEmailAddress
    return { MessageId: 'eu-msg' }
  }
  const euResult = await euMod.sendMail({
    from: { address: 'eu@example.invalid', name: 'EU Sender' },
    to: ['to@example.invalid'],
    subject: 'EU',
    text: 'Hello EU',
  })
  output.sesRegions.push({
    region: resolvedRegion,
    endpointHost: resolvedEndpoint?.hostname,
    endpointPort: resolvedEndpoint?.port,
    from: capturedFrom,
    result: euResult,
    telemetry: takeTelemetry(),
  })
}
console.log(JSON.stringify(output))
