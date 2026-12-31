import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Hungarian. */
export const hu: MarkdownTranslations = {
  'markdown.components.invalid':
    'A components olyan bejegyzést tartalmaz, amely nem React-komponens és nem elemnév.',
  'markdown.components.unsupported':
    'A marked szolgáltató nem használhatja a components beállítást, mert HTML-karakterláncot ad vissza. Az attribútumok hozzáadásához használja az elementAttributes beállítást.',
  'markdown.elementAttributes.invalidName': '"{{name}}" nem attribútumnév (<{{element}}> elemen)',
  'markdown.elementAttributes.refused':
    'Az elementAttributes nem állíthatja be a(z) "{{name}}" értéket a(z) <{{element}}> elemen: a renderer birtokolja',
  'markdown.elementAttributes.unknownElement':
    'Az elementAttributes a(z) <{{element}}> elemet nevezi meg, amelyet a markdown nem állít elő',
  'markdown.footnotes.backToReference': 'Vissza a(z) {{reference}} hivatkozáshoz',
  'markdown.footnotes.label': 'Lábjegyzetek',
  'markdown.pieceAttributes.invalid':
    'A pieceAttributes-nek rekordnak, térképnek vagy feloldó függvénynek kell lennie.',
  'markdown.pieceAttributes.invalidMap':
    'A "{{pieceId}}" darab pieceAttribute-jainak HTML attribútumok objektumleképezésének kell lenniük.',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" nem érvényes attribútumnév (a(z) "{{pieceId}}" darabon)',
  'markdown.pieceAttributes.invalidValue':
    'A "{{name}}" darabon található "{{pieceId}}" pieceAttributes értékének karakterláncnak, logikai értéknek vagy véges számnak kell lennie.',
  'markdown.pieceAttributes.refused':
    'A pieceAttributes nem állíthatja be a "{{name}}" paramétert a(z "{{pieceId}}" típusú darabhoz: a renderelő elutasítja.',
}
