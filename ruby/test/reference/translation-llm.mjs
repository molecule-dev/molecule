import { createProvider } from '@molecule/api-ai-translation-llm'
async function translate(params, replies, config = {}) {
  const calls = []
  const ai = {
    async *chat(request) {
      calls.push(request)
      const reply = replies[calls.length - 1]
      if (!reply) throw new Error('missing scripted answer')
      if (reply.errorKey) {
        yield reply
        return
      }
      const content = typeof reply === 'string' ? reply : JSON.stringify({ translations: reply })
      yield { type: 'text', content: content.slice(0, 4) }
      yield { type: 'thinking', content: 'ignored' }
      yield { type: 'text', content: content.slice(4) }
    },
  }
  const provider = createProvider({ ...config, ai })
  let outcome
  try {
    outcome = await provider.translate(params)
  } catch (err) {
    if (!err.errorKey) throw err
    outcome = { message: err.message, errorKey: err.errorKey }
  }
  const usage = await provider.getUsage()
  return {
    params,
    replies,
    config,
    calls,
    outcome,
    count: usage.characterCount,
    unlimited: usage.characterLimit === Infinity,
  }
}
const common = {
  targetLang: 'fr',
  sourceLang: 'en',
  protect: ['{name}', '{{name}}', '%s'],
  context: 'A label',
}
const cases = [
  await translate(
    { ...common, text: ['Hi {{name}} %s', 'Bye %s', '🌿', 'OK'] },
    [['⟦1⟧ Salut ⟦0⟧', 'lost', '🌱'], ['Au revoir ⟦0⟧'], ['Oui']],
    { batchSize: 3, model: 'fixture', temperature: 0, instructions: 'Be concise.' },
  ),
  await translate({ text: ['a', 'b', 'c'], targetLang: 'pt-BR' }, [
    'invalid',
    ['wrong'],
    ['a1'],
    ['b2'],
    'prefix {"translations":["c3"]} suffix',
  ]),
  await translate({ ...common, text: 'Hi %s' }, [['⟦0⟧⟦0⟧'], ['last']]),
  await translate({ ...common, text: '%s' }, ['bad', 'bad']),
  await translate({ ...common, text: '%s' }, [['tentative'], 'bad']),
  await translate({ text: '🌳'.repeat(320), targetLang: 'es' }, [['árbol']]),
  await translate({ text: [], targetLang: 'it' }, []),
  await translate({ text: 'hi', targetLang: 'de' }, [
    { type: 'error', errorKey: 'ai.error.apiError', message: 'quota' },
  ]),
]
console.log(JSON.stringify({ cases, languages: await createProvider().getSupportedLanguages() }))
