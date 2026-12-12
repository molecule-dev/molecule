import { createWorkflowEngine, safeEvaluateCondition } from '@molecule/api-ai-workflow-engine'

const [context, expressions, definition, triggerCases] = process.argv.slice(2).map(JSON.parse)
const engine = (triggerOutput) =>
  createWorkflowEngine({
    triggers: { 'rust-fixture-trigger': () => triggerOutput },
    actions: { 'rust-fixture-capture': (params) => params },
  })
process.stdout.write(
  JSON.stringify({
    conditions: expressions.map((expression) => safeEvaluateCondition(expression, context)),
    run: await engine(context).execute(definition),
    triggerRuns: await Promise.all(
      (triggerCases ?? []).map(([output, definition]) => engine(output).execute(definition)),
    ),
  }),
)
