import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Kannada. */
export const kn: MarkdownTranslations = {
  'markdown.components.invalid': 'components ನಲ್ಲಿ React ಘಟಕ ಅಥವಾ ಎಲಿಮೆಂಟ್ ಹೆಸರು ಅಲ್ಲದ ನಮೂದು ಇದೆ.',
  'markdown.components.unsupported':
    'marked ಪೂರೈಕೆದಾರರು components ಬಳಸಲಾಗುವುದಿಲ್ಲ, ಏಕೆಂದರೆ ಅದು HTML ಸ್ಟ್ರಿಂಗ್ ಹಿಂತಿರುಗಿಸುತ್ತದೆ. ಗುಣಲಕ್ಷಣಗಳನ್ನು ಸೇರಿಸಲು elementAttributes ಬಳಸಿ.',
  'markdown.elementAttributes.invalidName': '"{{name}}" ಗುಣಲಕ್ಷಣದ ಹೆಸರಲ್ಲ (<{{element}}> ಮೇಲೆ)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}> ಮೇಲೆ "{{name}}" ಹೊಂದಿಸಲಾಗುವುದಿಲ್ಲ: ಅದು ರೆಂಡರರ್‌ನದು',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> ಅನ್ನು ಹೆಸರಿಸುತ್ತದೆ, ಅದನ್ನು markdown ಉತ್ಪಾದಿಸುವುದಿಲ್ಲ',
  'markdown.footnotes.backToReference': 'ಉಲ್ಲೇಖ {{reference}} ಗೆ ಹಿಂತಿರುಗಿ',
  'markdown.footnotes.label': 'ಅಡಿಟಿಪ್ಪಣಿಗಳು',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes ಒಂದು ದಾಖಲೆ, ನಕ್ಷೆ ಅಥವಾ ಪರಿಹಾರಕ ಕಾರ್ಯವಾಗಿರಬೇಕು.',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" ತುಣುಕಿನ pieceAttributes HTML ಗುಣಲಕ್ಷಣಗಳ ಆಬ್ಜೆಕ್ಟ್ ಮ್ಯಾಪ್ ಆಗಿರಬೇಕು.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" ಒಂದು ಮಾನ್ಯವಾದ ಗುಣಲಕ್ಷಣ ಹೆಸರಲ್ಲ ( "{{pieceId}}" ತುಣುಕಿನಲ್ಲಿ)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" ತುಣುಕಿನಲ್ಲಿರುವ "{{pieceId}}" ಗಾಗಿ pieceAttributes ಮೌಲ್ಯವು ಸ್ಟ್ರಿಂಗ್, ಬೂಲಿಯನ್ ಅಥವಾ ಸೀಮಿತ ಸಂಖ್ಯೆಯಾಗಿರಬೇಕು.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" "{{pieceId}}" ಅನ್ನು ಹೊಂದಿಸಲು ಸಾಧ್ಯವಿಲ್ಲ: ರೆಂಡರರ್ ಅದನ್ನು ನಿರಾಕರಿಸುತ್ತಾರೆ.',
}
