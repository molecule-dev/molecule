import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Georgian. */
export const ka: MarkdownTranslations = {
  'markdown.components.invalid':
    'components შეიცავს ჩანაწერს, რომელიც არ არის React კომპონენტი ან ელემენტის სახელი.',
  'markdown.components.unsupported':
    'marked პროვაიდერი ვერ გამოიყენებს components-ს, რადგან აბრუნებს HTML სტრიქონს. ატრიბუტების დასამატებლად გამოიყენეთ elementAttributes.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" არ არის ატრიბუტის სახელი (<{{element}}>-ზე)',
  'markdown.elementAttributes.refused':
    'elementAttributes ვერ დააყენებს "{{name}}"-ს <{{element}}>-ზე: მას რენდერერი ფლობს',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes ასახელებს <{{element}}>-ს, რომელსაც markdown არ ქმნის',
  'markdown.footnotes.backToReference': 'დაბრუნება {{reference}} მითითებაზე',
  'markdown.footnotes.label': 'სქოლიოები',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes უნდა იყოს ჩანაწერი, რუკა ან გადამწყვეტი ფუნქცია.',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}"-ის pieceAttributes უნდა იყოს HTML ატრიბუტების ობიექტის რუკა.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" არ არის სწორი ატრიბუტის სახელი (ნაწილზე "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}"-ზე "{{pieceId}}"-ის pieceAttributes-ის მნიშვნელობა უნდა იყოს სტრიქონი, ლოგიკური მნიშვნელობა ან სასრული რიცხვი.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes-ს არ შეუძლია "{{name}}"-ის დაყენება "{{pieceId}}"-ზე: რენდერი უარყოფს მას.',
}
