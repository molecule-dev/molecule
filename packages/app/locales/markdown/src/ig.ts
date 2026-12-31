import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Igbo. */
export const ig: MarkdownTranslations = {
  'markdown.components.invalid':
    'components nwere ndenye na-abụghị React component ma ọ bụ aha element.',
  'markdown.components.unsupported':
    "Onye na-enye marked enweghị ike iji components, n'ihi na ọ na-eweghachi HTML string. Jiri elementAttributes tinye attributes.",
  'markdown.elementAttributes.invalidName': '"{{name}}" abụghị aha attribute (na <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes enweghị ike ịtọ "{{name}}" na <{{element}}>: renderer nwe ya',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes na-akpọ <{{element}}>, nke markdown anaghị emepụta',
  'markdown.footnotes.backToReference': 'Laghachi na ntụaka {{reference}}',
  'markdown.footnotes.label': 'Ndetu ala',
  'markdown.pieceAttributes.invalid':
    'Njirimara nke ihe ga-abụrịrị ọrụ ndekọ, maapụ, ma ọ bụ ọrụ mkpebi',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes maka ihe "{{pieceId}}" ga-abụrịrị maapụ ihe nke njirimara HTML',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" abụghị aha njirimara ziri ezi (n\'ime "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'pieceAttributes uru maka "{{name}}" na piece "{{pieceId}}" ga-abụrịrị eriri, boolean, ma ọ bụ ọnụọgụgụ nwere oke',
  'markdown.pieceAttributes.refused':
    'pieceAttributes enweghị ike ịtọ "{{name}}" na piece "{{pieceId}}": onye na-egosi ihe ahụ jụrụ ya',
}
