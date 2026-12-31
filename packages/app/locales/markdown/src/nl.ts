import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Dutch. */
export const nl: MarkdownTranslations = {
  'markdown.components.invalid':
    'components bevat een item dat geen React-component en geen elementnaam is.',
  'markdown.components.unsupported':
    'De marked-provider kan components niet gebruiken, omdat hij een HTML-string retourneert. Gebruik elementAttributes om attributen toe te voegen.',
  'markdown.elementAttributes.invalidName': '"{{name}}" is geen attribuutnaam (op <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes kan "{{name}}" niet instellen op <{{element}}>: de renderer is er eigenaar van',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes noemt <{{element}}>, die markdown niet produceert',
  'markdown.footnotes.backToReference': 'Terug naar verwijzing {{reference}}',
  'markdown.footnotes.label': 'Voetnoten',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes moet een record, Map of resolverfunctie zijn.',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes voor stuk "{{pieceId}}" moet een objectmap van HTML-attributen zijn.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" is geen geldige attribuutnaam (voor stuk "{{pieceId}}").',
  'markdown.pieceAttributes.invalidValue':
    'De waarde van pieceAttributes voor "{{name}}" op stuk "{{pieceId}}" moet een tekenreeks, boolean of eindig getal zijn.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes kan "{{name}}" niet instellen op stuk "{{pieceId}}": de renderer weigert dit.',
}
