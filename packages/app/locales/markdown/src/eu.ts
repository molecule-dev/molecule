import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Basque. */
export const eu: MarkdownTranslations = {
  'markdown.components.invalid':
    'components-ek React osagai edo elementu-izen ez den sarrera bat du.',
  'markdown.components.unsupported':
    'marked hornitzaileak ezin ditu components erabili, HTML katea itzultzen duelako. Erabili elementAttributes atributuak gehitzeko.',
  'markdown.elementAttributes.invalidName': '"{{name}}" ez da atributu-izen bat (<{{element}}>-en)',
  'markdown.elementAttributes.refused':
    'elementAttributes-ek ezin du "{{name}}" ezarri <{{element}}>-en: renderizatzailearena da',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes-ek <{{element}}> izendatzen du, markdown-ek sortzen ez duena',
  'markdown.footnotes.backToReference': 'Itzuli {{reference}} erreferentziara',
  'markdown.footnotes.label': 'Oin-oharrak',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes erregistro, mapa edo ebazle funtzio bat izan behar du',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" piezaren atributuak HTML atributuen objektu-mapa izan behar dira',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" ez da atributu-izen baliozkoa ( "{{pieceId}}" piezan)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" atalaren balioa kate bat, boolear bat edo zenbaki finitu bat izan behar da.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes-ek ezin du "{{name}}" ezarri "{{pieceId}}" piezan: errendatzaileak uko egiten dio',
}
