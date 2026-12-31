import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Russian. */
export const ru: MarkdownTranslations = {
  'markdown.components.invalid':
    'components содержит запись, которая не является компонентом React или именем элемента.',
  'markdown.components.unsupported':
    'Поставщик marked не может использовать components, потому что возвращает строку HTML. Используйте elementAttributes, чтобы добавить атрибуты.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" не является именем атрибута (на <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes не может задать "{{name}}" на <{{element}}>: им владеет рендерер',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes указывает <{{element}}>, который markdown не создаёт',
  'markdown.footnotes.backToReference': 'Вернуться к ссылке {{reference}}',
  'markdown.footnotes.label': 'Сноски',
  'markdown.pieceAttributes.invalid':
    'Объект pieceAttributes должен представлять собой запись, карту или функцию-резолвер.',
  'markdown.pieceAttributes.invalidMap':
    'pieceAttributes для элемента "{{pieceId}}" должен представлять собой карту HTML-атрибутов.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" не является допустимым именем атрибута (для элемента "{{pieceId}}").',
  'markdown.pieceAttributes.invalidValue':
    'Значение параметра pieceAttributes для "{{name}}" в элементе "{{pieceId}}" должно быть строкой, логическим значением или конечным числом.',
  'markdown.pieceAttributes.refused':
    'Функция pieceAttributes не может установить значение "{{name}}" для элемента "{{pieceId}}": средство рендеринга отклоняет это.',
}
