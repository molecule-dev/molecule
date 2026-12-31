import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Sinhala. */
export const si: MarkdownTranslations = {
  'markdown.components.invalid':
    'components හි React සංරචකයක් හෝ මූලද්‍රව්‍ය නාමයක් නොවන සටහනක් ඇත.',
  'markdown.components.unsupported':
    'marked සපයන්නාට components භාවිත කළ නොහැක, එය HTML තන්තුවක් ලබා දෙන බැවිනි. ගුණාංග එක් කිරීමට elementAttributes භාවිත කරන්න.',
  'markdown.elementAttributes.invalidName': '"{{name}}" යනු ගුණාංග නාමයක් නොවේ (<{{element}}> මත)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}> මත "{{name}}" සැකසිය නොහැක: එය renderer සතුය',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> නම් කරයි, එය markdown නිපදවන්නේ නැත',
  'markdown.footnotes.backToReference': 'යොමුව {{reference}} වෙත ආපසු යන්න',
  'markdown.footnotes.label': 'පාද සටහන්',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes යනු වාර්තාවක්, සිතියමක් හෝ විසඳුම් ශ්‍රිතයක් විය යුතුය.',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" කෑල්ල සඳහා pieceAttributes, HTML ගුණාංගවල වස්තු සිතියමක් විය යුතුය.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" වලංගු ගුණාංග නාමයක් නොවේ ( "{{pieceId}}" කෑල්ලෙහි)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" සඳහා pieceAttributes අගය නූලක්, බූලියන් හෝ පරිමිත සංඛ්‍යාවක් විය යුතුය.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes හට "{{name}}" "{{pieceId}}" සැකසිය නොහැක: විදැහුම්කරු එය ප්‍රතික්ෂේප කරයි',
}
