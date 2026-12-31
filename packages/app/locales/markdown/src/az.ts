import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Azerbaijani. */
export const az: MarkdownTranslations = {
  'markdown.components.invalid':
    'components, React komponenti və ya element adı olmayan bir giriş saxlayır.',
  'markdown.components.unsupported':
    'marked provayderi components istifadə edə bilməz, çünki HTML sətri qaytarır. Atribut əlavə etmək üçün elementAttributes-dən istifadə edin.',
  'markdown.elementAttributes.invalidName': '"{{name}}" atribut adı deyil (<{{element}}> üzərində)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}> üzərində "{{name}}" təyin edə bilməz: onu renderer idarə edir',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> adını çəkir, markdown isə onu yaratmır',
  'markdown.footnotes.backToReference': 'İstinad {{reference}}-ə qayıt',
  'markdown.footnotes.label': 'Dipnotlar',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes qeyd, Xəritə və ya həlledici funksiyası olmalıdır',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" parçası üçün pieceAttributes HTML atributlarının obyekt xəritəsi olmalıdır',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" etibarlı atribut adı deyil ( "{{pieceId}}" parçasında)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" üçün pieceAttributes dəyəri sətir, boolean və ya sonlu ədəd olmalıdır',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" "{{pieceId}}" təyin edə bilmir: renderer bunu rədd edir',
}
