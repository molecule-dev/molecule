import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Latvian. */
export const lv: MarkdownTranslations = {
  'markdown.components.invalid':
    'components satur ierakstu, kas nav React komponente vai elementa nosaukums.',
  'markdown.components.unsupported':
    'marked nodrošinātājs nevar izmantot components, jo atgriež HTML virkni. Lai pievienotu atribūtus, izmantojiet elementAttributes.',
  'markdown.elementAttributes.invalidName': '"{{name}}" nav atribūta nosaukums (uz <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes nevar iestatīt "{{name}}" uz <{{element}}>: to pārvalda renderētājs',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes nosauc <{{element}}>, ko markdown neizveido',
  'markdown.footnotes.backToReference': 'Atgriezties pie atsauces {{reference}}',
  'markdown.footnotes.label': 'Zemsvītras piezīmes',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes ir jābūt ieraksta, kartes vai atrisinātāja funkcijai.',
  'markdown.pieceAttributes.invalidMap':
    'Objekta "{{pieceId}}" pieceAttributes ir jābūt HTML atribūtu objektu kartei.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" nav derīgs atribūta nosaukums (vienībai "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" pieceAttributes vērtībai gabalā "{{pieceId}}" ir jābūt virknei, Būla vērtībai vai galīgam skaitlim',
  'markdown.pieceAttributes.refused':
    'pieceAttributes nevar iestatīt "{{name}}" elementam "{{pieceId}}": renderētājs to noraida.',
}
