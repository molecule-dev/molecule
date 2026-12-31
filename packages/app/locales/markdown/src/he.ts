import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Hebrew. */
export const he: MarkdownTranslations = {
  'markdown.components.invalid': 'components מכיל רשומה שאינה רכיב React או שם של אלמנט.',
  'markdown.components.unsupported':
    'ספק marked אינו יכול להשתמש ב-components, מפני שהוא מחזיר מחרוזת HTML. השתמשו ב-elementAttributes כדי להוסיף מאפיינים.',
  'markdown.elementAttributes.invalidName': '"{{name}}" אינו שם מאפיין (ב-<{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes אינו יכול להגדיר את "{{name}}" על <{{element}}>: המרנדר הוא הבעלים',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes מפרט את <{{element}}>, שאותו markdown אינו מייצר',
  'markdown.footnotes.backToReference': 'חזרה להפניה {{reference}}',
  'markdown.footnotes.label': 'הערות שוליים',
  'markdown.pieceAttributes.invalid': 'pieceAttributes חייב להיות פונקציית רשומה, מפה או רזולוטור',
  'markdown.pieceAttributes.invalidMap':
    'מאפייני piece עבור piece "{{pieceId}}" חייבים להיות מפת אובייקטים של מאפייני HTML',
  'markdown.pieceAttributes.invalidName': '"{{name}}" אינו שם מאפיין חוקי (בפריט "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'ערך pieceAttributes עבור "{{name}}" על חתיכה "{{pieceId}}" חייב להיות מחרוזת, מספר בוליאני או מספר סופי',
  'markdown.pieceAttributes.refused':
    'תכונת pieceAttributes אינה יכולה להגדיר "{{name}}" על חתיכה "{{pieceId}}": הרינדור מסרב לכך.',
}
