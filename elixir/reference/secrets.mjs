import { createEnvProvider } from '@molecule/api-secrets-env'

const provider = createEnvProvider({ path: process.argv[2], override: true })
console.log(JSON.stringify(await provider.get('LOCAL_VALUE')))
