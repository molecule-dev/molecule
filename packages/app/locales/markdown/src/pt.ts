import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Portuguese. */
export const pt: MarkdownTranslations = {
  'markdown.components.invalid':
    'components contém uma entrada que não é um componente React nem um nome de elemento.',
  'markdown.components.unsupported':
    'O provedor marked não pode usar components porque retorna uma string HTML. Use elementAttributes para adicionar atributos.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" não é um nome de atributo (em <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes não pode definir "{{name}}" em <{{element}}>: o renderizador é o dono',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes nomeia <{{element}}>, que markdown não produz',
  'markdown.footnotes.backToReference': 'Voltar para a referência {{reference}}',
  'markdown.footnotes.label': 'Notas de rodapé',
  'markdown.pieceAttributes.invalid':
    'Os atributos da peça devem ser um registro, um mapa ou uma função de resolução.',
  'markdown.pieceAttributes.invalidMap':
    'Os atributos da peça "{{pieceId}}" devem ser um mapa de objetos de atributos HTML.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" não é um nome de atributo válido (na peça "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'O valor do atributo "{{name}}" na peça "{{pieceId}}" deve ser uma string, um booleano ou um número finito.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes não pode definir "{{name}}" na peça "{{pieceId}}": o renderizador recusa.',
}
