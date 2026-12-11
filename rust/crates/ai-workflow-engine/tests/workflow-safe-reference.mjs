import { createWorkflowEngine, safeEvaluateCondition } from '@molecule/api-ai-workflow-engine'

const [context, expressions, definition] = process.argv.slice(2).map(JSON.parse)
const engine = createWorkflowEngine({
  triggers: { 'rust-fixture-trigger': () => context },
  actions: { 'rust-fixture-capture': (params) => params },
})
process.stdout.write(
  JSON.stringify({
    conditions: expressions.map((expression) => safeEvaluateCondition(expression, context)),
    run: await engine.execute(definition),
  }),
)
