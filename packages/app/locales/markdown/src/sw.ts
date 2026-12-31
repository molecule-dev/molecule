import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Swahili. */
export const sw: MarkdownTranslations = {
  'markdown.components.invalid':
    'components ina ingizo ambalo si kipengele cha React wala jina la element.',
  'markdown.components.unsupported':
    'Mtoa huduma marked hawezi kutumia components, kwa sababu hurudisha mfuatano wa HTML. Tumia elementAttributes kuongeza sifa.',
  'markdown.elementAttributes.invalidName': '"{{name}}" si jina la sifa (kwenye <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes haiwezi kuweka "{{name}}" kwenye <{{element}}>: inadhibitiwa na renderer',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes hutaja <{{element}}>, ambayo markdown haizalishi',
  'markdown.footnotes.backToReference': 'Rudi kwenye rejeleo {{reference}}',
  'markdown.footnotes.label': 'Maelezo ya chini',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes lazima iwe rekodi, Ramani, au kitendakazi cha kitatuzi',
  'markdown.pieceAttributes.invalidMap':
    'Sifa za kipande cha "{{pieceId}}" lazima ziwe ramani ya kitu cha sifa za HTML',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" si jina halali la sifa (kwenye kipande "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Thamani ya sifa za kipande kwa "{{name}}" kwenye kipande "{{pieceId}}" lazima iwe mfuatano, boolean, au nambari ya kikomo',
  'markdown.pieceAttributes.refused':
    'pieceAttributes haziwezi kuweka "{{name}}" kwenye kipande "{{pieceId}}": kionyeshi kinakataa',
}
