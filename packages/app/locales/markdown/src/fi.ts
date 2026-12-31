import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Finnish. */
export const fi: MarkdownTranslations = {
  'markdown.components.invalid':
    'components sisältää merkinnän, joka ei ole React-komponentti eikä elementin nimi.',
  'markdown.components.unsupported':
    'marked-tarjoaja ei voi käyttää components-asetusta, koska se palauttaa HTML-merkkijonon. Lisää attribuutteja elementAttributes-asetuksella.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" ei ole attribuutin nimi (elementissä <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes ei voi asettaa "{{name}}" elementtiin <{{element}}>: renderöijä omistaa sen',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes nimeää elementin <{{element}}>, jota markdown ei tuota',
  'markdown.footnotes.backToReference': 'Takaisin viitteeseen {{reference}}',
  'markdown.footnotes.label': 'Alaviitteet',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes-arvojen on oltava tietue-, kartta- tai ratkaisijafunktio',
  'markdown.pieceAttributes.invalidMap':
    'Kappaleen "{{pieceId}}" pieceAttribuuttien on oltava HTML-attribuuttien objektikartta.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" ei ole kelvollinen attribuutin nimi (kappaleelle "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Kappaleen "{{name}}" "{{pieceId}}" kohteelle määritetyn pieceAttributes-arvon on oltava merkkijono, totuusarvo tai äärellinen luku.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes ei voi asettaa "{{name}}" arvoa kappaleelle "{{pieceId}}": renderöintiohjelma hylkää sen',
}
