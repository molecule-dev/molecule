import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Maltese. */
export const mt: MarkdownTranslations = {
  'markdown.components.invalid':
    "components fih daħla li mhijiex komponent React jew isem ta' element.",
  'markdown.components.unsupported':
    'Il-fornitur marked ma jistax juża components, għax jirritorna string HTML. Uża elementAttributes biex iżżid attributi.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" mhuwiex isem ta\' attribut (fuq <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes ma jistax jistabbilixxi "{{name}}" fuq <{{element}}>: is-sistema tal-rendering tippossjedih',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes isemmi <{{element}}>, li markdown ma jipproduċix',
  'markdown.footnotes.backToReference': 'Lura għar-referenza {{reference}}',
  'markdown.footnotes.label': 'Noti tal-qiegħ',
  'markdown.pieceAttributes.invalid':
    "L-attributi tal-biċċa jridu jkunu funzjoni ta' rekord, Mappa, jew funzjoni ta' riżoluzzjoni",
  'markdown.pieceAttributes.invalidMap':
    'L-attributi tal-biċċa "{{pieceId}}" iridu jkunu mappa tal-oġġett tal-attributi HTML',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" mhuwiex isem ta\' attribut validu (fuq il-biċċa "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Il-valur tal-pieceAttributes għal "{{name}}" fuq il-biċċa "{{pieceId}}" irid ikun string, boolean, jew numru finit',
  'markdown.pieceAttributes.refused':
    'pieceAttributes ma jistgħux jistabbilixxu "{{name}}" fuq il-biċċa "{{pieceId}}": ir-renderer jirrifjutaha',
}
