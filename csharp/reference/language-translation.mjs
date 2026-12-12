import * as t from '@molecule/api-ai-translation-llm'
const rows = [],
  masks = []
const protect = ['{n}', '{name}', '{name}.', '*.', 'a+b', '{n}', '']
for (const input of ['Hi {name}. {name} {n} {n}', 'no tokens', 'a+b*. {n}', '⟦7⟧'])
  for (const translated of ['⟦1⟧ ⟦0⟧', '⟦0⟧ ⟦0⟧', '⟦5⟧', 'none', '⟦0⟧', '⟦0⟧ ⟦2⟧ ⟦1⟧']) {
    const { masked, originals } = t.maskText(input, protect)
    masks.push({
      input,
      protect,
      translated,
      masked,
      originals,
      intact: t.tokensIntact(translated, originals),
      unmasked: t.unmaskText(translated, originals),
    })
  }
const languages = await t.createProvider().getSupportedLanguages()
for (const batchSize of [0, 2, 4, 40])
  for (const mode of [
    'ok',
    'malformed',
    'one',
    'missing',
    'extra',
    'error',
    'truncate',
    'duplicate',
  ]) {
    let calls = [],
      events = []
    const ai = {
      async *chat(options) {
        const index = calls.length
        calls.push(options)
        const strings = JSON.parse(options.messages[0].content).strings
        let translations = strings.map((s) => 'T: ' + s)
        if (mode === 'missing') translations[0] = 'lost'
        if (mode === 'extra' && index === 0) translations[0] += '⟦2⟧'
        if (mode === 'duplicate' && index === 0) translations[0] += '⟦0⟧'
        if (mode === 'truncate' && strings.length > 1) translations.pop()
        const text =
          mode === 'malformed' || (mode === 'one' && index === 0)
            ? 'invalid'
            : 'fence ' + JSON.stringify({ translations }) + ' end'
        let step =
          mode === 'error'
            ? [{ type: 'error', message: 'provider failed', errorKey: 'failed' }]
            : [
                { type: 'text', content: text.slice(0, 8) },
                { type: 'text', content: text.slice(8) },
              ]
        events.push(step)
        yield* step
      },
    }
    const config = {
      batchSize,
      ...(batchSize === 2 && { instructions: 'Be concise', model: 'test', temperature: 0.1 }),
    }
    const provider = t.createProvider({ ...config, ai })
    for (const input of [
      { text: [], targetLang: 'de' },
      { text: 'First {n}', targetLang: 'ja', protect },
      {
        text: ['Hello {name}.', 'Long ' + 'x'.repeat(270), 'a+b*.', '{n} {n}'],
        targetLang: 'pt-BR',
        sourceLang: 'en',
        protect,
        context: 'buttons',
      },
    ]) {
      calls = []
      events = []
      const outcome = {}
      try {
        outcome.value = await provider.translate(input)
      } catch (e) {
        outcome.error = e.message
        outcome.errorKey = e.errorKey
      }
      rows.push({
        batchSize,
        mode,
        config,
        input,
        calls,
        events,
        outcome,
        usage: (await provider.getUsage()).characterCount,
      })
    }
  }
console.log(JSON.stringify({ masks, rows, languages }))
