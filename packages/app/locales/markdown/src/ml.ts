import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Malayalam. */
export const ml: MarkdownTranslations = {
  'markdown.components.invalid':
    'components-ൽ React കമ്പോണന്റോ എലിമെന്റ് നാമമോ അല്ലാത്ത ഒരു എൻട്രി ഉണ്ട്.',
  'markdown.components.unsupported':
    'marked ദാതാവിന് components ഉപയോഗിക്കാൻ കഴിയില്ല, കാരണം അത് HTML സ്ട്രിംഗ് നൽകുന്നു. ആട്രിബ്യൂട്ടുകൾ ചേർക്കാൻ elementAttributes ഉപയോഗിക്കുക.',
  'markdown.elementAttributes.invalidName': '"{{name}}" ആട്രിബ്യൂട്ട് നാമമല്ല (<{{element}}>-ൽ)',
  'markdown.elementAttributes.refused':
    'elementAttributes-ന് <{{element}}>-ൽ "{{name}}" സജ്ജമാക്കാൻ കഴിയില്ല: അത് റെൻഡററുടേതാണ്',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> എന്ന് പേരിടുന്നു, അത് markdown നിർമ്മിക്കുന്നില്ല',
  'markdown.footnotes.backToReference': 'റഫറൻസ് {{reference}}-ലേക്ക് മടങ്ങുക',
  'markdown.footnotes.label': 'അടിക്കുറിപ്പുകൾ',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes ഒരു റെക്കോർഡ്, മാപ്പ് അല്ലെങ്കിൽ റിസോൾവർ ഫംഗ്ഷൻ ആയിരിക്കണം.',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" എന്ന കഷണത്തിനായുള്ള pieceAttributes, HTML ആട്രിബ്യൂട്ടുകളുടെ ഒരു ഒബ്ജക്റ്റ് മാപ്പ് ആയിരിക്കണം.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" എന്നത് സാധുവായ ഒരു ആട്രിബ്യൂട്ട് നാമമല്ല ( "{{pieceId}}" എന്ന കഷണത്തിൽ)',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" "{{pieceId}}" എന്നതിനായുള്ള pieceAttributes മൂല്യം ഒരു സ്ട്രിംഗ്, ബൂളിയൻ അല്ലെങ്കിൽ പരിമിത സംഖ്യ ആയിരിക്കണം.',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" "{{pieceId}}" സജ്ജമാക്കാൻ കഴിയില്ല: റെൻഡറർ അത് നിരസിക്കുന്നു.',
}
