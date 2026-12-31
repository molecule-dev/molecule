import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Catalan. */
export const ca: MarkdownTranslations = {
  'markdown.components.invalid':
    "components conté una entrada que no és un component de React ni un nom d'element.",
  'markdown.components.unsupported':
    'El proveïdor marked no pot utilitzar components, perquè retorna una cadena HTML. Feu servir elementAttributes per afegir atributs.',
  'markdown.elementAttributes.invalidName': '"{{name}}" no és un nom d\'atribut (a <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes no pot establir "{{name}}" a <{{element}}>: el renderitzador en té la propietat',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes anomena <{{element}}>, que markdown no produeix',
  'markdown.footnotes.backToReference': 'Torna a la referència {{reference}}',
  'markdown.footnotes.label': 'Notes al peu',
  'markdown.pieceAttributes.invalid':
    'Els atributs de peça han de ser una funció de registre, mapa o resolució.',
  'markdown.pieceAttributes.invalidMap':
    'Els atributs de la peça "{{pieceId}}" han de ser un mapa d\'objectes d\'atributs HTML.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" no és un nom d\'atribut vàlid (a la peça "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'El valor de pieceAttributes per a "{{name}}" a la peça "{{pieceId}}" ha de ser una cadena, un valor booleà o un nombre finit.',
  'markdown.pieceAttributes.refused':
    'Els atributs pieceAttributes no poden establir "{{name}}" a la peça "{{pieceId}}": el renderitzador ho rebutja.',
}
