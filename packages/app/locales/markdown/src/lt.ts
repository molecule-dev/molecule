import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Lithuanian. */
export const lt: MarkdownTranslations = {
  'markdown.components.invalid':
    'components turi įrašą, kuris nėra React komponentas arba elemento pavadinimas.',
  'markdown.components.unsupported':
    'marked teikėjas negali naudoti components, nes grąžina HTML eilutę. Norėdami pridėti atributų, naudokite elementAttributes.',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" nėra atributo pavadinimas (elemente <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes negali nustatyti "{{name}}" elemente <{{element}}>: tai priklauso atvaizduokliui',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes įvardija <{{element}}>, kurio markdown negeneruoja',
  'markdown.footnotes.backToReference': 'Grįžti į nuorodą {{reference}}',
  'markdown.footnotes.label': 'Išnašos',
  'markdown.pieceAttributes.invalid':
    '„pieceAttributes“ turi būti įrašo, žemėlapio arba sprendimo funkcijos',
  'markdown.pieceAttributes.invalidMap': '"{{pieceId}}" turi būti HTML atributų objektų žemėlapis.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" nėra galiojantis atributo pavadinimas (prietaise "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    '„pieceAttributes“ reikšmė "{{name}}" elemente "{{pieceId}}" turi būti eilutė, loginė reikšmė arba baigtinis skaičius',
  'markdown.pieceAttributes.refused':
    '„pieceAttributes“ negali nustatyti "{{name}}" elementui "{{pieceId}}": atvaizdavimo programa to atmeta.',
}
