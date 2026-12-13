import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const source = resolve(import.meta.dirname, '../../packages/app/locales')
const target = resolve(import.meta.dirname, '../src/commonMain/composeResources/files/locales')
const packs = new Map()
const check = process.argv.includes('--check')
for (const dir of readdirSync(source).sort()) {
  const base = join(source, dir)
  const { name } = JSON.parse(readFileSync(join(base, 'package.json')))
  if (!name.startsWith('@molecule/app-locales-')) throw new Error(name)
  for (const file of readdirSync(join(base, 'src')).sort()) {
    if (!/^[a-z]{2,3}(-[A-Z]{2})?\.ts$/.test(file)) continue
    const language = file.slice(0, -3)
    const translations = (await import(join(base, 'src', file)))[language.replace('-', '')]
    if (
      !translations ||
      !Object.keys(translations).length ||
      Object.values(translations).some((v) => typeof v !== 'string')
    )
      throw new Error(join(base, file))
    if (!packs.has(language)) packs.set(language, {})
    packs.get(language)[name] = translations
  }
}
function sync(path, content) {
  if (!check) writeFileSync(path, content)
  else if (!existsSync(path) || readFileSync(path, 'utf8') !== content)
    throw new Error('Stale ' + path)
}
// Keep native labels stable across the ICU releases packaged with different Node versions.
const labels = new Map([
  ['af', 'Afrikaans'],
  ['am', 'አማርኛ'],
  ['ar', 'العربية'],
  ['az', 'azərbaycan'],
  ['be', 'беларуская'],
  ['bg', 'български'],
  ['bn', 'বাংলা'],
  ['bs', 'bosanski'],
  ['ca', 'català'],
  ['cs', 'čeština'],
  ['cy', 'Cymraeg'],
  ['da', 'dansk'],
  ['de', 'Deutsch'],
  ['el', 'Ελληνικά'],
  ['en', 'English'],
  ['es', 'español'],
  ['et', 'eesti'],
  ['eu', 'euskara'],
  ['fa', 'فارسی'],
  ['fi', 'suomi'],
  ['fil', 'Filipino'],
  ['fr', 'français'],
  ['ga', 'Gaeilge'],
  ['gl', 'galego'],
  ['gu', 'ગુજરાતી'],
  ['ha', 'Hausa'],
  ['he', 'עברית'],
  ['hi', 'हिन्दी'],
  ['hr', 'hrvatski'],
  ['hu', 'magyar'],
  ['hy', 'հայերեն'],
  ['id', 'Indonesia'],
  ['ig', 'Igbo'],
  ['is', 'íslenska'],
  ['it', 'italiano'],
  ['ja', '日本語'],
  ['ka', 'ქართული'],
  ['kk', 'қазақ тілі'],
  ['km', 'ខ្មែរ'],
  ['kn', 'ಕನ್ನಡ'],
  ['ko', '한국어'],
  ['ky', 'кыргызча'],
  ['lo', 'ລາວ'],
  ['lt', 'lietuvių'],
  ['lv', 'latviešu'],
  ['mk', 'македонски'],
  ['ml', 'മലയാളം'],
  ['mn', 'монгол'],
  ['mr', 'मराठी'],
  ['ms', 'Melayu'],
  ['mt', 'Malti'],
  ['my', 'မြန်မာ'],
  ['nb', 'norsk bokmål'],
  ['ne', 'नेपाली'],
  ['nl', 'Nederlands'],
  ['pa', 'ਪੰਜਾਬੀ'],
  ['pl', 'polski'],
  ['pt', 'português'],
  ['ro', 'română'],
  ['ru', 'русский'],
  ['si', 'සිංහල'],
  ['sk', 'slovenčina'],
  ['sl', 'slovenščina'],
  ['sq', 'shqip'],
  ['sr', 'српски'],
  ['sv', 'svenska'],
  ['sw', 'Kiswahili'],
  ['ta', 'தமிழ்'],
  ['te', 'తెలుగు'],
  ['th', 'ไทย'],
  ['tr', 'Türkçe'],
  ['uk', 'українська'],
  ['ur', 'اردو'],
  ['uz', 'o‘zbek'],
  ['vi', 'Tiếng Việt'],
  ['yo', 'Èdè Yorùbá'],
  ['zh', '中文'],
  ['zh-TW', '中文（台灣）'],
  ['zu', 'isiZulu'],
])
const languages = [...packs.keys()].sort().map((code) => code + ' ' + (labels.get(code) ?? code))
sync(join(target, '..', 'languages.txt'), languages.join('\n') + '\n')
for (const [locale, pack] of packs)
  sync(join(target, locale + '.json'), JSON.stringify(pack, null, 2) + '\n')
for (const file of readdirSync(target))
  if (!packs.has(file.slice(0, -5))) throw new Error('Remove obsolete ' + file)
console.log(packs.size, 'locale packs')
