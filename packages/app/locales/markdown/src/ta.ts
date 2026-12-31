import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Tamil. */
export const ta: MarkdownTranslations = {
  'markdown.components.invalid':
    'components இல் React கூறு அல்லது element பெயர் இல்லாத ஒரு உள்ளீடு உள்ளது.',
  'markdown.components.unsupported':
    'marked வழங்குநர் components-ஐப் பயன்படுத்த முடியாது, ஏனெனில் அது HTML சரத்தைத் திருப்பித் தருகிறது. பண்புகளைச் சேர்க்க elementAttributes-ஐப் பயன்படுத்தவும்.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" என்பது பண்பின் பெயர் அல்ல (<{{element}}>-இல்)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}>-இல் "{{name}}"-ஐ அமைக்க முடியாது: அது ரெண்டரருக்குச் சொந்தம்',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}>-ஐப் பெயரிடுகிறது, அதை markdown உருவாக்காது',
  'markdown.footnotes.backToReference': 'மேற்கோள் {{reference}}-க்குத் திரும்பு',
  'markdown.footnotes.label': 'அடிக்குறிப்புகள்',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes என்பது ஒரு record, Map, அல்லது resolver function ஆக இருக்க வேண்டும்.',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" என்ற பகுதிக்கான pieceAttributes, HTML பண்புகளின் ஒரு பொருள் வரைபடமாக (object map) இருக்க வேண்டும்.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" என்பது "{{pieceId}}" என்ற துண்டின் மீதுள்ள ஒரு சரியான பண்புப் பெயர் அல்ல.',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" என்ற துண்டின் பண்புக்கூறு மதிப்பு ஒரு சரம், பூலியன் அல்லது வரையறுக்கப்பட்ட எண்ணாக இருக்க வேண்டும்.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes, piece "{{pieceId}}" இல் "{{name}}" அமைக்க முடியாது: ரெண்டரர் அதை நிராகரிக்கிறது.',
}
