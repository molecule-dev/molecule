const result = {}
for (const kind of ['ocr', 'ai-speech']) {
  const { createProvider } = await import('@molecule/api-' + kind + '-llm')
  const cases = []
  for (const [index, answer] of [
    ' Hello world ',
    '```text\nLine 1\nLine 2\n```',
    'Intro\nSpeaker 00: hi\nmore\n**speaker-2**: bye',
    '',
    null,
    'unlabelled',
    'plain',
    'house',
  ].entries()) {
    const config =
      index === 0
        ? {}
        : {
            language: 'en',
            model: 'test',
            instructions: 'Use context.',
            temperature: 0.33,
            ...(index === 3 ? { maxOutputTokens: 100 } : {}),
          }
    const calls = []
    const ai = {
      async *chat(params) {
        calls.push(params)
        yield { type: 'start' }
        if (answer === null) {
          yield { type: 'error', errorKey: 'test.invalid', message: 'Bad request' }
          return
        }
        yield { type: 'text', content: answer.slice(0, 3) }
        yield { type: 'text', content: answer.slice(3) }
        yield { type: 'done' }
      },
    }
    const provider = createProvider({ ...config, ai })
    const bytes = Buffer.alloc(index === 1 ? 65539 : 5, 243)
    const options =
      index === 0
        ? {}
        : {
            filename: ['', 'a.ogg', 's.MP3', 'audio.flac', 'z', 'v.MP4', 't.wav', 'x.webm'][index],
            language: 'fr',
            prompt: 'Names',
            diarize: true,
            maxSpeakers: 3,
            temperature: 0,
            model: 'override',
            ...(index >= 6 ? { responseFormat: index === 6 ? 'srt' : 'vtt' } : {}),
          }
    const c = { calls, config, answer, options, length: bytes.length }
    try {
      c.result =
        kind === 'ocr'
          ? await provider.recognize({ data: bytes, mimeType: 'image/png' }, options)
          : await provider.transcribe({ audio: bytes, ...options })
    } catch (e) {
      c.error = e.message
      c.key = e.errorKey
    }
    cases.push(c)
  }
  result[kind] = cases
}
console.log(JSON.stringify(result))
