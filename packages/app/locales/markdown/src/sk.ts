import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Slovak. */
export const sk: MarkdownTranslations = {
  'markdown.components.invalid':
    'components obsahuje položku, ktorá nie je komponentom React ani názvom elementu.',
  'markdown.components.unsupported':
    'Poskytovateľ marked nemôže používať components, pretože vracia reťazec HTML. Na pridanie atribútov použite elementAttributes.',
  'markdown.elementAttributes.invalidName': '"{{name}}" nie je názov atribútu (na <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes nemôže nastaviť "{{name}}" na <{{element}}>: vlastní ho renderer',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes uvádza <{{element}}>, ktorý markdown nevytvára',
  'markdown.footnotes.backToReference': 'Späť na odkaz {{reference}}',
  'markdown.footnotes.label': 'Poznámky pod čiarou',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes musí byť funkcia typu record, Map alebo resolver',
  'markdown.pieceAttributes.invalidMap':
    'Atribúty pieceAttributes pre piece "{{pieceId}}" musia byť mapou objektov HTML atribútov',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" nie je platný názov atribútu (pre diel "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'Hodnota pieceAttributes pre "{{name}}" na piece "{{pieceId}}" musí byť reťazec, boolovská hodnota alebo konečné číslo',
  'markdown.pieceAttributes.refused':
    'pieceAttributes nemôže nastaviť "{{name}}" na figúrke "{{pieceId}}": renderer to odmieta',
}
