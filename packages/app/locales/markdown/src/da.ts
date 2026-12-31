import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Danish. */
export const da: MarkdownTranslations = {
  'markdown.components.invalid':
    'components indeholder en post, der ikke er en React-komponent eller et elementnavn.',
  'markdown.components.unsupported':
    'marked-udbyderen kan ikke bruge components, fordi den returnerer en HTML-streng. Brug elementAttributes til at tilføje attributter.',
  'markdown.elementAttributes.invalidName': '"{{name}}" er ikke et attributnavn (på <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes kan ikke angive "{{name}}" på <{{element}}>: rendereren ejer den',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes navngiver <{{element}}>, som markdown ikke producerer',
  'markdown.footnotes.backToReference': 'Tilbage til reference {{reference}}',
  'markdown.footnotes.label': 'Fodnoter',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes skal være en record-, Map- eller resolverfunktion',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes for piece "{{pieceId}}" skal være et objektkort over HTML-attributter',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" er ikke et gyldigt attributnavn (på stykket "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'pieceAttributes-værdien for "{{name}}" på stykket "{{pieceId}}" skal være en streng, et boolsk tal eller et endeligt tal.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes kan ikke sætte "{{name}}" på stykket "{{pieceId}}": rendereren afviser det.',
}
