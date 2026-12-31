import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Welsh. */
export const cy: MarkdownTranslations = {
  'markdown.components.invalid':
    "Mae components yn cynnwys cofnod nad yw'n gydran React nac yn enw elfen.",
  'markdown.components.unsupported':
    'Ni all y darparwr marked ddefnyddio components, oherwydd ei fod yn dychwelyd llinyn HTML. Defnyddiwch elementAttributes i ychwanegu priodoleddau.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" nid yw\'n enw priodoledd (ar <{{element}}>)',
  'markdown.elementAttributes.refused':
    'Ni all elementAttributes osod "{{name}}" ar <{{element}}>: mae\'r rendrwr yn berchen arno',
  'markdown.elementAttributes.unknownElement':
    'Mae elementAttributes yn enwi <{{element}}>, nad yw markdown yn ei gynhyrchu',
  'markdown.footnotes.backToReference': 'Yn ôl i gyfeirnod {{reference}}',
  'markdown.footnotes.label': 'Troednodiadau',
  'markdown.pieceAttributes.invalid':
    'Rhaid i pieceAttributes fod yn swyddogaeth record, Map, neu ddatryswr',
  'markdown.pieceAttributes.invalidMap':
    'Rhaid i Briodoleddau darn ar gyfer darn "{{pieceId}}" fod yn fap gwrthrych o briodoleddau HTML',
  'markdown.pieceAttributes.invalidName':
    'Nid yw "{{name}}" yn enw priodoledd dilys (ar ddarn "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Rhaid i werth pieceAttributes ar gyfer "{{name}}" ar ddarn "{{pieceId}}" fod yn llinyn, yn rhif boolaidd, neu\'n rhif meidraidd',
  'markdown.pieceAttributes.refused':
    'Ni all pieceAttributes osod "{{name}}" ar ddarn "{{pieceId}}": mae\'r rendrwr yn ei wrthod',
}
