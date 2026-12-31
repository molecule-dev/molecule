import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Burmese. */
export const my: MarkdownTranslations = {
  'markdown.components.invalid':
    'components တွင် React အစိတ်အပိုင်း သို့မဟုတ် element အမည် မဟုတ်သော ထည့်သွင်းချက် ပါဝင်သည်။',
  'markdown.components.unsupported':
    'marked ပံ့ပိုးသူသည် HTML string ပြန်ပေးသောကြောင့် components ကို အသုံးမပြုနိုင်ပါ။ attributes ထည့်ရန် elementAttributes ကို အသုံးပြုပါ။',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" သည် attribute အမည် မဟုတ်ပါ (<{{element}}> ပေါ်တွင်)',
  'markdown.elementAttributes.refused':
    'elementAttributes သည် <{{element}}> ပေါ်တွင် "{{name}}" ကို သတ်မှတ်၍ မရပါ- renderer က ပိုင်ဆိုင်သည်',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes သည် <{{element}}> ကို အမည်ပေးသည်၊ markdown က မထုတ်လုပ်ပါ',
  'markdown.footnotes.backToReference': 'ရည်ညွှန်းချက် {{reference}} သို့ ပြန်သွားရန်',
  'markdown.footnotes.label': 'အောက်ခြေမှတ်စုများ',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes များသည် record၊ Map သို့မဟုတ် resolver function တစ်ခု ဖြစ်ရမည်။',
  'markdown.pieceAttributes.invalidMap':
    'piece "{{pieceId}}" အတွက် pieceAttributes များသည် HTML attributes များ၏ object map တစ်ခု ဖြစ်ရမည်။',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" သည် မှန်ကန်သော attribute name မဟုတ်ပါ (အပိုင်း "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" အတွက် pieceAttributes တန်ဖိုးသည် string၊ boolean သို့မဟုတ် finite number ဖြစ်ရမည်။',
  'markdown.pieceAttributes.refused':
    'pieceAttributes များသည် piece "{{pieceId}}" တွင် "{{name}}" သတ်မှတ်၍မရပါ : renderer သည် ၎င်းကို ငြင်းပယ်သည်။',
}
