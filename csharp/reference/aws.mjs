import { createProvider as amazon } from '@molecule/api-ai-translation-amazon'
import { createProvider as textract } from '@molecule/api-ocr-textract'
import { provider as mail, getSesClient } from '@molecule/api-emails-ses'
import { TranslateClient } from '@aws-sdk/client-translate'
import { TextractClient } from '@aws-sdk/client-textract'
process.env.AWS_SES_REGION = 'us-east-1'
const output = { translate: [], ocr: [], mail: [] }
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
for (const code of [200, 201, 204, 400, 403, 429, 500, 503, 0, -1])
  for (const extra of [
    {},
    { cc: ['cc@example.invalid'], bcc: ['hidden@example.invalid'], html: '<strong>Hello</strong>' },
  ]) {
    const message = {
      from: 'sender@example.invalid',
      to: ['one@example.invalid', 'two@example.invalid'],
      subject: 'message',
      text: 'Hi',
      ...extra,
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
      row.result = await mail.sendMail(message)
    } catch (e) {
      row.error = e.message
      row.status = e.status
      row.errorKey = e.errorKey
    }
    output.mail.push(row)
  }
console.log(JSON.stringify(output))
