import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Punjabi. */
export const pa: MarkdownTranslations = {
  'markdown.components.invalid':
    'components ਵਿੱਚ ਇੱਕ ਐਂਟਰੀ ਹੈ ਜੋ React ਕੰਪੋਨੈਂਟ ਜਾਂ ਐਲੀਮੈਂਟ ਨਾਮ ਨਹੀਂ ਹੈ।',
  'markdown.components.unsupported':
    'marked ਪ੍ਰੋਵਾਈਡਰ components ਦੀ ਵਰਤੋਂ ਨਹੀਂ ਕਰ ਸਕਦਾ, ਕਿਉਂਕਿ ਇਹ HTML ਸਟ੍ਰਿੰਗ ਵਾਪਸ ਕਰਦਾ ਹੈ। ਐਟਰੀਬਿਊਟ ਸ਼ਾਮਲ ਕਰਨ ਲਈ elementAttributes ਵਰਤੋ।',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" ਐਟਰੀਬਿਊਟ ਦਾ ਨਾਮ ਨਹੀਂ ਹੈ (<{{element}}> ਉੱਤੇ)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}> ਉੱਤੇ "{{name}}" ਸੈੱਟ ਨਹੀਂ ਕਰ ਸਕਦਾ: ਇਹ ਰੈਂਡਰਰ ਦਾ ਹੈ',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> ਦਾ ਨਾਮ ਲੈਂਦਾ ਹੈ, ਜੋ markdown ਨਹੀਂ ਬਣਾਉਂਦਾ',
  'markdown.footnotes.backToReference': 'ਹਵਾਲਾ {{reference}} ਉੱਤੇ ਵਾਪਸ ਜਾਓ',
  'markdown.footnotes.label': 'ਫੁਟਨੋਟ',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes ਇੱਕ ਰਿਕਾਰਡ, ਨਕਸ਼ਾ, ਜਾਂ ਰੈਜ਼ੋਲਵਰ ਫੰਕਸ਼ਨ ਹੋਣਾ ਚਾਹੀਦਾ ਹੈ',
  'markdown.pieceAttributes.invalidMap':
    'ਟੁਕੜੇ "{{pieceId}}" ਲਈ pieceAttributes HTML ਵਿਸ਼ੇਸ਼ਤਾਵਾਂ ਦਾ ਇੱਕ ਵਸਤੂ ਨਕਸ਼ਾ ਹੋਣਾ ਚਾਹੀਦਾ ਹੈ।',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" ਇੱਕ ਵੈਧ ਵਿਸ਼ੇਸ਼ਤਾ ਨਾਮ ਨਹੀਂ ਹੈ ( "{{pieceId}}" ਟੁਕੜੇ \'ਤੇ)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" ਲਈ pieceAttributes ਮੁੱਲ ਇੱਕ ਸਟ੍ਰਿੰਗ, ਬੂਲੀਅਨ, ਜਾਂ ਸੀਮਿਤ ਸੰਖਿਆ ਹੋਣੀ ਚਾਹੀਦੀ ਹੈ।',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" ਨੂੰ "{{pieceId}}" ਟੁਕੜੇ \'ਤੇ ਸੈੱਟ ਨਹੀਂ ਕਰ ਸਕਦਾ: ਰੈਂਡਰਰ ਇਸਨੂੰ ਇਨਕਾਰ ਕਰਦਾ ਹੈ।',
}
