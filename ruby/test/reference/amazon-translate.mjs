import { TranslateClient } from '@aws-sdk/client-translate'
import { createProvider, resolveRegion } from '@molecule/api-ai-translation-amazon'
const calls = []
TranslateClient.prototype.send = async function (command) {
  calls.push(command.input)
  if ('DisplayLanguageCode' in command.input)
    return {
      Languages: [
        { LanguageCode: 'en', LanguageName: 'English' },
        { LanguageCode: 'fr', LanguageName: 'fr' },
      ],
    }
  return {
    TranslatedText: command.input.Text.replace(/\{\{(\d+)\}\}/g, '{{ $1 }}'),
    SourceLanguageCode:
      command.input.SourceLanguageCode === 'auto' ? 'en' : command.input.SourceLanguageCode,
  }
}
const p = createProvider({ region: 'us-west-1' })
const events = []
for (const [i, text] of [
  [],
  ['simple', 'A&B <A> {{0}} A {{ 5 }} A&B'],
  'hi',
  'مرحبا',
  '🌷'.repeat(2500),
  '🌷'.repeat(2501),
  '',
  'अक्षर',
].entries()) {
  const arg = {
    text,
    targetLang: 'es',
    protect: ['A', 'A&B', '', '<A>', 'A'],
    formality: ['more', 'prefer_more', 'less', 'prefer_less', 'default'][i],
    ...(i % 2 ? { sourceLang: 'fr', glossaryId: 'terms' } : {}),
  }
  const event = { arg }
  try {
    event.result = await p.translate(arg)
  } catch (e) {
    event.error = e.message
  }
  events.push(event)
}
const languages = await p.getSupportedLanguages()
console.log(
  JSON.stringify({
    events,
    calls,
    languages,
    characters: (await p.getUsage()).characterCount,
    region: resolveRegion({ region: 'us-west-1' }),
  }),
)
