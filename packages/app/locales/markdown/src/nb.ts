import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Norwegian Bokmål. */
export const nb: MarkdownTranslations = {
  'markdown.components.invalid':
    'components inneholder en oppføring som ikke er en React-komponent eller et elementnavn.',
  'markdown.components.unsupported':
    'marked-leverandøren kan ikke bruke components, fordi den returnerer en HTML-streng. Bruk elementAttributes til å legge til attributter.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" er ikke et attributtnavn (på <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes kan ikke angi "{{name}}" på <{{element}}>: rendereren eier den',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes navngir <{{element}}>, som markdown ikke produserer',
  'markdown.footnotes.backToReference': 'Tilbake til referanse {{reference}}',
  'markdown.footnotes.label': 'Fotnoter',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes må være en post-, kart- eller resolverfunksjon',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes for piece "{{pieceId}}" må være et objektkart med HTML-attributter',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" er ikke et gyldig attributtnavn (på artikkelen "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'pieceAttributes-verdien for "{{name}}" på stykket "{{pieceId}}" må være en streng, et boolsk tall eller et endelig tall.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes kan ikke sette "{{name}}" på brikken "{{pieceId}}": gjengivelsen avviser det.',
}
