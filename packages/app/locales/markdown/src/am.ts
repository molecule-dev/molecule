import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Amharic. */
export const am: MarkdownTranslations = {
  'markdown.components.invalid': 'components የReact አካል ወይም የኤለመንት ስም ያልሆነ ግቤት ይዟል።',
  'markdown.components.unsupported':
    'marked አቅራቢው components መጠቀም አይችልም፣ ምክንያቱም የHTML ሕብረቁምፊ ይመልሳል። ባህሪያትን ለመጨመር elementAttributes ይጠቀሙ።',
  'markdown.elementAttributes.invalidName': '"{{name}}" የባህሪ ስም አይደለም (በ<{{element}}> ላይ)',
  'markdown.elementAttributes.refused':
    'elementAttributes በ<{{element}}> ላይ "{{name}}" ማዘጋጀት አይችልም፦ አሳዳሪው ይዞታል',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> ይሰይማል፣ እሱም markdown አያመነጭም',
  'markdown.footnotes.backToReference': 'ወደ ማጣቀሻ {{reference}} ተመለስ',
  'markdown.footnotes.label': 'የግርጌ ማስታወሻዎች',
  'markdown.pieceAttributes.invalid': 'የpieceAttributes መዝገብ፣ ካርታ ወይም የመፍትሄ ተግባር መሆን አለባቸው',
  'markdown.pieceAttributes.invalidMap':
    'የ "{{pieceId}}" ክፍል የpieceAttribates የHTML ባህሪያት የነገር ካርታ መሆን አለበት',
  'markdown.pieceAttributes.invalidName': '"{{name}}" ትክክለኛ የባህሪ ስም አይደለም (በ "{{pieceId}}" ክፍል ላይ)',
  'markdown.pieceAttributes.invalidValue':
    'የpieceAttributes እሴት በ "{{name}}" "{{pieceId}}" ቁራጭ ላይ ሕብረቁምፊ፣ ቡሊያን ወይም የተወሰነ ቁጥር መሆን አለበት።',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" ን በ "{{pieceId}}" ላይ ማቀናበር አይችልም፤ አዘጋጁ አይቀበለውም',
}
