import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Telugu. */
export const te: MarkdownTranslations = {
  'markdown.components.invalid':
    'components లో React కాంపోనెంట్ లేదా ఎలిమెంట్ పేరు కాని ఎంట్రీ ఉంది.',
  'markdown.components.unsupported':
    'marked ప్రొవైడర్ components ఉపయోగించలేదు, ఎందుకంటే అది HTML స్ట్రింగ్‌ను తిరిగి ఇస్తుంది. లక్షణాలను జోడించడానికి elementAttributes ఉపయోగించండి.',
  'markdown.elementAttributes.invalidName': '"{{name}}" లక్షణం పేరు కాదు (<{{element}}> పై)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}> పై "{{name}}" సెట్ చేయలేదు: అది రెండరర్ సొంతం',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> పేరును సూచిస్తుంది, దాన్ని markdown ఉత్పత్తి చేయదు',
  'markdown.footnotes.backToReference': 'సూచన {{reference}} కు తిరిగి వెళ్లండి',
  'markdown.footnotes.label': 'పాదసూచికలు',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes అనేది రికార్డ్, మ్యాప్ లేదా రిసాల్వర్ ఫంక్షన్ అయి ఉండాలి',
  'markdown.pieceAttributes.invalidMap':
    'పీస్ "{{pieceId}}" కొరకు పీస్ ఆట్రిబ్యూట్స్ తప్పనిసరిగా HTML ఆట్రిబ్యూట్స్ యొక్క ఆబ్జెక్ట్ మ్యాప్ అయి ఉండాలి',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" అనేది చెల్లుబాటు అయ్యే అట్రిబ్యూట్ పేరు కాదు ( "{{pieceId}}" పీస్‌పై)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" కోసం pieceAttributes విలువ తప్పనిసరిగా స్ట్రింగ్, బూలియన్ లేదా పరిమిత సంఖ్య అయి ఉండాలి.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" "{{pieceId}}" ను సెట్ చేయలేదు : రెండరర్ దానిని తిరస్కరిస్తుంది',
}
