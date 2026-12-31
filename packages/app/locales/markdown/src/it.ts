import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Italian. */
export const it: MarkdownTranslations = {
  'markdown.components.invalid':
    'components contiene una voce che non è un componente React né un nome di elemento.',
  'markdown.components.unsupported':
    'Il provider marked non può usare components, perché restituisce una stringa HTML. Usa elementAttributes per aggiungere attributi.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" non è un nome di attributo (su <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes non può impostare "{{name}}" su <{{element}}>: è di proprietà del renderer',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes nomina <{{element}}>, che markdown non produce',
  'markdown.footnotes.backToReference': 'Torna al riferimento {{reference}}',
  'markdown.footnotes.label': 'Note a piè di pagina',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes deve essere un record, una mappa o una funzione resolver',
  'markdown.pieceAttributes.invalidMap':
    'Gli attributi del pezzo "{{pieceId}}" devono essere una mappa di oggetti di attributi HTML',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" non è un nome di attributo valido (sul pezzo "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Il valore pieceAttributes per "{{name}}" sul pezzo "{{pieceId}}" deve essere una stringa, un valore booleano o un numero finito.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes non può impostare "{{name}}" sul pezzo "{{pieceId}}": il renderer lo rifiuta',
}
