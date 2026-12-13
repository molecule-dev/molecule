import { TextractClient } from '@aws-sdk/client-textract'
import { TranslateClient } from '@aws-sdk/client-translate'
import { createProvider as ocr } from '@molecule/api-ocr-textract'
import { createProvider as translate } from '@molecule/api-ai-translation-amazon'
import { provider as mail, getSesClient } from '@molecule/api-emails-ses'
let calls, answer
TextractClient.prototype.send = async function (cmd) {
  calls.push({ Document: { Bytes: Buffer.from(cmd.input.Document.Bytes).toString('base64') } })
  return answer
}
TranslateClient.prototype.send = async function (cmd) {
  calls.push(cmd.input)
  return answer.shift()
}
getSesClient().send = async (cmd) => {
  const data = cmd.input
  const mime = Buffer.from(data.Content.Raw.Data).toString()
  calls.push({
    from: data.FromEmailAddress,
    to: data.Destination.ToAddresses,
    attachment: mime.includes('filename=note.txt') && mime.includes('aW5saW5l'),
    subject: mime.match(/^Subject: (.*)$/im)?.[1],
  })
  if (typeof answer === 'number')
    throw Object.assign(new Error('vendor detail'), { $metadata: { httpStatusCode: answer } })
  return answer
}
const out = { ocr: [], translate: [], mail: [] }
const img = { data: 'AAECA/8=', mimeType: 'image/png' }
const email = {
  from: 'test@example.org',
  to: ['a@example.org', 'b@example.org'],
  subject: 'Test',
  text: 'Body',
}
for (const [kind, entries] of Object.entries({
  ocr: [
    [
      img,
      {
        Blocks: [
          { BlockType: 'LINE', Text: 'Line one', Confidence: 80 },
          { BlockType: 'WORD', Text: 'Ignored' },
          { BlockType: 'LINE', Text: 'Line two', Confidence: 40 },
          { BlockType: 'LINE' },
        ],
      },
    ],
    [{ ...img, mimeType: 'image/jpg' }, {}],
    [{ ...img, mimeType: 'image/jpeg' }, { Blocks: [{ BlockType: 'LINE', Text: 'Hello' }] }],
    [{ ...img, mimeType: 'application/pdf' }, {}],
    [{ ...img, data: 'oversize' }, {}],
  ],
  translate: [
    [
      {
        text: 'Hello {{2}} {name} {n}',
        targetLang: 'fr',
        protect: ['{n}', '{name}', '{n}'],
        formality: 'more',
        glossaryId: 'test',
      },
      [{ TranslatedText: 'Bonjour {{ 3 }} {{4}} {{2}}', SourceLanguageCode: 'en' }],
    ],
    [
      { text: ['foo', 'bar'], targetLang: 'de', sourceLang: 'en', formality: 'prefer_less' },
      [{ TranslatedText: 'first' }, {}],
    ],
    [{ text: '👋', targetLang: 'fr' }, [{ TranslatedText: '👋' }]],
    [{ text: '', targetLang: 'en' }, []],
    [{ text: '🎵'.repeat(2501), targetLang: 'en' }, []],
    [
      null,
      [
        {
          Languages: [{ LanguageCode: 'en', LanguageName: 'English' }, { LanguageCode: 'fr' }, {}],
        },
      ],
    ],
  ],
  mail: [
    [
      { ...email, attachments: [{ filename: 'note.txt', content: 'inline' }] },
      { MessageId: 'attachment' },
    ],
    [email, { MessageId: 'test-id' }],
    [
      { ...email, cc: 'c@example.org', bcc: 'd@example.org', html: '<p>Body</p>' },
      { MessageId: 'second' },
    ],
    [email, 401],
    [email, 503],
    [email, {}],
  ],
})) {
  for (const [input, response] of entries) {
    calls = []
    answer = structuredClone(response)
    const c = { input, response, calls }
    try {
      if (kind === 'ocr')
        c.result = await ocr().recognize({
          ...input,
          data:
            input.data === 'oversize' ? Buffer.alloc(5242881) : Buffer.from(input.data, 'base64'),
        })
      else if (kind === 'translate') {
        const t = translate()
        c.result = input ? await t.translate(input) : await t.getSupportedLanguages()
        c.count = (await t.getUsage()).characterCount
      } else c.result = await mail.sendMail(input)
    } catch (e) {
      c.error = e.message
    }
    out[kind].push(c)
  }
}
console.log(JSON.stringify(out))
