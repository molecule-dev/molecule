import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Irish. */
export const ga: MarkdownTranslations = {
  'markdown.components.invalid':
    'Tá iontráil i components nach comhpháirt React í ná ainm eiliminte.',
  'markdown.components.unsupported':
    'Ní féidir le soláthraí marked components a úsáid, mar go dtugann sé teaghrán HTML ar ais. Úsáid elementAttributes chun tréithe a chur leis.',
  'markdown.elementAttributes.invalidName': '"{{name}}" ní ainm tréithe é (ar <{{element}}>)',
  'markdown.elementAttributes.refused':
    'Ní féidir le elementAttributes "{{name}}" a shocrú ar <{{element}}>: is leis an rindreálaí é',
  'markdown.elementAttributes.unknownElement':
    'Ainmníonn elementAttributes <{{element}}>, nach dtáirgeann markdown',
  'markdown.footnotes.backToReference': 'Ar ais chuig tagairt {{reference}}',
  'markdown.footnotes.label': 'Nótaí bunleathanaigh',
  'markdown.pieceAttributes.invalid':
    'Ní mór do pieceAttributes a bheith ina thaifead, ina Léarscáil, nó ina fheidhm réiteora',
  'markdown.pieceAttributes.invalidMap':
    'Ní mór do thréithe pieceAttributes don phíosa "{{pieceId}}" a bheith ina léarscáil réada de thréithe HTML',
  'markdown.pieceAttributes.invalidName':
    'Ní ainm tréith bailí é "{{name}}" (ar phíosa "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Ní mór luach pieceAttributes do "{{name}}" ar phíosa "{{pieceId}}" a bheith ina theaghrán, ina uimhir Booleánach, nó ina uimhir chríochta',
  'markdown.pieceAttributes.refused':
    'Ní féidir le pieceAttributes "{{name}}" a shocrú ar phíosa "{{pieceId}}": diúltaíonn an rindreálaí dó',
}
