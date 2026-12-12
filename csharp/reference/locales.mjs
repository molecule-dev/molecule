import manifest from './package.json' with { type: 'json' }
const exportsByPackage = {}
for (const name of Object.keys(manifest.dependencies).filter((name) =>
  name.startsWith('@molecule/api-locales-'),
)) {
  exportsByPackage[name] = await import(name)
}
console.log(JSON.stringify(exportsByPackage))
