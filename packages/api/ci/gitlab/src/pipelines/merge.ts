/**
 * Combines several pipeline configurations into one `.gitlab-ci.yml`
 * (GitLab runs a single root file, unlike GitHub's many workflow files).
 *
 * @module
 */

import { STANDARD_STAGES } from './building-blocks.js'
import { fail } from './guards.js'
import type { PipelineConfig, PipelineJob } from './types.js'

/**
 * Structural equality for JSON-like values, treating `undefined` object
 * fields as absent.
 *
 * @param a - First value.
 * @param b - Second value.
 * @returns `true` when both serialize to the same YAML.
 */
const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    )
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const aEntries = Object.entries(a).filter(([, value]) => value !== undefined)
  const bRecord = b as Record<string, unknown>
  const bKeys = Object.keys(b).filter((key) => bRecord[key] !== undefined)
  return (
    aEntries.length === bKeys.length &&
    aEntries.every(([key, value]) => deepEqual(value, bRecord[key]))
  )
}

/**
 * Merges two stage lists, keeping each list's relative order. A standard
 * stage (`lint`, `test`, `build`, `deploy`) only one list knows goes to its
 * canonical position within the bounds that order allows; a custom stage goes
 * right after its predecessor in its own list (or before its successor).
 *
 * @param current - Stages merged so far.
 * @param next - Stages to merge in.
 * @returns The merged order.
 * @throws {Error} When the two lists order shared stages differently.
 */
const mergeStages = (
  current: string[] | undefined,
  next: string[] | undefined,
): string[] | undefined => {
  if (current === undefined) return next === undefined ? undefined : [...next]
  if (next === undefined) return [...current]
  const result = [...current]
  const rank = (stage: string): number => STANDARD_STAGES.indexOf(stage)
  let floor = 0
  let hasPredecessor = false
  next.forEach((stage, index) => {
    const existing = result.indexOf(stage)
    if (existing !== -1) {
      if (existing < floor) {
        fail(
          `cannot merge stages: "${stage}" comes before "${result[floor - 1]}" in one pipeline and after it in another`,
        )
      }
      floor = existing + 1
      hasPredecessor = true
      return
    }
    const following = next.slice(index + 1).find((candidate) => result.includes(candidate))
    const ceiling = following === undefined ? result.length : result.indexOf(following)
    let position = floor
    if (rank(stage) !== -1) {
      // A standard stage moves past every stage that does not rank after it.
      while (position < ceiling && !(rank(result[position]) > rank(stage))) position += 1
    } else if (!hasPredecessor) {
      // A custom stage with no predecessor goes just before its successor (or last).
      position = ceiling
    }
    result.splice(position, 0, stage)
    floor = position + 1
    hasPredecessor = true
  })
  return result
}

/**
 * Merges two values that must agree (identical or one side absent).
 *
 * @param label - Field name for the error message.
 * @param current - Value merged so far.
 * @param next - Value to merge in.
 * @returns The agreed value.
 * @throws {Error} When both are set and differ.
 */
const mergeAgreeing = <T>(
  label: string,
  current: T | undefined,
  next: T | undefined,
): T | undefined => {
  if (current === undefined) return next
  if (next === undefined || deepEqual(current, next)) return current
  return fail(`cannot merge pipelines: "${label}" differs between them`)
}

/**
 * Merges pipeline configurations into one (GitLab runs a single root
 * `.gitlab-ci.yml`, so `pipelines.projectCi()` and `pipelines.release()` must
 * be combined, never written as two files). Stages merge in order, jobs and
 * variables union, `include` entries concatenate. Identical duplicates
 * (the shared `.node` template, the standard workflow) collapse; a job name,
 * variable, `workflow` or `default` defined differently by two inputs throws
 * instead of one silently replacing the other.
 *
 * @param configs - Pipeline configurations, in priority-free order.
 * @returns The merged configuration.
 * @throws {Error} When inputs conflict.
 */
export const mergePipelines = (...configs: PipelineConfig[]): PipelineConfig => {
  if (configs.length === 0) fail('mergePipelines() needs at least one pipeline')
  let merged: PipelineConfig = { jobs: {} }
  for (const config of configs) {
    const jobs: Record<string, PipelineJob> = { ...merged.jobs }
    for (const [name, job] of Object.entries(config.jobs)) {
      if (jobs[name] !== undefined && !deepEqual(jobs[name], job)) {
        fail(
          `cannot merge pipelines: job "${name}" is defined differently in two pipelines; rename one`,
        )
      }
      jobs[name] = jobs[name] ?? job
    }
    let variables = merged.variables
    for (const [name, value] of Object.entries(config.variables ?? {})) {
      if (variables?.[name] !== undefined && !deepEqual(variables[name], value)) {
        fail(`cannot merge pipelines: variable "${name}" has different values`)
      }
      variables = { ...variables, [name]: value }
    }
    const include = [...(merged.include ?? [])]
    for (const entry of config.include ?? []) {
      if (!include.some((existing) => deepEqual(existing, entry))) include.push(entry)
    }
    merged = {
      include: include.length > 0 ? include : undefined,
      workflow: mergeAgreeing('workflow', merged.workflow, config.workflow),
      stages: mergeStages(merged.stages, config.stages),
      variables,
      default: mergeAgreeing('default', merged.default, config.default),
      jobs,
    }
  }
  return merged
}
