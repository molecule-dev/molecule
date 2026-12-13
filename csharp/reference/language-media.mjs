import * as ocr from '@molecule/api-ocr-llm'
import * as speech from '@molecule/api-ai-speech-llm'
import { createHash } from 'node:crypto'
const rows = []
async function run(kind, config, options, length, answer) {
  const record = { kind, config, options, length, answer, calls: [], outcome: {} }
  const ai = {
    async *chat(params) {
      const part = params.messages[0].content[0]
      part.data = createHash('sha256').update(part.data).digest('hex')
      record.calls.push(params)
      if (answer === null) yield { type: 'error', message: 'bad response', errorKey: 'test.error' }
      else {
        yield { type: 'text', content: answer.slice(0, 5) }
        yield { type: 'text', content: answer.slice(5) }
      }
    },
  }
  const data = Buffer.alloc(length + 8, 137).subarray(3, length + 3)
  try {
    if (kind === 'ocr')
      record.outcome.value = await ocr
        .createProvider({ ...config, ai })
        .recognize({ data, mimeType: 'image/png' }, options)
    else
      record.outcome.value = await speech
        .createProvider({ ...config, ai })
        .transcribe({ ...options, audio: data })
  } catch (e) {
    record.outcome = { error: e.message, errorKey: e.errorKey }
  }
  rows.push(record)
}
for (const kind of ['ocr', 'speech']) {
  for (const length of [0, 5, 2049, 64001, 65537, 2048001]) await run(kind, {}, {}, length, 'ok')
  for (const config of [
    {},
    {
      language: 'es',
      instructions: 'Keep punctuation.',
      model: 'm',
      temperature: 0.3,
      maxOutputTokens: 2049,
    },
  ]) {
    for (const answer of [
      '',
      '  result\n goes here  ',
      '```text\nfirst\nsecond\n```',
      '```txt\nmissing',
      'before\n SPEAKER_00: Hi\n\nnext\n**speaker 2**: yes\nspeaker-1: ok',
      'speaker3: abc',
      null,
    ]) {
      for (const options of [
        {},
        {
          language: 'en',
          diarize: true,
          maxSpeakers: 3,
          prompt: 'names',
          temperature: 0.7,
          model: 'other',
        },
      ])
        await run(kind, config, options, 11, answer)
    }
  }
}
for (const responseFormat of ['srt', 'vtt', 'verbose_json', 'text'])
  await run('speech', {}, { responseFormat }, 14, 'hello')
for (const filename of [
  'a.MP3',
  'file.mpga',
  'a.mpeg',
  'mp4',
  'a.m4a',
  'file.aac',
  'a.ogg',
  'a.oga',
  't.opus',
  'webm',
  'a.flac',
  'file.wav',
  'unknown',
])
  await run('speech', {}, { filename }, 1, 'text')
console.log(JSON.stringify(rows))
