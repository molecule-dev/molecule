import { createDefaultCorsOptions } from '../../../../packages/api/middleware/cors/src/defaults.ts'

const input = JSON.parse((await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''))
const policy = createDefaultCorsOptions(input.env)
process.stdout.write(
  JSON.stringify({
    allowed: input.origins.map((origin) =>
      policy.origin.some((matcher) =>
        typeof matcher === 'string' ? matcher === origin : matcher.test(origin),
      ),
    ),
    credentials: policy.credentials,
    exposedHeaders: policy.exposedHeaders,
  }),
)
