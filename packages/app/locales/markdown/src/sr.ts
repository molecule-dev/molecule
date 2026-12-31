import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Serbian. */
export const sr: MarkdownTranslations = {
  'markdown.components.invalid':
    'components садржи унос који није React компонента ни назив елемента.',
  'markdown.components.unsupported':
    'marked провајдер не може да користи components јер враћа HTML ниску. Користите elementAttributes да додате атрибуте.',
  'markdown.elementAttributes.invalidName': '"{{name}}" није назив атрибута (на <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes не може да постави "{{name}}" на <{{element}}>: рендерер га поседује',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes наводи <{{element}}>, који markdown не производи',
  'markdown.footnotes.backToReference': 'Назад на референцу {{reference}}',
  'markdown.footnotes.label': 'Фусноте',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes мора бити запис, мапа или функција резолвера',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes за део "{{pieceId}}" мора бити мапа објекта HTML атрибута',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" није важећи назив атрибута (на делу "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Вредност pieceAttributes за "{{name}}" на комаду "{{pieceId}}" мора бити стринг, булова вредност или коначан број',
  'markdown.pieceAttributes.refused':
    'pieceAttributes не може да постави "{{name}}" на део "{{pieceId}}": рендерер то одбија',
}
