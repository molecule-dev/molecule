/**
 * Static checks for a pipeline configuration — the mistakes GitLab would
 * only report after a push ("jobs:x stage parameter should be …", "undefined
 * need", a job named `variables` silently replacing the global block).
 *
 * @module
 */

import type {
  PipelineCache,
  PipelineConfig,
  PipelineJob,
  PipelineParallel,
} from './pipelines/types.js'

/**
 * Top-level keys GitLab reserves; a job with one of these names is either
 * rejected or silently reinterpreted as global configuration.
 */
export const RESERVED_JOB_NAMES: readonly string[] = [
  'image',
  'services',
  'stages',
  'types',
  'before_script',
  'after_script',
  'variables',
  'cache',
  'include',
  'default',
  'workflow',
  'true',
  'false',
  'nil',
]

/** Stages GitLab uses when `stages:` is omitted. */
const IMPLICIT_STAGES = ['build', 'test', 'deploy']

/** Stages that always exist (first and last). */
const BUILT_IN_STAGES = ['.pre', '.post']

/** Pattern every CI/CD variable name must match. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Normalizes a string-or-list field to a list.
 *
 * @param value - A string, a list, or nothing.
 * @returns The list form.
 */
const asList = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value]

/**
 * Collects issues about variable names in a variables mapping.
 *
 * @param variables - The mapping.
 * @param path - Location used in issue messages.
 * @param issues - Accumulator.
 */
const checkVariableNames = (
  variables: Record<string, unknown> | undefined,
  path: string,
  issues: string[],
): void => {
  for (const name of Object.keys(variables ?? {})) {
    if (!VARIABLE_NAME.test(name)) {
      issues.push(`${path}: variable name "${name}" may contain only letters, digits and "_"`)
    }
  }
}

/**
 * Collects issues about a job's cache entries.
 *
 * @param cache - The cache field.
 * @param path - Location used in issue messages.
 * @param issues - Accumulator.
 */
const checkCache = (
  cache: PipelineCache | PipelineCache[] | undefined,
  path: string,
  issues: string[],
): void => {
  const entries = asList(cache)
  if (entries.length > 4)
    issues.push(`${path}.cache: a job can define at most 4 caches (got ${entries.length})`)
  entries.forEach((entry, index) => {
    const key = entry.key
    if (typeof key === 'object' && key !== null) {
      if (!Array.isArray(key.files) || key.files.length < 1 || key.files.length > 2) {
        issues.push(
          `${path}.cache[${index}].key.files must list 1 or 2 files (GitLab hashes at most two)`,
        )
      }
    }
    for (const cachePath of entry.paths ?? []) {
      if (cachePath.startsWith('/') || cachePath.startsWith('~')) {
        issues.push(
          `${path}.cache[${index}].paths: "${cachePath}" is outside the project directory and is never cached`,
        )
      }
    }
  })
}

/**
 * Collects issues about a job's `parallel` field.
 *
 * @param parallel - The parallel field.
 * @param path - Location used in issue messages.
 * @param issues - Accumulator.
 */
const checkParallel = (
  parallel: PipelineParallel | undefined,
  path: string,
  issues: string[],
): void => {
  if (parallel === undefined) return
  if (typeof parallel === 'number') {
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > 200) {
      issues.push(`${path}.parallel must be an integer from 1 to 200 (got ${parallel})`)
    }
    return
  }
  if (!Array.isArray(parallel.matrix) || parallel.matrix.length === 0) {
    issues.push(`${path}.parallel.matrix must list at least one combination`)
    return
  }
  let total = 0
  parallel.matrix.forEach((combination, index) => {
    let size = 1
    for (const [name, values] of Object.entries(combination)) {
      if (!VARIABLE_NAME.test(name)) {
        issues.push(`${path}.parallel.matrix[${index}]: variable name "${name}" is invalid`)
      }
      const list = asList(values)
      if (list.length === 0)
        issues.push(`${path}.parallel.matrix[${index}].${name} must not be empty`)
      size *= Math.max(list.length, 1)
    }
    total += size
  })
  if (total > 200)
    issues.push(`${path}.parallel.matrix expands to ${total} jobs (GitLab allows at most 200)`)
}

/**
 * Resolves a job's effective stage and script presence through `extends`.
 *
 * @param name - Job name.
 * @param jobs - All jobs.
 * @param trail - Names visited (cycle detection).
 * @returns The effective fields, `unresolved` when an `extends` target is missing,
 *   or `cycle` when `extends` loops.
 */
const resolveJob = (
  name: string,
  jobs: Record<string, PipelineJob>,
  trail: string[] = [],
): { stage?: string; hasScript: boolean; unresolved: boolean; cycle?: string[] } => {
  if (trail.includes(name)) return { hasScript: false, unresolved: false, cycle: [...trail, name] }
  const job = jobs[name]
  if (job === undefined) return { hasScript: false, unresolved: true }
  let stage: string | undefined
  let hasScript = false
  let unresolved = false
  for (const parent of asList(job.extends)) {
    const resolved = resolveJob(parent, jobs, [...trail, name])
    if (resolved.cycle) return resolved
    stage = resolved.stage ?? stage
    hasScript = hasScript || resolved.hasScript
    unresolved = unresolved || resolved.unresolved
  }
  return {
    stage: job.stage ?? stage,
    hasScript: hasScript || (Array.isArray(job.script) && job.script.length > 0),
    unresolved,
  }
}

