import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Filipino. */
export const fil: MarkdownTranslations = {
  'markdown.components.invalid':
    'Ang components ay may entry na hindi isang React component o pangalan ng element.',
  'markdown.components.unsupported':
    'Hindi magagamit ng marked provider ang components dahil nagbabalik ito ng HTML string. Gamitin ang elementAttributes para magdagdag ng attributes.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" ay hindi pangalan ng attribute (sa <{{element}}>)',
  'markdown.elementAttributes.refused':
    'Hindi maitatakda ng elementAttributes ang "{{name}}" sa <{{element}}>: pagmamay-ari ito ng renderer',
  'markdown.elementAttributes.unknownElement':
    'Pinangalanan ng elementAttributes ang <{{element}}>, na hindi ginagawa ng markdown',
  'markdown.footnotes.backToReference': 'Bumalik sa reperensiya {{reference}}',
  'markdown.footnotes.label': 'Mga talababa',
  'markdown.pieceAttributes.invalid':
    'Ang pieceAttributes ay dapat na isang function na record, Map, o resolver',
  'markdown.pieceAttributes.invalidMap':
    'Ang mga pieceAttribute para sa pirasong "{{pieceId}}" ay dapat na isang mapa ng bagay ng mga HTML attribute',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" ay hindi isang wastong pangalan ng katangian (sa piraso na "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Ang halaga ng pieceAttributes para sa "{{name}}" sa pirasong "{{pieceId}}" ay dapat na isang string, boolean, o finite number',
  'markdown.pieceAttributes.refused':
    'Hindi maaaring itakda ng pieceAttributes "{{name}}" sa pirasong "{{pieceId}}": tinatanggihan ito ng renderer',
}
