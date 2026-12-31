import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Spanish. */
export const es: MarkdownTranslations = {
  'markdown.components.invalid':
    'components contiene una entrada que no es un componente de React ni un nombre de elemento.',
  'markdown.components.unsupported':
    'El proveedor marked no puede usar components porque devuelve una cadena HTML. Usa elementAttributes para añadir atributos.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" no es un nombre de atributo (en <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes no puede establecer "{{name}}" en <{{element}}>: lo posee el renderizador',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes nombra <{{element}}>, que markdown no produce',
  'markdown.footnotes.backToReference': 'Volver a la referencia {{reference}}',
  'markdown.footnotes.label': 'Notas al pie',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes debe ser una función de registro, mapa o resolución.',
  'markdown.pieceAttributes.invalidMap':
    'Los atributos de la pieza "{{pieceId}}" deben ser un mapa de objetos de atributos HTML.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" no es un nombre de atributo válido (en la pieza "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'El valor de pieceAttributes para "{{name}}" en la pieza "{{pieceId}}" debe ser una cadena, un valor booleano o un número finito.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes no puede establecer "{{name}}" en la pieza "{{pieceId}}": el renderizador lo rechaza.',
}