/**
 * Checks a pipeline for mistakes GitLab would only reject (or silently
 * misread) after a push: reserved or invalid job names, undeclared stages,
 * jobs without `script`, `extends`/`needs`/`dependencies`/`on_stop` naming
 * missing jobs, `extends` cycles, more than two `cache:key:files`, caches
 * outside the project directory, out-of-range `parallel`, invalid variable
 * names, and `coverage` regexes without slashes. References are only checked
 * when the config has no `include:` (included files may define them).
 *
 * @param config - The pipeline configuration.
 * @returns Human-readable issues (empty when valid).
 */
export const validatePipeline = (config: PipelineConfig): string[] => {
  const issues: string[] = []
  if (
    typeof config !== 'object' ||
    config === null ||
    typeof config.jobs !== 'object' ||
    config.jobs === null
  ) {
    return ['config.jobs must be an object of job definitions']
  }
  const jobs = config.jobs
  const hasInclude = (config.include?.length ?? 0) > 0
  const declaredStages = config.stages ?? IMPLICIT_STAGES
  const duplicates = declaredStages.filter(
    (stage, index) => declaredStages.indexOf(stage) !== index,
  )
  for (const stage of new Set(duplicates))
    issues.push(`stages: "${stage}" is declared more than once`)
  for (const stage of declaredStages) {
    if (typeof stage !== 'string' || stage.trim() === '')
      issues.push('stages: stage names must be non-empty strings')
  }
  const stages = new Set([...declaredStages, ...BUILT_IN_STAGES])
  checkVariableNames(config.variables, 'variables', issues)

  const runnable = Object.keys(jobs).filter((name) => !name.startsWith('.'))
  if (runnable.length === 0)
    issues.push('jobs: a pipeline needs at least one job whose name does not start with "."')

  for (const [name, job] of Object.entries(jobs)) {
    const path = `jobs["${name}"]`
    if (RESERVED_JOB_NAMES.includes(name)) {
      issues.push(`${path}: "${name}" is a reserved GitLab keyword and cannot be a job name`)
    }
    if (name.trim() === '' || name.length > 255 || /[\r\n]/.test(name)) {
      issues.push(`${path}: job names must be 1-255 characters on one line`)
    }
    if (typeof job !== 'object' || job === null) {
      issues.push(`${path}: a job must be an object`)
      continue
    }
    checkVariableNames(job.variables, path, issues)
    for (const service of job.services ?? []) {
      if (typeof service === 'object')
        checkVariableNames(service.variables, `${path}.services["${service.name}"]`, issues)
    }
    checkCache(job.cache, path, issues)
    checkParallel(job.parallel, path, issues)
    if (job.coverage !== undefined && !/^\/.+\/$/.test(job.coverage)) {
      issues.push(
        `${path}.coverage must be a regex wrapped in slashes, e.g. "/Lines\\s*:\\s*(\\d+.?\\d*)%/"`,
      )
    }

    const resolved = resolveJob(name, jobs)
    if (resolved.cycle) {
      issues.push(`${path}.extends forms a cycle: ${resolved.cycle.join(' -> ')}`)
      continue
    }
    for (const parent of asList(job.extends)) {
      if (!hasInclude && jobs[parent] === undefined)
        issues.push(`${path}.extends: job "${parent}" does not exist`)
    }
    if (name.startsWith('.')) continue

    const stage = resolved.stage ?? 'test'
    if (!stages.has(stage)) {
      issues.push(
        `${path}.stage: "${stage}" is not declared in stages [${declaredStages.join(', ')}]`,
      )
    }
    if (!resolved.hasScript && !resolved.unresolved) {
      issues.push(`${path}: a job needs a non-empty "script" (directly or through "extends")`)
    }
    if (!hasInclude) {
      for (const need of job.needs ?? []) {
        const target = typeof need === 'string' ? need : need.job
        const optional = typeof need === 'object' && need.optional === true
        if (target.startsWith('.'))
          issues.push(`${path}.needs: "${target}" is a hidden template, not a job`)
        else if (!optional && jobs[target] === undefined)
          issues.push(`${path}.needs: job "${target}" does not exist`)
      }
      for (const dependency of job.dependencies ?? []) {
        if (jobs[dependency] === undefined)
          issues.push(`${path}.dependencies: job "${dependency}" does not exist`)
      }
      const environment = job.environment
      if (
        typeof environment === 'object' &&
        environment.on_stop !== undefined &&
        jobs[environment.on_stop] === undefined
      ) {
        issues.push(`${path}.environment.on_stop: job "${environment.on_stop}" does not exist`)
      }
    }
  }
  return issues
}
