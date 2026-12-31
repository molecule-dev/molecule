import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Kazakh. */
export const kk: MarkdownTranslations = {
  'markdown.components.invalid':
    'components құрамында React компоненті немесе элемент атауы болып табылмайтын жазба бар.',
  'markdown.components.unsupported':
    'marked провайдері components пайдалана алмайды, себебі ол HTML жолын қайтарады. Атрибуттарды қосу үшін elementAttributes пайдаланыңыз.',
  'markdown.elementAttributes.invalidName': '"{{name}}" атрибут атауы емес (<{{element}}> үстінде)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}> үстінде "{{name}}" орната алмайды: оны рендерлеуші иемденеді',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> атайды, оны markdown жасамайды',
  'markdown.footnotes.backToReference': '{{reference}} сілтемесіне оралу',
  'markdown.footnotes.label': 'Ескертпелер',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes жазба, карта немесе шешуші функция болуы керек',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" бөлігінің pieceAttributes атрибуттары HTML атрибуттарының нысан картасы болуы керек',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" жарамды атрибут атауы емес ( "{{pieceId}}" бөлігінде)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" бөлігіндегі "{{pieceId}}" үшін pieceAttributes мәні жол, логикалық немесе шекті сан болуы керек',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" "{{pieceId}}" параметрін орната алмайды: рендерер оны қабылдамайды',
}
