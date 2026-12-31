import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Ukrainian. */
export const uk: MarkdownTranslations = {
  'markdown.components.invalid':
    'components містить запис, який не є компонентом React або назвою елемента.',
  'markdown.components.unsupported':
    'Постачальник marked не може використовувати components, бо повертає рядок HTML. Щоб додати атрибути, використовуйте elementAttributes.',
  'markdown.elementAttributes.invalidName': '"{{name}}" не є назвою атрибута (на <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes не може встановити "{{name}}" на <{{element}}>: ним володіє рендерер',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes називає <{{element}}>, який markdown не створює',
  'markdown.footnotes.backToReference': 'Повернутися до посилання {{reference}}',
  'markdown.footnotes.label': 'Виноски',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes має бути функцією типу record, Map або resolver',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes для елемента "{{pieceId}}" має бути об\'єктною картою атрибутів HTML',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" не є коректною назвою атрибута (для елемента "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Значення pieceAttributes для "{{name}}" на елементі "{{pieceId}}" має бути рядком, логічним значенням або скінченним числом.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes не може встановити "{{name}}" для фрагмента "{{pieceId}}": рендерер відхиляє це',
}
